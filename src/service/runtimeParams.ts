/**
 * 运行参数配置统一管理 — MindTheGap-Harness
 *
 * 各模块内部保留自己的 config 对象 + setter，本模块是唯一知道 settings.runtimeParams 结构的地方，
 * 在「服务启动」与「PATCH /api/settings 到来」时把 settings 里的值**单向推送**到各模块的 config 对象。
 *
 * 模块不 import settings，也不提供「读回配置」的 getter —— settings 是唯一真相源，
 * config 对象只是本模块内部的运行时副本。模块直接读自己的闭包变量即可，不需要对外暴露读取函数。
 */

import type { RuntimeParams } from '@shared/agent';
import { DEFAULT_RUNTIME_PARAMS } from '@shared/agent';
import { settings } from './storage';
import { setLlmRetryConfig, setCompressConfig } from './runner';
import { setLlmTimeouts } from './llm/model';
import { setRequestLogOptions } from './llm/requestLog';
import { setFileToolLimits } from './tools/file';
import { setMediaToolLimits } from './tools/media';
import { setWebToolLimits } from './tools/web';
import { setFetchToolLimits } from './tools/web/fetch';
import { setEngineToolLimits } from './tools/web/engines';
import { setRankMaxDescChars } from './tools/web/rank';
import { setBackgroundToolLimits } from './background';
import { setMediaLimits } from './attachments';
import { setGroupLimits } from './groupManager';

/**
 * 把 settings 里的运行参数值推送到各模块的 config 对象。
 * 幂等：多次调用安全（用于「服务启动」与「每次 PATCH /api/settings」两个触发点）。
 */
export function syncAllRuntimeParams(): void {
	setLlmRetryConfig(settings.runtimeParams.llm);
	setLlmTimeouts(settings.runtimeParams.llm);
	setCompressConfig(settings.runtimeParams.compress);
	setFileToolLimits(settings.runtimeParams.tools.file);
	setWebToolLimits(settings.runtimeParams.tools.web);
	setMediaToolLimits(settings.runtimeParams.tools.media);
	// fetch / engines / rank 都读同一份 settings.runtimeParams.tools.web，但各模块有独立的 config 对象（避免 import 成环）
	const web = settings.runtimeParams.tools.web;
	setFetchToolLimits({ maxChars: web.maxChars, httpTimeoutMs: web.httpTimeoutMs, renderTimeoutMs: web.renderTimeoutMs });
	setEngineToolLimits({ timeoutMs: web.engineTimeoutMs });
	setRankMaxDescChars(web.maxDescChars);
	setBackgroundToolLimits(settings.runtimeParams.tools.background);
	setMediaLimits(settings.runtimeParams.media.maxBytes);
	setGroupLimits(settings.runtimeParams.group);
	// requestLog 已收归运行参数，和其余模块走同一条推送通道
	setRequestLogOptions(settings.runtimeParams.requestLog);
}

/** 服务启动时调用一次（loadSettings 之后、startHttpServer 之前） */
export function initRuntimeParams(): void {
	syncAllRuntimeParams();
}

// #region 校验（PATCH 入口用，防止非法值打爆运行时）

/**
 * 校验并就地规范化前端提交的 runtimeParams。
 * 返回 null = 合法；返回字符串 = 第一个非法字段的路径，后端据此回 400。
 *
 * 规则：必须是正数（部分允许 0）、退避数组必须非空且每项 > 0、defaultLimit ≤ maxLimit。
 * 逐字段比对默认值形状，缺失的子字段用默认值补齐（老前端只提交一部分时不至于炸）。
 */
