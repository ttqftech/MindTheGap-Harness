/* ==========================================================================
   上下文用量（输入框发送按钮左边的那个小面板）

   **优先用真值**：实例最近一次 LLM 请求的 usage 里有 prompt_tokens 与 completion_tokens
   （`UsageEntry.input` / `UsageEntry.output`，两种协议在 llm 层都已归一：
   OpenAI 的 prompt_tokens 含缓存命中，Anthropic 已在解析时把 input + cache_read + cache_creation 相加）。

   **量的是「下一次请求会装进上下文的东西」**，所以 = 上次 prompt_tokens + 上次 completion_tokens（模型自己的输出会作为历史消息进下一轮）+ 那次调用之后新追加的消息（工具结果 / 反思等，这次还没进过请求）。

   ⚠️ 只认 `purpose === 'agent_loop'` 的那条账本
      因反思（`reflection`）、子 Agent 提问（`ask_child`）、联网排序 / shell 审核（`web_rank` / `safety_review`）都是**另起一份小上下文**的独立调用，它们的 `input` 只装了自己那点提示。这些账本会顺延挂在 assistant 条目上（`chargeSubLlm`）或写在反思条目上，不能照单全收

   `≈` 只跟「这一轮是不是还在生成」走：
   - 生成中：数字里掺着在飞内容的字符估算，一律带 ≈；
   - 跑完：数字取自最近一次请求的 prompt_tokens + completion_tokens（真值），不带 ≈；
   - 从没跑过请求的实例只能整份字符估算，也带 ≈。
   ⚠️ 别再从「messages 末尾还有没有非 uiOnly 消息」去推断：一轮以工具结果 / 被打断结尾时，
      末尾天然留着非 uiOnly 条目，跑完很久的历史会话也会被一直标成 ≈。
   ========================================================================== */

import type { AgentCtx, AgentInstance, AgentInstanceMessage, AgentInstanceStatus, ImageQuality, UsageEntry, VideoQuality } from '@shared/agent';
import type { CtxResolver } from '@mainview/logic/projection';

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
 * 估算文本 token（适配 o200k_base / gpt-5-codex，仅前端预估算进度条，非精确值、不可计费）
 * 规则：
 *  1. ASCII半角 (U+0000~U+007F)：≈ 0.25 token/字符（4 字符 ≈ 1 token）
 *  2. 普通 CJK 宽字符（常用汉字、日文假名、韩文、全角标点、全角字母）：0.8 token / 字符
 *     示例：今 天 ， 。 Ａ Ｂ Ｃ ひ ら が な 한 국
 *  3. 高危昂贵字符（扩展生僻汉字、ZWJ、组合变音标记、藏 / 泰 / 梵文、大部分 emoji）：按 UTF-8 字节数估算
 *     示例：𰻝、𠀀、👨‍👩‍👧、T̷̨̙̳̼̀ͅe̷̡̹̯̪̽̓s̷̢̫̩̟̽̈́ẗ̷̨̜̬̯̚、བོད་、สวัสดี
 * @param text 输入文本，支持空/undefined/null
 * @returns 预估 token 总数
 */
