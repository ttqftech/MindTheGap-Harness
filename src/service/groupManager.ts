/**
 * 讨论组管理器 — MindTheGap-Harness（v4，见 docs/工作清单-v4讨论组.md）
 *
 * 背景：多个会话可以组成一个扁平的讨论组。主会话是建组时新建的真 conversation，
 * 是用户唯一发话入口 + 轮转中枢；成员会话被动被轮到，按自己手里的 messages 跑一轮。
 * 唯一真相在 Service：组对象落 groups.json（storage.ts），会话侧只存 groupId / groupRole。
 *
 * 做法：
 * - 生命周期：createGroup / joinToGroup / leaveGroup / dissolveGroup / deleteGroup，
 *   每个事件按 §0.3 的三套形态给涉及的会话各写各的 system / user / assistant 副本（独立发号）。
 * - 消息流：每次扇出是一个事务，分配一个组内单调递增的 groupSeq，写进本次产生的所有副本。
 *   fanoutUserMessage 搬正文 + 用户附件（产物复制到各会话目录）；fanoutMemberSpeech 把成员本轮的
 *   完整消息（思考 / 工具调用 / 工具结果 / 账本 / 正文）镜像进**主会话**，其他成员仍只收正文（D3）。
 *   镜像条目标 uiOnly、保留原始 id，主会话不跑 agentLoop，永不拼进 payload。
 *   groupSeq 是编辑重跑的共享水位线：全组按同一序号一起作废、一起重建，副本不需要同步机制。
 * - 轮转：GroupCoordinator 以主会话的名义注册进 runManager（GroupRunHandle），
 *   按入组顺序逐个成员起真实 Runner（startGroupMemberTurn），endPath 走完才交出发言权（D5）；
 *   最后一轮正文即发言正文，调 `pass_turn` = 本轮弃权（不扇出、不写任何会话，D13）；
 *   整圈全弃权 / 达到圈数上限 / 被取消 → 结束。
 *
 * 边界：不碰 HTTP（路由在 http-server.ts）、不碰 agentLoop 内部（runGroupTurn 在 runner.ts）；
 * runManager 反向依赖这里只能靠注入（groupRunHooks 由 http-server 塞进 initRunManager），避免成环。
 */

import type { AgentInstance, AgentInstanceMessage, AgentRunRequest, ChatConfig, ConversationRunStatus, DiscussionGroup, DiscussionGroupMember, GroupConfigPatch, GroupSpeechSource, LlmAttachmentRef, LlmMessage, ModelConfig, ToolResult, UsageEntry } from '@shared/agent';
import { DEFAULT_CHAT_CONFIG, DEFAULT_THINKING_PARAM } from '@shared/agent';
import type { GroupRunHooks } from './runner';
import { ensureConversationRoot, message } from './runner';
import type { GroupRunHandle } from './runManager';
import { broadcastToConversation, cancelRun, getRunner, groupChanged, notifyParentOfTerminal, registerGroupRun, startGroupMemberTurn, unregisterGroupRun } from './runManager';
import { conversations, conversationMetas, createConversation, discussionGroups, flushGroups, getConversationCtxById, groupOfConversation, settings, snapshot } from './storage';
import { copyAttachmentToConversation } from './attachments';
import { normalizeInterjections } from './interjections';
import * as background from './background';
import { logMsg } from '@shared/utils';

/**
 * 组关系落盘后同时通知所有连接重拉列表。
 * 所有生命周期函数（含工具钩子里的加人 / 离组、删会话时的组侧清理）都走这里，
 * 广播因此只有一个出口；不做按用户过滤 —— 讨论组是 conversation 维度的数据（Q9）。
 */
function flushGroupsAndNotify(): void {
	flushGroups();
	groupChanged();
}

// #region 常量与文案（§0.3）

/** 老数据兼容：模型没调 pass_turn、只在正文写了「空 / 无」时也当弃权（D5 的文本哨兵，新链路不再依赖它） */
function isSilentSummary(text: string): boolean {
	const normalized = text.trim().replace(/[。.!！\s]+$/g, '');
	return normalized === '' || normalized === '空' || normalized === '无';
}

/** 成员身份行：显示名 + 随机组内 ID + 标题 / 描述快照（建组 system 文案用） */
function memberIdentity(member: DiscussionGroupMember): string {
	return `${member.displayName}（${member.memberId}）（标题：${member.title}${member.description ? `，描述：${member.description}` : ''}）`;
}

/** 建组 / 拉人 · 主会话口径：只报成员名单 */
function joinTextForMain(members: DiscussionGroupMember[]): string {
	return `用户已将${members.map((m) => m.displayName).join('、')} 加入讨论组。`;
}

/** 建组 / 拉人 · 分会话口径：「你 + 其余成员」，带身份行与发言者 id 约定 */
function joinTextForMember(others: DiscussionGroupMember[]): string {
	if (others.length === 0) return '用户已将你加入讨论组。后续发言将带上发言者 id。请解答用户问题。';
	return `用户已将你和${others.map(memberIdentity).join('、')} 加入讨论组。后续发言将带上发言者 id。请与${others.map((m) => m.displayName).join('、')} 共同解答用户问题。`;
}

/** 移除 · 被移成员口径（含「委托功能已恢复」提示，需求 3/5） */
const LEAVE_TEXT_FOR_MEMBER = '用户已将你从讨论组中移除。委托功能已恢复。';

/** 被轮到的成员每次 LLM 请求尾部挂的提示（runner.runGroupTurn 注入，不进消息列表）；发言约定也放这里，不污染 §0.3 的 system 文案 */
function turnTailPrompt(member: DiscussionGroupMember): string {
	return [
		`【讨论组】现在轮到你（${member.displayName}）发言。你的发言会带上显示名转发给主会话与其他成员；组内期间 delegate 工具不可用（移出后恢复）。`,
		'用户的问题还没被回答：必须发言 —— 把内容直接写在回复正文里，写完不要再调用任何工具，正文就是你的发言，系统会自动结束本轮。',
		'问题已经被回答过了：默认弃权，调用 pass_turn 结束本轮，不要写发言正文。',
		'以下一律算「没有新内容」，必须弃权而不是写出来：赞同 / 附议、复述别人、客套、告别、道谢、总结全场、约下一步、问用户还要不要继续。',
		'只有你能给出上面对话里尚未出现过的实质信息时，才算有新内容、才写正文。',
	].join('\n');
}

