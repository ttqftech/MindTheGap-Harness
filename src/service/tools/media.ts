/**
 * 内置工具 —— 多媒体读取（read_media）
 *
 * 让 LLM **主动**把图片 / 视频 / 音频取回来发给自己看。现在会话只能由用户手动贴媒体，
 * 模型自己没有获取能力 —— 这个工具补齐这块。
 *
 * ⭐ 设计 = 方案 B：媒体**直接塞进 tool result**，随工具卡片一起给模型。
 *   wire 层（model.ts）在 tool 消息带附件时把 content 拼成 parts 数组
 *   （text 清单 + image_url / video_url / audio），与用户消息同形 —— 实测模型真的看得见。
 *
 * url 三种形态：
 * - file://…   本地文件直读
 * - http(s)://… 网络抓取（超时读 runtimeParams.tools.media.httpTimeoutMs）
 * - clipboard  读系统剪贴板（Windows PowerShell；macOS osascript / Linux xclip 预留）
 *
 * 抓到的字节走现有 prepareMedia 管道落进 conversations/<id>/attachments/：
 * 图片按设置档重编码 / 视频转码 / 音频原样，顺带 sidecar 判重 —— 与用户上传完全同一条链路。
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { registerTool } from './registry';
import { prepareMedia, attachmentsDir } from '../attachments';
import { settings } from '../storage';
import type { LlmAttachmentRef, MediaKind, MediaPrepareRequest } from '@shared/agent';

// #region mime 映射（attachments.ts 的 EXT_MIME / MIME_EXT 没导出，这里自带一份同型副本）

const EXT_MIME: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
	'.bmp': 'image/bmp',
	'.mp4': 'video/mp4',
	'.m4v': 'video/x-m4v',
	'.webm': 'video/webm',
	'.mov': 'video/quicktime',
	'.mkv': 'video/x-matroska',
	'.avi': 'video/x-msvideo',
	'.mpg': 'video/mpeg',
	'.mpeg': 'video/mpeg',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav',
	'.m4a': 'audio/mp4',
	'.aac': 'audio/aac',
	'.flac': 'audio/flac',
	'.ogg': 'audio/ogg',
	'.oga': 'audio/ogg',
	'.opus': 'audio/opus',
	'.weba': 'audio/webm',
	'.wma': 'audio/x-ms-wma',
	'.aiff': 'audio/aiff',
	'.aif': 'audio/aiff',
};

const MIME_EXT: Record<string, string> = {
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/webp': '.webp',
	'image/gif': '.gif',
	'image/bmp': '.bmp',
	'video/mp4': '.mp4',
	'video/x-m4v': '.m4v',
	'video/webm': '.webm',
	'video/quicktime': '.mov',
	'video/x-matroska': '.mkv',
	'video/x-msvideo': '.avi',
	'video/mpeg': '.mpg',
	'video/x-mpeg': '.mpg',
	'audio/mpeg': '.mp3',
	'audio/mp3': '.mp3',
	'audio/wav': '.wav',
	'audio/x-wav': '.wav',
	'audio/wave': '.wav',
	'audio/mp4': '.m4a',
	'audio/x-m4a': '.m4a',
	'audio/aac': '.aac',
	'audio/flac': '.flac',
	'audio/ogg': '.ogg',
	'audio/opus': '.opus',
	'audio/webm': '.weba',
	'audio/x-ms-wma': '.wma',
	'audio/aiff': '.aiff',
};

/** 由 mime + 文件名解析出 kind / 扩展名 / 规范 mime；不支持返回 null（与 attachments.ts 同型） */
function resolveSource(mime: string, name: string): { kind: MediaKind; ext: string; canonicalMime: string } | null {
	const lower = mime.split(';')[0].trim().toLowerCase();
	let ext = MIME_EXT[lower] ?? '';
	if (!ext) {
		const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
		if (m && EXT_MIME['.' + m[1]]) ext = '.' + m[1];
	}
	if (!ext || !EXT_MIME[ext]) return null;
	const canonicalMime = EXT_MIME[ext];
	const kind: MediaKind = canonicalMime.startsWith('video/') ? 'video' : canonicalMime.startsWith('audio/') ? 'audio' : 'image';
	return { kind, ext, canonicalMime };
}

