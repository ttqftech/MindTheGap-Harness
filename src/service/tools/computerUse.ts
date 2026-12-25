/** 内置工具 —— Computer Use（阶段 1：纯 bun:ffi 键鼠 + ffmpeg 截图，不新增 native 二进制）

 * 设计前提（2026-11-19 实测，见 docs/ComputerUse-排查报告.md + 设计文档 §7.4）：
 * - Cottontail JSC 里 bun:ffi 可用：`SetCursorPos`/`SendInput`（写入型）✅；窗口句柄查询 `WindowFromPoint`/`GetAncestor`/`GetWindowTextW` 也正常（HWND 是低地址，不截断）。
 * - bun:ffi 的 `ptr` 高地址句柄（HDC/HBITMAP）在 Cottontail 精度会损❌ → 截图不能走 bun:ffi BitBlt，复用项目**已有**的 ffmpeg gdigrab。真 bun 1.4.2 返回 BigInt 无此问题，但 Cottontail 底层是 JSC，与真 bun 无关，见 §7.4。
 * - ⭐ **前台锁可绕过**：从后台进程裸调 `SetForegroundWindow` 会被 Windows 拒绝（ret=0）；
 *   但「模拟一次 ALT 按下抬起（`keybd_event VK_MENU`）+ `SetForegroundWindow`」可骗过 Windows 的「收到用户输入」判定，成功把目标窗口切前台。真 bun 与 Cottontail 行为一致（§7.4 实测）。据此 `cu_mouse`/`cu_keyboard` 支持 `activateTitle`：点击/输入前按标题激活目标窗口。
 * - 句柄级操作（按控件/按钮点击、UIA）仍需 native helper，本阶段不覆盖。
 * - ⭐ 按显示器截图/操作（§10）：`screen` 参数 0=主屏、正数=按下标、负数=整个虚拟屏。
 *   显示器信息由 `MonitorFromPoint` 采样 + `GetMonitorInfoW` 枚举（rect + 设备名 + dwFlags 主屏标志），每块屏用 `GetDpiForMonitor` 拿缩放比；
 *   主屏强制排 index 0，其余按几何位置定序（可复现）。
 *   单屏截图按该屏 DPI 比缩放（物理→逻辑），整屏截图交给媒体档位压缩；网格只暴露 `disableGrid`。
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
			SetForegroundWindow: { args: ['ptr'], returns: 'i32' },	// 前台锁绕过（§7.4 实测两运行时一致）
			GetDesktopWindow: { args: [], returns: 'ptr' },
			GetWindow: { args: ['ptr', 'u32'], returns: 'ptr' },
			GetWindowTextW: { args: ['ptr', 'ptr', 'i32'], returns: 'i32' },
			GetWindowRect: { args: ['ptr', 'ptr'], returns: 'i32' },
			IsWindowVisible: { args: ['ptr'], returns: 'i32' },
			keybd_event: { args: ['u8', 'u8', 'u32', 'u32'], returns: 'i32' },
			// 显示器枚举（§10）：MONITORINFOEXW 结构 104 字节，GetDpiForMonitor 在 shcore
			EnumDisplayMonitors: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
			GetMonitorInfoW: { args: ['ptr', 'ptr'], returns: 'i32' },
			MonitorFromPoint: { args: ['i32', 'i32', 'u32'], returns: 'ptr' },
			MonitorFromWindow: { args: ['ptr', 'u32'], returns: 'ptr' },
		});
		_shcore = ffi.dlopen('shcore.dll', {
			GetDpiForMonitor: { args: ['ptr', 'i32', 'ptr', 'ptr'], returns: 'i32' },
		});
		// ⭐ DPI-aware V2：必须在所有坐标 API（GetSystemMetrics / gdigrab / SetCursorPos）之前设，否则 Windows 对跨屏坐标做分段非线性映射，副屏点击错位。
		// ⚠️ cottontail 的 bun:ffi 缺陷：ptr 声明传 -4 报 "Unable to convert value to a pointer"，必须用 i64 声明。
		// ⚠️ 延迟设置可行：Service 是非 GUI 进程、不创建顶层窗口，dlopen 之后设仍返回 1（实测）。
		try {
			const ret = _user32.symbols.SetProcessDpiAwarenessContext(BigInt(-4)); // PER_MONITOR_AWARE_V2
			_dpiAware = ret === 1;
			if (_dpiAware) {
				// 供诊断：确认虚拟桌面口径与 gdigrab 一致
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

/** 遍历桌面顶层窗口，按标题子串找窗口（大小写不敏感），返回 {hwnd,title,rect} */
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
/** 列出所有可见顶层窗口（供模型决定激活谁） */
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
	index: number;            // 0=主屏，其余按枚举序
	device: string;           // \\.\DISPLAY1 之类
	rect: { x: number; y: number; w: number; h: number }; // 物理像素
	dpi: number;              // 该屏 DPI（96=100%）
	dpiRatio: number;         // dpi/96
	primary: boolean;
}

