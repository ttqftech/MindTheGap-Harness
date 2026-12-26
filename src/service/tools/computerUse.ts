/** 内置工具 —— Computer Use（阶段 2：脚本化键鼠 + ffmpeg 截图，不新增 native 二进制）

 * 设计前提（2026-11-19 实测，见 docs/ComputerUse-排查报告.md + 设计文档 §7.4）：
 * - Cottontail JSC 里 bun:ffi 可用：`SetCursorPos`/`SendInput`（写入型）✅；窗口句柄查询 `WindowFromPoint`/`GetAncestor`/`GetWindowTextW` 也正常（HWND 是低地址，不截断）。
 * - bun:ffi 的 `ptr` 高地址句柄（HDC/HBITMAP）在 Cottontail 精度会损❌ → 截图不能走 bun:ffi BitBlt，复用项目**已有**的 ffmpeg gdigrab。
 * - ⭐ **前台锁可绕过**：模拟一次 ALT 按下抬起（`keybd_event VK_MENU`）+ `SetForegroundWindow` 可骗过 Windows 的「收到用户输入」判定。
 * - ⭐ **脚本化（2026-11-21 大重构）**：键鼠不再一个动作一个工具调用（模型爱逐个调用、首字符延迟 60s、调完忘记截图），
 *   改为单一 `cu_script` 工具一次执行整段脚本，末尾强制唯一截图（缺省自动补 `screenShot` 截当前 screen），返回执行事件数 + 截图附件。
 * - ⭐ **中文输入法**：单个 VK 按键会被输入法截获进候选窗不上屏 → `textInput`/无修饰键单字符 `keyPress` 走 KEYEVENTF_UNICODE；组合键（有修饰键保持）走 VK（输入法不拦带修饰键的组合）。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerTool } from './registry';
import { prepareMedia, attachmentsDir } from '../attachments';
import { probeVideo, VIDEO_CODECS } from '../media';
import { settings } from '../storage';
import type { ToolContext } from './core';
import type { LlmAttachmentRef, LlmVideoRef, VideoCodec } from '@shared/agent';

// ⭐ 模块级惰性初始化 —— 只有一个 async 入口 ensureInit()，helper 直接读 _u32/_shcore，不传参。
let _user32: any = null;
let _shcore: any = null;
let _dpiAware: boolean | null = null;
let _initPromise: Promise<void> | null = null;

async function ensureInit() {
	if (_user32) return;
	if (_initPromise) { await _initPromise; return; }
	_initPromise = (async () => {
		// @ts-ignore bun:ffi 在 Cottontail 可用；不写全局 declare module，避免覆盖 @types/bun
		const ffi = await import('bun:ffi');
		_user32 = ffi.dlopen('user32.dll', {
			SetProcessDpiAwarenessContext: { args: ['i64'], returns: 'i32' },
			GetSystemMetrics: { args: ['i32'], returns: 'i32' },
			SetCursorPos: { args: ['i32', 'i32'], returns: 'i32' },
			GetCursorPos: { args: ['ptr'], returns: 'i32' },
			SendInput: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
			GetForegroundWindow: { args: [], returns: 'ptr' },
			SetForegroundWindow: { args: ['ptr'], returns: 'i32' },
			GetDesktopWindow: { args: [], returns: 'ptr' },
			GetWindow: { args: ['ptr', 'u32'], returns: 'ptr' },
			GetWindowTextW: { args: ['ptr', 'ptr', 'i32'], returns: 'i32' },
			GetWindowRect: { args: ['ptr', 'ptr'], returns: 'i32' },
			IsWindowVisible: { args: ['ptr'], returns: 'i32' },
			keybd_event: { args: ['u8', 'u8', 'u32', 'u32'], returns: 'i32' },
			EnumDisplayMonitors: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
			GetMonitorInfoW: { args: ['ptr', 'ptr'], returns: 'i32' },
			MonitorFromPoint: { args: ['i32', 'i32', 'u32'], returns: 'ptr' },
			MonitorFromWindow: { args: ['ptr', 'u32'], returns: 'ptr' },
		});
		_shcore = ffi.dlopen('shcore.dll', {
			GetDpiForMonitor: { args: ['ptr', 'i32', 'ptr', 'ptr'], returns: 'i32' },
		});
		try {
			const ret = _user32.symbols.SetProcessDpiAwarenessContext(BigInt(-4)); // PER_MONITOR_AWARE_V2
			_dpiAware = ret === 1;
			if (_dpiAware) {
				console.log(`[ComputerUse] DPI-aware V2 已启用：当前主屏 ${_user32.symbols.GetSystemMetrics(0)}x${_user32.symbols.GetSystemMetrics(1)}，虚拟桌面 ${_user32.symbols.GetSystemMetrics(78)}x${_user32.symbols.GetSystemMetrics(79)}`);
			}
		} catch {
			_dpiAware = false;
		}
	})();
	await _initPromise;
}

const GW_CHILD = 5;
const GW_HWNDNEXT = 2;
const VK_MENU = 0x12;

const ptrNum = (v: any): number => (typeof v === 'bigint' ? Number(v) : Number(v));

function windowTitle(hwnd: number): string {
	const buf = Buffer.alloc(512);
	const len = _user32.symbols.GetWindowTextW(hwnd, buf, 256);
	return len > 0 ? buf.toString('utf16le', 0, len * 2) : '';
}

/** 遍历桌面顶层窗口，按标题子串找窗口（大小写不敏感） */
function findWindowByTitle(keyword: string): { hwnd: number; title: string; rect: { x: number; y: number; w: number; h: number } } | null {
	const kw = keyword.toLowerCase();
	const desktop = ptrNum(_user32.symbols.GetDesktopWindow());
	let child = ptrNum(_user32.symbols.GetWindow(desktop, GW_CHILD));
	let scanned = 0;
	while (child && scanned < 300) {
		if (_user32.symbols.IsWindowVisible(child)) {
			const title = windowTitle(child);
			if (title && title.toLowerCase().includes(kw)) {
				const rb = Buffer.alloc(16);
				_user32.symbols.GetWindowRect(child, rb);
				const left = rb.readInt32LE(0), top = rb.readInt32LE(4), right = rb.readInt32LE(8), bottom = rb.readInt32LE(12);
				return { hwnd: child, title, rect: { x: left, y: top, w: right - left, h: bottom - top } };
			}
		}
		child = ptrNum(_user32.symbols.GetWindow(child, GW_HWNDNEXT));
		scanned++;
	}
	return null;
}

