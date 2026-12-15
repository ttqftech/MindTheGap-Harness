/**
 * Run Manager — MindTheGap-Harness
 *
 * 会话级 Runner 注册表 + 跨会话编排（子 Agent = 独立会话）。
 *
 * 为什么单独一个模块：runner 不能 import http-server（会成环），而委托 / 唤醒 / 终态通知都需要「跨会话起停 Runner」。
 * 于是注册表搬到这里，http-server 只做 HTTP 接线，runner 通过 ChildRunHooks 注入反过来调用这里。
 *
 * 三条编排链路：
 * - delegate → runner.primitiveDelegate → hooks.spawn → spawnChildRun（建子会话 + startRun）
 * - resume_* → runner.primitiveResume* → hooks.resume → resumeChildRun（子会话再开一轮 run）
 * - 子会话终态 → startRun 的 waitDone 链 → notifyParentOfTerminal → 父 runner.resolveChildConversation
 *   （父 run 已不在时退化为「直接往父 ctx 补写结果」，只补记录、不驱动任何循环）
 *
 * 取消的两种语义：
 * - 用户在 run 在飞时再发消息（startRun）：**不再顶掉旧 run**，而是把消息作为插话追加进当前 run 的上下文
 *   （与讨论组统一）；要强制重起得先显式 cancel。子会话不受影响，继续跑。
 * - 显式取消（cancelRun：停止按钮 / 删除会话 / 停机）：级联中断所有活着的子会话。
 */

import type { AgentRunRequest, AgentStreamEvent, ChildLink, ConversationRunStatus, ModelConfig } from '@shared/agent';
import type { ChildSpawnParams, ChildSpawnResult, ChildResumeParams, GroupRunHooks } from './runner';
import { AgentRunner, createRunner, message } from './runner';
import { conversations, createConversation, getConversationCtxById, settings, snapshot } from './storage';
import { listModes } from './plugins/loader';
import { logMsg } from '@shared/utils';

// #region 注册表

/**
 * 讨论组主会话的轮转协调器（groupManager 实现）在注册表里的最小表面。
 * 它不是 AgentRunner：主会话自己不跑 agentLoop，只驱动成员轮流发言；
 * 但 runStatus / cancel / waitDone 与 Runner 同形，侧栏点亮、停止按钮、停机收尾因此不用分叉。
 */
export interface GroupRunHandle {
	runStatus(): ConversationRunStatus;
	cancel(): void;
	waitDone(): Promise<void>;
}

const activeRunners = new Map<string, AgentRunner | GroupRunHandle>();	// conversationId → runner / 组协调器

/** SSE 广播由 http-server 注入（本模块不碰 HTTP，便于独立测试） */
let broadcast: (conversationId: string, event: AgentStreamEvent) => void = () => {};
/** 讨论组工具钩子由 http-server 注入（groupManager import 本模块，反向只能靠注入，避免成环） */
let groupHooks: GroupRunHooks | undefined;
/** 组关系变更广播由 http-server 注入：groupManager 只管喊一声，不碰 HTTP */
let notifyGroupChange: () => void = () => {};

export function initRunManager(deps: { broadcast: (conversationId: string, event: AgentStreamEvent) => void; groupHooks?: GroupRunHooks; onGroupChange?: () => void }): void {
	broadcast = deps.broadcast;
	groupHooks = deps.groupHooks;
	notifyGroupChange = deps.onGroupChange ?? (() => {});
}

/** 组关系落盘后通知所有连接重拉列表（Q9：不做用户隔离，所有登录连接平等） */
export function groupChanged(): void {
	notifyGroupChange();
}

/** 给 groupManager 用的广播出口（补写消息 / 组事件也要进 SSE，但它不该 import http-server） */
export function broadcastToConversation(conversationId: string, event: AgentStreamEvent): void {
	broadcast(conversationId, event);
}

export function getRunner(conversationId: string): AgentRunner | undefined {
	const runner = activeRunners.get(conversationId);
	return runner instanceof AgentRunner ? runner : undefined;
}

/** 组协调器注册 / 注销（只有 groupManager 调） */
export function registerGroupRun(conversationId: string, handle: GroupRunHandle): void {
	activeRunners.set(conversationId, handle);
}
export function unregisterGroupRun(conversationId: string, handle: GroupRunHandle): void {
	if (activeRunners.get(conversationId) === handle) activeRunners.delete(conversationId);
}

