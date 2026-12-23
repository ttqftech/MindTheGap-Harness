/* ==========================================================================
   一轮 run 的控制器

   ⚠️ 这里是「一轮 run」的唯一入口，**不 import 任何 UI 模块**：
     - per-conversation 的 SSE 订阅集合
     - SSE 事件 → 在飞 overlay 的翻译表
     - beginRun / endRun
     - 发起 / 停止 / 回答提问

   由组件（ChatView、标题栏菜单、全局快捷键）调用。

   ⚠️ 「有没有 run 在飞」**不在这里**：那是 per-conversation 的运行态，由后端经
     ConversationMeta.runStatus（三态 running / waiting / stopped）下发，store 按会话存。
     以前这里有过全局布尔量，结果「某个任务在跑时切换任意一项都会把它点亮」—— 别再加回来。
   ========================================================================== */

import { createEffect, createRoot } from 'solid-js';
import * as agentBridge from '@mainview/bridges/agentBridge';
import {
	state as appState,
	actions,
	loadConversationCtx,
	overlayActions,
	runErrorActions,
	streamTickActions,
	todoListActions,
	markConversationUnread,
} from '@mainview/stores';
import type { OverlayCtx } from '@mainview/logic/projection';
import type { AgentInstanceMessage, AgentStreamEvent, ChatConfig, LlmAttachmentRef, ModelConfig, ParamValue, ToolResult, UsageEntry } from '@shared/agent';

// #region 订阅集合

const sources = new Map<string, () => void>();	// conversationId → 取消订阅函数
const handlers = new Map<string, (event: AgentStreamEvent) => void>();	// conversationId → 当前注册的事件处理器（subscribe 换 handler 时更新）
/**
 * conversationId → 这条 SSE **真的建连了吗**（底层 EventSource 的 `onopen` 已到）。
 *
 * ⚠️ 「已订阅」≠「已就绪」。`initRunController` 的 effect 会在 runStatus 变成 running/waiting 时
 * 抢先替该会话建订阅，而 EventSource 建连是异步的；此时若把 onOpen 直接回调，`beginRun` 会立刻
 * 发 run，后端紧接着发出的头几条事件（**只有 `agent_start` 携带用户那条消息**）就永久丢了 ——
 * 表现是「在飞期间始终看不到自己刚发的那条消息，停下来才出现」（2026-10-27 实测）。
 */
const opened = new Set<string>();
/** 建连之前登记的回调：真 onopen 时统一触发 */
const openWaiters = new Map<string, Array<() => void>>();

/** 当前在监听的全部会话 id（供调试用） */
export function subscribedConversationIds(): string[] {
	return Array.from(sources.keys());
}

/**
 * 订阅某个会话的 SSE 流。
 *
 * @param onOpen  建连回调。调用方用它来「等连接真的建立再发 run」——
 *                后端在连接建立前发出的头几条事件（含 `agent_start`）不会重放，
 *                丢了的话在飞期间界面一片空白。
 *                **已建连**时立即触发；**已订阅但还在连**时排队，等底层 onopen 再触发。
 */
export function subscribe(
	conversationId: string,
	handler: (event: AgentStreamEvent) => void,
	onOpen?: () => void,
): void {
	handlers.set(conversationId, handler);
	if (onOpen) {
		if (opened.has(conversationId)) onOpen();
		else {
			const queue = openWaiters.get(conversationId) ?? [];
			queue.push(onOpen);
			openWaiters.set(conversationId, queue);
		}
	}
	if (sources.has(conversationId)) return;
	const unsub = agentBridge.subscribeStream(
		conversationId,
		(event) => handlers.get(conversationId)?.(event),
		() => {
			// 真的通了：唤醒所有在等建连的调用方
			opened.add(conversationId);
			const queue = openWaiters.get(conversationId) ?? [];
			openWaiters.delete(conversationId);
			for (const cb of queue) cb();
		},
		() => {
			// ⚠️ SSE 连接断开：如果 runStatus 仍为 running/waiting，说明后端已不再推送
			//   但前端还卡在「运行中」（服务崩溃 / 网络断开等），需要兜底收尾（2026-09-22 加）。
			//   用 setTimeout 延迟检查：EventSource onerror 在正常重连时也会触发，
			//   给它一点时间重连，如果 runStatus 仍是 alive 再收尾。
			setTimeout(() => {
				const conv = appState.conversations.find((c) => c.id === conversationId);
				if (conv?.runStatus === 'running' || conv?.runStatus === 'waiting') {
					runErrorActions.set(conversationId, 'SSE 连接断开，运行已中止');
					void endRun(conversationId);
				}
			}, 5000);
		},
	);
	sources.set(conversationId, unsub);
}