/** 用「ALT tap + SetForegroundWindow」把目标窗口切到前台（§7.4 验证可绕过前台锁） */
function activateWindow(hwnd: number): { ok: boolean; wasActive: boolean; fgAfter: number } {
	const fgAfterCheck = () => ptrNum(_user32.symbols.GetForegroundWindow());
	const fgBefore = fgAfterCheck();
	if (fgBefore === hwnd) return { ok: true, wasActive: true, fgAfter: fgBefore };
	_user32.symbols.keybd_event(VK_MENU, 0, 0, 0);       // ALT down
	const ret = _user32.symbols.SetForegroundWindow(hwnd);
	_user32.symbols.keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0); // ALT up
	const fgAfter = fgAfterCheck();
	return { ok: ret === 1 && fgAfter === hwnd, wasActive: false, fgAfter };
}

/** 列出所有可见顶层窗口（供查 setActiveWindow 的标题片段） */
function listVisibleWindows(limit = 40): { title: string; hwnd: number; rect: { x: number; y: number; w: number; h: number } }[] {
	const out: { title: string; hwnd: number; rect: { x: number; y: number; w: number; h: number } }[] = [];
	const desktop = ptrNum(_user32.symbols.GetDesktopWindow());
	let child = ptrNum(_user32.symbols.GetWindow(desktop, GW_CHILD));
	let scanned = 0;
	while (child && scanned < 300 && out.length < limit) {
		if (_user32.symbols.IsWindowVisible(child)) {
			const title = windowTitle(child);
			if (title) {
				const rb = Buffer.alloc(16);
				_user32.symbols.GetWindowRect(child, rb);
				const l = rb.readInt32LE(0), t = rb.readInt32LE(4), r = rb.readInt32LE(8), b = rb.readInt32LE(12);
				out.push({ title, hwnd: child, rect: { x: l, y: t, w: r - l, h: b - t } });
			}
		}
		child = ptrNum(_user32.symbols.GetWindow(child, GW_HWNDNEXT));
		scanned++;
	}
	return out;
}

// #region 显示器枚举与坐标换算（§10）

interface DisplayInfo {
	index: number;
	device: string;
	rect: { x: number; y: number; w: number; h: number };
	dpi: number;
	dpiRatio: number;
	primary: boolean;
}

let _displaysCache: DisplayInfo[] | null = null;
function listDisplays(): DisplayInfo[] {
	if (_displaysCache) return _displaysCache;
	const virtualW = _user32.symbols.GetSystemMetrics(78);
	const virtualH = _user32.symbols.GetSystemMetrics(79);
	const SIZE = 104;
	const seen = new Set<number>();
	const out: DisplayInfo[] = [];
	for (let x = 0; x < virtualW; x += 240) {
		for (let y = 0; y < virtualH; y += 240) {
			const h = ptrNum(_user32.symbols.MonitorFromPoint(x, y, 2));
			if (!h || seen.has(h)) continue;
			seen.add(h);
			const info = Buffer.alloc(SIZE);
			info.writeUInt32LE(SIZE, 0);
			const ok = _user32.symbols.GetMonitorInfoW(h, info);
			if (!ok) continue;
			const l = info.readInt32LE(4), t = info.readInt32LE(8), r = info.readInt32LE(12), b = info.readInt32LE(16);
			const dwFlags = info.readUInt32LE(36);
			const device = info.toString('utf16le', 40, 104).split('\0')[0];
			const dpiBuf = Buffer.alloc(8), dpiBufY = Buffer.alloc(8);
			let dpi = 96;
			if (_shcore?.symbols?.GetDpiForMonitor) {
				try { _shcore.symbols.GetDpiForMonitor(h, 0, dpiBuf, dpiBufY); dpi = dpiBuf.readUInt32LE(0) || 96; } catch {}
			}
			out.push({ index: out.length, device, rect: { x: l, y: t, w: Math.max(1, r - l), h: Math.max(1, b - t) }, dpi, dpiRatio: dpi / 96, primary: (dwFlags & 1) === 1 });
		}
	}
	out.sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0) || a.rect.x - b.rect.x || a.rect.y - b.rect.y);
	if (!out.some((d) => d.primary) && out.length) {
		let bi = 0;
		for (let i = 1; i < out.length; i++) {
			const ba = out[bi].rect.w * out[bi].rect.h, ca = out[i].rect.w * out[i].rect.h;
			if (ca > ba) bi = i;
		}
		out[bi].primary = true;
		out.sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0) || a.rect.x - b.rect.x || a.rect.y - b.rect.y);
	}
	out.forEach((d, i) => { d.index = i; });
	_displaysCache = out;
	return out;
}

/** 解析 screen 编号 → 显示器；负数=整个虚拟屏（返回 null）。缺省/0=主屏 */
function resolveScreen(screen: unknown): DisplayInfo | null {
	const displays = listDisplays();
	const n = Number(screen ?? 0);
	if (n < 0) return null;
	const primary = displays.find((d) => d.primary) ?? displays[0];
	if (n === 0) return primary;
	return displays[n] ?? primary;
}

function virtualScreenRect() {
	return {
		x: _user32.symbols.GetSystemMetrics(76), y: _user32.symbols.GetSystemMetrics(77),
		w: _user32.symbols.GetSystemMetrics(78), h: _user32.symbols.GetSystemMetrics(79),
	};
}

/** 脚本坐标 → 物理坐标；screen=-1 时坐标已是虚拟屏物理像素 */
function toPhysical(x: number, y: number, screen: number): { px: number; py: number } {
	const display = resolveScreen(screen);
	if (!display) return { px: Math.round(x), py: Math.round(y) };
	return { px: display.rect.x + Math.round(x * display.dpiRatio), py: display.rect.y + Math.round(y * display.dpiRatio) };
}

// #endregion

// x64 INPUT = 40B：type@0(4) + pad@4(4) + union@8(32)
const INPUT_SIZE = 40;
const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;
const WHEEL_DELTA = 120;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;

function mouseInput(dx: number, dy: number, flags: number, data = 0): Buffer {
	const buf = Buffer.alloc(INPUT_SIZE);
	buf.writeUInt32LE(INPUT_MOUSE, 0);
	buf.writeInt32LE(dx, 8);
	buf.writeInt32LE(dy, 12);
	buf.writeInt32LE(data, 16);          // mouseData 是有符号 INT（滚轮负数=向下）
	buf.writeUInt32LE(flags, 20);
	return buf;
}
function keyInput(vk: number, scan: number, flags: number): Buffer {
	const buf = Buffer.alloc(INPUT_SIZE);
	buf.writeUInt32LE(INPUT_KEYBOARD, 0);
	buf.writeUInt16LE(vk, 8);
	buf.writeUInt16LE(scan, 10);
	buf.writeUInt32LE(flags, 12);
	return buf;
}
async function sendInput(inputs: Buffer[]): Promise<number> {
	const buf = Buffer.concat(inputs);
	return _user32.symbols.SendInput(inputs.length, buf, INPUT_SIZE);
}

