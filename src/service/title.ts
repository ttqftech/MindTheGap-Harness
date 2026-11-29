/**
 * 会话标题 / 描述汇总 —— 用户发出第一句话后的一次**独立 LLM 调用**。
 *
 * ⚠️ 为什么不复用 `AgentRunner` / `toolSubLlm`：那两处都挂在某个实例上，会把这次请求混进
 *    主循环的历史、工具账本与 SSE 流；标题只是列表上的一行字，不该占一轮 agent 循环。
 * 这里直接走 `callLlm`：两条消息、零工具、`purpose='conversation_title'`，
 * 在 `requestLog.jsonl` 里单独可见，但不写进 `ctx.usages`（只有 runner 的 chargeSubLlm 才记账）。
 *
 * 提示词来源（`ModeDefinition.titlePrompt`，由 loader 逐级回退）：
 * `<modeId>/title.md` → 插件目录 `title.md` → mode.json 的 `titlePrompt` → 本文件的内置兜底。
 * 首次生成用前端传来的「用户当前选中的模式和 ModelConfig」；右键菜单重新生成时三个入参都可省，
 * 后端按「会话 ctx 首条 user 消息 / 会话 modeId / 设置里的默认模型」补齐 —— 这样重新生成永远只按第一句话。
 */

import type { AgentCtx, ModelConfig, ModelRef, TitleSummaryRequest, TitleSummaryResult } from '@shared/agent';
import { logMsg } from '../shared/utils';
import { callLlm } from './llm/model';
import { getMode } from './plugins/loader';
import { getConversationCtxById, settings } from './storage';

// #region 默认值与常量

/**
 * 只有在「插件目录里连一份 title.md 都没有」时才会用到。
 * 想改默认行为请改 `plugins/MTG-builtin/title.md`（改完要 POST /api/plugins/reload），别改这里。
 */
const FALLBACK_TITLE_PROMPT = `你是会话信息生成器。用户会给你他在新会话里发出的第一句话，请据此输出这个会话的标题与描述。

只输出一个 JSON 对象，形如：{"title":"登录页按钮改圆角","description":"把登录页的按钮改成圆角，并检查改动后样式有没有跑偏。"}
- title：8~20 字的中文短语，说清「用户要做什么」，不要写成完整句子，不要句号。
- description：40~100 字的一句话说明，把用户要做的事、涉及的对象与关键要求讲清楚，比标题更具体，可以有句号，但不要分点、不要换行。
- 保留关键对象（文件名 / 模块名 / 技术名 / 具体产物）；不要臆测原文里没有的需求。
- 不要 Markdown 代码块、不要解释、不要输出 JSON 以外的任何文字。
第一句只是寒暄或没有具体任务时，输出 {"title":"新会话","description":"用户还没有提出具体任务。"}。`;

/**
 * 汇总不阻塞发送流程，占位标题一直在；但免费 / 思考型模型实测要 60 秒才吐正文，
 * 所以给到 90 秒。超时就放弃，绝不让一次标题请求长期占着连接。
 */
const TITLE_TIMEOUT_MS = 90_000;
/** 首句太长时只给模型看开头，避免为一份标题烧掉整段上下文 */
const MAX_INPUT_CHARS = 4_000;
/** 侧边栏一行放不下的字数，清洗后再截一次 */
const MAX_TITLE_CHARS = 24;
/** description 比 title 宽松得多：悬浮卡片能放下一两行 */
const MAX_DESCRIPTION_CHARS = 120;

// #endregion

// #region 入参补齐（右键菜单「重新生成」走这条路）

/** 会话 ctx 里最早的一条用户消息 —— 即用户在这个会话里说的第一句话 */
function firstUserMessage(ctx: AgentCtx | null): string {
	if (!ctx) return '';
	const instances = Object.values(ctx.agentInstances ?? {});
	// 根实例优先：子实例的首条 user 消息是父 Agent 下发的 task，不是用户原话
	const ordered = [...instances.filter((instance) => !instance.parentAgentInstanceId), ...instances.filter((instance) => instance.parentAgentInstanceId)];
	for (const instance of ordered) {
		const message = instance.messages?.find((entry) => entry.role === 'user' && entry.content?.trim());
		if (message) return message.content;
	}
	return '';
}