/** 停止监听某个会话。run 结束 / 等待用户响应时调用。 */
export function unsubscribe(conversationId: string): void {
	handlers.delete(conversationId);
	opened.delete(conversationId);
	openWaiters.delete(conversationId);
	const unsub = sources.get(conversationId);
	if (unsub) {
		unsub();
		sources.delete(conversationId);
	}
}

/** 应用退出时清干净（订阅是应用级的，正常退出不需要显式调；留着给调试 / 热重载） */
export function unsubscribeAll(): void {
	for (const unsub of sources.values()) unsub();
	sources.clear();
	handlers.clear();
	opened.clear();
	openWaiters.clear();
}

// #endregion

// #region SSE → 在飞 overlay

/**
 * 把一条 SSE 事件翻译成「ctx 形状」的在飞条目（翻译表见设计稿 §5.3）。
 */
function applyEvent(draft: OverlayCtx, event: AgentStreamEvent): void {
	/** 该实例的条目列表（不存在就建） */
	const messagesOf = (instanceId: string): AgentInstanceMessage[] => {
		const inst = draft.instances[instanceId] ?? (draft.instances[instanceId] = { messages: [] });
		return inst.messages;
	};

	/** 工具结果的展示文本（失败时把错误也带上） */
	/**
	 * 按 id 认领条目：已经有 → 就地更新；没有 → 按 `seed` 建一条追加到末尾。
	 * 追加顺序即 ctx 里的顺序（事件按时间到达，同一个 id 只会建一次），所以这份增量与后端那份 ctx 拼起来天然同源。
	 */
	const entryOf = (instanceId: string, messageId: string, seed: () => AgentInstanceMessage): AgentInstanceMessage => {
		const messages = messagesOf(instanceId);
		const existing = messages.find((m) => m.id === messageId);
		if (existing) {
			// 讨论组镜像事件带发言人：流式期间主会话就显示对的头部，落盘后 message_appended 带同样的字段盖过来
			if (event.speaker) existing.speaker = event.speaker;
			return existing;
		}
		const created = seed();
		if (event.speaker) created.speaker = event.speaker;
		messages.push(created);
		return created;
	};

	// done / error 已在 handleStreamEvent 里提前返回，但这里仍要防一手类型（它们没有 agentInstanceId）
	const instanceId = 'agentInstanceId' in event ? event.agentInstanceId ?? '' : '';
	switch (event.type) {
		case 'message_appended': {
			// 讨论组补写（groupManager.appendEntry）：一条**已提交**的完整条目，按后端 id 认领。
			// 用户发言在发送瞬间已本地乐观种过（seedUserMessage，local- 占位 id）——
			// 主会话没有 agent_start 来改写它，就在这里认领，避免同一句话出现两颗气泡。
			const messages = messagesOf(instanceId);
			const incoming = event.entry;
			const existing = messages.find((m) => m.id === incoming.id);
			if (existing) {
				Object.assign(existing, incoming);
				break;
			}
			if (incoming.role === 'user') {
				const seeded = messages.find((m) => m.id.startsWith('local-') && m.role === 'user'
					&& (incoming.content === m.content || incoming.content.endsWith(m.content)));
				if (seeded) {
					Object.assign(seeded, incoming);
					break;
				}
			}
			messages.push({ ...incoming });
			break;
		}
		case 'agent_start': {
			messagesOf(instanceId);
			draft.meta[instanceId] = {
				agentInstanceId: instanceId,
				agentId: event.agentId,
				agentName: event.agentName,
				parentAgentInstanceId: event.parentAgentInstanceId,
				depth: event.depth,
				status: 'running',
				task: event.task,
				startedAt: event.timestamp,
			};
			if (!event.parentAgentInstanceId) draft.rootAgentInstanceId = instanceId;
			// 首条 user 条目 = 该实例的任务（与 ctx 里的形态一致）
			const content = event.parentAgentInstanceId ? `[来自父 Agent 的任务]\n${event.task ?? ''}` : (event.task ?? '');
			const messages = messagesOf(instanceId);
			const existing = messages.find((m) => m.id === event.messageId);
			if (existing) {
				existing.content = content;
				existing.attachments = event.attachments;
				existing.updatedAt = event.timestamp;
			} else {
				// 发送时已经本地乐观种过一条（`seedUserMessage`），它还没有后端 id ——
				// 直接把这条改写成后端的 id，避免同一句用户的话出现两颗气泡。
				const seeded = messages.find((m) => m.role === 'user');
				if (seeded) {
					seeded.id = event.messageId;
					seeded.content = content;
					seeded.attachments = event.attachments;
					seeded.updatedAt = event.timestamp;
				} else {
					messages.push({ id: event.messageId, role: 'user', content, attachments: event.attachments, updatedAt: event.timestamp });
				}
			}
			break;
		}
		case 'text': {
			const entry = entryOf(instanceId, event.messageId, () => ({ id: event.messageId, role: 'assistant', content: '', updatedAt: event.timestamp }));
			entry.content += event.chunk;
			entry.updatedAt = event.timestamp;
			break;
		}
		case 'reasoning': {
			const entry = entryOf(instanceId, event.messageId, () => ({ id: event.messageId, role: 'assistant', content: '', updatedAt: event.timestamp }));
			entry.reasoningContent = (entry.reasoningContent ?? '') + event.chunk;
			entry.updatedAt = event.timestamp;
			break;
		}
		case 'tool_start': {
			// 工具调用挂在**产生它的那次 LLM 调用**（同一个 messageId）上，不再另起条目
			const entry = entryOf(instanceId, event.messageId, () => ({ id: event.messageId, role: 'assistant', content: '', updatedAt: event.timestamp }));
			if (!entry.toolCalls) entry.toolCalls = [];
			if (!entry.toolCalls.some((c) => c.id === event.callId)) {
				entry.toolCalls.push({
					id: event.callId,
					type: 'function',
					function: { name: event.toolName, arguments: JSON.stringify(event.args ?? {}) },
				});
			}
			entry.updatedAt = event.timestamp;
			break;
		}
		case 'tool_end': {
			/**
			 * 工具结果按 id 写。同一 id 会来两次：`delegate` / `resume_*` 先发「占位」，等子实例全部终态后再来一次「终态」——两次走同一条「有则改、无则建」的分支。
			 *
			 * ⚠️ **「无则建」是正常路径，不是异常**：`tool_start` 只往 assistant 条目上挂了 `toolCalls`，overlay 里并没有对应的 `role:'tool'` 条目，所以第一次 `tool_end` 一定是「找不到」。
			 *    （2026-09-15：早先这里写的是「找不到就抛错」，而 SSE 回调外面还有一层 try/catch 把异常吞掉，于是每条工具结果都被丢掉，工具行一直停在「执行中…」。）
			 */
			const data = { success: event.result.success, structured: event.result.structured, attachments: event.result.attachments, error: event.result.error };
			const entry = entryOf(instanceId, event.messageId, () => ({
				id: event.messageId,
				role: 'tool',
				content: '',
				toolCallId: event.callId,
				kind: 'tool_result',
				data,
				updatedAt: event.timestamp,
			}));
			entry.content = event.result.success ? event.result.content ?? '' : `[工具执行失败] ${event.result.error ? `${event.result.error}\n${event.result.content ?? ''}` : ''}`.trim();
			entry.kind = 'tool_result';
			entry.data = data;
			entry.updatedAt = event.timestamp;
			break;
		}
		case 'usage': {
			const data: UsageEntry = {
				seq: event.seq ?? 0,
				round: event.round,
				purpose: event.purpose ?? 'agent_loop',
				model: event.model ?? '',
				logId: event.logId,
				input: event.tokens.input,
				output: event.tokens.output,
				cached: event.tokens.inputCached,
				total: event.tokens.total,
				durationMs: event.durationMs ?? 0,
				firstChunkMs: event.firstChunkMs,
			};
			// 反思的账记在那条 reflection 条目上，其余记在产生它的 assistant 条目上
			const isReflection = event.purpose === 'reflection';
			const entry = entryOf(instanceId, event.messageId, () => isReflection
				? { id: event.messageId, role: 'system', content: '', uiOnly: true, kind: 'reflection', data: { remaining: 0 }, updatedAt: event.timestamp }
				: { id: event.messageId, role: 'assistant', content: '', updatedAt: event.timestamp });
			entry.usages = [...(entry.usages ?? []), data];
			entry.updatedAt = event.timestamp;
			break;
		}
		case 'reflection_start': {
			entryOf(instanceId, event.messageId, () => ({
				id: event.messageId,
				role: 'system',
				content: '',
				uiOnly: true,
				kind: 'reflection',
				data: { remaining: event.remaining },
				updatedAt: event.timestamp,
			}));
			break;
		}
		case 'reflection_chunk': {
			const refl = entryOf(instanceId, event.messageId, () => ({
				id: event.messageId,
				role: 'system',
				content: '',
				uiOnly: true,
				kind: 'reflection',
				data: { remaining: 0 },
				updatedAt: event.timestamp,
			}));
			refl.content += event.chunk;
			refl.updatedAt = event.timestamp;
			break;
		}
		case 'compress_start': {
			// 压缩块先在 overlay 里占位，压缩 LLM 的边输出就往这同一条上追加；
			// 落盘时后端的 message_appended 按 id 把完整条目（含 usages / compress 前缀）盖过来。
			entryOf(instanceId, event.messageId, () => ({
				id: event.messageId,
				role: 'system',
				content: '',
				uiOnly: true,
				kind: 'compress',
				compress: { system: '', result: '', trigger: event.trigger },
				updatedAt: event.timestamp,
			}));
			break;
		}
		case 'compress_chunk': {
			const entry = entryOf(instanceId, event.messageId, () => ({
				id: event.messageId,
				role: 'system',
				content: '',
				uiOnly: true,
				kind: 'compress',
				compress: { system: '', result: '', trigger: 'manual' as const },
				updatedAt: event.timestamp,
			}));
			entry.content += event.chunk;
			entry.updatedAt = event.timestamp;
			break;
		}
		case 'client_tool_call': {
			// ask_user 挂起：tool_end 事件会带占位结果（含 structured.askUserStatus），不再需要额外消息
			break;
		}
		case 'agent_end': {
			const meta = draft.meta[instanceId];
			if (meta) meta.status = event.status;
			break;
		}
		default:
			break;
	}
}