export function estimateTextTokens(text: string | undefined | null): number {
    if (!text) return 0;

    // 判断是否【昂贵字符】
    function isHighCostWideChar(code: number): boolean {
        return (
            // CJK扩展B/C/D/E 生僻古汉字
            (code >= 0x20000 && code <= 0x2a6df) ||
            (code >= 0x2a700 && code <= 0x2b73f) ||
            (code >= 0x2b740 && code <= 0x2b81f) ||
            (code >= 0x2b820 && code <= 0x2ceaf) ||
            // 私用区
            (code >= 0xf0000 && code <= 0xffffd) ||
            // 组合变音标记（Zalgo文字）
            (code >= 0x0300 && code <= 0x036f) ||
            // ZWJ 零宽连接符（组合emoji）
            code === 0x200d ||
            // 藏文、泰文、天城文
            (code >= 0x0f00 && code <= 0x0fff) ||
            (code >= 0x0e00 && code <= 0x0e7f) ||
            (code >= 0x0900 && code <= 0x097f) ||
            // Emoji / 其他冷门符号平面
            (code >= 0x1f000 && code <= 0x1ffff)
        );
    }

    // 判断是否【普通CJK宽字符（低消耗，o200k合并友好）】
    function isNormalWideChar(code: number): boolean {
        return (
            (code >= 0x4e00 && code <= 0x9fff) ||     // CJK统一汉字
            (code >= 0x3000 && code <= 0x303f) ||     // CJK标点
            (code >= 0x3400 && code <= 0x4dbf) ||     // CJK扩展A
            (code >= 0xff00 && code <= 0xffef) ||     // 全角ASCII/全角符号
            (code >= 0x3040 && code <= 0x30ff) ||     // 日文平假名、片假名
            (code >= 0xac00 && code <= 0xd7af)        // 韩文谚文
        );
    }

    // 单个字符 token 预估
    function estimateSingleCharToken(char: string): number {
        const code = char.codePointAt(0)!;
        // ASCII半角
        if (code <= 0x007f) {
            return 0.25;
        }
        // 高消耗字符，按 UTF8 字节保守估算
        if (isHighCostWideChar(code)) {
            return new Blob([char]).size;
        }
        // 普通 CJK 宽字符
        if (isNormalWideChar(code)) {
            return 0.8;
        }
        // 其余全部兜底：按UTF8字节
        return new Blob([char]).size;
    }

    let total = 0;
    // for...of 自动遍历codepoint，正确处理4字节Unicode（𰻝、复杂emoji）
    for (const char of text) {
        total += estimateSingleCharToken(char);
    }
    return total;
}