/** 按 providerId/modelId 从设置里组装一份完整的 ModelConfig（与前端 buildModelConfig 同构） */
function modelFromRef(ref: ModelRef | null | undefined): ModelConfig | null {
	if (!ref) return null;
	const provider = settings.providers?.find((item) => item.id === ref.providerId);
	const model = provider?.models.find((item) => item.id === ref.modelId);
	if (!provider || !model) return null;
	return {
		providerId: provider.id,
		modelId: model.id,
		apiFormat: provider.apiFormat,
		baseUrl: provider.baseUrl,
		fullUrl: provider.fullUrl,
		apiKey: provider.apiKey,
		customParams: { ...provider.customParams, ...model.customParams },
	};
}

// #endregion

// #region 输出解析

/** 从可能裹着 ```json 或前后带解释的文本里抠出第一个 JSON 对象 */
function extractJsonObject(text: string): Record<string, unknown> | null {
	const start = text.indexOf('{');
	const end = text.lastIndexOf('}');
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** 通用清洗：剥代码块 / 前缀 / 引号，压成一行，按需去尾标点并限长 */
function cleanLine(raw: string, maxChars: number, stripTailPunctuation: boolean): string {
	let text = raw.trim();
	text = text.replace(/^```(?:json|text|markdown|md)?\s*/i, '').replace(/```\s*$/i, '').trim();
	text = text.replace(/^(?:标题|描述|会话标题|title|description)\s*[:：]\s*/i, '').trim();
	text = text.replace(/^["'「『]|["'」』]$/g, '').trim();
	text = text.split(/\r?\n/)[0].trim();
	if (stripTailPunctuation) text = text.replace(/^[。.!！?？,，、\s]+|[。.!！?？,，、\s]+$/g, '').trim();
	if (text.length > maxChars) text = text.slice(0, maxChars);
	return text;
}

/** 模型只认 JSON 契约；不守格式时退回「整段当标题、描述留空」，保证老提示词也能用 */
function parseSummary(text: string, reasoning: string): { title: string; description: string } {
	const parsed = extractJsonObject(text) ?? extractJsonObject(reasoning);
	if (parsed) {
		const pick = (...keys: string[]) => {
			for (const key of keys) if (typeof parsed[key] === 'string' && String(parsed[key]).trim()) return String(parsed[key]).trim();
			return '';
		};
		const title = cleanLine(pick('title', '标题'), MAX_TITLE_CHARS, true);
		if (title) return { title, description: cleanLine(pick('description', 'desc', '描述'), MAX_DESCRIPTION_CHARS, false) };
	}
	return { title: cleanLine(text, MAX_TITLE_CHARS, true), description: '' };
}

// #endregion

// #region 汇总入口

/**
 * 汇总标题与描述。**不写盘**：返回值交给前端 `applyConversationSummary` 去更新列表与后端。
 * 任何失败（上游报错 / 超时 / 空输出 / 没找到首句或模型）都返回 `{ ok:false }`，绝不影响已经发出的那一轮 run。
 */
export async function summarizeConversationTitle(conversationId: string, params: TitleSummaryRequest): Promise<TitleSummaryResult> {
	const ctx = getConversationCtxById(conversationId);
	const text = params.text?.trim() || firstUserMessage(ctx);
	const modeId = params.modeId || ctx?.modeId || settings.chatDefaults?.modeId || '';
	const model = params.model ?? modelFromRef(params.modelRef ?? settings.chatDefaults?.standardModel);
	if (!text) return { ok: false, error: '找不到用户第一句话' };
	if (!model) return { ok: false, error: '没有可用的模型配置' };

	const mode = getMode(modeId);
	const prompt = mode?.titlePrompt?.trim() || FALLBACK_TITLE_PROMPT;
	// 模式是「用户当前的选择」在这条请求里唯一的语境：同一句「帮我看看」，编码与办公模式的概括口径不同
	const modeLine = mode ? `当前会话使用的工作模式：${mode.name}${mode.description ? `（${mode.description}）` : ''}。` : '';
	const system = modeLine ? `${prompt}\n\n${modeLine}` : prompt;
	const user = text.length > MAX_INPUT_CHARS ? `${text.slice(0, MAX_INPUT_CHARS)}\n…（后略）` : text;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
	try {
		const result = await callLlm(
			{
				config: model,
				messages: [
					{ role: 'system', content: system },
					{ role: 'user', content: user },
				],
				tools: [],
				signal: controller.signal,
			},
			{ conversationId, purpose: 'conversation_title', modeId },
		);
		const summary = parseSummary(result.text, result.reasoningContent);
		if (!summary.title) return { ok: false, error: '模型没有输出可用标题' };
		return { ok: true, ...summary };
	} catch (e) {
		const message = (e as Error)?.message ?? String(e);
		logMsg('[title] 汇总会话标题失败', message);
		return { ok: false, error: message };
	} finally {
		clearTimeout(timer);
	}
}

// #endregion
