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
 * - 消息流：fanoutUserMessage 搬正文 + 用户附件（产物复制到各会话目录），fanoutMemberSpeech 只搬正文；
 *   主会话的成员发言额外带一条只读来源指针（来源会话 + 那轮主链账本）
 *   思考 / 工具调用 / 工具结果仍不进别人的 ctx（D3），来源指针由 `toLlmMessages()` 剥掉，不进模型上下文。
 * - 轮转：GroupCoordinator 以主会话的名义注册进 runManager（GroupRunHandle），
 *   按入组顺序逐个成员起真实 Runner（startGroupMemberTurn），endPath 走完才交出发言权（D5）；
 *   最后一轮正文即发言正文，调 `pass_turn` = 本轮弃权（不扇出、不写任何会话，D13）；
 *   整圈全弃权 / 达到圈数上限 / 被取消 → 结束。
 *
 * 边界：不碰 HTTP（路由在 http-server.ts）、不碰 agentLoop 内部（runGroupTurn 在 runner.ts）；
 * runManager 反向依赖这里只能靠注入（groupRunHooks 由 http-server 塞进 initRunManager），避免成环。
 */

import type { AgentInstance, AgentRunRequest, ConversationRunStatus, DiscussionGroup, DiscussionGroupMember, GroupSpeechSource, LlmAttachmentRef, LlmMessage, ModelConfig, ToolResult, UsageEntry } from '@shared/agent';
import { DEFAULT_THINKING_PARAM } from '@shared/agent';
import type { GroupRunHooks } from './runner';
import { ensureConversationRoot, message } from './runner';
import type { GroupRunHandle } from './runManager';
import { broadcastToConversation, cancelRun, getRunner, groupChanged, notifyParentOfTerminal, registerGroupRun, startGroupMemberTurn, unregisterGroupRun } from './runManager';
import { conversations, createConversation, discussionGroups, flushGroups, getConversationCtxById, groupOfConversation, settings, snapshot } from './storage';
import { getMode } from './plugins/loader';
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
function appendEntry(conversationId: string, msg: LlmMessage, extra?: { speaker?: string; interjection?: true; source?: GroupSpeechSource }): void {
	const ensured = ensureConversationRoot(conversationId);
	if ('error' in ensured) {
		logMsg(`[Group] 补写消息失败（${conversationId}）: ${ensured.error}`);
		return;
	}
	const entry = message(msg);
	if (extra?.speaker) entry.speaker = extra.speaker;
	if (extra?.interjection) entry.interjection = true;
	if (extra?.source) entry.source = extra.source;
	ensured.root.messages.push(entry);
	ensured.root.lastUpdatedAt = Date.now();
	ensured.ctx.updatedAt = Date.now();
	broadcastToConversation(conversationId, { type: 'message_appended', timestamp: Date.now(), agentInstanceId: ensured.root.agentInstanceId, entry });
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
	appendEntry(group.mainConversationId, { role: 'user', content: `${tag}${text}`, attachments: refsFor(group.mainConversationId) }, interjection ? { interjection: true } : undefined);
	for (const member of group.members) {
		appendEntry(member.conversationId, { role: 'user', content: `<role>当前发言：user</role>${tag}${text}`, attachments: refsFor(member.conversationId) }, { speaker: 'user', ...(interjection ? { interjection: true as const } : {}) });
	}
}

