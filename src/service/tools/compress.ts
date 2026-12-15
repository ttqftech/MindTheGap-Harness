/**
 * 内置工具 —— 上下文压缩。
 *
 * 背景：这个工具常驻在工具表里，但**不解释自己是干什么的**。功能说明只出现在 `prompt.state.md`
 * 的分档提醒里（`ctxWarn2` / `ctxWarn3`）——只有上下文真的吃紧、系统提示出现时，模型才知道
 * 该调它、以及调了要留下些什么。这样避免它一上来就随意压缩正常长度的会话。
 *
 * 做法：工具本身不碰 ctx、不发起 LLM 请求，只通过 `requestCompress` 把「下一轮 agentLoop
 * 进入前要压缩」这个意图交给 Runner。压缩必须在工具批次全部落地之后做，否则会把
 * assistant 的 tool_call 与它的结果切到压缩点两侧，重建出来的上下文会留下孤儿 tool 消息。
 *
 * 边界：工具不负责生成总结、不写消息、不记账；那些都在 `runner.performCompress()`。
 */

import { registerTool } from './registry';

// #region 内置工具 —— 上下文压缩

registerTool({
	name: 'compress_context',
	access: 'read',
	description: '仅在系统提示下调用。',
	parameters: { type: 'object', properties: {}, required: [] },
	async execute(_args, ctx) {
		ctx.requestCompress();
		return { success: true, content: '将在下一轮开始前执行上下文压缩。' };
	},
});

// #endregion
