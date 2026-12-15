/* ==========================================================================
   上下文用量（输入框发送按钮左边的那个小面板）—— UI 侧的行组装

   算法本体在 `shared/contextUsage.ts`（前后端共用）：优先用实例最近一次主链请求的真值
   `input + output`，再加上那次调用之后新追加的消息；压缩之后只从最后一条 compress 起算。
   共用一份口径是为了让界面百分比与后端 `forceCompressContextAtRemaining` 的触发点一致。

   本文件只负责把这份数字摊成「根 Agent + 子 Agent」的行，以及讨论组主会话取哪个成员。
   ========================================================================== */

import type { AgentCtx, AgentInstance, AgentInstanceStatus } from '@shared/agent';
import { estimateContextTokens } from '@shared/contextUsage';
import type { CtxResolver } from '@mainview/logic/projection';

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

/** 单个实例的用量行；`≈` 额外受「这一轮是不是还在生成」影响（跑完后真值不带 ≈） */
function usageRowOf(instance: AgentInstance, limitOf: (modelId: string | undefined) => number | undefined, isGenerating: boolean): ContextUsageRow {
	const usage = estimateContextTokens(instance);
	const limit = limitOf(usage.model);
	return {
		agentInstanceId: instance.agentInstanceId,
		agentName: instance.agentName,
		depth: instance.depth,
		status: instance.status,
		tokens: usage.tokens,
		estimated: isGenerating || usage.estimated,
		limit,
		percent: limit && limit > 0 ? (usage.tokens / limit) * 100 : undefined,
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