// 功能键名 → VK
const VK: Record<string, number> = {
	enter: 0x0d, return: 0x0d, tab: 0x09, escape: 0x1b, esc: 0x1b, backspace: 0x08, space: 0x20, spacebar: 0x20,
	left: 0x25, arrowleft: 0x25, up: 0x26, arrowup: 0x26, right: 0x27, arrowright: 0x27, down: 0x28, arrowdown: 0x28,
	delete: 0x2e, del: 0x2e, home: 0x24, end: 0x23, pageup: 0x21, pgup: 0x21, pagedown: 0x33, pgdn: 0x33,
	f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
};
const MOD_VK: Record<string, number> = { ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10, win: 0x5b, super: 0x5b, cmd: 0x5b };
const MOD_NAMES = new Set(Object.keys(MOD_VK));
/** 单字符 → 虚拟键码（组合键/keyDown 用；a-z 要转大写 ASCII） */
const CHAR_VK: Record<string, number> = {
	';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf,
	'`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
};
function keyToVk(key: string): number | null {
	const lower = key.toLowerCase();
	if (VK[lower] != null) return VK[lower];
	if (MOD_VK[lower] != null) return MOD_VK[lower];
	if ([...key].length !== 1) return null;
	const asc = key.charCodeAt(0);
	if (asc >= 0x61 && asc <= 0x7a) return asc - 0x20; // a-z → A-Z
	if (CHAR_VK[key] != null) return CHAR_VK[key];
	if ((asc >= 0x41 && asc <= 0x5a) || (asc >= 0x30 && asc <= 0x39) || asc === 0x20) return asc;
	return asc; // 其余可打印 ASCII 原样（多数符号的 VK = ASCII）
}

// #region 截图管线（抽成函数，供 cu_script 的 screenShot 指令调用）

function ffmpegPath(): string { return 'ffmpeg'; }
function ffmpegFontPath(p: string): string { return p.replace(/:/g, '\\:'); }

interface GridInfo {
	step: number; regionW: number; regionH: number; ratio: number; labelScale: number;
	labelOffsetX: number; labelOffsetY: number; labelOriginX: number; labelOriginY: number;
}

function buildGridFilter(grid: GridInfo): string {
	const { step, regionW, regionH, ratio, labelScale, labelOriginX, labelOriginY } = grid;
	const gridPx = Math.max(16, Math.round(step * labelScale * ratio));
	const font = ffmpegFontPath('I:/Windows/Fonts/arial.ttf');
	const parts: string[] = [
		`drawgrid=w=${gridPx}:h=99999:t=1:c=#00FFFF@0.5`, // X 轴竖线（青）
		`drawgrid=w=99999:h=${gridPx}:t=1:c=#FFFF00@0.5`, // Y 轴横线（黄）
	];
	for (let label = 0; label <= regionW / labelScale; label += step) {
		const at = Math.round(label * labelScale * ratio);
		parts.push(`drawtext=fontfile='${font}':text='${labelOriginX + label}':x=${at}:y=2:fontcolor=#00FFFF:fontsize=22:box=1:boxcolor=#000000@0.5`);
	}
	for (let label = 0; label <= regionH / labelScale; label += step) {
		const at = Math.round(label * labelScale * ratio);
		parts.push(`drawtext=fontfile='${font}':text='${labelOriginY + label}':x=2:y=${at}:fontcolor=#FFFF00:fontsize=22:box=1:boxcolor=#000000@0.5`);
	}
	return parts.join(',');
}

async function grabPng(region: { x: number; y: number; w: number; h: number }, targetW: number | undefined, grid?: GridInfo): Promise<Buffer> {
	const ff = ffmpegPath();
	const out = join(tmpdir(), `mtg_cu_shot_${randomUUID()}.png`);
	const args = ['-y', '-f', 'gdigrab'];
	args.push('-offset_x', String(region.x), '-offset_y', String(region.y), '-video_size', `${region.w}x${region.h}`);
	args.push('-i', 'desktop', '-frames:v', '1', '-an');
	const vf: string[] = [];
	if (targetW && targetW > 0 && targetW < region.w) vf.push(`scale=${targetW}:-1`);
	if (grid) vf.push(buildGridFilter(grid));
	if (vf.length) args.push('-vf', vf.join(','));
	args.push('-loglevel', 'error', out);
	const r = spawnSync(ff, args, { encoding: 'buffer', timeout: 20000 });
	if (r.status !== 0 || !existsSync(out)) {
		const err = (r.stderr ? Buffer.from(r.stderr).toString('utf8') : '') || `exit ${r.status}`;
		throw new Error(`ffmpeg 截图失败：${err}`);
	}
	const buf = readFileSync(out);
	try { unlinkSync(out); } catch {}
	return buf;
}

/** 计算 ShotArgs 对应的物理裁剪区 + 出图宽（截图与录屏共用同一套换算 → 分辨率一致） */
function resolveShotGeometry(args: ShotArgs): { region: { x: number; y: number; w: number; h: number }; targetW: number | undefined; whole: boolean; labelScale: number } {
	const display = resolveScreen(args.screen);
	const whole = display === null;
	const screenRect = whole ? virtualScreenRect() : display!.rect;
	const labelScale = whole ? 1 : display!.dpiRatio;
	let region: { x: number; y: number; w: number; h: number };
	if (args.region) {
		const r = args.region;
		region = { x: screenRect.x + Math.round(Number(r.x) * labelScale), y: screenRect.y + Math.round(Number(r.y) * labelScale), w: Math.round(Number(r.w) * labelScale), h: Math.round(Number(r.h) * labelScale) };
	} else region = { ...screenRect };
	const targetW = whole ? undefined : Math.round(region.w / labelScale);
	return { region, targetW, whole, labelScale };
}

/** 构建坐标网格（截图与录屏共用同一套 → 视频里的网格和数字与截图完全一致） */
function buildGrid(args: ShotArgs, geo: ReturnType<typeof resolveShotGeometry>): GridInfo | undefined {
	if (args.disableGrid === true) return undefined;
	const { region, targetW, whole, labelScale } = geo;
	const screenRect = whole ? virtualScreenRect() : resolveScreen(args.screen)!.rect;
	const ratio = targetW && targetW > 0 ? targetW / region.w : 1;
	const labelOriginX = whole ? region.x : Math.round((region.x - screenRect.x) / labelScale);
	const labelOriginY = whole ? region.y : Math.round((region.y - screenRect.y) / labelScale);
	return { step: 100, regionW: region.w, regionH: region.h, ratio, labelScale, labelOffsetX: region.x, labelOffsetY: region.y, labelOriginX, labelOriginY };
}

