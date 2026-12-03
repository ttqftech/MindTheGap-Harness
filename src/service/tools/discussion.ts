/**
 * 内置工具 —— 讨论组（v4，见 docs/工作清单-v4讨论组.md §6）。
 *
 * discussion_join / discussion_leave 的实现就是调用 Runner 注入的编排原语（groupRunHooks → groupManager），
 * 自己不碰组状态；list_conversations 给 agent 看会话标题与描述，用来挑要拉进组的目标（D8）。
 * pass_turn 是「本轮弃权」的结构化信号，替代原来靠自由文本写「空」的哨兵（D13）。
 * 可见性由 tools/core.ts 统一裁：四个工具都只在组内可见，discussion_leave / pass_turn 仅成员会话可见。
 */

import { conversationMetas } from '../storage';
import { registerTool } from './registry';

// #region 内置工具 —— 讨论组

registerTool({
	name: 'list_conversations',
	access: 'read',
	description:
		'读取当前所有会话的列表（id / 标题 / 描述 / 是否已在讨论组中）。讨论组里用它挑选要拉入组的目标会话。',
	parameters: { type: 'object', properties: {} },
	async execute(_args, ctx) {
		const metas = conversationMetas()
			.filter((meta) => meta.id !== ctx.ctx.conversationId)
			.slice(0, 50)
			.map((meta) => ({
				id: meta.id,
				title: meta.title,
				description: meta.description,
				inGroup: !!meta.groupId,
			}));
		if (metas.length === 0) return { success: true, content: '没有其他会话。', structured: { conversations: metas } };
		const lines = metas.map((meta) => `- ${meta.id}｜${meta.title}${meta.description ? `｜${meta.description}` : ''}${meta.inGroup ? '｜（已在讨论组中，不能再加入）' : ''}`);
		return { success: true, content: lines.join('\n'), structured: { conversations: metas } };
	},
});

registerTool({
	name: 'discussion_join',
	access: 'read',
	description:
		'把一个不在任何讨论组中的会话拉进你当前所在的讨论组。新成员会收到成员介绍，主会话将重启轮转让新成员发言。' +
		'目标会话 id 用 list_conversations 查。',
	parameters: {
		type: 'object',
		properties: {
			conversationId: { type: 'string', description: '要拉入讨论组的会话 id' },
		},
		required: ['conversationId'],
	},
	async execute(args, ctx) {
		const targetId = String(args.conversationId ?? '').trim();
		if (!targetId) return { success: false, content: 'conversationId 不能为空' };
		return ctx.discussionJoin(targetId);
	},
});

registerTool({
	name: 'discussion_leave',
	access: 'read',
	description:
		'让你自己退出当前讨论组。退出后你的委托功能（delegate）恢复，历史消息保留；本轮发言仍会正常结束。',
	parameters: { type: 'object', properties: {} },
	async execute(_args, ctx) {
		return ctx.discussionLeave();
	},
});

registerTool({
	name: 'pass_turn',
	access: 'read',
	description:
		'本轮没有要补充的内容：弃权并立刻结束你的轮次。' +
		'有新内容时不要调用它 —— 直接把发言写在回复正文里，正文就是你的发言。' +
		'仅在讨论组中轮到你发言时可用。',
	parameters: { type: 'object', properties: {} },
	async execute(_args, ctx) {
		// 复用 finish 原语收尾（空 summary ⇒ 不触发反思、不产生发言正文）；
		// 「弃权」由 groupManager 认本轮 assistant 的 toolCalls，不靠模型写「空」。
		const result = await ctx.finish('');
		return { ...result, content: '本轮弃权，已结束你的轮次。' };
	},
});

// #endregion