/** 成员发言 → 主会话 assistant + speaker 字段（toLlmMessages 剥字段），其他成员 user + `<role>` 前缀；发言者自己的会话不写（它自己的输出已在自己的 messages 里） */
function fanoutMemberSpeech(group: DiscussionGroup, speaker: DiscussionGroupMember, text: string, source?: GroupSpeechSource): void {
	appendEntry(group.mainConversationId, { role: 'assistant', content: text }, { speaker: speaker.displayName, source });
	for (const member of group.members) {
		if (member.conversationId === speaker.conversationId) continue;
		appendEntry(member.conversationId, { role: 'user', content: `<role>当前发言：${speaker.displayName}</role>${text}` }, { speaker: speaker.displayName });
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
 * 建组：新建主会话（真 conversation，chatConfig 克隆全局默认模板）+ 记录组关系 +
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
	const group: DiscussionGroup = { id: groupId, name: params.name?.trim() || undefined, mainConversationId: main.id, members: [], createdAt: Date.now() };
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

/** 解散 = 成员全部移出 + 移除 system，主会话与组对象保留，之后还能再加会话（D11） */
export function dissolveGroup(groupId: string): { ok: boolean; error?: string } {
	const group = discussionGroups[groupId];
	if (!group) return { ok: false, error: `讨论组不存在: ${groupId}` };
	cancelGroupRun(group.mainConversationId);
	const removed = [...group.members];
	for (const member of removed) {
		delete conversations[member.conversationId]?.groupId;
		delete conversations[member.conversationId]?.groupRole;
		appendEntry(member.conversationId, { role: 'system', content: LEAVE_TEXT_FOR_MEMBER });
	}
	group.members = [];
	if (removed.length > 0) {
		appendEntry(group.mainConversationId, { role: 'system', content: `用户已将${removed.map((m) => m.displayName).join('、')} 从讨论组中移除。` });
	}
	flushGroupsAndNotify();
	return { ok: true };
}

/** 删除整个讨论组：先解散，再删主会话与组对象（成员会话保留，历史不回滚） */
export function deleteGroup(groupId: string): { ok: boolean; error?: string } {
	const group = discussionGroups[groupId];
	if (!group) return { ok: false, error: `讨论组不存在: ${groupId}` };
	const result = dissolveGroup(groupId);
	if (!result.ok) return result;
	const mainId = group.mainConversationId;
	cancelRun(mainId);
	notifyParentOfTerminal(mainId);
	background.forgetConversation(mainId);
	delete conversations[mainId];
	delete discussionGroups[groupId];
	flushGroupsAndNotify();
	return { ok: true };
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

// #endregion

// #region 轮转协调器（主会话的 run）

/** 圈数硬上限的兜底值：不设太低，常规退出仍靠「整圈全弃权」或用户停止 */
const DEFAULT_GROUP_MAX_ROUNDS = 8;
const MAX_GROUP_MAX_ROUNDS = 50;

function clampGroupRounds(value: unknown): number | null {
	const n = typeof value === 'string' ? Number(value) : value;
	if (typeof n !== 'number' || !Number.isFinite(n)) return null;
	return Math.min(MAX_GROUP_MAX_ROUNDS, Math.max(1, Math.round(n)));
}

/**
 * 圈数上限从哪里来（跟 mode 用同一套配置），按优先级：
 * ① 本次 run 的 `params.groupMaxRounds` —— Composer 表单值，想按会话临时改就给模式加个 form 控件；
 * ② 主会话 `chatConfig.modeParams[modeId].groupMaxRounds` —— 该会话存过的表单选择；
 * ③ 主会话模式的 `mode.json → params.groupMaxRounds` —— 想全局定就改这一行；
 * ④ 兜底 8 圈。
 * ⚠️ 讨论组没有自己的 mode：模式挂在会话上（主会话的 mode 只是 Composer 配置载体，成员各用各的）。
 */
function groupMaxRoundsFor(mainId: string, override: unknown): number {
	const conv = conversations[mainId];
	const cfg = conv?.chatConfig ?? settings.chatDefaults;
	const modeId = conv?.modeId ?? cfg.modeId;
	return clampGroupRounds(override)
		?? clampGroupRounds(cfg.modeParams?.[modeId]?.groupMaxRounds)
		?? clampGroupRounds(getMode(modeId)?.params?.groupMaxRounds)
		?? DEFAULT_GROUP_MAX_ROUNDS;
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
					fanoutMemberSpeech(group, member, speech.text, speech.source);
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

	/** 跑一个成员的轮次，返回发言正文；哨兵 / 失败 / 中断返回 null（中断会顺手终止整场讨论） */
	private async runMemberTurn(member: DiscussionGroupMember): Promise<{ text: string; source?: GroupSpeechSource } | null> {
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
		return { text: summary, source: usage ? { conversationId: member.conversationId, usage } : undefined };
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
	const coordinator = new GroupCoordinator(group.id, mainId, groupMaxRoundsFor(mainId, request.params?.groupMaxRounds));
	coordinators.set(mainId, coordinator);
	registerGroupRun(mainId, coordinator);
	void coordinator.drive();
	return { ok: true, conversationId: mainId };
}

// #endregion

// #region 工具钩子（discussion_join / discussion_leave 的实现，由 http-server 注入 runManager）

export const groupRunHooks: GroupRunHooks = {
	async join(conversationId: string, targetConversationId: string): Promise<ToolResult> {
		const group = groupOfConversation(conversationId);
		if (!group) return { success: false, content: '你当前不在任何讨论组中，无法拉人入组。' };
		const target = conversations[targetConversationId];
		if (!target) return { success: false, content: `目标会话不存在: ${targetConversationId}` };
		const result = joinToGroup(group.id, [targetConversationId]);
		if (!result.ok) return { success: false, content: result.error ?? '入组失败' };
		const added = result.added?.[0];
		return { success: true, content: `已将「${target.title}」（${added?.displayName}，组内 ID ${added?.memberId}）拉入讨论组。主会话将重启轮转让新成员发言。`, structured: { groupId: group.id, added } };
	},
	async leave(conversationId: string): Promise<ToolResult> {
		const result = leaveGroup(conversationId);
		if (!result.ok) return { success: false, content: result.error ?? '移出失败' };
		return { success: true, content: '你已移出讨论组，委托功能已恢复。' };
	},
};

// #endregion