interface Recording {
	/** 脚本执行完调用：等 1s → stdin 发 q 优雅停止 → 返回 mp4 字节 */
	finish: () => Promise<{ bytes: Buffer; durationMs: number }>;
}

/** 启动 gdigrab 异步录屏：帧率固定 1 fps，分辨率与 captureScreenshot 完全一致（复用 resolveShotGeometry） */
async function startRecording(args: ShotArgs, codec: VideoCodec): Promise<Recording> {
	await ensureInit();
	const geo = resolveShotGeometry(args);
	const { region, targetW } = geo;
	const out = join(tmpdir(), `mtg_cu_rec_${randomUUID()}.mp4`);
	const ff = ffmpegPath();
	const cmd = [
		'-y', '-f', 'gdigrab', '-framerate', '1',           // ⭐ 帧率固定 1 fps
		'-offset_x', String(region.x), '-offset_y', String(region.y), '-video_size', `${region.w}x${region.h}`,
		'-i', 'desktop',
	];
	// 分辨率与截图一致：同样缩到 targetW；yuv420p 要求偶数，用 -2 而不是截图的 -1（宽度不变，高度取偶）
	const vf: string[] = [];
	if (targetW && targetW > 0 && targetW < region.w) vf.push(`scale=${targetW}:-2`);
	// ⭐ 与截图同款坐标网格（青竖线/黄横线 + 顶部/左侧刻度数字），drawgrid/drawtext 是视频滤镜，逐帧生效
	const grid = buildGrid(args, geo);
	if (grid) vf.push(buildGridFilter(grid));
	if (vf.length) cmd.push('-vf', vf.join(','));
	cmd.push(...VIDEO_CODECS[codec].args, '-pix_fmt', 'yuv420p', '-an', '-loglevel', 'error', out);
	const startedAt = Date.now();
	const child = spawn(ff, cmd, { stdio: ['pipe', 'ignore', 'pipe'] });
	let stderr = '';
	child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
	// 等 ffmpeg 真正起录（head 写出来）再让脚本开跑，避免漏掉开头
	for (let i = 0; i < 40 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
	return {
		finish: async () => {
			await new Promise((r) => setTimeout(r, 1000)); // ⭐ 脚本执行完等 1s 再停录
			if (child.exitCode == null) {
				try { child.stdin?.write('q'); } catch {}
			}
			const exited = await new Promise<boolean>((resolve) => {
				if (child.exitCode != null) return resolve(true);
				const timer = setTimeout(() => { try { child.kill(); } catch {} }, 3000);
				child.once('exit', () => { clearTimeout(timer); resolve(true); });
				child.once('error', () => { clearTimeout(timer); resolve(false); });
			});
			if (!exited || !existsSync(out)) throw new Error(`录屏失败：ffmpeg 未正常退出（${stderr.slice(-300)}）`);
			const bytes = readFileSync(out);
			try { unlinkSync(out); } catch {}
			return { bytes, durationMs: Date.now() - startedAt };
		},
	};
}

/**
 * 把录屏 mp4 直接作为视频附件（原样传输，不转码）。
 * ⭐ 走截图那条路：截图用 original 档保留原始分辨率；录屏的 gdigrab 产物本身已是 yuv420p 标准 mp4（编码按模型设置），
 *   再过 prepareMedia(video) 会按 videoQuality 压成 960×406 之类，丢失分辨率。这里像音频一样原样落盘 + 直接引用。
 */
async function attachRecording(bytes: Buffer, ctx: ToolContext, durationMs: number, region: { w: number; h: number }, codec: VideoCodec, fps = 1) {
	const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
	const conversationId = ctx.ctx.conversationId;
	const dir = attachmentsDir(conversationId);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const file = `raw-${hash}.mp4`;
	writeFileSync(join(dir, file), bytes);
	const probe = await probeVideo(join(dir, file)); // 补真实宽高/时长；失败也不阻断（runner 只读 file）
	const ref: LlmVideoRef = {
		kind: 'video',
		name: `screenrecord-${hash}.mp4`,
		mime: 'video/mp4',
		file,
		size: bytes.length,
		quality: 'high', // 原样未压缩；字段必填，标 high 表示最高保真
		codec,
		...probe,
	};
	return {
		success: true as const,
		// content: `已录屏（帧率 ${fps} fps，${probe.width ?? region.w}×${probe.height ?? region.h}，时长 ${(durationMs / 1000).toFixed(1)}s，原始分辨率未压缩）：${ref.name}`,
		content: `已录屏（${fps} fps，${probe.width ?? region.w}×${probe.height ?? region.h}，时长 ${(durationMs / 1000).toFixed(1)}s）`,
		attachments: [ref],
		structured: { kind: ref.kind, name: ref.name, mime: ref.mime, file: ref.file, bytes: bytes.length, fps, codec, durationMs, width: probe.width, height: probe.height, duration: probe.duration, region, compressed: false },
	};
}

interface ShotArgs { screen?: number; region?: { x: number; y: number; w: number; h: number }; disableGrid?: boolean }

/** 截图并返回标准工具结果（附件 + structured）。screen=-1 整屏；region 用该 screen 的显示坐标 */
async function captureScreenshot(args: ShotArgs, ctx: ToolContext) {
	await ensureInit();
	const display = resolveScreen(args.screen);
	const geo = resolveShotGeometry(args);
	const { region, targetW, whole, labelScale } = geo;
	const grid = buildGrid(args, geo);
	const png = await grabPng(region, targetW, grid);
	const hash = createHash('sha256').update(png).digest('hex').slice(0, 16);
	const conversationId = ctx.ctx.conversationId;
	const dir = attachmentsDir(conversationId);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `raw-${hash}.png`), png);
	const quality = whole ? settings.media.imageQuality : 'original';
	const prepared = await prepareMedia(conversationId, { kind: 'image', hash, name: `screenshot-${hash}.png`, mime: 'image/png', quality });
	if (!prepared.ok || !prepared.attachment) {
		return { success: false as const, content: `截图处理失败：${prepared.error ?? '未知错误'}`, error: prepared.error ?? 'prepare failed' };
	}
	const ref = prepared.attachment as LlmAttachmentRef;
	const coordNote = whole ? '虚拟屏物理坐标' : '相对该屏左上角的逻辑坐标';
	// const gridCoord = grid ? `（含坐标网格，间距 ${grid.step}：X 轴青色数字 / Y 轴黄色数字 = ${coordNote}）` : '';
	const gridCoord = grid ? `（含坐标网格：${coordNote}）` : '';
	return {
		success: true as const,
		// content: `已截取${whole ? '整个虚拟屏' : `屏幕 ${display!.index}（${display!.device}，${display!.dpi}DPI）`}${args.region ? ' 区域' : ''}截图：${ref.name}${gridCoord}`,
		content: `已截取${whole ? '整个虚拟屏' : `屏幕 ${display!.index}（${display!.device}，${display!.dpi}DPI）`}${args.region ? ' 区域' : ''}截图：${gridCoord}`,
		attachments: [ref],
		structured: { kind: ref.kind, name: ref.name, mime: ref.mime, file: ref.file, bytes: png.length, screen: whole ? -1 : display!.index, device: whole ? null : display!.device, dpi: whole ? null : display!.dpi, region, targetW: targetW ?? null, quality, grid: grid ? { step: grid.step, coordSpace: whole ? 'virtual-physical' : 'display-logical', labelScale, screen: whole ? -1 : display!.index } : null },
	};
}

