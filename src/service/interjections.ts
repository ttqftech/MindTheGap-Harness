import type { AgentInstanceMessage, UsageEntry } from '@shared/agent';

/**
 * 插话消息的顺序归一化（纯函数，不碰 IO）。
 *
 * 背景：ctx 是真相源，但「在飞的 LLM 回复」只活在 overlay 里，要等流结束才落成一条 assistant 条目
 * （见 runner 提交点）。用户在这期间插话，插话会先于那条尚未落盘的 assistant 进到 ctx.messages 尾部；
 * 等 assistant 落盘，顺序就成了「插话 → 它本不该看到的那条回复」，既错位、又可能把 assistant 与它的
 * 工具结果拆开（工具结果是随后才写的）。讨论组主会话里成员发言是扇出补写的，同样会与插话错位。
 *
 * 做法：插话当场就追加（界面立刻可见、崩溃也不丢），之后在几个安全边界（assistant 落盘后、agentLoop 重入前、
 * 主会话扇出成员发言后）跑一遍 `normalizeInterjections()`，把每条插话**向前搬**到正确位置——
 * 越过那些「请求发起时刻早于插话发出时刻」的 assistant 整块（含其工具结果），停在第一条「有可能看到这条插话」
 * 的 assistant 之前。请求发起时刻按 `updatedAt - durationMs` 推算（与时间轴图示 `timeline.ts` 同一套推导），
 * 不新增字段。
 *
 * 边界：只负责重排已有条目、判断是否还有「没人回应的插话」；不负责决定何时续跑、也不落盘 / 广播（那是调用方的事）。
 */

/** 一条 assistant 条目对应那次 LLM 请求的发起时刻（推算，不落字段）；拿不到耗时时退回提交时刻 */
function requestStartOf(entry: AgentInstanceMessage): number {
	const usage: UsageEntry | undefined = entry.source?.usage ?? longestUsage(entry.usages);
	const durationMs = usage?.durationMs ?? 0;
	return durationMs > 0 ? entry.updatedAt - durationMs : entry.updatedAt;
}

function longestUsage(usages: UsageEntry[] | undefined): UsageEntry | undefined {
	let longest: UsageEntry | undefined;
	for (const u of usages ?? []) {
		if (!longest || (u.durationMs ?? 0) > (longest.durationMs ?? 0)) longest = u;
	}
	return longest;
}

export interface NormalizeResult {
	messages: AgentInstanceMessage[];	// 归一化后的新数组（没有插话时原样返回入参引用）
	movedIds: string[];					// 实际换了位置的插话条目 id（调用方据此决定是否落盘 + 广播 messages_reordered）
}

/**
 * 把每条插话向前搬到正确位置。
 *
 * 规则：以「非插话条目」为基准序列，每条插话插到**第一条 `requestStart >= 插话.updatedAt` 的 assistant** 之前
 * （那条请求发起时插话已在场、有可能看到它）；若没有这样的 assistant，就搬到序列末尾。
 * 因为整块越过 assistant（连同它后面的工具结果一起被甩在插话之前），不会把 assistant 与其工具结果拆开。
 *
 * ⚠️ 插话只向前搬、不会后退：能出现在插话之前的 assistant，其请求必然发起得更早（`requestStart < 插话.updatedAt`），
 * 不会被误判成目标。多条插话命中同一目标时保持它们彼此的原先后 order（按发出时刻）。
 * 幂等：再跑一次结果不变。
 */
export function normalizeInterjections(messages: AgentInstanceMessage[]): NormalizeResult {
	const interjections = messages.filter((m) => m.interjection === true);
	if (interjections.length === 0) return { messages, movedIds: [] };

	const base = messages.filter((m) => m.interjection !== true);
	// 每条插话 → 目标基准下标（base.length 表示搬到末尾）
	const byTarget = new Map<number, AgentInstanceMessage[]>();
	for (const interjection of interjections) {
		let target = base.length;
		for (let k = 0; k < base.length; k++) {
			const entry = base[k];
			if (entry.role === 'assistant' && requestStartOf(entry) >= interjection.updatedAt) { target = k; break; }
		}
		const list = byTarget.get(target);
		if (list) list.push(interjection); else byTarget.set(target, [interjection]);
	}

	const result: AgentInstanceMessage[] = [];
	for (let k = 0; k <= base.length; k++) {
		const insert = byTarget.get(k);
		if (insert) result.push(...insert);
		if (k < base.length) result.push(base[k]);
	}

	const originalIndex = new Map<AgentInstanceMessage, number>();
	messages.forEach((m, i) => originalIndex.set(m, i));
	const newIndex = new Map<AgentInstanceMessage, number>();
	result.forEach((m, i) => newIndex.set(m, i));
	const movedIds = interjections
		.filter((interjection) => originalIndex.get(interjection) !== newIndex.get(interjection))
		.map((interjection) => interjection.id);

	return { messages: result, movedIds };
}

/**
 * 是否还有「没人回应的插话」——即归一化后仍位于最后一条 assistant 之后的插话。
 *
 * 用途：LLM 给出无工具调用的收尾正文、本要走 endPath 终止时，若尾部还压着一条插话，
 * 说明这次收尾没回应用户的中途发言，应当续跑一轮（让模型看到插话再答），而不是就此结束。
 * ⚠️ 调用前要先跑 `normalizeInterjections()`，否则插话可能还错位在被它越过的 assistant 之前。
 */
export function hasUnansweredInterjection(messages: AgentInstanceMessage[]): boolean {
	let lastAssistantIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'assistant') { lastAssistantIndex = i; break; }
	}
	for (let i = lastAssistantIndex + 1; i < messages.length; i++) {
		if (messages[i].interjection === true) return true;
	}
	return false;
}
