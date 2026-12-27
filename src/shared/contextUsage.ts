/**
 * 上下文用量估算 —— 前后端共用的一份口径。
 *
 * 背景：「下一次请求会装进上下文的东西」既决定界面上那个百分比，也决定 `forceCompressContextAtRemaining`
 * 什么时候强行压缩。两处若各算一套，就会出现「界面显示 40%，系统却认为到 95% 了」。
 *
 * 做法：优先取实例最近一次主链请求（`purpose === 'agent_loop'`）的真实 `input + output`，再累加那次
 * 调用之后新追加的消息字符估算；从没跑过请求的实例就整份估算。压缩之后**只从最后一条 compress
 * 条目起算**（旧历史已经不发给模型了），压缩总结本身按文本量补进去。
 *
 * 边界：只是估算，不可计费、不读盘；模型上下文窗口由调用方按模型配置查。它不负责往 ctx 写任何东西。
 */

import type { AgentInstance, AgentInstanceMessage, ImageQuality, VideoQuality } from './agent';

// #region 常量与字符估算

/**
 * 模型没填 `contextWindow.input` 时兜底的上下文窗口（token）。
 * 前后端共用同一个默认值：后端据此触发强制压缩，前端据此显示百分比。
 */
export const DEFAULT_CONTEXT_WINDOW = 100_000;

/** 一张图片在上下文里大致占的 token：按压缩档位折算；老附件没有 quality（= 未重编码）按原图兜底 */
const IMAGE_TOKENS: Record<ImageQuality, number> = {
	low: 300,
	normal: 2000,
	original: 2000,
};

/** 视频每秒大致占的 token（统一 1fps 重编码，按档位） */
const VIDEO_TOKENS_PER_SECOND: Record<VideoQuality, number> = {
	low: 200,
	normal: 600,
	high: 2000,
};

/** 音频每秒大致占的 token（不压缩，token 只跟时长走） */
const AUDIO_TOKENS_PER_SECOND = 10;

/**
 * 按 codePoint 算 UTF-8 字节数。
 * ⚠️ 不用 `Blob` / `Buffer`：这份文件同时跑在 Service（Cottontail JSC）和浏览器里，两者不保证都有。
 */
function utf8Bytes(code: number): number {
	if (code <= 0x7f) return 1;
	if (code <= 0x7ff) return 2;
	if (code <= 0xffff) return 3;
	return 4;
}

/** 是不是「昂贵字符」（扩展汉字 / 组合变音 / emoji / 藏泰梵文等，按 UTF-8 字节估） */
function isHighCostWideChar(code: number): boolean {
	return (
		(code >= 0x20000 && code <= 0x2a6df) ||
		(code >= 0x2a700 && code <= 0x2b73f) ||
		(code >= 0x2b740 && code <= 0x2b81f) ||
		(code >= 0x2b820 && code <= 0x2ceaf) ||
		(code >= 0xf0000 && code <= 0xffffd) ||
		(code >= 0x0300 && code <= 0x036f) ||
		code === 0x200d ||
		(code >= 0x0f00 && code <= 0x0fff) ||
		(code >= 0x0e00 && code <= 0x0e7f) ||
		(code >= 0x0900 && code <= 0x097f) ||
		(code >= 0x1f000 && code <= 0x1ffff)
	);
}

/** 普通 CJK 宽字符（常用汉字 / 假名 / 谚文 / 全角，o200k 合并友好，约 0.8 token/字） */
function isNormalWideChar(code: number): boolean {
	return (
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0x3000 && code <= 0x303f) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0xff00 && code <= 0xffef) ||
		(code >= 0x3040 && code <= 0x30ff) ||
		(code >= 0xac00 && code <= 0xd7af)
	);
}

/**
 * 估算文本 token（适配 o200k_base / gpt-5-codex，仅用于进度条与压缩阈值，非精确值、不可计费）。
 * ASCII ≈0.25 / 字符；普通 CJK ≈0.8 / 字符；昂贵字符按 UTF-8 字节数。
 */