// #endregion

// #region 事件分发

/** 刷新任务清单面板（按会话隔离：跑完的会话不会把清单写进当前视图） */
const refreshTodoList = async (conversationId: string) => {
	const list = await agentBridge.getTodoList(conversationId);
	todoListActions.set(conversationId, list);
};

/**
 * 本轮已经补拉过一次 ctx 的会话。
 *
 * 为什么要记录这个：
 * 新会话发第一句时，前端本地还没有 agentCtx —— 首条 system prompt 是后端起跑后才写进 messages[0] 的，SSE 不下发它。于是生成中的上下文用量只估到用户消息 + 在飞正文，漏掉 system prompt。
 * 因此需借「第一个流式 chunk」这个请求已发出的时点补拉一次 ctx；这里记录哪些会话已经补拉过一次。
 */
const ctxPrimed = new Set<string>();

const handleStreamEvent = (conversationId: string, event: AgentStreamEvent) => {
	// 组关系广播是全局事件：它落到 per-conversation 订阅上时不能走下面的 runStatus 刷新，
	// 否则一次建组会把这个会话误标成 running。真正的同步由 groupChanges.ts 的常驻订阅负责。
	if (event.type === 'groups_changed') return;
	// 插话被归一化搬到正确位置：重排不是增量能表达的，重拉一次 ctx 让已提交消息按新顺序归位
	// （在飞 overlay 仍按 id 合并，不受影响）；它也不代表 runStatus 变化，提前返回别去刷运行态。
	if (event.type === 'messages_reordered') {
		void loadConversationCtx(conversationId, true);
		return;
	}
	if (event.type === 'done') {
		void refreshTodoList(conversationId);
		void endRun(conversationId);
		return;
	}
	if (event.type === 'error') {
		// 运行期错误已落进 ctx 的 notice，重拉后由投影就地渲染；这里只兜「ctx 里没有对应消息」的框架级失败（Agent 启动失败 / run 顶层抛错）。
		runErrorActions.set(conversationId, event.message);
		void endRun(conversationId);
		return;
	}
	// 待办清单只由 todo_list_write 改，工具结果里自带改后的全文，此处用户更新侧边栏。
	// ⛔ 只在 done 时 refreshTodoList 不够 —— 流式期间清单一直停在旧内容，run 若挂起等用户 / 没走到 done，就只剩刷新页面重新加载 ctx 才能看到新清单。
	if (event.type === 'tool_end' && event.toolName === 'todo_list_write') {
		const next = event.result.structured?.todoList;
		if (typeof next === 'string') todoListActions.set(conversationId, next);
	}
	// ⚠️ runStatus 是 per-conversation 的：这里刷新的是 `conversationId` 自己那份，
	//   不是「当前查看的会话」——所以切到 B 之后 A 的事件只会让 A 的状态保持新鲜，
	//   不会把 B 的运行态冲掉（旧实现的 setIsGenerating 是组件本地状态，会串场）。
	if (event.type === 'message_appended') {
		// 讨论组补写：已提交的消息，**不代表该会话有 run 在飞**（收到别人发言的分会话多半是空闲的），
		// 不能走下面的 setConversationRunStatus('running')。条目进 overlay 即可：
		// mergeOverlayCtx 会按 id 与 committed ctx 去重，endRun 重拉后自然归位。
		overlayActions.produce(conversationId, (draft) => applyEvent(draft, event));
		streamTickActions.bump(conversationId);
		return;
	}
	if (event.type === 'client_tool_call') {
		// ask_user 挂起：本轮还没结束（实例在等用户），但不再主动产出 ⇒ waiting
		actions.setConversationRunStatus(conversationId, 'waiting');
	} else if (event.type === 'tool_end' && event.toolName === 'ask_user') {
		// ask_user 的 tool_end 紧跟 client_tool_call 之后发出，此时实例仍在等用户，
		// 不能把 waiting 冲回 running（否则 UI 会显示"运行中"而非"等待输入"）
	} else {
		actions.setConversationRunStatus(conversationId, 'running');
	}
	overlayActions.produce(conversationId, (draft) => applyEvent(draft, event));
	if ((event.type === 'text' || event.type === 'reasoning') && !ctxPrimed.has(conversationId)) {
		ctxPrimed.add(conversationId);
		void loadConversationCtx(conversationId);
	}
	// 给这个会话的在飞内容打拍子（渲染侧只读「当前查看的那份」的 tick，别的会话在飞不会牵动它）
	streamTickActions.bump(conversationId);
};

