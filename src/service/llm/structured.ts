/**
 * 结构化输出的请求层兜底 —— 让调用方只面对「一个对象或 null」。
 *
 * 背景：三家协议把 JSON Schema 放在不同位置（`response_format` / `text.format` / `output_config.format`），
 * 大量 OpenAI 兼容端点根本不认这些字段、直接 400；思考型模型还会把 JSON 写进 reasoning 而正文为空。
 * 早期这些不确定性都由每个调用方各自处理（抠 JSON、剥代码块、400 后去掉约束重试），重复且容易漏。
 *
 * 做法：先带 schema 发一次；只有命中「不支持结构化输出」的错误特征才去掉约束再发一次；
 * 最后按 text → reasoning 的顺序抠出第一个 JSON 对象。两次请求分别走 `callLlm`，各写各的 requestLog。
 *
 * 边界：只做语法层解析与能力降级，不认得 `title` / `score` 这类业务字段，也不校验内容是否符合语义。
 * 字段挑选、清洗、长度限制与「解析不出来怎么办」仍归调用方（如 `title.ts` 的 `parseSummary`）。
 */

import type { LlmCallMeta, LlmCallResult, LlmRequest } from './model';
import { callLlm } from './model';
import { logMsg } from '../../shared/utils';

// #region 类型

export interface StructuredLlmResult extends LlmCallResult {
	parsedJson: Record<string, unknown> | null;	// 解析出的 JSON 对象；上游不支持约束或模型没守格式时可能是 null
}

/** 允许调用方换掉底层执行器：runner 要保留它自己的重试与空壳检测 */
export type LlmInvoker = (req: LlmRequest, meta: LlmCallMeta) => Promise<LlmCallResult>;

// #endregion

// #region 解析与判错

/** 从可能裹着 ```json 或前后带解释的文本里抠出第一个 JSON 对象 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
	if (!text) return null;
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

/**
 * 只有「上游明确不认结构化输出字段」才降级。
 * ⚠️ 网络错误 / 超时 / 限流不能吞：那是 runner 的重试职责，在这里去掉约束只会把真实故障伪装成成功。
 */
export function isUnsupportedSchemaError(err: unknown): boolean {
	const message = (err as Error)?.message ?? String(err);
	return /response_format|json_schema|output_config|text\.format|invalid[_ ]request|400\b/i.test(message);
}

// #endregion

// #region 入口

/**
 * 带 JSON Schema 发一次 LLM 请求，返回解析好的对象。
 * 不支持 schema 的端点会自动去掉约束重试一次（形状由提示词兜住），调用方拿到的结果形状恒定。
 */
export async function callLlmStructured(
	req: LlmRequest,
	meta: LlmCallMeta,
	invoke: LlmInvoker = callLlm,
): Promise<StructuredLlmResult> {
	let result: LlmCallResult;
	try {
		result = await invoke(req, meta);
	} catch (err) {
		if (req.jsonSchema === undefined || !isUnsupportedSchemaError(err)) throw err;
		logMsg('[llm/structured] 上游不支持结构化输出，去掉约束重试', (err as Error)?.message ?? String(err));
		result = await invoke({ ...req, jsonSchema: undefined }, meta);
	}
	return {
		...result,
		parsedJson: extractJsonObject(result.text) ?? extractJsonObject(result.reasoningContent),
	};
}

// #endregion