// #endregion

// #region 脚本解析与执行引擎

type Button = 'left' | 'right' | 'middle';

type Cmd =
	| { op: 'setActiveWindow'; title: string }
	| { op: 'screen'; index: number }
	| { op: 'mouseMove'; x: number; y: number }
	| { op: 'mouseDown' | 'mouseUp'; button: Button }
	| { op: 'click'; button: Button; times: number }
	| { op: 'scroll'; notches: number }
	| { op: 'sleep'; ms: number }
	| { op: 'textInput'; text: string }
	| { op: 'keyPress'; key: string; times: number }
	| { op: 'keyDown' | 'keyUp'; key: string }
	| { op: 'screenShot'; args: ShotArgs };

class ScriptError extends Error {}

/** 解析反引号字符串：`\`` → 反引号、`\\` → 反斜杠、`\n`/`\t`/`\r` → 控制字符 */
function parseBacktick(raw: string, lineNo: number): string {
	const t = raw.trim();
	if (t.length < 2 || t[0] !== '`' || t[t.length - 1] !== '`') {
		throw new ScriptError(`第 ${lineNo} 行 textInput 必须用反引号包裹：textInput \`文本\``);
	}
	const body = t.slice(1, -1);
	let out = '';
	for (let i = 0; i < body.length; i++) {
		if (body[i] === '\\' && i + 1 < body.length) {
			const n = body[++i];
			out += n === '`' ? '`' : n === '\\' ? '\\' : n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : '\\' + n;
		} else out += body[i];
	}
	return out;
}

function nums(raw: string, count: number, lineNo: number, op: string): number[] {
	const parts = raw.split(/[\s,]+/).filter(Boolean);
	if (parts.length !== count) throw new ScriptError(`第 ${lineNo} 行 ${op} 需要 ${count} 个数字，收到 ${parts.length} 个：「${raw}」`);
	const out = parts.map((p) => Number(p));
	if (out.some((n) => !Number.isFinite(n))) throw new ScriptError(`第 ${lineNo} 行 ${op} 参数含非数字：「${raw}」`);
	return out;
}

function parseButton(op: string, lineNo: number): Button {
	if (op.startsWith('left')) return 'left';
	if (op.startsWith('right')) return 'right';
	if (op.startsWith('middle')) return 'middle';
	throw new ScriptError(`第 ${lineNo} 行未知鼠标指令：${op}`);
}

/** 去掉行尾注释：只有引号（`、"、'）外、且前面是空白（或行首）的 # 或 // 才算注释；反引号内 \ 可转义 */
function stripComment(line: string): string {
	let inBacktick = false;
	let inDouble = false;
	let inSingle = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (inBacktick) {
			if (ch === '\\') { i++; continue; }
			if (ch === '`') inBacktick = false;
			continue;
		}
		if (inDouble) { if (ch === '"') inDouble = false; continue; }
		if (inSingle) { if (ch === "'") inSingle = false; continue; }
		if (ch === '`') { inBacktick = true; continue; }
		if (ch === '"') { inDouble = true; continue; }
		if (ch === "'") { inSingle = true; continue; }
		if ((ch === '#' || (ch === '/' && line[i + 1] === '/')) && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
	}
	return line.trimEnd();
}

