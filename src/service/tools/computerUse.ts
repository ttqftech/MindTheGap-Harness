/** 内置工具 —— Computer Use（阶段 1：纯 bun:ffi 键鼠 + ffmpeg 截图，不新增 native 二进制）

 * 设计前提（2026-11-19 实测，见 docs/ComputerUse-排查报告.md + 设计文档 §7.4）：
 * - Cottontail JSC 里 bun:ffi 可用：`SetCursorPos`/`SendInput`（写入型）✅；窗口句柄查询
 *   `WindowFromPoint`/`GetAncestor`/`GetWindowTextW` 也正常（HWND 是低地址，不截断）。
 * - bun:ffi 的 `ptr` 高地址句柄（HDC/HBITMAP）在 Cottontail 精度会损 → 截图不能走 bun:ffi BitBlt，
 *   复用项目**已有**的 ffmpeg gdigrab。真 bun 1.4.2 返回 BigInt 无此问题，但 Cottontail 底层是 JSC，
 *   与真 bun 无关，见 §7.4。
 * - ⭐ **前台锁可绕过**：从后台进程裸调 `SetForegroundWindow` 会被 Windows 拒绝（ret=0）；
 *   但「模拟一次 ALT 按下抬起（`keybd_event VK_MENU`）+ `SetForegroundWindow`」可骗过 Windows 的
 *   「收到用户输入」判定，成功把目标窗口切前台。真 bun 与 Cottontail 行为一致（§7.4 实测）。
 *   据此 `cu_mouse`/`cu_keyboard` 支持 `activateTitle`：点击/输入前按标题激活目标窗口。
 * - 句柄级操作（按控件/按钮点击、UIA）仍需 native helper，本阶段不覆盖。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerTool } from './registry';
import { prepareMedia, attachmentsDir } from '../attachments';
import { settings } from '../storage';
import type { ToolContext } from './core';
import type { LlmAttachmentRef } from '@shared/agent';

// bun:ffi Win32 句柄（惰性加载，失败不拖垮 Service）
let _user32: any = null;
async function getUser32() {
	if (_user32) return _user32;
	// @ts-ignore bun:ffi 在 Cottontail 可用；不写全局 declare module，避免覆盖 @types/bun
	const ffi: any = await import('bun:ffi');
	_user32 = ffi.dlopen('user32.dll', {
		SetCursorPos: { args: ['i32', 'i32'], returns: 'i32' },
		GetCursorPos: { args: ['ptr'], returns: 'i32' },
		SendInput: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
		GetForegroundWindow: { args: [], returns: 'ptr' },
		// 前台锁绕过（§7.4 实测两运行时一致）
		SetForegroundWindow: { args: ['ptr'], returns: 'i32' },
		GetDesktopWindow: { args: [], returns: 'ptr' },
		GetWindow: { args: ['ptr', 'u32'], returns: 'ptr' },
		GetWindowTextW: { args: ['ptr', 'ptr', 'i32'], returns: 'i32' },
		GetWindowRect: { args: ['ptr', 'ptr'], returns: 'i32' },
		IsWindowVisible: { args: ['ptr'], returns: 'i32' },
		keybd_event: { args: ['u8', 'u8', 'u32', 'u32'], returns: 'i32' },
		GetSystemMetrics: { args: ['i32'], returns: 'i32' },
	});
	return _user32;
}

const GW_CHILD = 5;
const GW_HWNDNEXT = 2;
const VK_MENU = 0x12;

const ptrNum = (v: any): number => (typeof v === 'bigint' ? Number(v) : Number(v));
function windowTitle(u32: any, hwnd: number): string {
	const buf = Buffer.alloc(512);
	const len = u32.symbols.GetWindowTextW(hwnd, buf, 256);
	return len > 0 ? buf.toString('utf16le', 0, len * 2) : '';
}
/** 遍历桌面顶层窗口，按标题子串找窗口（大小写不敏感），返回 {hwnd,title,rect} */
function findWindowByTitle(u32: any, keyword: string): { hwnd: number; title: string; rect: { x: number; y: number; w: number; h: number } } | null {
	const kw = keyword.toLowerCase();
	const desktop = ptrNum(u32.symbols.GetDesktopWindow());
	let child = ptrNum(u32.symbols.GetWindow(desktop, GW_CHILD));
	let scanned = 0;
	while (child && scanned < 300) {
		if (u32.symbols.IsWindowVisible(child)) {
			const title = windowTitle(u32, child);
			if (title && title.toLowerCase().includes(kw)) {
				const rb = Buffer.alloc(16);
				u32.symbols.GetWindowRect(child, rb);
				const l = rb.readInt32LE(0), t = rb.readInt32LE(4), r = rb.readInt32LE(8), b = rb.readInt32LE(12);
				return { hwnd: child, title, rect: { x: l, y: t, w: r - l, h: b - t } };
			}
		}
		child = ptrNum(u32.symbols.GetWindow(child, GW_HWNDNEXT));
		scanned++;
	}
	return null;
}
/** 用「ALT tap + SetForegroundWindow」把目标窗口切到前台（§7.4 验证可绕过前台锁） */
function activateWindow(u32: any, hwnd: number): { ok: boolean; wasActive: boolean; fgAfter: number } {
	const fgAfterCheck = () => ptrNum(u32.symbols.GetForegroundWindow());
	const fgBefore = fgAfterCheck();
	if (fgBefore === hwnd) return { ok: true, wasActive: true, fgAfter: fgBefore };
	u32.symbols.keybd_event(VK_MENU, 0, 0, 0);       // ALT down
	const ret = u32.symbols.SetForegroundWindow(hwnd);
	u32.symbols.keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0); // ALT up
	const fgAfter = fgAfterCheck();
	return { ok: ret === 1 && fgAfter === hwnd, wasActive: false, fgAfter };
}
/** 列出所有可见顶层窗口（供模型决定激活谁） */
function listVisibleWindows(u32: any, limit = 40): { title: string; hwnd: number; rect: { x: number; y: number; w: number; h: number } }[] {
	const out: { title: string; hwnd: number; rect: { x: number; y: number; w: number; h: number } }[] = [];
	const desktop = ptrNum(u32.symbols.GetDesktopWindow());
	let child = ptrNum(u32.symbols.GetWindow(desktop, GW_CHILD));
	let scanned = 0;
	while (child && scanned < 300 && out.length < limit) {
		if (u32.symbols.IsWindowVisible(child)) {
			const title = windowTitle(u32, child);
			if (title) {
				const rb = Buffer.alloc(16);
				u32.symbols.GetWindowRect(child, rb);
				const l = rb.readInt32LE(0), t = rb.readInt32LE(4), r = rb.readInt32LE(8), b = rb.readInt32LE(12);
				out.push({ title, hwnd: child, rect: { x: l, y: t, w: r - l, h: b - t } });
			}
		}
		child = ptrNum(u32.symbols.GetWindow(child, GW_HWNDNEXT));
		scanned++;
	}
	return out;
}