// #endregion

// #region 补写（每条消息在目标会话里独立发号、独立落盘，D2）

/** 往一个会话的根实例 messages 追加一条完整条目，并向该会话的 SSE 发 message_appended */
function appendEntry(conversationId: string, msg: LlmMessage, extra?: { speaker?: string; interjection?: true; source?: GroupSpeechSource; groupSeq?: number }): void {
	const ensured = ensureConversationRoot(conversationId);
	if ('error' in ensured) {
		logMsg(`[Group] 补写消息失败（${conversationId}）: ${ensured.error}`);
		return;
	}
	const entry = message(msg);
	if (extra?.speaker) entry.speaker = extra.speaker;
	if (extra?.interjection) entry.interjection = true;
	if (extra?.source) entry.source = extra.source;
	if (extra?.groupSeq !== undefined) entry.groupSeq = extra.groupSeq;
	ensured.root.messages.push(entry);
	ensured.root.lastUpdatedAt = Date.now();
	ensured.ctx.updatedAt = Date.now();
	broadcastToConversation(conversationId, { type: 'message_appended', timestamp: Date.now(), agentInstanceId: ensured.root.agentInstanceId, entry });
}

/**
 * 本次扇出的组内水位线：以主会话消息里已有的最大 groupSeq 为准 +1。
 * 主会话是唯一发话入口，它的消息顺序就是整场讨论的逻辑顺序；重启 / 老组回填后接着编号也不会撞号。
 * ⚠️ 控制面公告不带 groupSeq，不参与编号也不参与作废。
 */
function nextGroupSeq(group: DiscussionGroup): number {
	const ctx = getConversationCtxById(group.mainConversationId);
	const root = ctx?.agentInstances[ctx.rootAgentInstanceId];
	let max = 0;
	for (const entry of root?.messages ?? []) max = Math.max(max, entry.groupSeq ?? 0);
	return max + 1;
}

/**
 * 把成员本轮新增的消息**整轮镜像**进主会话，让主会话能直接看到思考 / 工具调用 / 工具结果 / token 账本。
 *
 * ⚠️ 保留原始 id：流式期间成员的在飞事件已按同一批 messageId 镜像进主会话 overlay，
 *    落盘的 message_appended 会按 id 认领覆盖 —— 流式块无缝变成已提交块，不会出现两遍正文。
 * ⚠️ uiOnly 是硬约束：主会话现在不跑 agentLoop，但标上它才能保证这些细节永远不会被谁拼进 payload。
 * 过滤：user 条目（插话归一化可能把它搬进本轮）、没有 kind 的 system（提示词 / 组公告）。
 * ⚠️ 带 kind 的 system 必须保留：反思条目是 role:'system' + kind:'reflection'，notice 是错误事件，都是细节的一部分。
 */
function appendMirroredEntries(conversationId: string, entries: AgentInstanceMessage[], speaker: string, source: GroupSpeechSource, speechSource: GroupSpeechSource, groupSeq: number): boolean {
	const ensured = ensureConversationRoot(conversationId);
	if ('error' in ensured) {
		logMsg(`[Group] 镜像成员消息失败（${conversationId}）: ${ensured.error}`);
		return false;
	}
	const mirrored = entries.filter((entry) => entry.role !== 'user' && !(entry.role === 'system' && !entry.kind));
	if (mirrored.length === 0) return false;
	// 本轮最后一条纯正文 assistant = 发言正文，只有它带那轮主链账本（其余条目靠自己的 usages 定位）
	let lastSpeechIndex = -1;
	for (let i = 0; i < mirrored.length; i++) {
		const entry = mirrored[i];
		if (entry.role === 'assistant' && !entry.toolCalls?.length && !!entry.content?.trim()) lastSpeechIndex = i;
	}
	for (let i = 0; i < mirrored.length; i++) {
		const entry: AgentInstanceMessage = {
			...snapshot(mirrored[i]),
			speaker,
			source: i === lastSpeechIndex && speechSource.usage ? speechSource : source,
			groupSeq,
			uiOnly: true,
		};
		ensured.root.messages.push(entry);
		broadcastToConversation(conversationId, { type: 'message_appended', timestamp: Date.now(), agentInstanceId: ensured.root.agentInstanceId, entry });
	}
	ensured.root.lastUpdatedAt = Date.now();
	ensured.ctx.updatedAt = Date.now();
	return true;
}

/**
 * 把一个会话根实例消息列表里的插话搬到正确位置（见 service/interjections.ts）。
 * 主会话用：成员发言是轮次跑完才扇出补写的，期间用户插的话会先于那条发言落到主会话尾部，
 * 而那次成员请求发起时插话还不在场、本就不该看到它 → 扇出后归一化把插话挪到发言之后。
 * 有搬动就落盘 + 广播 `messages_reordered`（前端据此重拉一次 ctx）。
 */
function normalizeConversationInterjections(conversationId: string): void {
	const ensured = ensureConversationRoot(conversationId);
	if ('error' in ensured) return;
	const { messages, movedIds } = normalizeInterjections(ensured.root.messages);
	if (movedIds.length === 0) return;
	ensured.root.messages = messages;
	ensured.root.lastUpdatedAt = Date.now();
	ensured.ctx.updatedAt = Date.now();
	broadcastToConversation(conversationId, { type: 'messages_reordered', timestamp: Date.now(), agentInstanceId: ensured.root.agentInstanceId, movedIds });
}

/** 用户发言 → 主会话原样 user，成员 `<role>当前发言：user</role>` 前缀（§0.3）；插话另加 `<interjection>` 标签（D6）。
 * 附件随正文一起扇出：引用写进每个会话的同一条 user 消息，产物文件复制到各会话的 attachments/ 目录
 * （引用按会话目录各读各的，见 copyAttachmentToConversation）；复制失败的引用剥掉，不留空壳。 */