/** 解析整段脚本 → 指令数组；无 screenShot 时在末尾补 screenShot（截当前 screen）；多个 screenShot 只留最后一个（末尾） */
function parseScript(script: string): { cmds: Cmd[]; warnings: string[] } {
	const lines = script.split(/\r?\n/);
	const cmds: Cmd[] = [];
	const warnings: string[] = [];
	// screenShot 只接区域坐标，屏幕基准沿用此前最近的 screen N（解析期跟踪，随指令一起固定下来）
	let curScreen = 0;
	for (let i = 0; i < lines.length; i++) {
		// 先剥掉行尾注释（整行注释剥完就是空串），引号/反引号内的 # 和 // 保留
		const line = stripComment(lines[i].trim());
		if (!line) continue;
		const m = line.match(/^([A-Za-z]+)\s*([\s\S]*)$/);
		if (!m) throw new ScriptError(`第 ${i + 1} 行无法解析：「${line}」`);
		const op = m[1].toLowerCase();
		const rest = m[2].trim();
		switch (op) {
			case 'setactivewindow': {
				let title = rest.trim();
				if ((title[0] === '"' && title[title.length - 1] === '"') || (title[0] === "'" && title[title.length - 1] === "'")) title = title.slice(1, -1);
				if (!title) throw new ScriptError(`第 ${i + 1} 行 setActiveWindow 缺少窗口标题`);
				cmds.push({ op: 'setActiveWindow', title });
				break;
			}
			case 'screen': { curScreen = nums(rest, 1, i + 1, op)[0]; cmds.push({ op: 'screen', index: curScreen }); break; }
			case 'mousemove': { const [x, y] = nums(rest, 2, i + 1, op); cmds.push({ op: 'mouseMove', x, y }); break; }
			case 'leftclick': case 'rightclick': case 'middleclick': {
				const times = rest ? nums(rest, 1, i + 1, op)[0] : 1;
				cmds.push({ op: 'click', button: parseButton(op, i + 1), times: Math.max(1, Math.floor(times)) });
				break;
			}
			case 'leftdown': cmds.push({ op: 'mouseDown', button: 'left' }); break;
			case 'leftup': cmds.push({ op: 'mouseUp', button: 'left' }); break;
			case 'rightdown': cmds.push({ op: 'mouseDown', button: 'right' }); break;
			case 'rightup': cmds.push({ op: 'mouseUp', button: 'right' }); break;
			case 'middledown': cmds.push({ op: 'mouseDown', button: 'middle' }); break;
			case 'middleup': cmds.push({ op: 'mouseUp', button: 'middle' }); break;
			case 'mousedown': case 'mouseup': {
				if (!rest || !['left', 'right', 'middle'].includes(rest.toLowerCase())) throw new ScriptError(`第 ${i + 1} 行 ${op} 的参数须是 left/right/middle`);
				cmds.push({ op: op === 'mousedown' ? 'mouseDown' : 'mouseUp', button: rest.toLowerCase() as Button });
				break;
			}
			case 'scroll': cmds.push({ op: 'scroll', notches: nums(rest, 1, i + 1, op)[0] }); break;
			case 'sleep': { const ms = nums(rest, 1, i + 1, op)[0]; cmds.push({ op: 'sleep', ms: Math.max(0, Math.min(30000, ms)) }); break; }
			case 'textinput': cmds.push({ op: 'textInput', text: parseBacktick(rest, i + 1) }); break;
			case 'keypress': {
				const parts = rest.split(/[\s,]+/).filter(Boolean);
				if (!parts.length) throw new ScriptError(`第 ${i + 1} 行 keyPress 缺少键名`);
				const times = parts.length > 1 ? Number(parts[1]) : 1;
				if (!Number.isFinite(times) || times < 1) throw new ScriptError(`第 ${i + 1} 行 keyPress 次数无效：「${parts[1]}」`);
				cmds.push({ op: 'keyPress', key: parts[0], times: Math.floor(times) });
				break;
			}
			case 'keydown': case 'keyup': {
				if (!rest) throw new ScriptError(`第 ${i + 1} 行 ${op} 缺少键名`);
				cmds.push({ op: op === 'keydown' ? 'keyDown' : 'keyUp', key: rest.split(/\s+/)[0] });
				break;
			}
			case 'screenshot': {
				// 只接区域 x,y,w,h（相对当前 screen）；不写参数=截当前 screen 整屏
				const parts = rest.split(/[\s,]+/).filter(Boolean);
				if (!parts.length) cmds.push({ op: 'screenShot', args: { screen: curScreen } });
				else {
					if (parts.length !== 4) throw new ScriptError(`第 ${i + 1} 行 screenShot 只接受区域 x,y,w,h`);
					const [x, y, w, h] = nums(rest, 4, i + 1, op);
					if (w <= 0 || h <= 0) throw new ScriptError(`第 ${i + 1} 行 screenShot 区域宽高须为正数`);
					cmds.push({ op: 'screenShot', args: { screen: curScreen, region: { x, y, w, h } } });
				}
				break;
			}
			default: throw new ScriptError(`第 ${i + 1} 行未知指令：${op}（可用：setActiveWindow/screen/mouseMove/leftClick/rightClick/middleClick/leftDown/leftUp/rightDown/rightUp/middleDown/middleUp/scroll/sleep/textInput/keyPress/keyDown/keyUp/screenShot）`);
		}
	}
	const shots = cmds.filter((c) => c.op === 'screenShot') as Extract<Cmd, { op: 'screenShot' }>[];
	const final: Cmd = shots.length ? { ...shots[shots.length - 1] } : { op: 'screenShot', args: { screen: curScreen } };
	// if (!shots.length) warnings.push(`脚本未写 screenShot，已自动在末尾补 screenShot（截${curScreen < 0 ? '整个虚拟屏' : `屏幕 ${curScreen}`}）`);
	// else {
		const others = cmds.filter((c) => c.op !== 'screenShot');
		cmds.length = 0;
		cmds.push(...others, final);
		if (shots.length > 1) warnings.push(`脚本含 ${shots.length} 个 screenShot，已只用最后一个作为最终截图并移到末尾`);
		else if (shots[0] !== cmds[cmds.length - 1]) warnings.push('screenShot 已强制移到脚本末尾执行');
	// }
	if (!shots.length) cmds.push(final);
	return { cmds, warnings };
}

interface StepLog { op: string; detail: string; events: number; ok: boolean; note?: string }