// #endregion

// #region 一轮 run 的开始与结束

// 生命周期只有两个动作：
//   beginRun —— 清空 overlay（清掉上一轮的残留）后建订阅
//   endRun   —— 重拉 ctx（拿「已提交」的内容）+ 清空 overlay
// 中间不重拉：§6 决定了「在飞」的内容不在 ctx 里，靠 overlay 呈现即可。

/** `seedUser = false` 给手动压缩用：它没有用户发言，不该种一条空气泡 */
const beginRun = async (conversationId: string, userMessage: string, seedUser = true) => {
	// ⚠️ 订阅**跟着会话走**，不跟着视图走：这里只负责「这一轮」的订阅，
	//   不清掉其它会话的订阅 —— 否则切到 B 时会把 A 的 SSE 也关掉，A 的在飞内容就彻底丢了。
	runErrorActions.clear(conversationId);
	overlayActions.clear(conversationId);
	ctxPrimed.delete(conversationId);
	// 清空之后立刻把用户这条消息摆上去：自己刚发的话不该等后端回话才出现
	if (seedUser) seedUserMessage(conversationId, userMessage);
	streamTickActions.bump(conversationId);
	actions.setConversationRunStatus(conversationId, 'running');
	// ⚠️ 必须**等 SSE 连接真的建立**再返回：EventSource 建连要几百 ms，而调用方紧接着就发 run，后端在连接建立前发出的头几条事件（含 `agent_start`）不会重放，会永久丢失。
	// 丢了 `agent_start` 的后果：overlay 没有 `rootAgentInstanceId`，在飞期间`foldCtxToRenderTree()` 找不到根实例直接返回 null ⇒ 界面上既看不到用户那条消息、也看不到任何内容（2026-09-15 实测：overlay 里只有后续事件，整轮一片空白）。
	// 超时兜底：连不上也照常返回，宁可丢事件也不能把「发送」卡死。
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, 2000);
		subscribe(
			conversationId,
			(event) => handleStreamEvent(conversationId, event),
			() => {
				clearTimeout(timer);
				resolve();
			},
		);
	});
};