// x64 INPUT = 40B：type@0(4) + pad@4(4) + union@8(32)
// MOUSEINPUT：dx@8 dy@12 mouseData@16 flags@20 time@24 pad@28 extraInfo@32
// KEYBDINPUT：vk@8(2) scan@10(2) flags@12(4) time@16(4) pad@20 extraInfo@32
const INPUT_SIZE = 40;
const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;

function mouseInput(dx: number, dy: number, flags: number, data = 0): Buffer {
	const buf = Buffer.alloc(INPUT_SIZE);
	buf.writeUInt32LE(INPUT_MOUSE, 0);
	buf.writeInt32LE(dx, 8);
	buf.writeInt32LE(dy, 12);
	buf.writeUInt32LE(data, 16);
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
	const u32 = await getUser32();
	const buf = Buffer.concat(inputs);
	return u32.symbols.SendInput(inputs.length, buf, INPUT_SIZE);
}

// 虚拟键表（常用）
const VK = {
	enter: 0x0d, tab: 0x09, escape: 0x1b, backspace: 0x08, space: 0x20,
	left: 0x25, up: 0x26, right: 0x27, down: 0x28,
	delete: 0x2e, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x33,
	f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
} as const;

// modifier → 虚拟键
const MOD_VK: Record<string, number> = { ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10, win: 0x5b, super: 0x5b };

// #endregion

// #region 鼠标键盘