/** 有没有还活着的 run（mock 切换等场景的守卫用） */
export function hasAliveRuns(): boolean {
	for (const runner of activeRunners.values()) {
		if (runner.runStatus() !== 'stopped') return true;
	}
	return false;
}

/** 列出所有活着的 runner（id + 状态），GET /api/conversations 现算 runStatus 用 */
export function aliveRunners(): { id: string; runner: AgentRunner | GroupRunHandle }[] {
	const result: { id: string; runner: AgentRunner | GroupRunHandle }[] = [];
	for (const [id, runner] of activeRunners) {
		if (runner.runStatus() !== 'stopped') result.push({ id, runner });
	}
	return result;
}

// #endregion

// #region 起停

/**
 * 启动一轮 run（同步核心）。
 *
 * 同一会话已有活着的 run（running 或 waiting）→ **插话**：把这条消息追加进当前 run 的上下文，
 * 不开新 run、不顶掉旧的（与讨论组插话统一）。顺序归一化与「让模型回应它」由 runner 内部机制处理。
 * 只有会话空闲时才真正起一轮新 run。要强制重起，先用停止按钮 cancel 再发。
 */
export function startRun(params: AgentRunRequest): { ok: boolean; conversationId?: string; interjection?: boolean; error?: string } {
	const { conversationId } = params;

	const existing = activeRunners.get(conversationId);
	// ⚠️ 判据是「run 还活着」（running 或 waiting），不是「正在产出」：用户在 run 在飞时再发消息 = 插话，不再 cancel + 重起。
	if (existing && existing.runStatus() !== 'stopped') {
		if (existing instanceof AgentRunner) {
			existing.appendInterjection(params.userMessage, params.attachments);
			return { ok: true, conversationId, interjection: true };
		}
		// 理论上到不了这里：组内会话在 http-server 就分流去 handleGroupRun 了，注册表里不会是 GroupRunHandle。
		return { ok: false, error: '该会话正由讨论组协调，发言请走讨论组入口' };
	}

	const { runner, error } = createRunner(params, {
		onStream: (event) => broadcast(conversationId, event),
		childRuns: { spawn: spawnChildRun, resume: resumeChildRun },
		groupRuns: groupHooks,
	});
	if (!runner) {
		broadcast(conversationId, { type: 'error', timestamp: Date.now(), message: error ?? 'Agent 启动失败' });
		broadcast(conversationId, { type: 'done', timestamp: Date.now(), summary: '' });
		return { ok: false, error };
	}

	activeRunners.set(conversationId, runner);

	runner
		.run(params.userMessage, params.attachments)
		.then(() => runner.waitDone())
		.then(() => {
			if (activeRunners.get(conversationId) === runner) activeRunners.delete(conversationId);
			notifyParentOfTerminal(conversationId);
		})
		.catch((err) => {
			if (activeRunners.get(conversationId) === runner) activeRunners.delete(conversationId);
			console.error(`[RunManager] Runner ${conversationId} error:`, err);
			broadcast(conversationId, { type: 'error', timestamp: Date.now(), message: err?.message ?? String(err) });
			notifyParentOfTerminal(conversationId);
		});

	return { ok: true, conversationId };
}

/**
 * 讨论组：轮到某个成员会话发言，为它起一轮**真实 Runner**（runGroupTurn，不写 user 消息）。
 * 注册进 activeRunners ⇒ 该成员的 runStatus / SSE / ask_user 回答 / 取消 / token 账本全部沿用既有机制。
 * 终态后注销并走 notifyParentOfTerminal —— 成员若同时是别人的子会话，退化补写路径原样生效（D7）。
 * 只有 groupManager 的轮转协调器调用；调用方负责保证此刻该成员没有活着的 run。
 */