const endRun = async (conversationId: string) => {
	// run 结束：停止监听（后端不再推送）。订阅是 per-conversation 的，关掉这个不会影响其它会话。
	unsubscribe(conversationId);
	overlayActions.clear(conversationId);
	// ⚠️ 这里必须**显式**收尾：runStatus 是后端「活着才下发」的运行态，结束时列表接口里没有这个键，
	//   光靠 loadConversationCtx 的 meta 刷新清不掉本地那份 running（见 store 的 refreshConversationMeta 注释）。
	actions.setConversationRunStatus(conversationId, 'stopped');

	/** 用户正在查看的会话是不是该会话的祖先（子会话内联渲染在祖先视图里，跑完不算「还没看」） */
	function isViewingAncestor(conversationId: string): boolean {
		const activeId = appState.activeConversationId;
		if (!activeId) return false;
		let parentId = appState.conversations.find((c) => c.id === conversationId)?.parentConversationId;
		while (parentId) {
			if (parentId === activeId) return true;
			parentId = appState.conversations.find((c) => c.id === parentId)?.parentConversationId;
		}
		return false;
	}
	/** 用户正在查看的会话是不是该会话所在讨论组的**主会话**（成员发言会扇出到主会话，看主会话就等于看过了） */
	function isViewingGroupMain(conversationId: string): boolean {
		const activeId = appState.activeConversationId;
		if (!activeId) return false;
		const conv = appState.conversations.find((c) => c.id === conversationId);
		if (!conv?.groupId || conv.groupRole !== 'member') return false;
		const active = appState.conversations.find((c) => c.id === activeId);
		return !!active && active.groupId === conv.groupId && active.groupRole === 'main';
	}
	// ⚠️ 跑完了但用户没在看这个会话 → 标未读（侧边栏绿点，点开即清）。
	//   本来就在这个会话的不标：内容就在眼前，等于已经看过了。
	//   子会话　　　　　　不标：用户正看着它的祖先会话时，它的内容内联渲染在祖先视图里，同样等于看过了。
	//   讨论组成员　　　　不标：用户停在组的主会话时，成员的发言已由后端扇出到主会话视图里，也等于看过了。
	if (conversationId !== appState.activeConversationId && !isViewingAncestor(conversationId) && !isViewingGroupMain(conversationId)) markConversationUnread(conversationId);
	// 重拉 ctx（拿「已提交」的内容）+ 刷新 meta（标题 / updatedAt 以后端为准）
	await loadConversationCtx(conversationId, true);
};