registerTool({
	name: 'cu_mouse',
	access: 'exec',
	description:
		'模拟鼠标：移动光标到指定屏幕坐标并点击。参数 {x,y(必填，屏幕像素坐标), button?(left/right/middle，默认 left), clicks?(点击次数，默认 1), dx?,dy?(相对移动量，与 x/y 二选一), activateTitle?(点击前先把标题含此文字的窗口切到前台，绕开前台锁)}。' +
		'⭐ 跨窗口点击：SendInput 事件只进前台窗口；要点非前台窗口时，先给 activateTitle（窗口标题片段，可用 cu_window_list 查）把它切前台，再点。' +
		'不传 activateTitle 时点击落在当前前台窗口。需要按控件/按钮点击请用 UIA（本版本未提供）。' +
		'返回 {ok, method, cursor:{x,y}, fg, activation}。',
	parameters: {
		type: 'object',
		properties: {
			x: { type: 'number', description: '目标 X 屏幕坐标（与 dx 二选一）' },
			y: { type: 'number', description: '目标 Y 屏幕坐标（与 dy 二选一）' },
			dx: { type: 'number', description: '相对当前光标的 X 偏移（与 x/y 二选一）' },
			dy: { type: 'number', description: '相对当前光标的 Y 偏移（与 x/y 二选一）' },
			button: { type: 'string', description: 'left / right / middle，默认 left' },
			clicks: { type: 'integer', description: '点击次数，默认 1', minimum: 1 },
			activateTitle: { type: 'string', description: '点击前先把标题含此文字的顶层窗口切到前台（绕前台锁）。留空则点击当前前台窗口。' },
		},
	},
	async execute(args, ctx: ToolContext) {
		try {
			const u32 = await getUser32();
			const cur = Buffer.alloc(16);
			u32.symbols.GetCursorPos(cur);
			let cx = cur.readInt32LE(0);
			let cy = cur.readInt32LE(4);
			if (args.x != null && args.y != null) { cx = Number(args.x); cy = Number(args.y); }
			else if (args.dx != null || args.dy != null) { cx += Number(args.dx ?? 0); cy += Number(args.dy ?? 0); }
			else return { success: false, content: '必须给 x/y 或 dx/dy', error: 'missing coords' };

			// ⭐ 跨窗口点击：先把目标窗口切前台（绕过 Windows 前台锁），事件才会落到它
			let activation: any = null;
			if (args.activateTitle) {
				const win = findWindowByTitle(u32, String(args.activateTitle));
				if (!win) return { success: false, content: `找不到标题含「${args.activateTitle}」的可见窗口`, error: 'window not found' };
				activation = activateWindow(u32, win.hwnd);
				if (!activation.ok) return { success: false, content: `激活窗口「${win.title}」失败（fg=${activation.fgAfter}）`, error: 'activate failed' };
				activation.title = win.title;
				activation.hwnd = win.hwnd;
			}

			const ret = u32.symbols.SetCursorPos(cx, cy);
			if (ret !== 1) return { success: false, content: `SetCursorPos 失败 ret=${ret}`, error: 'SetCursorPos failed' };

			const button = String(args.button ?? 'left').toLowerCase();
			const clicks = Math.max(1, Number(args.clicks ?? 1));
			const downFlag = button === 'right' ? MOUSEEVENTF_RIGHTDOWN : button === 'middle' ? 0 : MOUSEEVENTF_LEFTDOWN;
			const upFlag = button === 'right' ? MOUSEEVENTF_RIGHTUP : button === 'middle' ? 0 : MOUSEEVENTF_LEFTUP;
			const inputs: Buffer[] = [];
			for (let i = 0; i < clicks; i++) {
				inputs.push(mouseInput(cx, cy, downFlag));
				inputs.push(mouseInput(cx, cy, upFlag));
			}
			const sent = await sendInput(inputs);
			const activatedNote = activation ? `；已激活窗口「${activation.title}」${activation.wasActive ? '（本就前台）' : '（ALT+SFW 切前台）'}` : '';
			return {
				success: true,
				content: `已移动光标到 (${cx},${cy}) 并 ${button} 键点击 ${clicks} 次（SendInput 注入 ${sent}/${inputs.length} 个事件）${activatedNote}`,
				structured: { method: 'bun:ffi SendInput + SetCursorPos', cursor: { x: cx, y: cy }, button, clicks, sent, fg: ptrNum(u32.symbols.GetForegroundWindow()), activation },
			};
		} catch (e: any) {
			return { success: false, content: `cu_mouse 失败：${e.message}`, error: e.message };
		}
	},
});

