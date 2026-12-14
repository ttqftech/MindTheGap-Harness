/**
 * 会话标题 / 描述汇总 —— 用户发出第一句话后的一次**独立 LLM 调用**。
 *
 * ⚠️ 为什么不复用 `AgentRunner` / `toolSubLlm`：那两处都挂在某个实例上，会把这次请求混进主循环的历史、工具账本与 SSE 流；标题只是列表上的一行字，不该占一轮 agent 循环。
 * 这里走 `callLlmStructured`：两条消息、零工具、`purpose='conversation_title'`，带上 `TITLE_SCHEMA`让三家协议都要求 JSON；不支持的端点由请求层去掉约束重试，抠 JSON / 读 reasoning 也在那里完成。
 * 在 `requestLog.jsonl` 里单独可见，但不写进 `ctx.usages`（只有 runner 的 chargeSubLlm 才记账）。
 *
 * 提示词来源（`ModeDefinition.titlePrompt`，由 loader 逐级回退）：
 * `<modeId>/title.md` → 插件目录 `title.md` → mode.json 的 `titlePrompt` → 本文件的内置兜底。
 * 首次生成用前端传来的「用户当前选中的模式和 ModelConfig」；右键菜单重新生成时三个入参都可省，
 * 后端按「会话 ctx 首条 user 消息 / 会话 modeId / 设置里的默认模型」补齐 —— 这样重新生成永远只按第一句话。
 */

import type { AgentCtx, ModelConfig, ModelRef, TitleSummaryRequest, TitleSummaryResult } from '@shared/agent';
import { logMsg } from '../shared/utils';
import { callLlmStructured } from './llm/structured';
import { getMode } from './plugins/loader';
import { getConversationCtxById, settings } from './storage';

// #region 默认值与常量

/**
 * 只有在「插件目录里连一份 title.md 都没有」时才会用到。
 * 想改默认行为请改 `plugins/MTG-builtin/title.md`（改完要 POST /api/plugins/reload），别改这里。
 */
const FALLBACK_TITLE_PROMPT = `你是会话标题信息生成器。
你将看到用户的首句以及后续发言（如果有），请思考这个会话讨论了什么主题，输出这个会话的**标题**与**描述**。

只输出一个 JSON 对象，如：
{"title":"登录页按钮样式优化","description":"讨论了登录页按钮的圆角问题，并进行了各种组件的优化操作。"}

要求：
- title：7~18 中文字；简洁明了，不要写成完整句子，不要句号。
- description：15~70 中文字的一句话说明。
`;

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
const MAX_DESCRIPTION_CHARS = 200;

/**
 * 标题汇总的结构化输出契约，交给请求层翻译成三家的 wire 字段。
 * ⚠️ OpenAI strict 要求所有字段进 `required` + `additionalProperties:false`，Anthropic 不收数值约束，
 *    所以这里只用最朴素的 type / properties / required，别加 minLength / maxLength。
 */
const TITLE_SCHEMA = {
	name: 'conversation_title',
	schema: {
		type: 'object',
		properties: {
			title: { type: 'string' },
			description: { type: 'string' },
		},
		required: ['title', 'description'],
		additionalProperties: false,
	},
};

// #endregion

// #region 入参补齐（右键菜单「重新生成」走这条路）

/** 会话 ctx 里最早的一条用户消息 —— 即用户在这个会话里说的第一句话 */
function firstUserMessage(ctx: AgentCtx | null): string {
	if (!ctx) return '';
	const instances = Object.values(ctx.agentInstances ?? {});
	// 普通会话里根实例优先：子实例的首条 user 消息是父 Agent 下发的 task，不是用户原话。
	// ⚠️ 子 Agent 是独立会话，它的根实例也带 parentAgentInstanceId —— 但一个 ctx 只有一个实例，排序不影响结果。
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

/**
 * 只做字段挑选与清洗。抠 JSON / 读 reasoning / 不支持时降级重试都在 `llm/structured.ts`，
 * 这里拿不到对象就退回「整段当标题、描述留空」，保证老提示词也能用。
 */
function parseSummary(parsed: Record<string, unknown> | null, text: string): { title: string; description: string } {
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
		const result = await callLlmStructured(
			{
				config: model,
				messages: [
					{ role: 'system', content: system },
					{ role: 'user', content: user },
				],
				tools: [],
				signal: controller.signal,
				jsonSchema: TITLE_SCHEMA,
			},
			{ conversationId, purpose: 'conversation_title', modeId },
		);
		const summary = parseSummary(result.parsedJson, result.text);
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