/**
 * 会话被**删除**后的彻底清理：停订阅 + 清掉它全部 per-conversation 在飞状态。
 *
 * 为什么不能靠 `done` 收尾：后端 `cancelRun` 只给被级联停掉的**子会话**补 `done`，
 * 对被直接取消 / 删除的会话本身只发 `agent_end`（见 runManager.cancelRun）；而前端
 * `deleteConversation` 也只把会话从列表里摘掉、不做本地 endRun。两头都不管 ⇒ 订阅一直挂着。
 * 由 `initRunController` 的列表 effect 兜底：会话从列表消失即清理（列表唯一的删除来源就是 deleteConversation）。
 */
function purgeConversation(conversationId: string): void {
	unsubscribe(conversationId);	// 走 `unsubscribe` + 清 store，**不走 endRun** —— endRun 会 `loadConversationCtx(force)` 去重拉一个已经被删掉的会话（后端 404），还会误标未读。
	overlayActions.clear(conversationId);
	runErrorActions.clear(conversationId);
	streamTickActions.clear(conversationId);
	todoListActions.clear(conversationId);
}

/**
 * 把自己的这条消息**先**摆到在飞 overlay 里。
 *
 * 在飞内容不该等后端回话：`agent_start` 是唯一携带用户原话的事件，它要等 SSE 建连 + POST +
 * 后端装载模式之后才回来（几百 ms 起）。这段时间界面上什么都没有，用户会以为「没发出去」；
 * 而一旦这条事件丢了（建连超时兜底，见 beginRun），自己的消息就整轮都不出现。
 *
 * ⚠️ 只有**已有根实例**的会话能种：全新会话此刻还没有 `rootAgentInstanceId`，
 *    那条消息只能等 `agent_start` 把它带出来。
 */
function seedUserMessage(conversationId: string, text: string): void {
	const rootId = appState.conversations.find((c) => c.id === conversationId)?.agentCtx?.rootAgentInstanceId;
	if (!rootId) return;
	overlayActions.produce(conversationId, (draft) => {
		const instance = draft.instances[rootId] ?? (draft.instances[rootId] = { messages: [] });
		draft.meta[rootId] = { ...(draft.meta[rootId] ?? {}), status: 'running' };	// 按下发送的这一刻就切 running：等 agent_start 回来之前，committed ctx 仍是上一轮的`succeeded`，组标题会短暂显示「已完成」。agent_start 到达时会用完整 meta 覆盖它。
		const tail = instance.messages[instance.messages.length - 1];
		if (tail?.role === 'user' && tail.content === text) return;
		// 这里是前端唯一还会自己取时间的地方：它是「用户按下发送」这一刻，后端此刻还没有任何事件能对上它。
		// 紧接着的 `agent_start` 会用后端时间把它覆盖掉（见 applyEvent）。
		// ⚠️ id 是临时占位： `agent_start` 带着后端那条用户消息的 id 到达时会就地改写成它，二者不会并存。
		instance.messages.push({ id: seedMessageId(), role: 'user', content: text, updatedAt: Date.now() });
	});
}