registerTool({
	name: 'cu_keyboard',
	access: 'exec',
	description:
		'模拟键盘输入。两种模式：\n' +
		'- `text`：直接输入一段文本（含中文/Unicode），每个字符走 SendInput 的 KEYEVENTF_UNICODE。\n' +
		'- `key` + `modifiers`：按虚拟键，如 key="enter"、key="c" modifiers=["ctrl"]（实现 Ctrl+C）。支持的 key：enter/tab/escape/backspace/space/箭头四向/delete/home/end/pgup/pgdown/f1-f12，或单个字符。\n' +
		'⭐ 跨窗口输入：SendInput 事件只进前台窗口；要点非前台窗口时给 `activateTitle`（窗口标题片段，可用 cu_window_list 查）先把它切前台。',
	parameters: {
		type: 'object',
		properties: {
			text: { type: 'string', description: '要输入的文本（与 key 二选一）' },
			key: { type: 'string', description: '按键名（与 text 二选一）' },
			modifiers: { type: 'array', items: { type: 'string' }, description: '修饰键：ctrl/alt/shift/win' },
			activateTitle: { type: 'string', description: '输入前先把标题含此文字的顶层窗口切到前台（绕前台锁）。留空则输入到当前前台窗口。' },
		},
	},
	async execute(args, ctx: ToolContext) {
		try {
			// ⭐ 先把目标窗口切前台，输入才会落到它
			let activation: any = null;
			if (args.activateTitle) {
				const u32 = await getUser32();
				const win = findWindowByTitle(u32, String(args.activateTitle));
				if (!win) return { success: false, content: `找不到标题含「${args.activateTitle}」的可见窗口`, error: 'window not found' };
				activation = activateWindow(u32, win.hwnd);
				if (!activation.ok) return { success: false, content: `激活窗口「${win.title}」失败（fg=${activation.fgAfter}）`, error: 'activate failed' };
				activation.title = win.title;
				activation.hwnd = win.hwnd;
			}
			const inputs: Buffer[] = [];
			let mods: string[] = [];
			if (args.text != null) {
				for (const ch of String(args.text)) {
					const code = ch.codePointAt(0)!;
					inputs.push(keyInput(0, code, KEYEVENTF_UNICODE)); // down
					inputs.push(keyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)); // up
				}
			} else if (args.key != null) {
				const k = String(args.key).toLowerCase();
				mods = ((args.modifiers as string[] | undefined) ?? []).map((m) => String(m).toLowerCase());
				const vk = typeof VK[k as keyof typeof VK] === 'number' ? VK[k as keyof typeof VK] : (k.length === 1 ? k.charCodeAt(0) : 0);
				if (!vk) return { success: false, content: `不认识的 key：${args.key}`, error: 'unknown key' };
				const modVks = mods.map((m) => MOD_VK[m]).filter(Boolean) as number[];
				for (const mv of modVks) inputs.push(keyInput(mv, 0, 0)); // mod down
				inputs.push(keyInput(vk, 0, 0)); // key down
				inputs.push(keyInput(vk, 0, KEYEVENTF_KEYUP)); // key up
				for (const mv of [...modVks].reverse()) inputs.push(keyInput(mv, 0, KEYEVENTF_KEYUP)); // mod up
			} else {
				return { success: false, content: '必须给 text 或 key', error: 'missing arg' };
			}
			const sent = await sendInput(inputs);
			const label = args.text != null ? `文本 "${String(args.text).slice(0, 40)}${String(args.text).length > 40 ? '…' : ''}"` : `按键 ${args.key}${mods.length ? '+' + mods.join('+') : ''}`;
			const activatedNote = activation ? `；已激活窗口「${activation.title}」${activation.wasActive ? '（本就前台）' : '（ALT+SFW 切前台）'}` : '';
			return {
				success: true,
				content: `已键盘输入：${label}（SendInput 注入 ${sent}/${inputs.length} 个事件）${activatedNote}`,
				structured: { method: 'bun:ffi SendInput', label, sent, total: inputs.length, activation },
			};
		} catch (e: any) {
			return { success: false, content: `cu_keyboard 失败：${e.message}`, error: e.message };
		}
	},
});

// #region 屏幕截图（ffmpeg gdigrab，复用已有 native，不新增）