export function normalizeRuntimeParams(value: unknown): string | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return 'runtimeParams 必须是对象';
	const input = value as Record<string, any>;
	const out: RuntimeParams = structuredCloneRuntimeParams(DEFAULT_RUNTIME_PARAMS);

	const pos = (val: unknown, path: string, fallback: number, allowZero = false): number | string => {
		if (typeof val !== 'number' || !Number.isFinite(val) || val < (allowZero ? 0 : 1)) return `${path} 必须是${allowZero ? '非负' : '正'}数`;
		return val;
	};
	const backoff = (val: unknown, path: string, fallback: number[]): number[] | string => {
		if (!Array.isArray(val) || val.length === 0 || !val.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)) return `${path} 必须是非空正数数组`;
		return [...val] as number[];
	};
	const apply = <T>(result: T | string, setter: (v: T) => void): string | null => typeof result === 'string' ? result : (setter(result as T), null);

	const llm = input.llm ?? {};
	for (const [key, val, fb, allowZero] of [
		['transientRetries', llm.transientRetries, 2, false],
		['emptyRetries', llm.emptyRetries, 8, false],
		['idleMs', llm.idleMs, 180000, false],
		['totalMs', llm.totalMs, 900000, false],
	] as [keyof typeof out.llm, unknown, number, boolean][]) {
		if (val === undefined) continue;
		const err = apply(pos(val, `runtimeParams.llm.${key}`, fb, allowZero), (v) => { (out.llm as any)[key] = v; });
		if (err) return err;
	}
	for (const key of ['transientBackoffMs', 'emptyBackoffMs'] as const) {
		const val = llm[key];
		if (val === undefined) continue;
		const err = apply(backoff(val, `runtimeParams.llm.${key}`, []), (v) => { out.llm[key] = v; });
		if (err) return err;
	}
	if (llm.totalMs !== undefined && out.llm.totalMs < out.llm.idleMs) return 'runtimeParams.llm.totalMs 不能小于 idleMs';

	const groups: [Record<string, unknown>, Record<string, number>, string][] = [
		[input.tools?.file ?? {}, out.tools.file as unknown as Record<string, number>, 'runtimeParams.tools.file'],
		[input.tools?.web ?? {}, out.tools.web as unknown as Record<string, number>, 'runtimeParams.tools.web'],
		[input.tools?.background ?? {}, out.tools.background as unknown as Record<string, number>, 'runtimeParams.tools.background'],
		[input.tools?.media ?? {}, out.tools.media as unknown as Record<string, number>, 'runtimeParams.tools.media'],
		[input.media?.maxBytes ?? {}, out.media.maxBytes as unknown as Record<string, number>, 'runtimeParams.media.maxBytes'],
		[input.compress ?? {}, out.compress as unknown as Record<string, number>, 'runtimeParams.compress'],
		[input.group ?? {}, out.group as unknown as Record<string, number>, 'runtimeParams.group'],
	];
	for (const [src, dst, prefix] of groups) {
		for (const key of Object.keys(dst)) {
			const val = src[key];
			if (val === undefined) continue;
			const err = apply(pos(val, `${prefix}.${key}`, dst[key]), (v) => { dst[key] = v; });
			if (err) return err;
		}
	}
	if (out.tools.file.defaultLimit > out.tools.file.maxLimit) return 'runtimeParams.tools.file.defaultLimit 不能大于 maxLimit';
	if (out.tools.web.searchDefaultPages > out.tools.web.searchMaxPages) return 'runtimeParams.tools.web.searchDefaultPages 不能大于 searchMaxPages';
	if (out.group.maxRounds > out.group.maxMaxRounds) return 'runtimeParams.group.maxRounds 不能大于 maxMaxRounds';

	// requestLog：两个布尔开关 + maxBytes（正数）+ level（三档枚举）
	const rl = input.requestLog ?? {};
	for (const key of ['enabled', 'dumpPayload'] as const) {
		const val = rl[key];
		if (val === undefined) continue;
		if (typeof val !== 'boolean') return `runtimeParams.requestLog.${key} 必须是布尔值`;
		out.requestLog[key] = val;
	}
	if (rl.maxBytes !== undefined) {
		const err = apply(pos(rl.maxBytes, 'runtimeParams.requestLog.maxBytes', out.requestLog.maxBytes), (v) => { out.requestLog.maxBytes = v; });
		if (err) return err;
	}
	if (rl.level !== undefined) {
		if (rl.level !== 'default' && rl.level !== 'input' && rl.level !== 'full') return "runtimeParams.requestLog.level 只能是 'default' / 'input' / 'full'";
		out.requestLog.level = rl.level;
	}

	Object.assign(value, out);	// 整段替换顶层子对象（llm / tools / media / compress / group / requestLog）
	return null;
}

/** 深拷贝默认运行参数配置（避免校验过程改动 DEFAULT_RUNTIME_PARAMS 的嵌套对象） */
function structuredCloneRuntimeParams(src: RuntimeParams): RuntimeParams {
	return {
		llm: { ...src.llm, transientBackoffMs: [...src.llm.transientBackoffMs], emptyBackoffMs: [...src.llm.emptyBackoffMs] },
		tools: {
			file: { ...src.tools.file },
			web: { ...src.tools.web },
			background: { ...src.tools.background },
			media: { ...src.tools.media },
		},
		media: { maxBytes: { ...src.media.maxBytes } },
		compress: { ...src.compress },
		group: { ...src.group },
		requestLog: { ...src.requestLog },
	};
}

// #endregion