function fanoutUserMessage(group: DiscussionGroup, text: string, attachments: LlmAttachmentRef[] | undefined, sourceConversationId: string, interjection = false): void {
	const tag = interjection ? '<interjection>用户中途插话</interjection>\n' : '';
	const refsFor = (conversationId: string): LlmAttachmentRef[] | undefined => {
		if (!attachments?.length) return undefined;
		const refs = attachments.filter((attachment) => !!attachment?.file && copyAttachmentToConversation(sourceConversationId, conversationId, attachment.file));
		return refs.length ? refs : undefined;
	};
	const groupSeq = nextGroupSeq(group);
	appendEntry(group.mainConversationId, { role: 'user', content: `${tag}${text}`, attachments: refsFor(group.mainConversationId) }, { ...(interjection ? { interjection: true as const } : {}), groupSeq });
	for (const member of group.members) {
		appendEntry(member.conversationId, { role: 'user', content: `<role>当前发言：user</role>${tag}${text}`, attachments: refsFor(member.conversationId) }, { speaker: 'user', ...(interjection ? { interjection: true as const } : {}), groupSeq });
	}
}

/**
 * 成员发言 → 主会话镜像整轮消息（含思考 / 工具 / 账本 / 正文），其他成员仍只收正文（D3）；
 * 发言者自己的会话不写（它自己的输出已在自己的 messages 里，是这轮消息的真相）。
 * 一次扇出的所有副本共享 groupSeq，编辑重跑时全组按同一水位一起作废。
 */
function fanoutMemberSpeech(group: DiscussionGroup, speaker: DiscussionGroupMember, entries: AgentInstanceMessage[], text: string, source?: GroupSpeechSource): void {
	const groupSeq = nextGroupSeq(group);
	const plainSource: GroupSpeechSource = { conversationId: speaker.conversationId };
	const speechSource: GroupSpeechSource = source?.usage ? { conversationId: speaker.conversationId, usage: source.usage } : plainSource;
	const mirrored = appendMirroredEntries(group.mainConversationId, entries, speaker.displayName, plainSource, speechSource, groupSeq);
	// 兜底：本轮没有可镜像的条目时，至少把发言正文补进主会话，别让整场讨论丢一条发言
	if (!mirrored) appendEntry(group.mainConversationId, { role: 'assistant', content: text }, { speaker: speaker.displayName, source: speechSource, groupSeq });
	for (const member of group.members) {
		if (member.conversationId === speaker.conversationId) continue;
		appendEntry(member.conversationId, { role: 'user', content: `<role>当前发言：${speaker.displayName}</role>${text}` }, { speaker: speaker.displayName, groupSeq });
	}
}

// #endregion

// #region 模型装配（成员轮次没有前端 Composer，按会话自己的 chatConfig 组一份完整 ModelConfig）

function modelForConversation(conversationId: string): ModelConfig | null {
	const conversation = conversations[conversationId];
	const chatConfig = conversation?.chatConfig ?? settings.chatDefaults;
	const ref = chatConfig.standardModel ?? settings.chatDefaults.standardModel;
	if (!ref) return null;
	const provider = settings.providers.find((p) => p.id === ref.providerId);
	const model = provider?.models.find((m) => m.id === ref.modelId);
	if (!provider || !model) return null;
	const level = chatConfig.thinkingLevels?.[`${provider.id}/${model.id}`];
	return {
		providerId: provider.id,
		modelId: model.id,
		apiFormat: provider.apiFormat,
		baseUrl: provider.baseUrl,
		fullUrl: provider.fullUrl,
		apiKey: provider.apiKey,
		customParams: { ...provider.customParams, ...model.customParams },
		supportsImage: !!model.supportsImage,
		supportsVideo: !!model.supportsVideo,
		supportsAudio: !!model.supportsAudio,
		audioApi: model.audioApi ?? 'input_audio',
		videoCodec: model.videoCodec ?? 'h264',
		thinking: level ? { param: model.thinking?.param || DEFAULT_THINKING_PARAM, value: level } : undefined,
	};
}

// #endregion

// #region 生命周期

/** 打断成员在组外的 run（需求 10）：对齐 cancelRun 的级联语义，再补一条 done 让开着的前端收尾 */
function interruptOutsideRun(conversationId: string, reason: string): void {
	const runner = getRunner(conversationId);
	if (!runner || runner.runStatus() === 'stopped') return;
	cancelRun(conversationId);
	broadcastToConversation(conversationId, { type: 'done', timestamp: Date.now(), summary: reason });
}

/** 显示名按入组顺序分配（会话 A / B / C…）；移除后留出的字母优先复用，26 个用尽后用数字 */
function nextDisplayName(group: DiscussionGroup): string {
	const used = new Set(group.members.map((m) => m.displayName));
	for (let i = 0; i < 26; i++) {
		const name = `会话 ${String.fromCharCode(65 + i)}`;
		if (!used.has(name)) return name;
	}
	let n = 27;
	while (used.has(`会话 ${n}`)) n++;
	return `会话 ${n}`;
}

function newMember(conversationId: string, group: DiscussionGroup): DiscussionGroupMember {
	const conversation = conversations[conversationId];
	return {
		conversationId,
		memberId: Math.random().toString(36).slice(2, 10),
		displayName: nextDisplayName(group),
		title: conversation?.title ?? '未命名会话',
		description: conversation?.description,
	};
}

/**
 * 建组：新建主会话（真 conversation，chatConfig 只是结构兜底，用户不在这里登记配置）+ 记录组关系 +
 * 主会话写成员名单 system、每个成员写「你 + 其余成员」system（§0.3）。
 * 成员来自勾选的已有会话与 `blankCount` 个额外新建的空白会话，两者走同一套入组流程。
 */