export function estimateTextTokens(text: string | undefined | null): number {
	if (!text) return 0;
	let total = 0;
	for (const char of text) {
		const code = char.codePointAt(0)!;
		if (code <= 0x007f) total += 0.25;
		else if (isHighCostWideChar(code) || !isNormalWideChar(code)) total += utf8Bytes(code);
		else total += 0.8;
	}
	return total;
}

/** 一条消息大致占多少 token（uiOnly 的不进模型上下文，记 0） */
export function estimateMessageTokens(msg: AgentInstanceMessage): number {
	if (msg.uiOnly) return 0;
	let tokens = estimateTextTokens(msg.content) + estimateTextTokens(msg.reasoningContent);
	for (const call of msg.toolCalls ?? []) {
		tokens += estimateTextTokens(call.function.name) + estimateTextTokens(call.function.arguments);
	}
	// 附件不计 base64 字符数（那会失真）：图片按档位、视频 / 音频按时长折算
	for (const attachment of msg.attachments ?? []) {
		if (attachment.kind === 'image') {
			tokens += IMAGE_TOKENS[attachment.quality ?? 'original'];
		} else if (attachment.kind === 'video') {
			tokens += (attachment.duration ?? 0) * VIDEO_TOKENS_PER_SECOND[attachment.quality];
		} else if (attachment.kind === 'audio') {
			tokens += (attachment.duration ?? 0) * AUDIO_TOKENS_PER_SECOND;
		}
	}
	return tokens;
}

// #endregion

// #region 实例用量

/**
 * 最后一条主链账本及其在 `view` 里的下标。
 * ⚠️ 反思 / 压缩 / 子请求都是另起一份小上下文的独立调用，它们的 `input` 只装了自己那点提示，不能当真值。
 */
function lastMainUsage(view: AgentInstanceMessage[]): { model?: string; input: number; output: number; index: number } | undefined {
	for (let i = view.length - 1; i >= 0; i--) {
		const usages = view[i].usages;
		if (!usages?.length) continue;
		for (let j = usages.length - 1; j >= 0; j--) {
			const usage = usages[j];
			if (typeof usage.input !== 'number') continue;
			// 老会话的账本可能没有 purpose，那种按主链处理，保持旧行为
			if (usage.purpose && usage.purpose !== 'agent_loop') continue;
			return { model: usage.model, input: usage.input ?? 0, output: usage.output ?? 0, index: i };
		}
	}
	return undefined;
}

/** 最后一条「压缩」条目的下标；没有压缩过时返回 -1 */
export function lastCompressIndex(messages: AgentInstanceMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].kind === 'compress') return i;
	}
	return -1;
}

export interface ContextTokens {
	tokens: number;
	/** true = 没有真实主链账本可用（整份按字符估的） */
	estimated: boolean;
	/** 产生真值账本的那个模型，供查上下文窗口 */
	model?: string;
}

/**
 * 这个实例「下一次请求会装进上下文」的 token 估算。
 *
 * ⭐ 压缩之后必须以最后一条 compress 为界：它之前的消息不再发给模型，继续把它们算进去会让
 *    百分比永远降不下来，进而每轮都触发强制压缩。压缩条目本身是 `uiOnly`（不直接进上下文），
 *    但它的总结会作为重建后的首条 user 消息，所以按正文字符量补回一次。
 */
export function estimateContextTokens(instance: AgentInstance): ContextTokens {
	const all = instance.messages ?? [];
	const cut = lastCompressIndex(all);
	const view = cut >= 0 ? all.slice(cut) : all;

	const last = lastMainUsage(view);
	if (last) {
		let tokens = last.input + last.output;
		for (let i = last.index + 1; i < view.length; i++) tokens += estimateMessageTokens(view[i]);
		return { tokens: Math.round(tokens), estimated: false, model: last.model };
	}

	let tokens = 0;
	for (const msg of view) tokens += estimateMessageTokens(msg);
	// 压缩总结（重建后首条 user 消息）不在 uiOnly 条目里被计入，这里补上
	if (cut >= 0) tokens += estimateTextTokens(all[cut].content);
	return { tokens: Math.round(tokens), estimated: true };
}

// #endregion
