/**
 * 待办清单的文本编解码 —— 后端存 string，前端按同一份规则读。
 *
 * `AgentCtx.todoList` 是随 ctx.json 落盘的纯文本字段，「四状态 + 标题 + 描述」
 * 全编码进同一段 Markdown 风格文本。
 *
 * 做法：一行一条，`<下标>. [<标记>] <标题>`，下标从 0 开始，标记 ` ` / `~` / `x` / `!`
 * 分别对应 pending / doing / completed / failed。下标是给模型看的标签：`todo_list_write`
 * 的 `update.index` 直接填这个数字，不用去数第几行；render 时按数组位置重新编号，
 * parse 以行序为准、不读下标。
 * 描述拆成一行一条、写成紧跟其后的 `  > ` 续行（模型往 description 里塞换行也不会
 * 撑破结构，读回时按 `\n` 拼回去）。
 * ⚠️ 续行必须是「紧跟条目、严格两格缩进」的 `> ` 行：不能对整行先 trim，否则模型
 *   在别处自然写出的顶格 Markdown 引用 `> …` 会被吞成上一条的描述。
 *
 * 边界：这里只管文本 ↔ 结构化条目，不碰 ctx、不碰工具参数；参数定义在
 * `service/tools/todoList.ts`，写回动作落在 `Runner.applyTodoListOp()`。
 */

export type TodoStatus = 'pending' | 'doing' | 'completed' | 'failed';

export interface TodoItem {
	status: TodoStatus;
	subject: string;
	description: string;
}

const STATUS_MARK: Record<TodoStatus, string> = {
	pending: ' ',
	doing: '~',
	completed: 'x',
	failed: '!',
};

/** 描述续行：两格缩进是硬要求，用来和模型自然写出的顶格 `> 引用` 区分开 */
const DESCRIPTION_PREFIX = '  > ';
const CONTINUATION_RE = /^ {2}>(?:[ \t](.*))?$/;
/** 两组：状态标记、标题。数字下标是展示标签，必须有它能避免把普通文本行当条目 */
const ENTRY_RE = /^\d+\. \[([ ~x!])\]\s*(.*)$/;

function statusFromMark(mark: string): TodoStatus {
	switch (mark) {
		case '~': return 'doing';
		case 'x': return 'completed';
		case '!': return 'failed';
		default: return 'pending';
	}
}

/** 产出的是「一行一条」的条目数组；只有紧跟条目的缩进续行才算描述，其余行忽略并断开归属。 */
export function parseTodoList(text: string): TodoItem[] {
	const items: TodoItem[] = [];
	let last: TodoItem | undefined;
	let hasContinuation = false;
	for (const rawLine of (text ?? '').split('\n')) {
		const line = rawLine.replace(/\r$/, '');
		// 先判续行：严格两格缩进，顶格的 `> 引用` / 描述里伪装成条目的文本都不会被误认
		const continuation = CONTINUATION_RE.exec(line);
		if (continuation) {
			if (last) {
				const piece = continuation[1] ?? '';
				last.description = hasContinuation ? `${last.description}\n${piece}` : piece;
				hasContinuation = true;
			}
			continue;
		}
		const entry = ENTRY_RE.exec(line);
		if (entry) {
			// 下标不读：条目身份由行序决定，render 时统一重编号
			last = { status: statusFromMark(entry[1]), subject: entry[2].trim(), description: '' };
			items.push(last);
			hasContinuation = false;
			continue;
		}
		// 无法识别的行（标题、空行、顶格引用…）隔断归属，防止后面的引用接到前面的条目上
		last = undefined;
	}
	return items;
}

/** 产出的是可直接塞进 `ctx.todoList` 的全文；空清单返回空串，不写标题行。 */
export function renderTodoList(items: TodoItem[]): string {
	if (items.length === 0) return '';
	const lines: string[] = [];
	for (const [index, item] of items.entries()) {
		// 标题里若混进换行会撑破「一行一条」，折成空格
		lines.push(`${index}. [${STATUS_MARK[item.status]}] ${item.subject.replace(/\s*\n\s*/g, ' ')}`);
		// 描述里的换行在这里就摊平成多条续行；不 trim，保证首尾空行与行尾空格 round-trip 无损
		const description = item.description;
		if (description) {
			for (const piece of description.replace(/\r\n/g, '\n').split('\n')) {
				lines.push(piece ? `${DESCRIPTION_PREFIX}${piece}` : DESCRIPTION_PREFIX.trimEnd());
			}
		}
	}
	return `# 待办清单\n${lines.join('\n')}`;
}