/**
 * 魔数嗅探：扩展名与 content-type 都识别不了时（.dat / .ts / 无扩展名等），用文件头字节判类型。
 *
 * ⭐ 为什么需要它：VCD 的 .dat、DVD 的 .vob、流媒体 .ts 都是裸 MPEG 容器，扩展名不在白名单里，但文件头有固定的包起始码 —— 此时只能靠字节。返回 null 表示认不出（留给上层报「不支持」）。
 * 只看前 8192 字节：媒体容器的签名都在文件头，够用且不整文件扫描。
 */
function sniffMedia(bytes: Uint8Array): { kind: MediaKind; ext: string; canonicalMime: string } | null {
	const b = bytes.subarray(0, 8192);
	const at = (i: number) => b[i] ?? 0xff;

	// ——— MPEG 视频（VCD .dat / .mpg / .vob / .ts 的命脉）——
	// MPEG-PS 包头 00 00 01 BA、MPEG-TS 包头 00 00 01 BF：精确、几乎无误判
	if (at(0) === 0 && at(1) === 0 && at(2) === 1 && (at(3) === 0xba || at(3) === 0xbf)) {
		return { kind: 'video', ext: '.mpg', canonicalMime: 'video/mpeg' };
	}
	// MPEG 视频切片起始码 00 00 01 Bx（x 0x00..0xAF）：裸 mpeg elementary 流 / 部分容器
	for (let i = 0; i < b.length - 3; i++) {
		if (at(i) === 0 && at(i + 1) === 0 && at(i + 2) === 1 && at(i + 3) <= 0xaf) {
			return { kind: 'video', ext: '.mpg', canonicalMime: 'video/mpeg' };
		}
	}

	// ——— 图像（无扩展名时的兜底）——
	if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return { kind: 'image', ext: '.png', canonicalMime: 'image/png' };
	if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return { kind: 'image', ext: '.jpg', canonicalMime: 'image/jpeg' };
	if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return { kind: 'image', ext: '.gif', canonicalMime: 'image/gif' };
	if (at(0) === 0x42 && at(1) === 0x4d) return { kind: 'image', ext: '.bmp', canonicalMime: 'image/bmp' };
	if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) {
		return { kind: 'image', ext: '.webp', canonicalMime: 'image/webp' };
	}

	// ——— 视频容器 ———
	if (at(4) === 0x66 && at(5) === 0x74 && at(6) === 0x79 && at(7) === 0x70) return { kind: 'video', ext: '.mp4', canonicalMime: 'video/mp4' };
	if (at(0) === 0x1a && at(1) === 0x45 && at(2) === 0xdf && at(3) === 0xa3) return { kind: 'video', ext: '.webm', canonicalMime: 'video/webm' };

	// ——— 音频（无扩展名时的兜底）——
	if ((at(0) & 0xf0) === 0xf0 && at(1) >= 0xe0) return { kind: 'audio', ext: '.mp3', canonicalMime: 'audio/mpeg' }; // MP3 帧同步 FF Ex / FF Fx
	if (at(0) === 0x49 && at(1) === 0x44 && at(2) === 0x33) return { kind: 'audio', ext: '.mp3', canonicalMime: 'audio/mpeg' }; // ID3
	if (at(0) === 0x4f && at(1) === 0x67 && at(2) === 0x67 && at(3) === 0x53) return { kind: 'audio', ext: '.ogg', canonicalMime: 'audio/ogg' };
	if (at(0) === 0x66 && at(1) === 0x4c && at(2) === 0x61 && at(3) === 0x43) return { kind: 'audio', ext: '.flac', canonicalMime: 'audio/flac' };
	if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x41 && at(10) === 0x56 && at(11) === 0x45) {
		return { kind: 'audio', ext: '.wav', canonicalMime: 'audio/wav' };
	}

	return null;
}