export function startGroupMemberTurn(params: AgentRunRequest, tailPrompt: string): { ok: boolean; runner?: AgentRunner; error?: string } {
	const { conversationId } = params;
	const existing = activeRunners.get(conversationId);
	if (existing && existing.runStatus() !== 'stopped') {
		return { ok: false, error: `成员会话 ${conversationId} 正在运行，无法开启组内轮次` };
	}

	const { runner, error } = createRunner(params, {
		onStream: (event) => broadcast(conversationId, event),
		childRuns: { spawn: spawnChildRun, resume: resumeChildRun },
		groupRuns: groupHooks,
	});
	if (!runner) return { ok: false, error };

	activeRunners.set(conversationId, runner);
	runner
		.runGroupTurn(tailPrompt)
		.then(() => runner.waitDone())
		.then(() => {
			if (activeRunners.get(conversationId) === runner) activeRunners.delete(conversationId);
			notifyParentOfTerminal(conversationId);
		})
		.catch((err) => {
			if (activeRunners.get(conversationId) === runner) activeRunners.delete(conversationId);
			console.error(`[RunManager] 组内轮次 ${conversationId} error:`, err);
			broadcast(conversationId, { type: 'error', timestamp: Date.now(), message: err?.message ?? String(err) });
			broadcast(conversationId, { type: 'done', timestamp: Date.now(), summary: '' });
			notifyParentOfTerminal(conversationId);
		});

	return { ok: true, runner };
}

/**
 * 用户手动触发上下文压缩。
 *
 * 会话空闲时起一个**临时 Runner**，只跑 `compressOnly()`
 * 一次独立 LLM 调用 → 落一个压缩块 → 发 `done` 让前端收尾重拉 ctx。
 * 它不进 agentLoop、不写 user 消息，也不通知父会话（不是一次终态）。
 * 会话正在跑时拒绝：压缩点必须落在完整的工具批次之后，中途插进去会切坏 tool_call 与结果的配对。
 */
export function compressConversation(conversationId: string): { ok: boolean; error?: string } {
	const existing = activeRunners.get(conversationId);
	if (existing && existing.runStatus() !== 'stopped') {
		return { ok: false, error: '当前会话正在运行，请等这一轮结束后再压缩上下文' };
	}
	const conversation = conversations[conversationId];
	if (!conversation) return { ok: false, error: '会话不存在' };
	const ctx = conversation.agentCtx;
	if (!ctx?.rootAgentInstanceId || !ctx.agentInstances[ctx.rootAgentInstanceId]) {
		return { ok: false, error: '会话还没有对话内容，无需压缩' };
	}
	if (conversation.groupId) {
		return { ok: false, error: '讨论组主会话由协调器驱动，请在成员会话里单独压缩' };
	}

	// 模型按会话自己的配置组装（与会话标题汇总同一套回落：会话配置 → 全局默认）
	const ref = conversation.chatConfig?.standardModel ?? settings.chatDefaults?.standardModel;
	const provider = settings.providers?.find((p) => p.id === ref?.providerId);
	const modelDef = provider?.models.find((m) => m.id === ref?.modelId);
	if (!provider || !modelDef) return { ok: false, error: '没有可用的模型配置，无法压缩上下文' };
	const model: ModelConfig = {
		providerId: provider.id,
		modelId: modelDef.id,
		apiFormat: provider.apiFormat,
		baseUrl: provider.baseUrl,
		fullUrl: provider.fullUrl,
		apiKey: provider.apiKey,
		customParams: { ...provider.customParams, ...modelDef.customParams },
	};
	// 老会话可能记着一个已经下架的模式；换成当前装载的任意一个，压缩提示词才读得到
	const loaded = listModes();
	const modeId = loaded.some((m) => m.id === ctx.modeId) ? ctx.modeId : loaded[0]?.id;
	if (!modeId) return { ok: false, error: '没有已装载的模式，无法压缩上下文' };

	const { runner, error } = createRunner(
		{ conversationId, userMessage: '', modeId, model, chatConfig: conversation.chatConfig },
		{ onStream: (event) => broadcast(conversationId, event), childRuns: { spawn: spawnChildRun, resume: resumeChildRun }, groupRuns: groupHooks },
	);
	if (!runner) return { ok: false, error };

	activeRunners.set(conversationId, runner);
	runner.compressOnly()
		.then(() => runner.waitDone())
		.then(() => {
			if (activeRunners.get(conversationId) === runner) activeRunners.delete(conversationId);
		})
		.catch((err) => {
			if (activeRunners.get(conversationId) === runner) activeRunners.delete(conversationId);
			console.error(`[RunManager] 压缩上下文 ${conversationId} 失败:`, err);
			broadcast(conversationId, { type: 'error', timestamp: Date.now(), message: err?.message ?? String(err) });
			broadcast(conversationId, { type: 'done', timestamp: Date.now(), summary: '' });
		});
	return { ok: true };
}

