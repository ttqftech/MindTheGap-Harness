/**
 * 讨论组老数据的 groupSeq 一次性回填。
 *
 * 背景：groupSeq 是「一次扇出事务」的组内水位线，2026-11-10 之后才随每次扇出写进所有副本。
 * 更早建的讨论组里没有它，将来做编辑重跑（从某条消息往后全组一起作废）就找不到跨会话的对齐位置。
 *
 * 做法：Service 启动、loadGroups 之后跑一次。主会话是唯一发话入口，按它的消息顺序编号；
 * 成员会话里「别人 / 用户发言」的补写按内容反查主会话取号，成员自己那一轮的细节按
 * 「下一次本成员发言的扇出时刻」归号 —— 轮次跑完才扇出，所以细节的时间一定落在这次扇出之前、
 * 上一次扇出之后。组公告与系统提示是控制面，不打号 ⇒ 不参与作废。
 *
 * 边界：只补元数据，不改正文、不改顺序、不重放任何 run。推断不出来的条目标到最近的已知水位，
 * 老组因此可能不如新组精确，但作废只会多截一点、不会把半轮留在某个会话里。
 * 完成后给组打 seqMigrated 幂等标记；新建的组自带这个标记，启动时不重复扫描。
 */

import type { AgentInstanceMessage, DiscussionGroup } from '@shared/agent';
import { discussionGroups, flushConversation, flushGroups, getConversationCtxById } from './storage';
import { logMsg } from '@shared/utils';

// #region 识别

/** 控制面 system：组公告 + 系统提示。编辑重跑不该把它们一起作废 */
function isControlEntry(entry: AgentInstanceMessage): boolean {
	return entry.role === 'system' && entry.kind !== 'notice';
}

/** 分会话里别人 / 用户发言的补写：拆出发言人显示名与去掉标签后的正文 */
function parseFanoutUser(content: string): { speaker: string; text: string } | null {
	const match = /^<role>当前发言：(.+?)<\/role>/.exec(content);
	if (!match) return null;
	const text = content.slice(match[0].length).replace(/^<interjection>用户中途插话<\/interjection>\n?/, '');
	return { speaker: match[1], text };
}

/** 主会话同一条发言的正文（插话标签只给 LLM 看，界面按 speaker / interjection 字段还原） */
function plainMainText(content: string): string {
	return content.replace(/^<interjection>用户中途插话<\/interjection>\n?/, '');
}

function matchesMain(entry: AgentInstanceMessage, speaker: string, text: string): boolean {
	if (speaker === 'user') return entry.role === 'user' && plainMainText(entry.content) === text;
	return entry.role === 'assistant' && entry.speaker === speaker && entry.content === text;
}

/** 按时间落到某个水位：取第一条「扇出时刻 ≥ 本条写入时刻」的锚点，都没有就用最后一个 */
function seqByTime(anchors: { seq: number; updatedAt: number }[], updatedAt: number): number | undefined {
	const hit = anchors.find((anchor) => anchor.updatedAt >= updatedAt);
	const target = hit ?? anchors[anchors.length - 1];
	return target?.seq;
}

// #endregion

// #region 回填

/** 主会话：按消息顺序编号。已有号的条目原样保留（重复启动不会改号） */
function assignMainSeq(messages: AgentInstanceMessage[]): void {
	let max = 0;
	for (const entry of messages) max = Math.max(max, entry.groupSeq ?? 0);
	for (const entry of messages) {
		if (isControlEntry(entry) || entry.groupSeq !== undefined) continue;
		entry.groupSeq = ++max;
	}
}

/** 成员会话：补写条目按内容反查主会话，自己那一轮的细节按本成员各次发言的扇出时刻归号 */
function assignMemberSeq(messages: AgentInstanceMessage[], mainMessages: AgentInstanceMessage[], displayName: string): void {
	const anchors = mainMessages
		.filter((entry) => entry.role === 'assistant' && entry.speaker === displayName && entry.groupSeq !== undefined)
		.map((entry) => ({ seq: entry.groupSeq as number, updatedAt: entry.updatedAt }));
	const mainAnchors = mainMessages
		.filter((entry) => entry.groupSeq !== undefined)
		.map((entry) => ({ seq: entry.groupSeq as number, updatedAt: entry.updatedAt }));
	// 同一个主会话条目会被每个成员会话各匹配一次，所以消费指针按成员会话各自维护
	const usedMainIds = new Set<string>();
	// ⚠️ 勾选已有会话建组时，成员会话里带着入组前自己的整段历史。它不属于任何一次扇出，
	//    不编号 ⇒ 不参加讨论组的作废，否则编辑一句组内发言会把人家原来的对话一起抹掉。
	const firstFanoutIndex = messages.findIndex((entry) => entry.role === 'user' && parseFanoutUser(entry.content) !== null);

	for (let i = 0; i < messages.length; i++) {
		if (firstFanoutIndex >= 0 && i < firstFanoutIndex) continue;
		const entry = messages[i];
		if (isControlEntry(entry) || entry.groupSeq !== undefined) continue;
		const fanout = entry.role === 'user' ? parseFanoutUser(entry.content) : null;
		if (fanout) {
			const hit = mainMessages.find((candidate) =>
				!usedMainIds.has(candidate.id) && candidate.groupSeq !== undefined && matchesMain(candidate, fanout.speaker, fanout.text));
			if (hit) {
				usedMainIds.add(hit.id);
				entry.groupSeq = hit.groupSeq;
			} else {
				entry.groupSeq = seqByTime(mainAnchors, entry.updatedAt);
			}
		} else {
			entry.groupSeq = seqByTime(anchors, entry.updatedAt);
		}
	}
}

/** 组内所有会话的 messages（读不到 ctx 的跳过，不为了迁移去新建空实例） */
function messagesOf(conversationId: string): AgentInstanceMessage[] | null {
	const ctx = getConversationCtxById(conversationId);
	if (!ctx) return null;
	return ctx.agentInstances[ctx.rootAgentInstanceId]?.messages ?? null;
}

function migrateOne(group: DiscussionGroup): void {
	const mainMessages = messagesOf(group.mainConversationId);
	if (!mainMessages) return;
	assignMainSeq(mainMessages);
	const touched: string[] = [group.mainConversationId];
	for (const member of group.members) {
		const messages = messagesOf(member.conversationId);
		if (!messages) continue;
		assignMemberSeq(messages, mainMessages, member.displayName);
		touched.push(member.conversationId);
	}
	// 立刻落盘：迁移只在启动时跑一次，别把改动留在防抖窗口里等下一次退出
	for (const id of touched) flushConversation(id);
}

/**
 * 启动入口：给还没迁移过的组补 groupSeq。
 * 幂等靠 DiscussionGroup.seqMigrated；新建的组自带标记，不会被扫到。
 */
export function migrateGroupSeq(): void {
	let migrated = 0;
	for (const group of Object.values(discussionGroups)) {
		if (group.seqMigrated) continue;
		migrateOne(group);
		group.seqMigrated = true;
		migrated++;
	}
	if (migrated > 0) {
		flushGroups();
		logMsg(`[Group] 已为 ${migrated} 个老讨论组回填 groupSeq`);
	}
}

// #endregion
