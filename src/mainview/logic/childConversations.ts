/**
 * 一句话：子会话的按需装载。监听当前会话引用了哪些子会话，然后把这些子会话补进会话列表并拉取它们的 ctx。
 *
 * 背景：父会话的界面要展示子会话的内容，就得拿到子会话的 ctx。
 * 但子会话是后端在 delegate 时才临时创建的，前端会话列表里还没有它，ctx 也没拉过。
 *
 * 做法：监听当前会话的两处线索 —— 已落盘的 childLinks，以及还在飞的工具结果
 * （overlay 里 delegate 的占位结果带着 childConversationId，出现得比 ctx 落盘更早）。
 * 一旦发现被引用的子会话，就：先补进列表（syncConversationList），再拉取 ctx（loadConversationCtx）。
 *
 * 注意：这里不管 SSE 订阅。
 * 列表补齐后，initRunController 的 effect 发现该会话的 runStatus 是 running / waiting 就会自动订阅（订阅跟着会话走，切视图也不断）。
 */

import { createEffect, createRoot } from 'solid-js';
import { state as appState, getOverlay, loadConversationCtx, syncConversationList } from '@mainview/stores';
import type { ToolResultInfo } from '@shared/agent';

/** 正在装载的子会话（effect 会被列表 / overlay 变化反复触发，别并发拉同一个） */
const loading = new Set<string>();

async function ensureChildConversation(childConversationId: string): Promise<void> {
	if (loading.has(childConversationId)) return;
	const existing = appState.conversations.find((c) => c.id === childConversationId);
	if (existing?.agentCtx) return;
	loading.add(childConversationId);
	try {
		if (!existing) await syncConversationList();	// ←这个函数就做两件事情：第一件事情是刷新会话列表
		await loadConversationCtx(childConversationId);	// ←第二件事情是拉取指定子会话的 ctx
	} finally {
		loading.delete(childConversationId);
	}
}

/**
 * 应用级 effect：当前查看的会话引用了哪些子会话，就把哪些子会话装载进 store。
 * 与 initRunController 一样交给 createRoot —— 不随任何组件卸载而消失。
 */
export function initChildConversationLoader(): void {
	createRoot(() => {
		createEffect(() => {
			const activeId = appState.activeConversationId;
			if (!activeId) return;
			const conversation = appState.conversations.find((c) => c.id === activeId);
			if (!conversation) return;
			const childIds = new Set<string>();
			for (const link of conversation.agentCtx?.childLinks ?? []) childIds.add(link.childConversationId);
			const overlay = getOverlay(activeId);
			if (overlay) {
				for (const instance of Object.values(overlay.instances)) {
					for (const message of instance.messages) {
						if (message.role !== 'tool') continue;
						const childConversationId = (message.data as ToolResultInfo | undefined)?.structured?.childConversationId;
						if (typeof childConversationId === 'string') childIds.add(childConversationId);
					}
				}
			}
			for (const childId of childIds) void ensureChildConversation(childId);
		});
	});
}