/**
 * 显式取消一个会话的 run（停止按钮 / 删除会话）：**级联**中断所有活着的子会话。
 *
 * 先停自己再停子会话：子会话的终态通知（微任务）到达时父 runner 已不在注册表里，
 * 走「直接补写父 ctx」的退化路径 —— 避免父实例在即将被取消的间隙被唤醒重入。
 */
export function cancelRun(conversationId: string): { ok: boolean; error?: string } {
	const runner = activeRunners.get(conversationId);
	if (runner) {
		runner.cancel();
		activeRunners.delete(conversationId);
	}
	const ctx = getConversationCtxById(conversationId);
	for (const link of ctx?.childLinks ?? []) {
		const childRunner = activeRunners.get(link.childConversationId);
		if (childRunner && childRunner.runStatus() !== 'stopped') {
			cancelRun(link.childConversationId);
			// 级联停掉的子会话没有「前端本地 endRun」那一路（用户点的是父会话的停止按钮），
			// 而 cancel() 只发 agent_end 不发 done —— 补一条 done，前端才能按会话收尾重拉 ctx
			broadcast(link.childConversationId, { type: 'done', timestamp: Date.now(), summary: '用户取消' });
		}
	}
	if (!runner) return { ok: false, error: `No running agent for conversation ${conversationId}` };
	return { ok: true };
}

/** 停机 / 退场：停掉所有 run（不级联、不通知 —— 每个 runner 都会被停到） */
export function cancelAllRunners(): number {
	let count = 0;
	for (const [id, runner] of activeRunners) {
		try {
			runner.cancel();
			count++;
		} catch (e) {
			console.error(`[RunManager] 取消 ${id} 失败:`, e);
		}
	}
	activeRunners.clear();
	if (count > 0) logMsg(`[RunManager] 已停止 ${count} 个进行中的会话`);
	return count;
}

// #endregion

// #region 子会话编排（注入给 runner 的钩子）

/** delegate：建一个子会话并立刻开跑。同步返回子会话 id 与根实例 id（run() 在首个 await 前就建好根实例） */
function spawnChildRun(params: ChildSpawnParams): ChildSpawnResult {
	const parentConversation = conversations[params.parentConversationId];
	if (!parentConversation) return { error: `父会话不存在: ${params.parentConversationId}` };

	const title = params.title.trim() || params.task.replace(/\s+/g, ' ').trim().slice(0, 30) || '子任务';
	const child = createConversation({
		folderId: parentConversation.folderId,
		title,
		modeId: params.modeId,
		chatConfig: snapshot(parentConversation.chatConfig),
		rootAgentId: params.agentId,
		parentConversationId: params.parentConversationId,
	});

	const result = startRun({
		conversationId: child.id,
		userMessage: `[来自父 Agent 的任务]\n${params.task}`,
		modeId: params.modeId,
		runningDir: params.runningDir,
		model: params.model,
		params: params.vars,
		chatConfig: snapshot(child.chatConfig),
		depthOffset: params.depthOffset,
		parentAgentInstanceId: params.parentAgentInstanceId,
	});
	if (!result.ok) return { error: result.error ?? '子会话启动失败' };

	const childCtx = getConversationCtxById(child.id);
	const childAgentInstanceId = childCtx?.rootAgentInstanceId;
	if (!childAgentInstanceId) return { error: '子会话根实例未创建' };
	return { childConversationId: child.id, childAgentInstanceId };
}