let _displaysCache: DisplayInfo[] | null = null;
/**
 * 枚举所有显示器，返回物理 rect + DPI。
 * ⚠️ 不用 EnumDisplayMonitors 回调（bun:ffi 的 callback API 在真 bun/cottontail 不一致，踩过坑），
 *    改用 MonitorFromPoint 在虚拟桌面上采样 + GetMonitorInfoW，两运行时都验证可行。
 * MONITORINFOEXW 结构 = 104 字节（不是 168）：cbSize@0 + rcMonitor@4(16) + rcWork@20(16) + dwFlags@36 + szDevice@40(64) = 4+16+16+4+64=104。
 */
function listDisplays(): DisplayInfo[] {
	if (_displaysCache) return _displaysCache;
	const virtualW = _user32.symbols.GetSystemMetrics(78);
	const virtualH = _user32.symbols.GetSystemMetrics(79);
	const SIZE = 104;
	const seen = new Set<number>();
	const out: DisplayInfo[] = [];
	// 采样步长 240（足够小，不会漏掉任何 >=480 的屏；大屏内部多次命中靠 hmon 去重）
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
			out.push({
				index: out.length, device,
				rect: { x: l, y: t, w: Math.max(1, r - l), h: Math.max(1, b - t) },
				dpi, dpiRatio: dpi / 96, primary: (dwFlags & 1) === 1,
			});
		}
	}
	// 主屏排到 index 0，其余按几何位置（先 x 后 y）定序 —— 不依赖采样巧合，保证可复现。
	//   采样顺序只由 MonitorFromPoint 的扫描路径决定（x 外层 / y 内层），换 DPI 口径、换运行时都可能变；不先稳定排序的话，displays[1] 有时是主屏有时是副屏。
	out.sort((a, b) =>
		(b.primary ? 1 : 0) - (a.primary ? 1 : 0) || a.rect.x - b.rect.x || a.rect.y - b.rect.y,
	);
	// 兜底：若 dwFlags 没标出任何 primary（极少见），把面积最大的当主屏，这样 screen:0 永远指向它，screen:1 指向副屏。
	if (!out.some((d) => d.primary) && out.length) {
		let bi = 0;
		for (let i = 1; i < out.length; i++) {
			const ba = out[bi].rect.w * out[bi].rect.h, ca = out[i].rect.w * out[i].rect.h;
			if (ca > ba) bi = i;
		}
		out[bi].primary = true;
		out.sort((a, b) =>
			(b.primary ? 1 : 0) - (a.primary ? 1 : 0) || a.rect.x - b.rect.x || a.rect.y - b.rect.y,
		);
	}
	out.forEach((d, i) => { d.index = i; });
	_displaysCache = out;
	return out;
}

/** 解析 screen 参数 → 选中的显示器；负数=整个虚拟屏（返回 null）。缺省/0=主屏 */
function resolveScreen(screen: unknown): DisplayInfo | null {
	const displays = listDisplays();
	const n = Number(screen ?? 0);
	if (n < 0) return null; // 整个虚拟屏
	const primary = displays.find((d) => d.primary) ?? displays[0];
	if (n === 0) return primary;
	return displays[n] ?? primary; // 正数=按下标：主屏是 displays[0]，故 1=第2块屏 displays[1]（别用 n-1，会错取主屏）
}

/** 虚拟屏整体 rect（物理像素） */
function virtualScreenRect() {
	return {
		x: _user32.symbols.GetSystemMetrics(76), y: _user32.symbols.GetSystemMetrics(77),
		w: _user32.symbols.GetSystemMetrics(78), h: _user32.symbols.GetSystemMetrics(79),
	};
}