export function createGroup(params: { conversationIds: string[]; name?: string; blankCount?: number }): { ok: boolean; group?: DiscussionGroup; mainConversationId?: string; error?: string } {
	// 额外空白会话数夹到 0~20，避免误输入把会话目录写爆；前端输入框同样夹一次
	const blankCount = Math.max(0, Math.min(20, Math.floor(Number(params.blankCount) || 0)));
	const ids = [...new Set(params.conversationIds)];
	if (ids.length === 0 && blankCount === 0) return { ok: false, error: '至少选择一个会话或指定新建空白会话数' };
	for (const id of ids) {
		if (!conversations[id]) return { ok: false, error: `会话不存在: ${id}` };
		if (conversations[id].groupId) return { ok: false, error: `会话 ${conversations[id].title} 已在讨论组中（会话唯一归属）` };
	}

	// 空白会话在校验通过后才建：与勾选的会话一起入组，补建组 system、分配显示名
	for (let index = 0; index < blankCount; index++) {
		const blank = createConversation({
			title: `空白会话 ${index + 1}`,
			folderId: 'local',
			chatConfig: snapshot(settings.chatDefaults),
		});
		ids.push(blank.id);
	}

	const groupId = `g${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const main = createConversation({
		title: params.name?.trim() || '讨论组',
		folderId: 'local',
		chatConfig: snapshot(settings.chatDefaults),
		groupId,
		groupRole: 'main',
	});
	const group: DiscussionGroup = { id: groupId, name: params.name?.trim() || undefined, mainConversationId: main.id, members: [], createdAt: Date.now(), seqMigrated: true };
	discussionGroups[groupId] = group;

	for (const id of ids) {
		const conversation = conversations[id];
		if (!conversation) continue;
		interruptOutsideRun(id, '加入讨论组');
		const member = newMember(id, group);
		group.members.push(member);
		conversation.groupId = groupId;
		conversation.groupRole = 'member';
	}
	appendEntry(main.id, { role: 'system', content: joinTextForMain(group.members) });
	for (const member of group.members) {
		appendEntry(member.conversationId, { role: 'system', content: joinTextForMember(group.members.filter((m) => m.conversationId !== member.conversationId)) });
	}
	flushGroupsAndNotify();
	logMsg(`[Group] 建组 ${groupId}：主会话 ${main.id}，成员 ${group.members.map((m) => m.displayName).join('、')}`);
	return { ok: true, group: snapshot(group), mainConversationId: main.id };
}

// #region 组配置（主会话 Composer → 批量下发到每个成员会话）

/**
 * 批量改组内所有成员会话的配置：模式 / 模型 / 强度 / 安全性 / 工作目录属于真正跑 LLM 的成员，
 * 主会话只提供操作入口，自己不存这些值。
 *
 * ⚠️ 每个成员都拿自己原有的 chatConfig 打底再覆盖，不能整份替换成前端传来的对象 ——
 *    只改一个 safety 就把成员的模型 / 强度 / modeParams 一起抹掉。chatPatch 里的对象字段要整块传。
 * `maxRounds` 落在 groups.json 的组对象上，`folderId` 在会话 meta 顶层，两者与 chatConfig 分开写。
 */
export function updateGroupConfig(groupId: string, patch: GroupConfigPatch): { ok: boolean; error?: string } {
	const group = discussionGroups[groupId];
	if (!group) return { ok: false, error: `讨论组不存在: ${groupId}` };
	const { folderId, maxRounds, ...chatPatch } = patch;
	if (maxRounds !== undefined) {
		const rounds = clampGroupRounds(maxRounds);
		if (rounds === null) return { ok: false, error: '最大轮数不是有效数字' };
		group.maxRounds = rounds;
	}
	for (const member of group.members) {
		const conversation = conversations[member.conversationId];
		if (!conversation) continue;
		const base: ChatConfig = conversation.chatConfig ?? settings.chatDefaults;
		if (Object.keys(chatPatch).length > 0) {
			conversation.chatConfig = {
				...DEFAULT_CHAT_CONFIG,
				...snapshot(settings.chatDefaults),
				...snapshot(base),
				...chatPatch,
			};
			if (chatPatch.modeId !== undefined) conversation.modeId = chatPatch.modeId;
		}
		if (folderId !== undefined) conversation.folderId = folderId;
	}
	flushGroupsAndNotify();
	return { ok: true };
}

// #endregion

/** 往已有组里加会话（建组后再加 / agent 用 discussion_join 拉人）。解散后的空组也走这里（D11） */
export function joinToGroup(groupId: string, conversationIds: string[]): { ok: boolean; added?: DiscussionGroupMember[]; error?: string } {
	const group = discussionGroups[groupId];
	if (!group) return { ok: false, error: `讨论组不存在: ${groupId}` };
	const ids = [...new Set(conversationIds)].filter((id) => !group.members.some((m) => m.conversationId === id));
	if (ids.length === 0) return { ok: false, error: '没有可加入的会话（都已在组内）' };
	for (const id of ids) {
		if (!conversations[id]) return { ok: false, error: `会话不存在: ${id}` };
		if (conversations[id].groupId) return { ok: false, error: `会话 ${conversations[id].title} 已在讨论组中（会话唯一归属）` };
	}

	const added: DiscussionGroupMember[] = [];
	for (const id of ids) {
		const conversation = conversations[id];
		if (!conversation) continue;
		interruptOutsideRun(id, '加入讨论组');
		const member = newMember(id, group);
		group.members.push(member);
		added.push(member);
		conversation.groupId = groupId;
		conversation.groupRole = 'member';
	}
	appendEntry(group.mainConversationId, { role: 'system', content: joinTextForMain(added) });
	for (const member of added) {
		appendEntry(member.conversationId, { role: 'system', content: joinTextForMember(group.members.filter((m) => m.conversationId !== member.conversationId)) });
	}
	// 既有成员也要认识新成员（§0.3 只给了建组时刻的文案，增量入组按同一身份行口径补一条）
	for (const existing of group.members) {
		if (added.some((m) => m.conversationId === existing.conversationId)) continue;
		appendEntry(existing.conversationId, { role: 'system', content: `用户已将${added.map(memberIdentity).join('、')} 加入讨论组。后续发言将带上发言者 id。` });
	}
	coordinators.get(group.mainConversationId)?.membershipChanged();
	flushGroupsAndNotify();
	return { ok: true, added: snapshot(added) };
}

/** 单个成员移出：组对象与主会话保留，历史不回滚（D11）；给该成员与主会话各补一条移除 system */
export function leaveGroup(conversationId: string): { ok: boolean; error?: string } {
	const group = groupOfConversation(conversationId);
	if (!group) return { ok: false, error: '该会话不在任何讨论组中' };
	const index = group.members.findIndex((m) => m.conversationId === conversationId);
	if (index < 0) return { ok: false, error: '主会话不能移出讨论组（要移除请删除整个讨论组）' };
	const [removed] = group.members.splice(index, 1);
	delete conversations[conversationId]?.groupId;
	delete conversations[conversationId]?.groupRole;
	appendEntry(conversationId, { role: 'system', content: LEAVE_TEXT_FOR_MEMBER });
	appendEntry(group.mainConversationId, { role: 'system', content: `用户已将${removed.displayName} 从讨论组中移除。` });
	coordinators.get(group.mainConversationId)?.membershipChanged();
	flushGroupsAndNotify();
	return { ok: true };
}

/**
 * 删一个会话本体（内存表 + 会话目录，storage 的 delete 会 rm 掉整个目录）。
 * 顺序与 http-server 的 `DELETE /api/conversations/:id` 一致：先停 run、再回填父会话终态、再丢后台进程。
 */
function deleteConversationRecord(conversationId: string): void {
	cancelRun(conversationId);
	notifyParentOfTerminal(conversationId);
	background.forgetConversation(conversationId);
	delete conversations[conversationId];
}

/**
 * 把组里全部成员摘出来 —— 三档生命周期操作的共同底座。
 * `notify` = true：给每个成员补一条「你已被移出」system（会话还留着，历史要能解释）；
 * `notify` = false：成员紧接着就要被删掉，别往即将删除的 ctx 里写字。
 * 主会话与组对象留还是删，由调用方决定。
 */
function detachAllMembers(group: DiscussionGroup, notify: boolean): DiscussionGroupMember[] {
	const removed = [...group.members];
	group.members = [];
	for (const member of removed) {
		delete conversations[member.conversationId]?.groupId;
		delete conversations[member.conversationId]?.groupRole;
		if (notify) appendEntry(member.conversationId, { role: 'system', content: LEAVE_TEXT_FOR_MEMBER });
	}
	return removed;
}

/**
 * ① 移出全部成员：成员全部移出 + 补移除 system，**主会话与组对象保留**（空组，之后还能再加会话，D11）。
 * 这一档不动任何会话文件，成员各自回到普通会话列表。
 */
export function removeAllMembers(groupId: string): { ok: boolean; error?: string } {
	const group = discussionGroups[groupId];
	if (!group) return { ok: false, error: `讨论组不存在: ${groupId}` };
	cancelGroupRun(group.mainConversationId);
	const removed = detachAllMembers(group, true);
	if (removed.length > 0) {
		appendEntry(group.mainConversationId, { role: 'system', content: `用户已将${removed.map((m) => m.displayName).join('、')} 从讨论组中移除。` });
	}
	flushGroupsAndNotify();
	return { ok: true };
}

/**
 * ② 解散讨论组：移出全部成员 + **删主会话** + 删组对象。
 * 成员会话各自保留（历史不回滚），用户仍在普通会话列表里看到它们。
 */
export function dissolveGroup(groupId: string): { ok: boolean; error?: string; removedConversationIds?: string[] } {
	const group = discussionGroups[groupId];
	if (!group) return { ok: false, error: `讨论组不存在: ${groupId}` };
	const mainId = group.mainConversationId;
	cancelGroupRun(mainId);
	detachAllMembers(group, true);
	delete discussionGroups[groupId];
	deleteConversationRecord(mainId);
	flushGroupsAndNotify();
	logMsg(`[Group] 解散讨论组 ${groupId}：主会话 ${mainId} 已删除，成员会话保留`);
	return { ok: true, removedConversationIds: [mainId] };
}

/**
 * ③ 完全删除：解散 + **连成员会话一起删**（各自的目录一起没，不可撤销）。
 * ⚠️ 与 ② 的唯一区别就是成员会话的生死；别把它合并进 ②，语义差在「历史还在不在」。
 */
export function deleteGroup(groupId: string): { ok: boolean; error?: string; removedConversationIds?: string[] } {
	const group = discussionGroups[groupId];
	if (!group) return { ok: false, error: `讨论组不存在: ${groupId}` };
	const mainId = group.mainConversationId;
	cancelGroupRun(mainId);
	const memberIds = detachAllMembers(group, false).map((m) => m.conversationId);
	delete discussionGroups[groupId];
	for (const id of memberIds) deleteConversationRecord(id);
	deleteConversationRecord(mainId);
	flushGroupsAndNotify();
	logMsg(`[Group] 完全删除讨论组 ${groupId}：主会话 ${mainId} + ${memberIds.length} 个成员会话已删除`);
	return { ok: true, removedConversationIds: [...memberIds, mainId] };
}

/**
 * DELETE /api/conversations/:id 的组侧清理（http-server 在既有删除流程**之前**调）：
 * 删成员 → 组里摘掉它、主会话补移除 system；删主会话 → 视同删组（成员全部释放，组对象删除）。
 */
export function handleConversationDeletion(conversationId: string): void {
	const conversation = conversations[conversationId];
	const group = groupOfConversation(conversationId);
	if (!conversation || !group) return;
	if (conversation.groupRole === 'main') {
		for (const member of group.members) {
			delete conversations[member.conversationId]?.groupId;
			delete conversations[member.conversationId]?.groupRole;
			appendEntry(member.conversationId, { role: 'system', content: LEAVE_TEXT_FOR_MEMBER });
		}
		cancelGroupRun(conversationId);
		delete discussionGroups[group.id];
		flushGroupsAndNotify();
		return;
	}
	const index = group.members.findIndex((m) => m.conversationId === conversationId);
	if (index < 0) return;
	const [removed] = group.members.splice(index, 1);
	appendEntry(group.mainConversationId, { role: 'system', content: `用户已将${removed.displayName} 从讨论组中移除。` });
	coordinators.get(group.mainConversationId)?.membershipChanged();
	flushGroupsAndNotify();
}

/** 组列表（HTTP 下发用快照，避免把存储代理直接序列化出去） */
export function listGroups(): DiscussionGroup[] {
	return snapshot(Object.values(discussionGroups));
}

/**
 * 启动时把组数据修正到自洽（幂等，每次启动跑一遍，`index.ts` 在 loadGroups 之后调）。
 *
 * ① **主会话已经不存在的组 → 删掉组对象**。主会话是组的中枢（唯一发话入口 + 轮转中枢），
 *    没有它这个组谁也进不去；留在 groups.json 里只会让侧栏挂一个「有名字、计数写着 1、
 *    却一行都点不到」的空壳 —— 用户报的「有未读但永远看不到它」多半就是这种壳。
 * ② **会话 meta 上的 groupId 指向不存在的组 → 清掉 groupId / groupRole**。
 *    ⚠️ 侧栏先按 `groupId` 把会话从普通列表里筛掉、再按组渲染，组不存在时它**两头都不显示**：
 *    会话整个"消失"，它身上的未读标记自然也就永远清不掉。
 *
 * 只动明显坏掉的那几行，正常的组与会话一个字段都不碰。
 */
export function healGroups(): void {
	const metas = conversationMetas();
	const alive = new Set(metas.map((m) => m.id));
	let droppedGroups = 0;
	for (const group of Object.values(discussionGroups)) {
		if (alive.has(group.mainConversationId)) continue;
		delete discussionGroups[group.id];
		droppedGroups++;
		logMsg(`[Group] 启动修正：组 ${group.id}（${group.name ?? '未命名'}）的主会话 ${group.mainConversationId} 已不存在，删除该组`);
	}
	let released = 0;
	for (const meta of metas) {
		// ⚠️ 先用 meta 上的 groupId 判断，命中了才去碰 conversations[..]（那一步会把整份 ctx 读进内存）
		if (!meta.groupId || discussionGroups[meta.groupId]) continue;
		delete conversations[meta.id]?.groupId;
		delete conversations[meta.id]?.groupRole;
		released++;
		logMsg(`[Group] 启动修正：会话 ${meta.id}（${meta.title}）指向不存在的组 ${meta.groupId}，已放回普通列表`);
	}
	if (droppedGroups > 0 || released > 0) flushGroups();	// 启动时没有 SSE 订阅者，不用广播
}

// #endregion

// #region 轮转协调器（主会话的 run）

/**
 * 讨论组圈数限制 —— 原硬编码常量，现在由 service/runtimeParams.ts 推送。
 * 兜底值不设太低，常规退出仍靠「整圈全弃权」或用户停止。
 */
interface GroupLimits {
	maxRounds: number;		// 老组没存 maxRounds 时的兜底
	maxMaxRounds: number;	// 圈数硬上限
}

let groupLimits: GroupLimits = { maxRounds: 8, maxMaxRounds: 50 };

/** 由 runtimeParams.ts 调用 */
export function setGroupLimits(next: Partial<GroupLimits>): void {
	groupLimits = { ...groupLimits, ...next };
}

function clampGroupRounds(value: unknown): number | null {
	const n = typeof value === 'string' ? Number(value) : value;
	if (typeof n !== 'number' || !Number.isFinite(n)) return null;
	return Math.min(groupLimits.maxMaxRounds, Math.max(1, Math.round(n)));
}

/**
 * 圈数上限只有一个来源：groups.json 里这个组自己的 `maxRounds`（老组没存 = 兜底 settings.runtimeParams.group.maxRounds）。
 * ⚠️ 它不是会话的聊天配置，也不看 modeId —— 主会话的 Composer 只管成员参数，
 *    组级调度参数由组对象持有，解散时随组一起消失。
 */
function groupMaxRoundsFor(group: DiscussionGroup): number {
	return clampGroupRounds(group.maxRounds) ?? groupLimits.maxRounds;
}

const coordinators = new Map<string, GroupCoordinator>();	// mainConversationId → 协调器

/** 取消主会话的组轮转（解散 / 删组 / 删主会话时用） */
function cancelGroupRun(mainConversationId: string): void {
	const coordinator = coordinators.get(mainConversationId);
	if (coordinator) coordinator.cancel();
}

/**
 * 主会话的「run」：自己不跑 agentLoop，按入组顺序驱动成员轮流发言。
 * 以 GroupRunHandle 注册进 runManager ⇒ 侧栏点亮/ 停止按钮 / 停机收尾与普通 run 同形。
 * 成员轮次是真实 Runner（startGroupMemberTurn）：token 账本、SSE、ask_user、取消都落在成员会话自己头上。
 */
class GroupCoordinator implements GroupRunHandle {
	private cancelled = false;
	private currentMemberId: string | null = null;
	private membershipDirty = false;	// 轮转中有人入组 / 出组 → 本圈结束后重开一圈，让新成员拿到发言权
	private doneResolve: (() => void) | null = null;
	private readonly donePromise = new Promise<void>((resolve) => { this.doneResolve = resolve; });

	constructor(
		private readonly groupId: string,
		private readonly mainConversationId: string,
		private readonly maxRounds: number,
	) {}

	runStatus(): ConversationRunStatus {
		if (this.cancelled) return 'stopped';
		const current = this.currentMemberId ? getRunner(this.currentMemberId) : undefined;
		if (current?.runStatus() === 'waiting') return 'waiting';
		return 'running';
	}

	cancel(): void {
		this.cancelled = true;
		if (this.currentMemberId) cancelRun(this.currentMemberId);
	}

	waitDone(): Promise<void> {
		return this.donePromise;
	}

	membershipChanged(): void {
		this.membershipDirty = true;
	}

	/** 驱动到「整圈无人发言 / 被取消 / 组没了」为止，然后注销并给主会话发 done */
	async drive(): Promise<void> {
		const mainId = this.mainConversationId;
		try {
			await this.rotate();
		} catch (err) {
			logMsg(`[Group] 轮转异常（${this.groupId}）: ${(err as Error).message}`);
		} finally {
			if (coordinators.get(mainId) === this) coordinators.delete(mainId);
			unregisterGroupRun(mainId, this);
			broadcastToConversation(mainId, { type: 'done', timestamp: Date.now(), summary: '' });
			this.doneResolve?.();
		}
	}

	private async rotate(): Promise<void> {
		for (let round = 0; round < this.maxRounds && !this.cancelled; round++) {
			const group = discussionGroups[this.groupId];
			if (!group || group.members.length === 0) return;
			let spokeThisRound = false;
			for (const member of [...group.members]) {
				if (this.cancelled) break;
				if (!group.members.some((m) => m.conversationId === member.conversationId)) continue;	// 轮到一半被移出了
				const speech = await this.runMemberTurn(member);
				if (speech) {
					fanoutMemberSpeech(group, member, speech.entries, speech.text, speech.source);
					// 成员发言补写进主会话后归一化：把这一轮期间用户插进来、本该排在这次发言之后的话挪到位
					normalizeConversationInterjections(group.mainConversationId);
					spokeThisRound = true;
				}
				if (this.membershipDirty) break;	// 成员变了 → 重开一圈（新成员立刻有发言权）
			}
			if (this.cancelled) return;
			if (this.membershipDirty) {
				this.membershipDirty = false;
				continue;
			}
			if (!spokeThisRound) return;	// 整圈全弃权 → 提前结束（D5 / D13）
		}
		if (!this.cancelled) logMsg(`[Group] 达到轮转上限 ${this.maxRounds} 圈（${this.groupId}），结束本轮讨论`);
	}

	/** 跑一个成员的轮次，返回发言正文 + 本轮新增的完整消息（供主会话镜像）；哨兵 / 失败 / 中断返回 null（中断会顺手终止整场讨论） */
	private async runMemberTurn(member: DiscussionGroupMember): Promise<{ text: string; entries: AgentInstanceMessage[]; source?: GroupSpeechSource } | null> {
		const conversation = conversations[member.conversationId];
		if (!conversation) return null;
		const model = modelForConversation(member.conversationId);
		if (!model) {
			logMsg(`[Group] 成员 ${member.displayName} 没有可用的模型配置，跳过本轮`);
			return null;
		}
		const chatConfig = snapshot(conversation.chatConfig ?? settings.chatDefaults);
		const modeId = conversation.modeId ?? chatConfig.modeId;
		const folder = settings.folders.find((f) => f.id === conversation.folderId);
		const beforeCtx = getConversationCtxById(member.conversationId);
		const turnStart = beforeCtx?.agentInstances[beforeCtx.rootAgentInstanceId]?.messages.length ?? 0;
		this.currentMemberId = member.conversationId;
		const result = startGroupMemberTurn({
			conversationId: member.conversationId,
			userMessage: '',
			modeId,
			model,
			chatConfig,
			runningDir: folder?.path,
			params: chatConfig.modeParams?.[modeId],
		}, turnTailPrompt(member));
		if (!result.ok || !result.runner) {
			logMsg(`[Group] 成员 ${member.displayName} 轮次启动失败: ${result.error}`);
			this.currentMemberId = null;
			return null;
		}
		await result.runner.waitDone();
		this.currentMemberId = null;

		const ctx = getConversationCtxById(member.conversationId);
		const root = ctx?.agentInstances[ctx.rootAgentInstanceId];
		if (!root) return null;
		if (root.status === 'interrupted') {
			this.cancelled = true;	// 成员被打断（停止按钮 / 停机）= 整场讨论结束
			return null;
		}
		// 弃权只看本轮新追加的消息：工具记录留在自己 ctx 里，但不扇出、不写进任何会话
		if (didPassTurn(root, turnStart)) return null;
		const summary = root.summaries?.[root.summaries.length - 1] ?? '';
		if (isSilentSummary(summary)) {
			removeSilentTail(root);
			return null;
		}
		// 本轮最后一次主链请求的账本：只在本轮新追加的消息里倒着找，反思 / 工具内部子请求都不算。
		// 扇出时把它连同来源会话一起写进主会话那条 assistant 条目，界面就能直接定位日志 / 显示耗时。
		let usage: UsageEntry | undefined;
		for (let i = root.messages.length - 1; i >= turnStart && !usage; i--) {
			usage = root.messages[i].usages?.find((u) => (u.purpose ?? 'agent_loop') === 'agent_loop' && typeof u.input === 'number');
		}
		return { text: summary, entries: root.messages.slice(turnStart), source: usage ? { conversationId: member.conversationId, usage } : undefined };
	}
}

/** 本轮有没有调过 pass_turn：只看本次 run 新追加的消息，别把上一轮的弃权算进来 */
function didPassTurn(root: AgentInstance, since: number): boolean {
	return root.messages.slice(since).some(
		(m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.function.name === 'pass_turn'),
	);
}

/** 哨兵轮次里成员自己那条「空」的纯文本 assistant 也撤掉（§0.3：不写进任何会话）；带 toolCalls 的是工具记录，不动 */
function removeSilentTail(root: AgentInstance): void {
	const last = root.messages[root.messages.length - 1];
	if (last && last.role === 'assistant' && !last.toolCalls?.length && isSilentSummary(last.content)) {
		root.messages.pop();
	}
}

// #endregion

// #region 发言入口（http-server 的 /api/agent/run 组内分流）

/** 以主会话的名义开一轮轮转（handleGroupRun 与组外直接组队共用） */
function startCoordinator(group: DiscussionGroup): void {
	const mainId = group.mainConversationId;
	const coordinator = new GroupCoordinator(group.id, mainId, groupMaxRoundsFor(group));
	coordinators.set(mainId, coordinator);
	registerGroupRun(mainId, coordinator);
	void coordinator.drive();
}

/**
 * 组内会话收到用户发言：
 * - 主 run 在飞 → 插话（D6）：只按 §0.3 补写一条带 `<interjection>` 标签的 user 消息，不触发新 run、不顶掉旧 run；
 * - 空闲 → 扇出用户消息，然后以主会话的名义开一轮轮转。
 * 成员会话里直接发言也走这里（用户入口仍是主会话，成员侧发言等价于向全场喊话）。
 */
export function handleGroupRun(request: AgentRunRequest): { ok: boolean; conversationId?: string; interjection?: boolean; error?: string } {
	const group = groupOfConversation(request.conversationId);
	if (!group) return { ok: false, error: '会话不在讨论组中' };
	const mainId = group.mainConversationId;
	const text = request.userMessage?.trim() ?? '';
	if (!text && !request.attachments?.length) return { ok: false, error: '发言内容不能为空' };

	const existing = coordinators.get(mainId);
	if (existing && existing.runStatus() !== 'stopped') {
		fanoutUserMessage(group, text, request.attachments, request.conversationId, true);
		return { ok: true, conversationId: mainId, interjection: true };
	}

	fanoutUserMessage(group, text, request.attachments, request.conversationId);
	startCoordinator(group);
	return { ok: true, conversationId: mainId };
}

// #endregion

// #region SSE 镜像（成员在飞事件 → 主会话）

/**
 * 组内成员轮次的在飞事件要不要镜像到主会话、镜像到哪儿。
 *
 * ⚠️ 只在主会话协调器确实在飞时返回：成员在组外自己跑（入组前的历史 run / 退组后的独立 run）
 *    不该把内容泼进主会话。返回的 rootAgentInstanceId 是**主会话**根实例 id —— 镜像事件改写成它，
 *    前端才会把增量写进主会话自己的 overlay，而不是一棵 fold 找不到的孤儿实例。
 */
export function groupMirrorTarget(conversationId: string): { mainConversationId: string; rootAgentInstanceId: string; speaker: string } | null {
	const group = groupOfConversation(conversationId);
	if (!group) return null;
	const coordinator = coordinators.get(group.mainConversationId);
	if (!coordinator || coordinator.runStatus() === 'stopped') return null;
	const member = group.members.find((m) => m.conversationId === conversationId);
	if (!member) return null;
	const ctx = getConversationCtxById(group.mainConversationId);
	if (!ctx?.rootAgentInstanceId) return null;
	return { mainConversationId: group.mainConversationId, rootAgentInstanceId: ctx.rootAgentInstanceId, speaker: member.displayName };
}

// #endregion

// #region 工具钩子（discussion_join / discussion_leave 的实现，由 http-server 注入 runManager）

export const groupRunHooks: GroupRunHooks = {
	async join(conversationId: string, targetConversationId: string): Promise<ToolResult> {
		const target = conversations[targetConversationId];
		if (!target) return { success: false, content: `目标会话不存在: ${targetConversationId}` };
		if (targetConversationId === conversationId) return { success: false, content: '不能把自己与自己组队。' };

		const held = groupOfConversation(conversationId);
		if (held) {
			const result = joinToGroup(held.id, [targetConversationId]);
			if (!result.ok) return { success: false, content: result.error ?? '入组失败' };
			const added = result.added?.[0];
			return { success: true, content: `已将「${target.title}」（${added?.displayName}，组内 ID ${added?.memberId}）拉入讨论组。`, structured: { groupId: held.id, added } };
		}

		// 组外直接组队（D14）：主会话照旧新建（给用户看的全局视图），本会话作为成员入组、
		// 这一轮 run 在建组时被打断，讨论由主会话的轮转接手。
		const created = createGroup({ conversationIds: [conversationId, targetConversationId] });
		if (!created.ok || !created.group) return { success: false, content: created.error ?? '建组失败' };
		const added = created.group.members.find((member) => member.conversationId === targetConversationId);
		const content =
			`已建讨论组并把本会话与「${target.title}」（${added?.displayName}，组内 ID ${added?.memberId}）加入。` +
			'接下来由成员轮流发言：你要问的事直接写进本轮发言正文，会转发给全体成员（用户在主会话查看整场讨论）。';
		/**
		 * 补写「拉人那一下」的工具结果（D15）。
		 *
		 * 组外组队会在 `discussion_join` 执行途中打断发起会话这一轮 run：assistant 那条 toolCalls 已经在 messages 里，
		 * 结果却要等被打断的那一轮收尾才写回。落盘时序错开 / 进程重启就会留下「tool_call 没有 result」，
		 * 下一次请求会被协议层直接拦（OpenAI / Anthropic 都要求 tool_use 后紧跟 tool_result）。
		 * 所以入组时对成员自己的消息扫一遍，缺结果的就补一条 —— 形状与 `runner.writeToolResult` 一致
		 * （`role: 'tool'` + `toolCallId`），那一轮若之后还是写了结果，会按 callId 覆盖同一条，不会重复。
		 */
		function backfillJoinToolResult(conversationId: string, content: string): void {
			const ensured = ensureConversationRoot(conversationId);
			if ('error' in ensured) return;
			const messages = ensured.root.messages;
			const answered = new Set(messages.filter((m) => m.role === 'tool' && m.toolCallId).map((m) => m.toolCallId));
			let callId: string | undefined;
			let callIndex = -1;
			for (let i = messages.length - 1; i >= 0 && !callId; i--) {
				const missing = messages[i].toolCalls?.find((tc) => tc.function.name === 'discussion_join' && !answered.has(tc.id));
				if (missing) {
					callId = missing.id;
					callIndex = i;
				}
			}
			if (!callId || callIndex < 0) return;
			const entry: AgentInstanceMessage = { ...message({ role: 'tool', content, toolCallId: callId }), kind: 'tool_result', data: { success: true } };
			messages.splice(callIndex + 1, 0, entry);
			ensured.root.lastUpdatedAt = Date.now();
			ensured.ctx.updatedAt = Date.now();
			// 插在中间不是增量能表达的：让前端重拉一次 ctx（在飞 overlay 按 id 合并，不受影响）
			broadcastToConversation(conversationId, { type: 'messages_reordered', timestamp: Date.now(), agentInstanceId: ensured.root.agentInstanceId, movedIds: [entry.id] });
		}
		// 这一轮正在被打断：先把本次调用的结果自己补上，别留一条没有 result 的 tool_call（D15）
		backfillJoinToolResult(conversationId, content);
		/**
		 * 组外直接组队（D14）：`discussion_join` 在组外被调用时由 groupRunHooks.join 调过来。
		 *
		 * 语义不变 —— 主会话仍是给用户看的全局视图（createGroup 新建），发起会话只是又一个成员；
		 * 它自己这一轮 run 已在 createGroup 的 interruptOutsideRun 里被打断，这里直接开轮转接手。
		 */
		function kickOffFromOrigin(group: DiscussionGroup, originConversationId: string): void {
			// 推迟一拍再开轮转：被打断的那一轮还在收尾，同一 tick 起新 Runner 会跟它抢同一个会话（它自己就是第一个发言的成员）
			setTimeout(() => {
				if (!discussionGroups[group.id]) return;	// 期间组被删了
				startCoordinator(group);
				logMsg(`[Group] 组外组队 ${group.id}：${originConversationId} 本轮已打断，开始轮转`);
			}, 0);
		}
		kickOffFromOrigin(created.group, conversationId);
		return {
			success: true,
			content,
			structured: { groupId: created.group.id, mainConversationId: created.group.mainConversationId, added },
		};
	},
	async leave(conversationId: string): Promise<ToolResult> {
		const result = leaveGroup(conversationId);
		if (!result.ok) return { success: false, content: result.error ?? '移出失败' };
		return { success: true, content: '你已移出讨论组，委托功能已恢复。' };
	},
};

// #endregion