/** 本地乐观种的条目 id（`agent_start` 到达后会被后端 id 顶掉） */
let localSeq = 0;
function seedMessageId(): string {
	return `local-${++localSeq}`;
}

// #endregion

// #region 对外：发起 / 停止 / 回答提问

export interface StartRunParams {
	conversationId: string;
	userMessage: string;
	modeId: string;
	runningDir?: string;
	model: ModelConfig;
	attachments?: LlmAttachmentRef[];
	params?: Record<string, ParamValue>;	// Composer 下方动态表单的选择（覆盖 mode.json 的 params 默认值），见 shared/modeParams.ts
	chatConfig?: ChatConfig;	// 本轮生效的聊天配置，后端开跑时固化进该会话的 ctx.json
}

/**
 * 发起一轮 run：建订阅 → 发请求 → 失败时兜底收尾。
 *
 * 成功时不收尾 —— 后面还有一串 SSE 事件，收到 `done` 才 endRun。
 */
export async function startRun(params: StartRunParams): Promise<void> {
	const conversationId = params.conversationId;
	// run 在飞时再发消息 = **插话**（普通会话与讨论组统一）：后端只把消息追加进当前 run 的上下文，不起新 run。
	// 不能 beginRun —— 它会清掉在飞 overlay；补写的消息经既有订阅的 message_appended 到达。
	const conv = appState.conversations.find((c) => c.id === conversationId);
	const isAlive = (c: typeof conv) => c?.runStatus === 'running' || c?.runStatus === 'waiting';
	// ⚠️ 组的 run 注册在**主会话**名下，成员会话自己的 runStatus 多半不是 alive；
	//    组内（无论看的是主会话还是成员会话）一律按主会话判，才不会在插话时误起 beginRun
	//    （它会清掉在飞 overlay 并把成员会话标成 running）。普通会话按自己判。
	const mainAlive = !!conv?.groupId && appState.conversations.some(
		(c) => c.groupId === conv.groupId && c.groupRole === 'main' && isAlive(c),
	);
	const maybeInterjection = !!conv && (conv.groupId ? mainAlive : isAlive(conv));
	if (!maybeInterjection) {
		// ⚠️ beginRun 里也会设一次，这里早设是为了「发请求还没建连」这段极短窗口
		//   也能立刻看到「运行中」（否则用户点了发送会感觉没反应）。
		actions.setConversationRunStatus(conversationId, 'running');
		await beginRun(conversationId, params.userMessage);
	}
	try {
		const result = await agentBridge.runAgent({
			conversationId,
			userMessage: params.userMessage,
			modeId: params.modeId,
			runningDir: params.runningDir,
			model: params.model,
			attachments: params.attachments,
			params: params.params,
			chatConfig: params.chatConfig,
		});
		if (!result.ok) {
			runErrorActions.set(conversationId, `❌ Agent 错误: ${result.error}`);
			await endRun(conversationId);
			return;
		}
		// 组内成员侧发言：run 挂在**主会话**名下（后端返回的 conversationId），补订阅主会话才能看到轮转的收尾与补写
		const runConversationId = result.conversationId ?? conversationId;
		if (!result.interjection && runConversationId !== conversationId) {
			actions.setConversationRunStatus(runConversationId, 'running');
			subscribe(runConversationId, (event) => handleStreamEvent(runConversationId, event));
		}
	} catch (err: any) {
		runErrorActions.set(conversationId, `❌ 调用失败: ${err?.message || String(err)}`);
		await endRun(conversationId);
	}
}

/**
 * 停止一轮 run。
 *
 * @param conversationId 省略时停「当前查看的会话」—— 外壳（标题栏菜单 / Esc）走这条。
 *   显式给 id 时可以停掉后台还在跑的会话。
 */
export async function stopRun(conversationId?: string): Promise<void> {
	const target = conversationId ?? appState.activeConversationId;
	if (!target) return;
	await agentBridge.cancelAgent(target);
	await endRun(target);
}