function messageTokens(msg: AgentInstanceMessage): number {
	if (msg.uiOnly) return 0;
	let tokens = estimateTextTokens(msg.content) + estimateTextTokens(msg.reasoningContent);
	for (const call of msg.toolCalls ?? []) {
		tokens += estimateTextTokens(call.function.name) + estimateTextTokens(call.function.arguments);
	}
	// 附件不计 base64 字符数（那会失真）：图片按压缩档位折算，视频 / 音频按时长 × 每秒 token 折算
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

/**
 * 实例最近一次**主链请求**的账本（带 `input` 且 `purpose === 'agent_loop'`）**及其所在消息下标**。
 * 从后往前扫：消息按时间追加，最后一条主链账本就是「最后一次真正带着完整上下文的请求」。
 * ⚠️ 一条 assistant 消息可能挂着多条账本（工具内部子请求会顺延挂上来），所以每条消息的 usages 也要从后往前逐条判 purpose，不能只看 `usages[last]`。
 * 返回下标是为了把「那次调用之后新追加的消息」也算进用量。
 */
function lastUsageEntry(instance: AgentInstance): { usage: UsageEntry; index: number } | undefined {
	for (let i = instance.messages.length - 1; i >= 0; i--) {
		const usages = instance.messages[i].usages;
		if (!usages?.length) continue;
		for (let j = usages.length - 1; j >= 0; j--) {
			const usage = usages[j];
			if (typeof usage.input !== 'number') continue;
			// 老会话的账本可能没有 purpose，那种按主链处理，保持旧行为
			if (usage.purpose && usage.purpose !== 'agent_loop') continue;
			return { usage, index: i };
		}
	}
	return undefined;
}

export interface ContextUsageRow {
	agentInstanceId: string;
	agentName: string;
	label?: string;	// 悬浮窗 / chip 上的显示名（讨论组写成员名）；不填就按 depth / agentName 显示
	depth: number;	// 0 = 根
	status: AgentInstanceStatus;
	tokens: number;
	estimated: boolean;	// true = 正在生成（含在飞内容的字符估算）或从没跑过请求，界面带 ≈
	limit?: number;	// 模型配置的上下文窗口（input），没配就没有百分比
	percent?: number;	// 0-100+；limit 缺失时 undefined
}

/**
 * 单个实例的用量行：最近一次主链请求的真实输入 + 真实输出 + 那次调用之后新追加的消息。
 * 独立 LLM 调用（反思 / 子请求）的账本不算真值，但它们所在的消息仍按内容计入「之后新增」。
 */
function usageRowOf(instance: AgentInstance, limitOf: (modelId: string | undefined) => number | undefined, isGenerating: boolean): ContextUsageRow {
	const last = lastUsageEntry(instance);
	let tokens: number;
	if (last) {
		tokens = (last.usage.input ?? 0) + (last.usage.output ?? 0);
		for (let i = last.index + 1; i < instance.messages.length; i++) {
			tokens += messageTokens(instance.messages[i]);
		}
	} else {
		tokens = instance.messages.reduce((sum, msg) => sum + messageTokens(msg), 0);
	}
	tokens = Math.round(tokens);
	// 只认「这一轮还在不在生成」：跑完后不管末尾还留着什么（工具结果 / 反思 / 被打断的痕迹），数字都取自最近一次请求的真值，不该再挂 ≈。
	const estimated = isGenerating || !last;
	// 上限按「产生这条 usage 的模型」查：历史会话可能换过模型
	const limit = limitOf(last?.usage.model);
	return {
		agentInstanceId: instance.agentInstanceId,
		agentName: instance.agentName,
		depth: instance.depth,
		status: instance.status,
		tokens,
		estimated,
		limit,
		percent: limit && limit > 0 ? (tokens / limit) * 100 : undefined,
	};
}

/**
 * 依次列出根 Agent 与所有子 Agent 的上下文用量。
 * 顺序按父子关系 DFS，和聊天记录里 Agent 的嵌套顺序一致。
 * @param resolve 子会话 ctx 解析器（子 Agent = 独立会话）；不传则只统计本 ctx 内的旧式子实例
 */
export function collectContextUsage(ctx: AgentCtx | null | undefined, limitOf: (modelId: string | undefined) => number | undefined, isGenerating: boolean, resolve?: CtxResolver): ContextUsageRow[] {
	if (!ctx) return [];
	const rows: ContextUsageRow[] = [];
	const visit = (ownerCtx: AgentCtx, id: string) => {
		const instance = ownerCtx.agentInstances[id];
		if (!instance) return;
		rows.push(usageRowOf(instance, limitOf, isGenerating));
		for (const childId of instance.childAgentInstanceIds ?? []) visit(ownerCtx, childId);
		// 子 Agent = 独立会话：链接记在 ctx.childLinks（只有根实例持有），按会话去重后下钻
		if (id === ownerCtx.rootAgentInstanceId && resolve) {
			const seen = new Set<string>();
			for (const link of ownerCtx.childLinks ?? []) {
				if (seen.has(link.childConversationId)) continue;
				seen.add(link.childConversationId);
				const childCtx = resolve(link.childConversationId);
				if (childCtx) visit(childCtx, childCtx.rootAgentInstanceId);
			}
		}
	};
	visit(ctx, ctx.rootAgentInstanceId);
	return rows;
}

/**
 * 讨论组用：只量一个会话自己的根 Agent，不下钻子 Agent。
 * 主会话跑的是轮转调度、没有 LLM 上下文，组内要看的是每个成员会话各用了多少。
 * @param label 悬浮窗与 chip 上的显示名（成员显示名，如「会话 A」）
 */
export function rootUsageOf(ctx: AgentCtx | null | undefined, limitOf: (modelId: string | undefined) => number | undefined, isGenerating: boolean, label?: string): ContextUsageRow | undefined {
	if (!ctx) return undefined;
	const instance = ctx.agentInstances[ctx.rootAgentInstanceId];
	if (!instance) return undefined;
	const row = usageRowOf(instance, limitOf, isGenerating);
	return label ? { ...row, label, agentName: label } : row;
}
