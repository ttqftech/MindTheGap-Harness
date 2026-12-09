/**
 * 内置工具 —— 讨论组（v4，见 docs/工作清单-v4讨论组.md §6）。
 *
 * discussion_join / discussion_leave 的实现就是调用 Runner 注入的编排原语（groupRunHooks → groupManager），
 * 自己不碰组状态；list_conversations 给 agent 看会话标题与描述，用来挑要拉进组的目标（D8）。
 * pass_turn 是「本轮弃权」的结构化信号，替代原来靠自由文本写「空」的哨兵（D13）。
 * 可见性由 tools/core.ts 统一裁：discussion_join / list_conversations 组内外都可见（组外调用 = 直接组队，D14），
 * discussion_leave / pass_turn 仅成员会话可见。
 */

import { conversationMetas } from '../storage';
import { registerTool } from './registry';

// #region 内置工具 —— 讨论组

registerTool({
	name: 'list_conversations',
	access: 'read',
	description:
		'读取近期会话列表，了解用户最近做了些什么。',
	parameters: { type: 'object', properties: {} },
	async execute(_args, ctx) {
		const metas = conversationMetas()
			.filter((meta) => meta.id !== ctx.ctx.conversationId)
			.slice(0, 25)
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
		'将指定会话加入讨论组，用于向历史会话查询当时的具体内容，或共同探讨用户的问题。',
	parameters: {
		type: 'object',
		properties: {
			conversationId: { type: 'string', description: '会话 id' },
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
		'退出讨论组，回到独立工作模式。委托工具（delegate）将在退出讨论组后恢复。',
	parameters: { type: 'object', properties: {} },
	async execute(_args, ctx) {
		return ctx.discussionLeave();
	},
});

registerTool({
	name: 'pass_turn',
	access: 'read',
	description:
		'若本轮没有要补充的内容，调用此工具以放弃发言。' +
		'仅在讨论组中轮到你发言时可用。',
	parameters: { type: 'object', properties: {} },
	async execute(_args, ctx) {
		// 走结束原语收尾（空 summary ⇒ 不触发反思、不产生发言正文）；
		// 「弃权」由 groupManager 认本轮 assistant 的 toolCalls，不靠模型写「空」。
		const result = await ctx.endTurn('');
		return { ...result, content: '已放弃发言。' };
	},
});

// #endregion