// #endregion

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
const MOUSEEVENTF_WHEEL = 0x0800;        // 滚轮事件标志（mouseData = 滚动量，正=上、负=下）
const WHEEL_DELTA = 120;                // Windows 标准滚轮一格的 mouseData 单位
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
		'模拟鼠标：移动光标到指定坐标并点击，或滚轮滚动。',
	parameters: {
		type: 'object',
		properties: {
			x: { type: 'number', description: 'X 坐标（语义随 screen：单屏=相对该屏左上角，整屏=虚拟屏物理）' },
			y: { type: 'number', description: 'Y 坐标（语义随 screen：单屏=相对该屏左上角，整屏=虚拟屏物理）' },
			screen: { type: 'integer', description: '屏幕选择：0/不传=主屏，正数=显示器下标，-1=整个虚拟屏。与 cu_screenshot 一致' },
			dx: { type: 'number', description: '相对当前光标的 X 偏移（与 x/y 二选一）' },
			dy: { type: 'number', description: '相对当前光标的 Y 偏移（与 x/y 二选一）' },
			button: { type: 'string', description: 'left / right / middle，默认 left。与 wheel 二选一，或一起给（先点后滚）' },
			clicks: { type: 'integer', description: '点击次数，默认 1', minimum: 1 },
			wheel: { type: 'number', description: '滚轮：正数向上滚、负数向下滚，单位是「格」（1 格 = 120 个 wheel 单位）。与 button 二选一，或一起给。不给 x/y/dx/dy 时就在当前位置滚' },
			activateTitle: { type: 'string', description: '点击/滚轮前先把标题含此文字的顶层窗口切到前台；留空则作用于当前前台窗口。' },
		},
	},
	async execute(args, ctx: ToolContext) {
		try {
			await ensureInit();
			const display = resolveScreen(args.screen);
			// 坐标换算：单屏 x/y 是相对该屏左上角坐标 → 物理；整屏 x/y 已是物理坐标
			let physX = 0, physY = 0;
			// ⭐ 滚轮是独立动作：不给 x/y/dx/dy 时就在当前位置滚，不移动光标
			const hasWheel = args.wheel != null && Number(args.wheel) !== 0;
			let havePos = false;
			if (args.x != null && args.y != null) {
				if (display) {
					physX = display.rect.x + Math.round(Number(args.x) * display.dpiRatio);
					physY = display.rect.y + Math.round(Number(args.y) * display.dpiRatio);
				} else {
					physX = Number(args.x); physY = Number(args.y);
				}
				havePos = true;
			} else if (args.dx != null || args.dy != null) {
				const cur = Buffer.alloc(16);
				_user32.symbols.GetCursorPos(cur);
				physX = cur.readInt32LE(0) + Number(args.dx ?? 0);
				physY = cur.readInt32LE(4) + Number(args.dy ?? 0);
				havePos = true;
			}
			if (!havePos) {
				if (!hasWheel) return { success: false, content: '必须给 x/y、dx/dy 或 wheel', error: 'missing args' };
				const cur = Buffer.alloc(16);
				_user32.symbols.GetCursorPos(cur);
				physX = cur.readInt32LE(0);
				physY = cur.readInt32LE(4);
			}
			const cx = physX, cy = physY;

			// ⭐ 跨窗口点击/滚轮：先把目标窗口切前台（绕过 Windows 前台锁），事件才会落到它
			let activation: any = null;
			if (args.activateTitle) {
				const win = findWindowByTitle(String(args.activateTitle));
				if (!win) return { success: false, content: `找不到标题含「${args.activateTitle}」的可见窗口`, error: 'window not found' };
				activation = activateWindow(win.hwnd);
				if (!activation.ok) return { success: false, content: `激活窗口「${win.title}」失败（fg=${activation.fgAfter}）`, error: 'activate failed' };
				activation.title = win.title;
				activation.hwnd = win.hwnd;
			}

			const hasButton = args.button != null;
			if (!hasButton && !hasWheel) return { success: false, content: '必须给 button 或 wheel', error: 'missing action' };

			const ret = _user32.symbols.SetCursorPos(cx, cy);
			if (ret !== 1) return { success: false, content: `SetCursorPos 失败 ret=${ret}`, error: 'SetCursorPos failed' };

			// ⭐ 点击和滚轮可组合（先点后滚），分别拼装成 SendInput 的事件序列
			const inputs: Buffer[] = [];
			const actionParts: string[] = [];
			if (hasButton) {
				const button = String(args.button).toLowerCase();
				const clicks = Math.max(1, Number(args.clicks ?? 1));
				const downFlag = button === 'right' ? MOUSEEVENTF_RIGHTDOWN : button === 'middle' ? 0 : MOUSEEVENTF_LEFTDOWN;
				const upFlag = button === 'right' ? MOUSEEVENTF_RIGHTUP : button === 'middle' ? 0 : MOUSEEVENTF_LEFTUP;
				for (let i = 0; i < clicks; i++) {
					inputs.push(mouseInput(cx, cy, downFlag));
					inputs.push(mouseInput(cx, cy, upFlag));
				}
				actionParts.push(`${button} 键点击 ${clicks} 次`);
			}
			if (hasWheel) {
				const notches = Number(args.wheel);
				inputs.push(mouseInput(cx, cy, MOUSEEVENTF_WHEEL, notches * WHEEL_DELTA)); // mouseData = 滚动量，正=上、负=下
				actionParts.push(`滚轮 ${notches > 0 ? '↑' : '↓'} ${Math.abs(notches)} 格`);
			}
			const sent = await sendInput(inputs);
			const activatedNote = activation ? `；已激活窗口「${activation.title}」${activation.wasActive ? '（本就前台）' : '（ALT+SFW 切前台）'}` : '';
			const sendInputNote = sent === inputs.length ? '' : `（SendInput 注入 ${sent}/${inputs.length} 个事件）`;
			// ⭐ 返回文本用「显示坐标」（与用户传入的 x/y 同口径），不回填物理坐标 —— 用户给的是逻辑坐标，
			//   再报物理坐标会让模型误以为要按物理坐标换算，反而点错。
			const rx = display ? Math.round((cx - display.rect.x) / display.dpiRatio) : cx;
			const ry = display ? Math.round((cy - display.rect.y) / display.dpiRatio) : cy;
			const coordLabel = display ? '相对该屏左上角的逻辑坐标' : '虚拟屏物理坐标';
			return {
				success: true,
				content: `已移动光标到 (${rx},${ry}) ${coordLabel}，${actionParts.join(' + ')}${sendInputNote}${activatedNote}`,
				structured: { method: 'bun:ffi SendInput + SetCursorPos', cursor: { x: rx, y: ry }, coordSpace: display ? 'display-logical' : 'virtual-physical', screen: display ? display.index : -1, button: hasButton ? String(args.button) : null, clicks: hasButton ? Math.max(1, Number(args.clicks ?? 1)) : null, wheel: hasWheel ? Number(args.wheel) : null, sent, fg: ptrNum(_user32.symbols.GetForegroundWindow()), activation },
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
		'模拟键盘输入。',
		// '- `text`：直接输入一段文本（支持中文/Unicode）。\n' +
		// '- `key` + `modifiers`：按键名 + 修饰键，如 key="enter"、key="c" modifiers=["ctrl"]（实现 Ctrl+C）。' +
		// '  支持的 key：enter/tab/escape/backspace/space/left/right/up/down/delete/home/end/pgup/pgdown/f1-f12，或单个字符。\n' +
		// '要点非前台窗口时给 `activateTitle`（窗口标题片段，可用 cu_window_list 查）先把它切到前台再输入。',
	parameters: {
		type: 'object',
		properties: {
			text: { type: 'string', description: '要输入的文本，支持中文/Unicode（与 key 二选一）' },
			key: { type: 'string', description: '按键名（enter/tab/escape/backspace/space/left/right/up/down/delete/home/end/pgup/pgdown/f1-f12，或单个字符如 a/1/中）（与 text 二选一）。单个字符不受输入法影响；组合键用 modifiers' },
			modifiers: { type: 'array', items: { type: 'string' }, description: '修饰键：ctrl/alt/shift/win' },
			activateTitle: { type: 'string', description: '输入前先把标题含此文字的顶层窗口切到前台；留空则输入到当前前台窗口。' },
		},
	},
	async execute(args, ctx: ToolContext) {
		try {
			await ensureInit();
			// ⭐ 跨窗口输入：先把目标窗口切前台，输入才会落到它
			let activation: any = null;
			if (args.activateTitle) {
				const win = findWindowByTitle(String(args.activateTitle));
				if (!win) return { success: false, content: `找不到标题含「${args.activateTitle}」的可见窗口`, error: 'window not found' };
				activation = activateWindow(win.hwnd);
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
				// 修饰键校验：不认识的静默丢弃但还会出现在 label 里，会让显示和实际不一致
				const modVks: number[] = [];
				for (const m of mods) {
					const mv = MOD_VK[m];
					if (mv == null) return { success: false, content: `不认识的修饰键：${m}（可选：ctrl/alt/shift/win）`, error: 'unknown modifier' };
					modVks.push(mv);
				}
				// ⭐ 无修饰键的「单个可打印字符」走 KEYEVENTF_UNICODE（与 text 同一路径）：
				//   - 不受中文输入法截获（QQ拼音等会把单个 VK 按键吃进候选窗不上屏 —— 用户反馈「连按没反应」真因之一）
				//   - 不需要操心 VK 映射（旧代码 charCodeAt 把 'a'=97 当 VK，实际 97=VK_NUMPAD1、'v'=118=VK_F7，注入的是完全错误的键）
				if (modVks.length === 0 && [...String(args.key)].length === 1) {
					const code = String(args.key).codePointAt(0)!;
					inputs.push(keyInput(0, code, KEYEVENTF_UNICODE));              // down
					inputs.push(keyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)); // up
				} else {
					// 组合键 / 功能键名：用虚拟键码。VK_A..VK_Z = 0x41..0x5A（= 大写 ASCII），
					// 小写字母 charCodeAt 会落到小键盘/功能键区，必须转大写。
					let vk = typeof VK[k as keyof typeof VK] === 'number' ? VK[k as keyof typeof VK] : 0;
					if (!vk && k.length === 1) {
						const asc = k.charCodeAt(0);
						vk = asc >= 0x61 && asc <= 0x7a ? asc - 0x20 : asc; // a-z → A-Z
					}
					if (!vk) return { success: false, content: `不认识的 key：${args.key}`, error: 'unknown key' };
					for (const mv of modVks) inputs.push(keyInput(mv, 0, 0)); // mod down
					inputs.push(keyInput(vk, 0, 0)); // key down
					inputs.push(keyInput(vk, 0, KEYEVENTF_KEYUP)); // key up
					for (const mv of [...modVks].reverse()) inputs.push(keyInput(mv, 0, KEYEVENTF_KEYUP)); // mod up
				}
			} else {
				return { success: false, content: '必须给 text 或 key', error: 'missing arg' };
			}
			const sent = await sendInput(inputs);
			// 组合键按习惯写「修饰键+主键」（Ctrl+V），不要写成 V+ctrl —— 否则显示和实际按下的顺序让人以为反了
			const label = args.text != null ? `文本 "${String(args.text).slice(0, 40)}${String(args.text).length > 40 ? '…' : ''}"` : `按键 ${mods.length ? mods.join('+') + '+' + args.key : args.key}`;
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
		'ffmpeg',
		'/usr/bin/ffmpeg',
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

interface GridInfo {
	step: number;          // 标注间隔（显示坐标单位：单屏=逻辑像素，整屏=物理像素）
	regionW: number;       // 裁剪区域物理宽（gdigrab 源）
	regionH: number;       // 裁剪区域物理高
	ratio: number;         // 出图像素 / 源物理像素
	labelScale: number;    // 标注值 = (物理坐标 - 区域原点) / labelScale（单屏=dpiRatio，整屏=1）
	labelOffsetX: number;  // 区域原点物理 X
	labelOffsetY: number;  // 区域原点物理 Y
	labelOriginX: number;  // ⭐ 区域左上角在**显示坐标系**下的值（单屏=相对该屏左上角的逻辑像素，整屏=虚拟屏物理像素）
	labelOriginY: number;  //    即「0 刻度」应该标的数字；不传 region 时为 0，传了就是 region.x/y 的显示坐标值
}

/**
 * 构建网格化滤镜：drawgrid（线）→ drawtext（顶部 X / 左侧 Y 刻度）。
 * ⭐ 标注值用「显示坐标」：单屏=相对该屏左上角的逻辑像素，整屏=虚拟屏物理像素，与 cu_mouse 在该 screen 下接受的 x/y 语义一致，模型读数字即可原样传值。
 * ⚠️ 不在这里做 scale：缩放由调用方按「单屏 DPI 比 / 整屏媒体档位」决定后传入 ratio，保证网格画在最终出图尺寸上，不会被二次压缩糊掉。
 */
function buildGridFilter(grid: GridInfo): string {
	const { step, regionW, regionH, ratio, labelScale, labelOriginX, labelOriginY } = grid;
	const gridPx = Math.max(16, Math.round(step * labelScale * ratio));
	const font = ffmpegFontPath('I:/Windows/Fonts/arial.ttf');
	// ⭐ X 轴（竖线 + 顶部文字）一个色，Y 轴（横线 + 左侧文字）一个色 —— drawgrid 的单条 c 会同时给竖线和横线上色，
	//   所以拆成两条：h=99999 只画竖线、w=99999 只画横线。
	const parts: string[] = [
		`drawgrid=w=${gridPx}:h=99999:t=1:c=#00FFFF@0.5`, // X 轴：竖线（青）
		`drawgrid=w=99999:h=${gridPx}:t=1:c=#FFFF00@0.5`, // Y 轴：横线（黄）
	];
	// ⭐ 刻度数字 = 区域左上角的显示坐标值 + i*step，而不是从 0 开始。
	//   区域左上角的显示坐标 = (区域原点物理坐标 - 所选屏/虚拟桌面原点物理坐标) / labelScale：
	//   - 单屏 = 相对该屏左上角的逻辑像素（与 cu_mouse 在该 screen 下接受的 x/y 同源）；
	//   - 整屏 = 虚拟屏物理像素（cu_mouse 传 screen=-1 时的坐标系）。
	//   不传 region 时区域原点就是屏/桌面原点，labelOrigin = 0，行为与旧版一致；
	//   传了 region.x/y 后，数字从 region 的实际坐标起步（例：region.x=500 → 500/700/900…）。
	for (let label = 0; label <= regionW / labelScale; label += step) {
		const at = Math.round(label * labelScale * ratio); // 图上像素位置（相对区域左上角）
		parts.push(`drawtext=fontfile='${font}':text='${labelOriginX + label}':x=${at + 0}:y=2:fontcolor=#00FFFF:fontsize=22:box=1:boxcolor=#000000@0.5`);
	}
	// 左侧 Y 刻度
	for (let label = 0; label <= regionH / labelScale; label += step) {
		const at = Math.round(label * labelScale * ratio);
		parts.push(`drawtext=fontfile='${font}':text='${labelOriginY + label}':x=2:y=${at + 0}:fontcolor=#FFFF00:fontsize=22:box=1:boxcolor=#000000@0.5`);
	}
	return parts.join(',');
}

/** 抓图 + 可选缩放 + 可选网格。region 为物理像素裁剪区；targetW 为出图宽（不传=不缩放） */
async function grabPng(region: { x: number; y: number; w: number; h: number }, targetW: number | undefined, grid?: GridInfo): Promise<Buffer> {
	const ff = ffmpegPath();
	const out = join(tmpdir(), `mtg_cu_shot_${randomUUID()}.png`);
	const args = ['-y', '-f', 'gdigrab'];
	// offset/video_size 是 gdigrab 的**输入选项**，必须放在 -i 之前，否则被忽略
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

registerTool({
	name: 'cu_screenshot',
	access: 'read',
	description:
		'截取屏幕截图（附带坐标网格）。',
		// '{screen?(屏幕选择：不传或 0=主屏，正数=按显示器下标(1=第2块屏)，-1=整个虚拟屏), ' +
		// 'region?{x,y,w,h}(可选裁剪区域，坐标系与所选 screen 的网格一致), disableGrid?(默认 false，即默认叠加坐标网格)}。' +
		// '⭐ 默认叠加坐标网格：图上青色线 + 顶部/左侧黄色数字，数字就是该 screen 下可直接传给 cu_mouse 的 x/y 坐标，不用算缩放。' +
		// '单屏按该屏 DPI 比出图（如 5120 宽@200%→2560），整屏按媒体图片压缩档位。',
	parameters: {
		type: 'object',
		properties: {
			screen: { type: 'integer', description: '屏幕选择：0/不传=主屏，正数=显示器下标（1=第2块屏），-1=整个虚拟屏' },
			region: { type: 'object', description: '裁剪区域 {x,y,w,h}，坐标系与所选 screen 的网格数字一致', properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } } },
			disableGrid: { type: 'boolean', description: '设为 true 以去除坐标网格' },
		},
	},
	async execute(args, ctx: ToolContext) {
		try {
			await ensureInit();
			const display = resolveScreen(args.screen);
			const whole = display === null;
			// 抓取区域的物理 rect：单屏=该屏 rect，整屏=虚拟桌面 rect
			const screenRect = whole ? virtualScreenRect() : display!.rect;
			const labelScale = whole ? 1 : display!.dpiRatio; // 单屏标注=逻辑像素(物理/dpiRatio)，整屏=物理像素
			// region 以「显示坐标」给出 → 换算回物理裁剪区
			let region: { x: number; y: number; w: number; h: number };
			if (args.region) {
				const r = args.region as { x: number; y: number; w: number; h: number };
				region = { x: screenRect.x + Math.round(Number(r.x) * labelScale), y: screenRect.y + Math.round(Number(r.y) * labelScale), w: Math.round(Number(r.w) * labelScale), h: Math.round(Number(r.h) * labelScale) };
			} else {
				region = { ...screenRect };
			}
			// 单屏：按 DPI 比缩放到逻辑尺寸（不再套媒体压缩）；整屏：不预设尺寸，交给媒体档位
			const targetW = whole ? undefined : Math.round(region.w / labelScale);
			const wantGrid = args.disableGrid !== true;
			let grid: GridInfo | undefined;
			if (wantGrid) {
				const ratio = targetW && targetW > 0 ? targetW / region.w : 1;
				// ⭐ 区域左上角的「显示坐标」值 = 0 刻度应该标的数字：
				//   - 单屏 = 相对该屏左上角的逻辑像素 → (region.x - screenRect.x) / labelScale（= 用户传的 region.x/y）
				//   - 整屏 = 虚拟屏物理像素（绝对值）→ region.x / 1
				// 不传 region 时 region 就是 screenRect，单屏下 origin=0，与旧行为一致。
				const labelOriginX = whole ? region.x : Math.round((region.x - screenRect.x) / labelScale);
				const labelOriginY = whole ? region.y : Math.round((region.y - screenRect.y) / labelScale);
				grid = { step: 100, regionW: region.w, regionH: region.h, ratio, labelScale, labelOffsetX: region.x, labelOffsetY: region.y, labelOriginX, labelOriginY };
			}
			const png = await grabPng(region, targetW, grid);
			const hash = createHash('sha256').update(png).digest('hex').slice(0, 16);
			const conversationId = ctx.ctx.conversationId;
			const dir = attachmentsDir(conversationId);
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `raw-${hash}.png`), png);
			// 整屏按媒体档位压缩；单屏已按 DPI 缩小，传 original 避免二次压缩（网格已画好，不会再糊）
			const quality = whole ? settings.media.imageQuality : 'original';
			const prepared = await prepareMedia(conversationId, { kind: 'image', hash, name: `screenshot-${hash}.png`, mime: 'image/png', quality });
			if (!prepared.ok || !prepared.attachment) {
				return { success: false, content: `截图处理失败：${prepared.error ?? '未知错误'}`, error: prepared.error ?? 'prepare failed' };
			}
			const ref = prepared.attachment as LlmAttachmentRef;
			const coordNote = whole ? '虚拟屏物理坐标' : `相对该屏左上角的逻辑坐标`;
			const gridCoord = grid ? `（含坐标网格，间距 ${grid.step}：X 轴青色数字 / Y 轴黄色数字 = ${coordNote}）` : '';
			return {
				success: true,
				content: `已截取${whole ? '整个虚拟屏' : `屏幕 ${display!.index}（${display!.device}，${display!.dpi}DPI）`}截图：${ref.name}${gridCoord}`,
				attachments: [ref],
				structured: { kind: ref.kind, name: ref.name, mime: ref.mime, file: ref.file, bytes: png.length, screen: whole ? -1 : display!.index, device: whole ? null : display!.device, dpi: whole ? null : display!.dpi, region, targetW: targetW ?? null, quality, grid: grid ? { step: grid.step, coordSpace: whole ? 'virtual-physical' : 'display-logical', labelScale, screen: whole ? -1 : display!.index } : null },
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
		'列出当前所有可见顶层窗口的标题、句柄和屏幕位置 {x,y,w,h}（物理屏幕坐标，DPI-aware），用于确定 cu_mouse/cu_keyboard 的 activateTitle 该填什么，' +
		'以及点击坐标该取哪里。返回窗口数组（按 z-order，靠前的在上层）；标题为空的窗口已过滤。覆盖含副屏的整个虚拟桌面。',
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

// #region 等待

registerTool({
	name: 'wait',
	access: 'read',
	description: '等待指定秒数',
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
			return { success: false, content: `cu_wait 失败：${e.message}`, error: e.message };
		}
	},
});

// #endregion