/** 执行脚本；返回累计事件数、每步明细、最终截图。截图在末尾统一执行一次。 */
async function executeScript(script: string, ctx: ToolContext, modelCaps?: { supportsVideo?: boolean; videoCodec?: VideoCodec }) {
	const { cmds, warnings } = parseScript(script);
	await ensureInit();
	// ⭐ 模型支持视频输入 → 唯一的 screenShot 改成录屏：脚本开始前起录、执行完等 1s 停录
	const shotCmd = cmds.find((c) => c.op === 'screenShot') as Extract<Cmd, { op: 'screenShot' }> | undefined;
	const wantRecord = !!modelCaps?.supportsVideo && !!shotCmd;
	// 编码器跟随模型设置（设置页 → 模型 → 视频编码），没配就按 h264
	const codec: VideoCodec = modelCaps?.videoCodec ?? 'h264';
	let recording: Recording | null = null;
	if (wantRecord && shotCmd) {
		recording = await startRecording(shotCmd.args, codec);
		// warnings.push('当前模型支持视频输入：screenShot 已改为录屏（帧率 1 fps，脚本执行完等 1s 结束）');
		warnings.push('已将截图映射为录屏以提高识别效果（1 fps）');
	}
	let currentScreen = 0;
	let eventsSent = 0;
	let activated: any = null;
	const held = new Set<string>();
	const steps: StepLog[] = [];
	let shotArgs: ShotArgs = {};
	const push = (inputs: Buffer[]) => { const n = inputs.length; eventsSent += n; return sendInput(inputs); };

	for (let i = 0; i < cmds.length; i++) {
		const c = cmds[i];
		try {
			switch (c.op) {
				case 'setActiveWindow': {
					const win = findWindowByTitle(c.title);
					if (!win) throw new ScriptError(`找不到标题含「${c.title}」的可见窗口`);
					const act = activateWindow(win.hwnd);
					if (!act.ok) throw new ScriptError(`激活窗口「${win.title}」失败（fg=${act.fgAfter}）`);
					activated = { ...act, title: win.title, hwnd: win.hwnd };
					steps.push({ op: 'setActiveWindow', detail: `激活「${win.title}」${act.wasActive ? '（本就前台）' : '（ALT+SFW 切前台）'}`, events: 0, ok: true });
					break;
				}
				case 'screen': {
					currentScreen = c.index;
					const d = resolveScreen(currentScreen);
					steps.push({ op: 'screen', detail: currentScreen < 0 ? '切到整个虚拟屏（坐标为物理像素）' : `切到屏幕 ${d ? d.index : currentScreen}（${d?.device ?? '?'}）`, events: 0, ok: true });
					break;
				}
				case 'mouseMove': {
					const { px, py } = toPhysical(c.x, c.y, currentScreen);
					const ret = _user32.symbols.SetCursorPos(px, py);
					if (ret !== 1) throw new ScriptError(`SetCursorPos 失败 ret=${ret}`);
					steps.push({ op: 'mouseMove', detail: `(${c.x},${c.y}) → 物理 (${px},${py})，只移动不点击`, events: 0, ok: true });
					break;
				}
				case 'mouseDown': case 'mouseUp': {
					const down = c.op === 'mouseDown';
					const flag = c.button === 'right' ? (down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP)
						: c.button === 'middle' ? (down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP)
						: (down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP);
					await push([mouseInput(0, 0, flag)]);
					held.add(`${c.button}Button`);
					if (!down) held.delete(`${c.button}Button`);
					steps.push({ op: c.op, detail: `${c.button} ${down ? '按下（保持）' : '松开'}`, events: 1, ok: true });
					break;
				}
				case 'click': {
					const downFlag = c.button === 'right' ? MOUSEEVENTF_RIGHTDOWN : c.button === 'middle' ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN;
					const upFlag = c.button === 'right' ? MOUSEEVENTF_RIGHTUP : c.button === 'middle' ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP;
					const ins: Buffer[] = [];
					for (let k = 0; k < c.times; k++) { ins.push(mouseInput(0, 0, downFlag)); ins.push(mouseInput(0, 0, upFlag)); }
					await push(ins);
					steps.push({ op: 'click', detail: `${c.button} 点击 ${c.times} 次`, events: ins.length, ok: true });
					break;
				}
				case 'scroll': {
					await push([mouseInput(0, 0, MOUSEEVENTF_WHEEL, c.notches * WHEEL_DELTA)]);
					steps.push({ op: 'scroll', detail: `滚轮 ${c.notches > 0 ? '↑' : '↓'} ${Math.abs(c.notches)} 格`, events: 1, ok: true });
					break;
				}
				case 'sleep': {
					await new Promise((r) => setTimeout(r, c.ms));
					steps.push({ op: 'sleep', detail: `等待 ${c.ms} 毫秒`, events: 0, ok: true });
					break;
				}
				case 'textInput': {
					const ins: Buffer[] = [];
					for (const ch of c.text) { const code = ch.codePointAt(0)!; ins.push(keyInput(0, code, KEYEVENTF_UNICODE)); ins.push(keyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)); }
					await push(ins);
					steps.push({ op: 'textInput', detail: `输入文本 ${JSON.stringify(c.text.slice(0, 40))}${c.text.length > 40 ? '…' : ''}（Unicode，绕过输入法）`, events: ins.length, ok: true });
					break;
				}
				case 'keyDown': case 'keyUp': {
					const vk = keyToVk(c.key);
					if (vk == null) throw new ScriptError(`不认识的键：${c.key}`);
					const down = c.op === 'keyDown';
					await push([keyInput(vk, 0, down ? 0 : KEYEVENTF_KEYUP)]);
					if (MOD_NAMES.has(c.key.toLowerCase())) { if (down) held.add(c.key.toLowerCase()); else held.delete(c.key.toLowerCase()); }
					steps.push({ op: c.op, detail: `${c.key} ${down ? '按住（保持）' : '松开'}（VK=0x${vk.toString(16)}）`, events: 1, ok: true });
					break;
				}
				case 'keyPress': {
					const vk = keyToVk(c.key);
					if (vk == null) throw new ScriptError(`不认识的键：${c.key}`);
					const hasMod = [...held].some((k) => MOD_NAMES.has(k));
					const ins: Buffer[] = [];
					if (hasMod || [...c.key].length !== 1 || !/[\x20-\x7e]/.test(c.key)) {
						// 组合键 / 功能键 / 非 ASCII 单字符：走 VK（输入法不拦带修饰键组合）
						for (let k = 0; k < c.times; k++) { ins.push(keyInput(vk, 0, 0)); ins.push(keyInput(vk, 0, KEYEVENTF_KEYUP)); }
					} else {
						// 无修饰键的可打印单字符：走 Unicode（避免输入法截获）
						const code = c.key.codePointAt(0)!;
						for (let k = 0; k < c.times; k++) { ins.push(keyInput(0, code, KEYEVENTF_UNICODE)); ins.push(keyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)); }
					}
					await push(ins);
					steps.push({ op: 'keyPress', detail: `${c.key}${c.times > 1 ? ` × ${c.times}` : ''}${hasMod ? '（组合键，VK）' : ''}`, events: ins.length, ok: true });
					break;
				}
				case 'screenShot': {
					shotArgs = c.args; // 末尾统一执行
					const base = (c.args.screen ?? 0) < 0 ? '整个虚拟屏' : `屏幕 ${c.args.screen ?? 0}`;
					steps.push({ op: 'screenShot', detail: c.args.region ? `${base} 区域 (${c.args.region.x},${c.args.region.y},${c.args.region.w},${c.args.region.h})` : `${base} 整屏`, events: 0, ok: true });
					break;
				}
			}
		} catch (e: any) {
			steps.push({ op: c.op, detail: '', events: 0, ok: false, note: e.message });
			throw new ScriptError(`第 ${i + 1} 行 ${c.op} 失败：${e.message}`);
		}
	}

	let shot: any;
	try {
		if (recording) {
			const { bytes, durationMs } = await recording.finish();
			const geo = resolveShotGeometry(shotArgs);
			// 报实际录屏分辨率（缩放后），不是物理 region —— 与截图出图尺寸一致
			const outW = geo.targetW && geo.targetW > 0 ? geo.targetW : geo.region.w;
			const outH = geo.targetW && geo.targetW > 0 ? Math.round(geo.region.h * geo.targetW / geo.region.w / 2) * 2 : geo.region.h;
			shot = await attachRecording(bytes, ctx, durationMs, { w: outW, h: outH }, codec);
		} else {
			shot = await captureScreenshot(shotArgs, ctx);
		}
	} catch (e: any) { shot = { success: false, content: `${recording ? '录屏' : '截图'}失败：${e.message}`, error: e.message }; }
	return { cmds, steps, eventsSent, activated, shot, warnings, recorded: !!recording };
}

// #endregion

// #region 工具注册

