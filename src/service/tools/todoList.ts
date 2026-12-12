/** 内置工具 —— 待办清单 */

import { FromSchema } from 'json-schema-to-ts';
import { registerTool } from './registry';

// #region 内置工具 —— 待办清单

registerTool({
	name: 'todo_list_read',
	access: 'read',
	description: '读取当前待办清单全文。每行开头的 `0.` `1.` … 是下标，update 时把 `index` 直接填这个数字；状态标记 `[ ]` 待办、`[~]` 进行中、`[x]` 完成、`[!]` 失败；条目下面缩进两格的 `> ` 行是它的描述，多行描述会拆成多行续行。',
	parameters: { type: 'object', properties: {}, required: [] },
	async execute(_args, ctx) {
		const list = ctx.readTodoList();
		return { success: true, content: list || '(待办清单为空)' };
	},
});

/**
 * ⚠️ 各字段 description 里的「仅限 add / 仅限 update」是给模型的用法约束，代码层不设限：
 * `subject` / `description` 在 update 时同样能改，`status` 在 add 时也能指定。
 * 不传或留空 = 不改（因此没有「清空描述」这个动作）。
 */
const todoListWriteSchema = {
	type: 'object',
	properties: {
		op: { type: 'string', enum: ['add', 'update'], description: '操作类型' },
		subject: { type: 'string', description: '仅限 add 操作。简短的事项标题，如「修复登录页样式」' },
		description: { type: 'string', description: '仅限 add 操作。简单描述任务内容，包含上下文、验收标准等，供上下文压缩后回看' },
		index: { type: 'integer', description: '仅限 update 操作。从 0 开始的下标，就是 todo_list_read 返回的清单里每行开头的数字' },
		status: { type: 'string', enum: ['pending', 'doing', 'completed', 'failed'], description: '仅限 update 操作' },
	},
	required: ['op'],
} as const;

export type TodoListWriteArgs = FromSchema<typeof todoListWriteSchema>;

registerTool({
	name: 'todo_list_write',
	access: 'read',
	description:
		'修改待办清单。进行复杂任务前，建议使用 add 添加多条分步待办事项，并在后续工作过程中使用 update 标记进行中和完成。',
	parameters: { ...todoListWriteSchema },
	async execute(args: TodoListWriteArgs, ctx) {
		const result = ctx.writeTodoList({
			op: args.op,
			subject: args.subject,
			description: args.description,
			index: args.index,
			status: args.status,
		});
		// ⚠️ structured 带上改后的全文：侧栏清单靠 tool_end 事件就地更新，
		//   不带就得等 run 结束再拉 /todolist，流式期间面板会一直停在旧内容。
		return {
			success: true,
			content: `待办清单已更新：\n${result || '(空)'}`,
			structured: { todoList: result },
		};
	},
});

// #endregion