// #endregion

// #region 运行时配置（由 runtimeParams.ts 推送）

interface MediaToolLimits {
	httpTimeoutMs: number;
}

let mediaToolLimits: MediaToolLimits = { httpTimeoutMs: 20000 };

/** 由 runtimeParams.ts 调用 */
export function setMediaToolLimits(next: Partial<MediaToolLimits>): void {
	mediaToolLimits = { ...mediaToolLimits, ...next };
}

// #endregion

// #region 抓取

interface ResolvedMedia {
	mime: string;
	name: string;
	bytes: Uint8Array;
}

/** file:// → 本地直读 */
function fetchFile(raw: string): ResolvedMedia {
	// ⭐ 用 fileURLToPath 而不是手剥 pathname：Windows 盘符（file:///I:/… → I:\…）、UNC 路径、以及 %xx 编码都由它正确处理，手写逻辑在盘符上会漏掉 leading slash。
	const path = fileURLToPath(raw);
	if (!existsSync(path)) throw new Error(`本地文件不存在：${path}`);
	const bytes = readFileSync(path);
	const name = path.split(/[\\/]/).pop() ?? 'media';
	// 类型判定交给外层 resolveSource / sniffMedia（本地文件没有 content-type，只能靠扩展名或魔数）
	return { mime: '', name, bytes };
}

/** http(s):// → 带超时抓取 */
async function fetchHttp(raw: string): Promise<ResolvedMedia> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), mediaToolLimits.httpTimeoutMs);
	let res: Response;
	try {
		res = await fetch(raw, { signal: controller.signal });
	} catch (e) {
		throw new Error(`网络抓取失败：${(e as Error).message}`);
	} finally {
		clearTimeout(timer);
	}
	if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
	const buf = await res.arrayBuffer();
	const bytes = new Uint8Array(buf);
	// 优先用响应 Content-Type，回落到 URL 路径里的文件名
	const ct = res.headers.get('content-type') ?? '';
	const urlPath = new URL(raw).pathname;
	const name = (urlPath.split('/').pop() || '').split('?')[0] || 'media';
	// 类型判定交给外层：content-type 优先，回落扩展名，再回落魔数嗅探
	return { mime: ct, name, bytes };
}

/** clipboard → 读系统剪贴板存成文件（各平台各自实现） */
function fetchClipboard(): ResolvedMedia {
	const out = join(tmpdir(), `mtg-clip-${randomUUID()}.png`);
	try {
		if (process.platform === 'win32') {
			// Windows：Get-Clipboard -Format Image 拿到 Bitmap，存成 PNG。
			// ⚠️ Add-Type 在真实 PowerShell（非本沙箱）下正常加载 System.Windows.Forms /
			//   System.Drawing；这里只验证过 cmdlet 存在且可调用，完整往返需在真机上确认。
			const ps = `
Add-Type -AssemblyName System.Windows.Forms
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($img -eq $null) { Write-Error 'CLIP_NO_IMAGE'; exit 1 }
$img.Save('${out.replace(/'/g, "''")}')
`;
			const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { encoding: 'utf-8' });
			if (r.status !== 0) throw new Error(`剪贴板没有图片（${r.stderr?.trim() || 'unknown'}）`);
		} else if (process.platform === 'darwin') {
			// macOS：AppleScript 直接取 PNG 字节写盘，无需额外依赖
			const ps = `osascript -e 'set theData to (the clipboard as «class PNGf»)' -e 'set fp to open for access POSIX file "${out}" with write permission' -e 'write theData to fp' -e 'close fp'`;
			const r = spawnSync('/bin/sh', ['-c', ps], { encoding: 'utf-8' });
			if (r.status !== 0) throw new Error(`剪贴板没有图片（${r.stderr?.trim() || 'unknown'}）`);
		} else {
			// Linux：优先 wl-paste，回落 xclip（都要 image/png）
			const cmds = [
				`wl-paste -t image/png > "${out}"`,
				`xclip -selection clipboard -t image/png -o > "${out}"`,
			];
			let ok = false;
			for (const c of cmds) {
				const r = spawnSync('/bin/sh', ['-c', c], { encoding: 'utf-8' });
				if (r.status === 0 && existsSync(out)) { ok = true; break; }
			}
			if (!ok) throw new Error('剪贴板没有图片（wl-paste / xclip 均失败）');
		}
		if (!existsSync(out)) throw new Error('剪贴板图片落盘失败');
		const bytes = readFileSync(out);
		return { mime: 'image/png', name: 'clipboard.png', bytes };
	} finally {
		try { if (existsSync(out)) unlinkSync(out); } catch { /* 清不掉不影响结果 */ }
	}
}