registerTool({
	name: 'cu_script',
	access: 'exec',
	description: [
		'示例：',
		'```',
		'screen 0                     # 切换后续坐标基准为主屏',
		'setActiveWindow "notepad"    # 把标题含 notepad 的窗口切前台（标题用 cu_window_list 查）',
		'mouseMove 100,100            # 移动光标',
		'leftClick 1                  # 左键点 1 次（rightClick / middleClick 同理）',
		'sleep 300                    # 等 300 毫秒',
		'textInput `Hello \\`world\\``  # 输入文字：反引号包裹，内部反引号写 \\`、反斜杠写 \\\\',
		'keyPress Enter               # 按键一次；keyPress V,3 = 连按 3 次',
		'keyDown Ctrl                 # 按住 Ctrl',
		'keyPress A                   # 此时是 Ctrl+A（组合键）',
		'keyUp Ctrl                   # 松开 Ctrl',
		'scroll -5                    # 滚轮：正数上滚、负数下滚',
		'screenShot 0,0,800,600       # 截当前 screen 屏幕的区域；不写参数=整屏（可省略整行，工具会自动补）',
		'```',
		'',
		'| 指令 | 说明 |',
		'|---|---|',
		'| `setActiveWindow "标题片段"` | 把标题含此片段的窗口切到前台。操作别的窗口前必须先做，否则事件落到前台窗口 |',
		'| `screen N` | 切换后续坐标基准：0=主屏、1=第2块屏、-1=整个虚拟屏（默认 0） |',
		'| `mouseMove x,y` | 只移动光标，不点击 |',
		'| `leftClick [n]` / `rightClick [n]` / `middleClick [n]` | 在当前光标处点击，默认 1 次 |',
		'| `leftDown` / `leftUp` / `rightDown` / `rightUp` / `middleDown` / `middleUp` | 按下/松开按键。用于拖拽：`mouseMove`→`leftDown`→`mouseMove`→`leftUp` |',
		'| `scroll 格数` | 正数上滚、负数下滚 |',
		'| `sleep 毫秒` | - |',
		'| `textInput \\`文本\\`` | 输入文字（中文/符号都行）。内部反引号写成 `\\``、反斜杠写成 `\\\\`。输入文字一律用它 |',
		'| `keyPress 键名[,次数]` | 按一次/多次：Enter、A、V,3、方向键等 |',
		'| `keyDown 键名` / `keyUp 键名` | 按住/松开：Ctrl/Shift/Alt/Win，用于组合键或「只按住不放」 |',
		'| `screenShot [x,y,w,h]` | 截当前 screen 指定的屏幕（屏幕由 screen N 决定，坐标同鼠标指令）；不写参数=整屏 |',
		'',
		'键名：`ctrl`/`shift`/`alt`/`win`、`enter`/`tab`/`escape`/`backspace`/`space`/`left`/`up`/`right`/`down`/`delete`/`home`/`end`/`pageup`/`pagedown`、`f1`~`f12`、任意单个字符。',
	].join('\n'),
	parameters: {
		type: 'object',
		properties: {
			script: { type: 'string', description: '要执行的键鼠脚本，每行一条指令' },
		},
		required: ['script'],
	},
	async execute(args, ctx: ToolContext) {
		try {
			const script = String(args.script ?? '').trim();
			if (!script) return { success: false, content: 'script 不能为空', error: 'empty script' };
			const r = await executeScript(script, ctx, ctx.modelCaps);
			const ok = r.shot?.success !== false;
			const failSteps = r.steps.filter((s) => !s.ok);
			const lines = [
				`脚本执行完成：${r.steps.filter((s) => s.ok).length}/${r.steps.length} 条指令成功，注入 ${r.eventsSent} 个输入事件`,
				r.activated ? `已激活窗口「${r.activated.title}」` : '',
				r.warnings.length ? `提示：${r.warnings.join('；')}` : '',
				r.shot?.content ?? '',
			].filter(Boolean);
			return {
				success: ok && failSteps.length === 0,
				content: lines.join('\n'),
				attachments: r.shot?.attachments ?? [],
				structured: {
					mode: r.recorded ? 'script-record' : 'script', commands: r.cmds.length, eventsSent: r.eventsSent,
					steps: r.steps.map((s) => ({ op: s.op, detail: s.detail, events: s.events, ok: s.ok, ...(s.note ? { note: s.note } : {}) })),
					activatedWindow: r.activated, warnings: r.warnings,
					screenshot: r.shot?.structured ?? null,
				},
				error: ok && failSteps.length === 0 ? undefined : (r.shot?.error ?? failSteps.map((s) => s.note).join('; ')),
			};
		} catch (e: any) {
			return { success: false, content: `cu_script 失败：${e.message}`, error: e.message };
		}
	},
});

registerTool({
	name: 'cu_window_list',
	access: 'read',
	description:
		'列出当前所有可见顶层窗口的标题、句柄和屏幕位置 {x,y,w,h}（物理屏幕坐标，DPI-aware），用于确定 cu_script 的 setActiveWindow 该填什么标题片段、以及点击坐标该取哪里。' +
		'返回窗口数组（按 z-order，靠前的在上层）；标题为空的窗口已过滤。覆盖含副屏的整个虚拟桌面。',
	parameters: { type: 'object', properties: {} },
	async execute() {
		try {
			await ensureInit();
			const wins = listVisibleWindows();
			return {
				success: true,
				content: `当前可见窗口 ${wins.length} 个：\n` + wins.map((w, i) => `${i + 1}. "${w.title}" hwnd=${w.hwnd} rect=(${w.rect.x},${w.rect.y},${w.rect.w}×${w.rect.h})`).join('\n'),
				structured: { coordSpace: 'physical-dpi-aware', windows: wins },
			};
		} catch (e: any) {
			return { success: false, content: `cu_window_list 失败：${e.message}`, error: e.message };
		}
	},
});

// 保留独立截图工具（只读、查看屏幕用；cu_script 内用 screenShot 指令，两者共用 captureScreenshot 管线）
registerTool({
	name: 'cu_screenshot',
	access: 'read',
	description: '截取屏幕截图（附带坐标网格）。screen：0/不传=主屏，正数=显示器下标，-1=整个虚拟屏；region 可选裁剪区 {x,y,w,h}（坐标系与所选 screen 的网格数字一致）；disableGrid=true 去网格。',
	parameters: {
		type: 'object',
		properties: {
			screen: { type: 'integer', description: '屏幕选择：0/不传=主屏，正数=显示器下标（1=第2块屏），-1=整个虚拟屏' },
			region: { type: 'object', description: '裁剪区域 {x,y,w,h}，坐标系与所选 screen 的网格数字一致', properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } } },
			disableGrid: { type: 'boolean', description: '设为 true 以去除坐标网格' },
		},
	},
	async execute(args, ctx: ToolContext) {
		try { return await captureScreenshot(args as ShotArgs, ctx); }
		catch (e: any) { return { success: false, content: `cu_screenshot 失败：${e.message}`, error: e.message }; }
	},
});

registerTool({
	name: 'wait',
	access: 'read',
	description: '等待指定秒数（用于操作之间手动留时间；cu_script 内部请用 sleep 毫秒指令）。',
	parameters: {
		type: 'object',
		properties: {
			seconds: { type: 'integer', description: '等待秒数，范围 1–600', minimum: 1, maximum: 600 },
		},
	},
	async execute(args) {
		try {
			const seconds = Math.max(1, Math.min(600, Number(args.seconds ?? 0)));
			await new Promise((r) => setTimeout(r, seconds * 1000));
			return { success: true, content: `已等待 ${seconds} 秒`, structured: { waitedSeconds: seconds } };
		} catch (e: any) {
			return { success: false, content: `wait 失败：${e.message}`, error: e.message };
		}
	},
});

// #endregion