function ffmpegPath(): string {
	const cands = [
		'I:\\Program Files\\ffmpeg\\ffmpeg.exe',
		'I:\\Program Files (x86)\\ffmpeg\\ffmpeg.exe',
		'ffmpeg',
	];
	for (const c of cands) {
		if (c === 'ffmpeg' || existsSync(c)) return c;
	}
	return 'ffmpeg';
}
/** 给 ffmpeg 滤镜串转义 Windows 路径：盘符冒号要 `\:`，单引号要包住整个路径 */
function ffmpegFontPath(p: string): string {
	return p.replace(/:/g, '\\:');
}

interface GridInfo { step: number; screenW: number; screenH: number; ratio: number; offset: number }

/**
 * 构建网格化滤镜：scale → drawgrid（线）→ drawtext（顶部 X 坐标 / 左侧 Y 坐标）。
 * ⭐ 关键：网格线画在「屏幕坐标 × ratio」处，但标注的**文字内容**是屏幕原始坐标值，
 *   模型读到的数字可直接传给 cu_mouse，无需自己算缩放比。
 */
function buildGridFilter(grid: GridInfo, region?: { x: number; y: number; w: number; h: number }): string {
	const { step, screenW, screenH, ratio, offset } = grid;
	// gdigrab 按宽缩放：scale 是最长边（宽）；ratio = 目标宽 / 源宽
	const gridPx = Math.max(20, Math.round(step * ratio));
	const parts: string[] = [`drawgrid=w=${gridPx}:h=${gridPx}:t=1:c=#00FFFF@0.45`];
	const font = ffmpegFontPath('I:/Windows/Fonts/arial.ttf');
	// 顶部 X 刻度（屏幕原始坐标），region 裁剪时左上角对应 region.x
	const x0 = region?.x ?? 0;
	const y0 = region?.y ?? 0;
	for (let sx = Math.ceil(x0 / step) * step; sx < x0 + screenW; sx += step) {
		const at = Math.round((sx - x0) * ratio);
		const label = sx + offset;
		parts.push(`drawtext=fontfile='${font}':text='${label}':x=${at + 2}:y=2:fontcolor=#FFFF00:fontsize=22:box=1:boxcolor=#000000@0.6`);
	}
	// 左侧 Y 刻度
	for (let sy = Math.ceil(y0 / step) * step; sy < y0 + screenH; sy += step) {
		const at = Math.round((sy - y0) * ratio);
		const label = sy + offset;
		parts.push(`drawtext=fontfile='${font}':text='${label}':x=2:y=${at + 2}:fontcolor=#FFFF00:fontsize=22:box=1:boxcolor=#000000@0.6`);
	}
	return parts.join(',');
}