/** resume_*：让子会话再开一轮 run。子会话还活着时拒绝（它自己在跑，不需要父 Agent 恢复） */
function resumeChildRun(params: ChildResumeParams): { ok: boolean; error?: string } {
	const childConversation = conversations[params.childConversationId];
	if (!childConversation) return { ok: false, error: `子会话不存在: ${params.childConversationId}` };
	const existing = activeRunners.get(params.childConversationId);
	if (existing && existing.runStatus() !== 'stopped') {
		return { ok: false, error: '子会话正在运行（或在等待用户回答），无需恢复' };
	}

	if (params.wakeUp) {
		const ctx = childConversation.agentCtx;
		const root = ctx?.agentInstances[ctx.rootAgentInstanceId];
		root?.messages.push(message({
			role: 'system',
			content: '本 Agent 被父 Agent 重新唤醒。此前的工作记录仍然有效，请在此基础上继续。',
		}));
	}

	const result = startRun({
		conversationId: params.childConversationId,
		userMessage: params.userMessage,
		modeId: params.modeId,
		runningDir: params.runningDir,
		model: params.model,
		params: params.vars,
		chatConfig: snapshot(childConversation.chatConfig),
		depthOffset: params.depthOffset,
		parentAgentInstanceId: params.parentAgentInstanceId,
	});
	return result.ok ? { ok: true } : { ok: false, error: result.error };
}

// #endregion

// #region 终态通知

/**
 * 会话 run 结束后，若它是某个父会话委托出去的子会话，把终态回填给父实例。
 *
 * - 父 runner 还活着 → resolveChildConversation：回填 + 唤醒父实例（失败 / 中断 = 失败结果，父继续跑）；
 * - 父 run 已结束 → 直接往父 ctx 补写工具结果（只补记录，不驱动循环）。
 *
 * ⚠️ 只在根实例处于终态时通知：startRun 顶掉旧 run 后旧链也会走到这里，
 *    那时根实例已是新 run 的 running —— 跳过，等新一轮跑完再通知。
 *
 * ⚠️ 删除会话时必须在 `delete conversations[id]` **之前**显式调一次本函数：
 *    cancel 触发的通知是微任务，落在删除之后就读不到这会话了，父实例会永远等下去。
 */
export function notifyParentOfTerminal(childConversationId: string): void {
	const childConversation = conversations[childConversationId];
	const parentConversationId = childConversation?.parentConversationId;
	if (!parentConversationId) return;
	const childCtx = childConversation?.agentCtx;
	const childRoot = childCtx?.agentInstances[childCtx.rootAgentInstanceId];
	if (!childRoot) return;
	if (childRoot.status !== 'succeeded' && childRoot.status !== 'failed' && childRoot.status !== 'interrupted') return;

	const summary = childRoot.summaries?.[childRoot.summaries.length - 1] ?? childRoot.interruptReason ?? '(无总结)';
	const parentRunner = activeRunners.get(parentConversationId);
	// 讨论组主会话注册的是协调器（GroupRunHandle），没有 resolveChildConversation —— 走下面的退化补写路径（D7）
	if (parentRunner instanceof AgentRunner && parentRunner.runStatus() !== 'stopped') {
		parentRunner.resolveChildConversation(childConversationId, { status: childRoot.status, summary });
		return;
	}

	// 父 run 不在：直接补写父 ctx 里的工具结果（代理写入自动防抖落盘）
	const parentCtx = getConversationCtxById(parentConversationId);
	const link: ChildLink | undefined = parentCtx?.childLinks?.findLast((candidate) => candidate.childConversationId === childConversationId);
	if (!parentCtx || !link) return;
	const holder = Object.values(parentCtx.agentInstances).find((instance) => instance.messages.some((m) => m.role === 'tool' && m.toolCallId === link.callId));
	const entry = holder?.messages.find((m) => m.role === 'tool' && m.toolCallId === link.callId);
	if (!holder || !entry) return;

	const success = childRoot.status === 'succeeded';
	entry.content = `<delegate_meta>agentId=${link.agentId}, agentName=${link.agentName}, conversationId=${childConversationId}, status=${childRoot.status}</delegate_meta>\n<result>${summary}</result>`;
	entry.kind = 'tool_result';
	entry.data = {
		success,
		structured: { childConversationId, childAgentInstanceIds: [link.childAgentInstanceId], status: 'done' },
		...(success ? {} : { error: summary }),
	};
	entry.updatedAt = Date.now();
	holder.pendingCallIds = (holder.pendingCallIds ?? []).filter((id) => id !== link.callId);
	holder.lastUpdatedAt = Date.now();
	parentCtx.updatedAt = Date.now();
}

// #endregion