// #endregion

// #region 工具

registerTool({
	name: 'read_media',
	access: 'read',
	description:
		'读取指定图片或视频或音频',
	parameters: {
		type: 'object',
		properties: {
			url: {
				type: 'string',
				description: '媒体来源：file:// 本地路径；http(s):// 网络地址；clipboard（剪贴板）',
			},
		},
		required: ['url'],
	},
	async execute(args, ctx) {
		const raw = String(args.url ?? '').trim();
		if (!raw) return { success: false, content: '缺少 url 参数', error: 'missing url' };

		let resolved: ResolvedMedia;
		try {
			if (raw === 'clipboard') resolved = fetchClipboard();
			else if (/^file:\/\//i.test(raw)) resolved = fetchFile(raw);
			else if (/^https?:\/\//i.test(raw)) resolved = await fetchHttp(raw);
			else return { success: false, content: `不支持的 url 协议：${raw}（支持 file:// / http(s):// / clipboard）`, error: 'unsupported scheme' };
		} catch (e) {
			return { success: false, content: `读取失败：${(e as Error).message}`, error: (e as Error).message };
		}

const source = resolveSource(resolved.mime, resolved.name) ?? sniffMedia(resolved.bytes);
	if (!source) return { success: false, content: `不支持的媒体类型：${resolved.mime || '无'}（${resolved.name}）`, error: 'unsupported media' };

		// 落进会话附件目录，走 prepareMedia 管道（重编码 / 转码 / 原样 + sidecar 判重）
		const conversationId = ctx.ctx.conversationId;
		const hash = createHash('sha256').update(resolved.bytes).digest('hex').slice(0, 16);
		const req: MediaPrepareRequest = {
			kind: source.kind,
			hash,
			name: resolved.name,
			mime: source.canonicalMime,
			quality: source.kind === 'image' ? settings.media.imageQuality : settings.media.videoQuality,
			codec: source.kind === 'video' ? 'h264' : undefined,
		};

		const dir = attachmentsDir(conversationId);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		// 先落 raw（prepareMedia 只看 raw 存在就直接转码，不会走 needUpload 分支）
		writeFileSync(join(dir, `raw-${hash}${source.ext}`), resolved.bytes);

		const prepared = await prepareMedia(conversationId, req);
		if (!prepared.ok || !prepared.attachment) {
			return { success: false, content: `媒体处理失败：${prepared.error ?? '未知错误'}`, error: prepared.error ?? 'prepare failed' };
		}

		const ref = prepared.attachment;
		const label = ref.kind === 'image' ? '图片' : ref.kind === 'video' ? '视频' : '音频';
		return {
			success: true,
			content: `已读取${label}：${ref.name}`,
			attachments: [ref],
			structured: {
				url: raw,
				kind: ref.kind,
				name: ref.name,
				mime: ref.mime,
				file: ref.file,
				cached: !!prepared.cached,
			},
		};
	},
});

// #endregion