async function grabPng(region?: { x: number; y: number; w: number; h: number }, scale?: number, grid?: GridInfo): Promise<Buffer> {
	const ff = ffmpegPath();
	const out = join(tmpdir(), `mtg_cu_shot_${randomUUID()}.png`);
	const args = ['-y', '-f', 'gdigrab', '-i', 'desktop', '-frames:v', '1', '-an'];
	if (region) {
		args.push('-offset_x', String(region.x), '-offset_y', String(region.y), '-video_size', `${region.w}x${region.h}`);
	}
	const vf: string[] = [];
	if (scale) vf.push(`scale=${scale}:-1`);
	if (grid) vf.push(buildGridFilter(grid, region));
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

registerTool({
	name: 'cu_screenshot',
	access: 'read',
	description:
		'截取整屏（或指定区域）屏幕截图，作为图片附件返回给模型（模型能直接看见）。' +
		'参数 {scale?(截图最长边像素，默认 1536), region?{x,y,w,h}(裁剪区域，屏幕像素坐标), grid?(是否叠加坐标网格，默认 false), gridStep?(网格间距，屏幕像素，默认 200)}。' +
		'⭐ grid=true 时图上画青色网格，并在顶部/左侧标注**屏幕原始坐标**数字（黄色）——直接读数字就是 cu_mouse 该用的坐标，不用自己算缩放比。精确定位点击位置时用 grid=true。' +
		'实现：ffmpeg gdigrab（复用已有 ffmpeg，不新增 native）。返回附件 + {width,height,grid}。',
	parameters: {
		type: 'object',
		properties: {
			scale: { type: 'integer', description: '截图最长边像素，默认 1536', minimum: 64, maximum: 4096 },
			region: { type: 'object', description: '裁剪区域 {x,y,w,h}，屏幕像素坐标', properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } } },
			grid: { type: 'boolean', description: '是否叠加屏幕坐标网格（默认 false）。精确定位时用 true，图上黄色数字即屏幕坐标。' },
			gridStep: { type: 'integer', description: '网格间距（屏幕像素，默认 200）', minimum: 50, maximum: 800 },
			gridOffset: { type: 'integer', description: '内部测试用：标注数字整体偏移（默认 0）。正常操作不要传。' },
		},
	},
	async execute(args, ctx: ToolContext) {
		try {
			const scale = Number(args.scale ?? 1536);
			const region = args.region as { x: number; y: number; w: number; h: number } | undefined;
			let grid: GridInfo | undefined;
			if (args.grid) {
				const u32 = await getUser32();
				const screenW = u32.symbols.GetSystemMetrics(0);
				const screenH = u32.symbols.GetSystemMetrics(1);
				const srcW = region?.w ?? screenW;
				const ratio = scale / srcW; // scale 是最长边(宽)，目标宽/源宽
				grid = { step: Number(args.gridStep ?? 200), screenW: region?.w ?? screenW, screenH: region?.h ?? screenH, ratio, offset: Number(args.gridOffset ?? 0) };
			}
			const png = await grabPng(region, scale, grid);
			const hash = createHash('sha256').update(png).digest('hex').slice(0, 16);
			const conversationId = ctx.ctx.conversationId;
			const dir = attachmentsDir(conversationId);
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `raw-${hash}.png`), png);
			const prepared = await prepareMedia(conversationId, { kind: 'image', hash, name: `screenshot-${hash}.png`, mime: 'image/png', quality: settings.media.imageQuality });
			if (!prepared.ok || !prepared.attachment) {
				return { success: false, content: `截图处理失败：${prepared.error ?? '未知错误'}`, error: prepared.error ?? 'prepare failed' };
			}
			const ref = prepared.attachment as LlmAttachmentRef;
			// ⭐ 坐标系消歧：图上的数字是「UI 逻辑坐标」（GetSystemMetrics / SetCursorPos / GetWindowRect 同一空间，
			//    DPI-unaware 进程里与物理像素差一个 DPI 缩放比）。明确标注，避免模型拿物理分辨率去换算而点错。
			const gridCoord = grid
				? `（含坐标网格，间距 ${grid.step}px。图上黄色数字 = **UI 逻辑坐标**，可直接传给 cu_mouse / 对照 cu_window_list 的 rect；它不是显示器物理像素，别用物理分辨率去换算）`
				: '';
			return {
				success: true,
				content: `已截取屏幕截图：${ref.name}${gridCoord}`,
				attachments: [ref],
				structured: { kind: ref.kind, name: ref.name, mime: ref.mime, file: ref.file, scale, region: region ?? null, bytes: png.length, grid: grid ? { step: grid.step, coordSpace: 'ui-logical', screenW: grid.screenW, screenH: grid.screenH, offset: grid.offset, note: '与 cu_mouse 的 x/y、cu_window_list 的 rect 同一坐标系；非物理像素' } : null },
			};
		} catch (e: any) {
			return { success: false, content: `cu_screenshot 失败：${e.message}`, error: e.message };
		}
	},
});

// #region 列出窗口

registerTool({
	name: 'cu_window_list',
	access: 'read',
	description:
		'列出当前所有可见顶层窗口的标题、句柄和屏幕位置 {x,y,w,h}，用于确定 cu_mouse/cu_keyboard 的 activateTitle 该填什么，' +
		'以及点击坐标该取哪里。返回窗口数组（按 z-order，靠前的在上层）；标题为空的窗口已过滤。',
	parameters: { type: 'object', properties: {} },
	async execute() {
		try {
			const u32 = await getUser32();
			const wins = listVisibleWindows(u32);
			return {
				success: true,
				content: `当前可见窗口 ${wins.length} 个（rect 为 UI 逻辑坐标，与 cu_mouse 的 x/y 和网格图数字同一坐标系）：\n` + wins.map((w, i) => `${i + 1}. "${w.title}" hwnd=${w.hwnd} rect=(${w.rect.x},${w.rect.y},${w.rect.w}×${w.rect.h})`).join('\n'),
				structured: { coordSpace: 'ui-logical', windows: wins },
			};
		} catch (e: any) {
			return { success: false, content: `cu_window_list 失败：${e.message}`, error: e.message };
		}
	},
});

// #endregion