/**
 * 手动压缩上下文：建订阅 → POST → 等后端 SSE 的 `done` 由 handleStreamEvent 走 endRun 重拉 ctx。
 * 与普通 run 的差别：不种用户气泡（`seedUser=false`），也不发 `/api/agent/run`；
 * 压缩块本身由 `compress_start` / `compress_chunk` 进 overlay，落盘后随 endRun 归位。
 */
export async function compressContext(conversationId: string): Promise<void> {
	actions.setConversationRunStatus(conversationId, 'running');
	await beginRun(conversationId, '', false);
	try {
		const result = await agentBridge.compressContext(conversationId);
		if (!result.ok) {
			runErrorActions.set(conversationId, `❌ 压缩上下文失败: ${result.error}`);
			await endRun(conversationId);
		}
	} catch (err: any) {
		runErrorActions.set(conversationId, `❌ 压缩上下文失败: ${err?.message || String(err)}`);
		await endRun(conversationId);
	}
}

/** 回答提问卡片：本地先把状态改成已回答，再 POST 续接（订阅还开着，后续输出继续进 overlay） */
export async function answerAskUser(conversationId: string, callId: string, text: string): Promise<void> {
	const skipped = text === '用户已跳过此提问';
	overlayActions.produce(conversationId, (draft) => {
		// 在 overlay 里把某次提问的工具结果 structured 改掉（回答 / 跳过）
		for (const instance of Object.values(draft.instances)) {
			const entry = instance.messages.find(
				(m) => m.role === 'tool' && m.toolCallId === callId,
			);
			if (entry) {
				const data = entry.data as { success?: boolean; structured?: Record<string, unknown> } | undefined;
				if (data) {
					data.structured = { ...data.structured, askUserStatus: skipped ? 'skipped' : 'answered', askUserAnswer: text };
				} else {
					entry.data = { success: true, structured: { askUserStatus: skipped ? 'skipped' : 'answered', askUserAnswer: text } };
				}
				// 这是**唯一**一处允许前端自己取时间：填回答是界面动作，后端此刻还没有任何事件能对上它
				// （它的真值要等本轮跑完重拉 ctx 才由 writeToolResult 盖过去）。
				entry.updatedAt = Date.now();
				return;
			}
		}
	});
	if (skipped) return;

	actions.setConversationRunStatus(conversationId, 'running');
	const result = await actions.answerToolCall(conversationId, callId, text);
	if (!result.ok) {
		runErrorActions.set(conversationId, `回答提交失败: ${result.error}`);
		await endRun(conversationId);
	}
}

// #endregion

// #region 初始化

/**
 * 把「页面加载时后端仍在跑」的会话接回 SSE。
 *
 * 背景：订阅只在 `beginRun` 里建，而刷新页面 / 重连之后前端没有订阅。
 * 做法：因为列表里 runStatus 是 running / waiting 的会话仍在后端跑，这里按列表现状补订阅（已经订阅的会跳过），并随列表 / 运行态变化自动跟进。
 *
 * ⚠️ 交给 `createRoot` 是因为这个 effect 是应用级的，跟任何组件都无关。
 */
export function initRunController(): void {
	createRoot(() => {
		createEffect(() => {
			// 讨论组：主会话的 run 在飞时，成员会话也要保持订阅 ——
			// 别人发言 / 用户发言的补写（message_appended）发生在成员自己两轮之间的空闲期，
			// 只按成员自己的 runStatus 订阅会漏掉这些（成员轮次的 done 还会把订阅收掉）。
			const aliveGroupIds = new Set(
				appState.conversations
					.filter((c) => c.groupRole === 'main' && (c.runStatus === 'running' || c.runStatus === 'waiting'))
					.map((c) => c.groupId),
			);
			const liveIds = new Set<string>();
			for (const conv of appState.conversations) {
				liveIds.add(conv.id);
				const alive = conv.runStatus === 'running' || conv.runStatus === 'waiting'
					|| (!!conv.groupId && aliveGroupIds.has(conv.groupId));
				if (!alive) continue;
				if (sources.has(conv.id)) continue;	// 已订阅，跳过。
				subscribe(conv.id, (event) => handleStreamEvent(conv.id, event));
			}
			// 会话被删除后从列表消失（syncConversationList 只增不删，删除是唯一来源）：
			// 删除路径没有 done 事件可依赖，这里把它的订阅与在飞状态一并清掉，免得 SSE 一直挂着。
			for (const id of Array.from(sources.keys())) {
				if (!liveIds.has(id)) purgeConversation(id);
			}
		});
	});
}

// #endregion