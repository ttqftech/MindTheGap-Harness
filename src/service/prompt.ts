/* ==========================================================================
   提示词模板渲染器 — MindTheGap-Harness

   代码里既没有「提示词内容」，也没有「拼接顺序」：
   每个 Agent 的 `prompt.md` **本身就是**这份 system prompt 的模板 ——写什么、放在哪、要不要放，全部由模板里的占位符决定。

   本文件只做两件事：
     1. `buildPromptScope(ctx)` —— 把运行时状态整理成变量（唯一的作用域出口）；
     2. `renderTemplate()`      —— 渲染模板。

   模板语法（自写，零依赖）：

     {{var}} / {{a.b}} / {{.}}          变量替换，未定义 → 空串
     {{#if var}} … {{else}} … {{/if}}   条件段
     {{#each list}} … {{else}} … {{/each}}  循环段（对象项可直接写字段名，{{.}} 是当前项）
     {{! 单行说明 }}                     注释，不进入输出
     {{!-- 整块说明 --}}                 块注释，**体内可以写 {{ 花括号 }}**（写模板说明用这个）

   标签内允许空格（`{{ #if x }}` ≡ `{{#if x}}`），段可以任意层级嵌套。
   ========================================================================== */

import { join } from 'node:path';
import type { AgentDefinition, AgentInstance, BackgroundTask, ModeDefinition, ModeLimits, ToolSafety } from '@shared/agent';
import { isReadonlySafety } from './safety';

// #region 模板引擎

interface TemplateTextNode {
	kind: 'text';
	value: string;
}

interface TemplateVarNode {
	kind: 'var';
	key: string;
}

interface TemplateSectionNode {
	kind: 'section';
	/** if = 条件段；each = 循环段 */
	mode: 'if' | 'each';
	key: string;
	body: TemplateNode[];
	alt: TemplateNode[] | null;
}

type TemplateNode = TemplateTextNode | TemplateVarNode | TemplateSectionNode;

/** 解析中的段：inAlt 表示「已经过了 {{else}}」 */
interface TemplateFrame {
	node: TemplateSectionNode;
	inAlt: boolean;
}

/** 标签体里不允许出现花括号；md 里要写 `{{` 字面量时请用块注释包起来 */
const TAG_PATTERN = /\{\{([^{}]*)\}\}/g;

const COMMENT_OPEN = '{{!--';
const COMMENT_CLOSE = '--}}';

/**
 * 剥掉块注释 `{{!-- … --}}`（在解析标签之前做，所以体内可以随便写花括号）。
 *
 * 用「配平扫描」而不是正则：注释里再写一对 `{{!-- … --}}`（写语法示例时很自然）不会提前结束。
 * 唯一会吃掉正文的写法是**注释里落了孤立的 `--}}`** —— 那之后的内容会被当成注释直到文件结尾。
 */
function stripBlockComments(template: string): string {
	let out = '';
	let cursor = 0;
	for (;;) {
		const start = template.indexOf(COMMENT_OPEN, cursor);
		if (start < 0) return out + template.slice(cursor);
		out += template.slice(cursor, start);
		let depth = 1;
		let scan = start + COMMENT_OPEN.length;
		while (depth > 0) {
			const nextOpen = template.indexOf(COMMENT_OPEN, scan);
			const nextClose = template.indexOf(COMMENT_CLOSE, scan);
			if (nextClose < 0) {
				scan = template.length;			// 没闭合：一直吃到结尾
				break;
			}
			if (nextOpen >= 0 && nextOpen < nextClose) {
				depth += 1;
				scan = nextOpen + COMMENT_OPEN.length;
				continue;
			}
			depth -= 1;
			scan = nextClose + COMMENT_CLOSE.length;
		}
		cursor = scan;
	}
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === 'object';
}

/**
 * 解析成节点树。
 * md 写坏了（段没闭合、多余的结束标签）不抛错：未闭合的段按已解析的内容收尾。
 */
function parseTemplate(template: string): TemplateNode[] {
	const root: TemplateNode[] = [];
	const stack: TemplateFrame[] = [];

	const append = (node: TemplateNode): void => {
		const frame = stack[stack.length - 1];
		if (!frame) {
			root.push(node);
			return;
		}
		if (frame.inAlt) {
			if (!frame.node.alt) frame.node.alt = [];
			frame.node.alt.push(node);
			return;
		}
		frame.node.body.push(node);
	};

	const tagRe = new RegExp(TAG_PATTERN.source, 'g');
	let cursor = 0;
	let match: RegExpExecArray | null;
	while ((match = tagRe.exec(template))) {
		if (match.index > cursor) append({ kind: 'text', value: template.slice(cursor, match.index) });
		cursor = match.index + match[0].length;

		const tag = match[1].trim();
		if (!tag || tag.startsWith('!')) continue;				// 空标签 / 注释
		if (tag === 'else') {
			const frame = stack[stack.length - 1];
			if (frame) frame.inAlt = true;
			continue;
		}
		if (tag.startsWith('/')) {						// 段结束
			const frame = stack.pop();
			if (frame) append(frame.node);
			continue;
		}
		if (tag.startsWith('#')) {						// 段开始：{{#if x}} / {{#each x}}
			const key = tag.replace(/^#(?:each|if)\s*/, '').trim();
			stack.push({
				node: { kind: 'section', mode: tag.startsWith('#each') ? 'each' : 'if', key, body: [], alt: null },
				inAlt: false,
			});
			continue;
		}
		append({ kind: 'var', key: tag });
	}
	if (cursor < template.length) append({ kind: 'text', value: template.slice(cursor) });

	while (stack.length > 0) {
		const frame = stack.pop() as TemplateFrame;
		append(frame.node);
	}
	return root;
}

/** 支持 `a.b` 逐级取值；`.` 表示当前循环项 */
function lookupVar(scope: Record<string, unknown>, key: string): unknown {
	if (key === '.') return scope['.'];
	let cur: unknown = scope;
	for (const part of key.split('.')) {
		if (!isRecord(cur)) return undefined;
		cur = cur[part];
	}
	return cur;
}

function truthy(v: unknown): boolean {
	if (v === undefined || v === null || v === false || v === '' || v === 0) return false;
	if (Array.isArray(v)) return v.length > 0;
	return true;
}

function stringify(v: unknown): string {
	if (v === undefined || v === null) return '';
	if (Array.isArray(v)) return v.map(stringify).filter(Boolean).join('\n');
	if (isRecord(v)) return JSON.stringify(v);
	return String(v);
}

/** 循环项的局部作用域：对象项把字段摊平，同时用 `.` 指向整项 */
function itemScope(scope: Record<string, unknown>, item: unknown): Record<string, unknown> {
	return isRecord(item) ? { ...scope, '.': item, ...item } : { ...scope, '.': item };
}

function renderNodes(nodes: TemplateNode[], scope: Record<string, unknown>): string {
	let out = '';
	for (const node of nodes) {
		if (node.kind === 'text') {
			out += node.value;
			continue;
		}
		if (node.kind === 'var') {
			out += stringify(lookupVar(scope, node.key));
			continue;
		}
		const value = lookupVar(scope, node.key);
		if (node.mode === 'if') {
			if (truthy(value)) out += renderNodes(node.body, scope);
			else if (node.alt) out += renderNodes(node.alt, scope);
			continue;
		}
		if (Array.isArray(value) && value.length > 0) {
			for (const item of value) out += renderNodes(node.body, itemScope(scope, item));
		} else if (node.alt) {
			out += renderNodes(node.alt, scope);
		}
	}
	return out;
}

/** 渲染模板（模板解析不缓存：每轮 agentLoop 只有个位数 KB，开销可忽略） */
export function renderTemplate(template: string, scope: Record<string, unknown>): string {
	return renderNodes(parseTemplate(stripBlockComments(template)), scope);
}

/**
 * 模板渲染的收尾整理（system prompt / 强度指令 / 动态状态三处共用）。
 *
 * `{{#if}}` / `{{#each}}` 独占一行时，去掉的段会在输出里留下成串空行，
 * 空行不改变语义但**照原价计费**，而且会让「同一份内容的哈希」随空行数量漂移
 * （请求日志里的 prefix 观测、缓存比对都靠哈希）。
 *
 * ⚠️ 先把 CRLF 归一成 LF 再压：老 md 里混着 `\r\n`，`\r` 夹在 `\n` 之间时
 * `/\n{3,}/` 匹配不到，压缩会静默失效（写模板的人并不会去数文件是哪种换行）。
 */
export function tidyTemplateText(text: string): string {
	return text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// #endregion

// #region 作用域

export interface PromptToolInfo {
	name: string;
	description: string;
}

export interface PromptContext {
	agentInstance: AgentInstance;
	def: AgentDefinition;
	mode: ModeDefinition;
	/** 基座提示词（settings.basePrompt，由调用方传入；模板里不写 `{{ basePrompt }}` 就不进入 system prompt） */
	basePrompt: string;
	/** 本次 run 生效的模式参数（Composer 动态表单 → 覆盖 mode.json 的 params） */
	params?: Record<string, unknown>;
	/** 本次 run 的轮数上限（`limits.maxRounds` 插值后的值，由 Runner 传入） */
	maxRounds: number;
	/**
	 * 工作目录（文件相对路径的基准 + shell 的 cwd）。
	 * 用户选了文件夹就是那个；没选时 = 本会话的临时工作空间（`conversationDir/workspace`），
	 * 由 Runner 在开跑时算好传进来 —— **不用进程 cwd 兜底**。
	 */
	runningDir: string;
	/** 工具安全性档位（全局设置，Runner 开跑时固化）。提示词里以 {{ safety }} / {{#if safetyReadOnly}} 读 */
	safety: ToolSafety;
	/** 会话目录 = **内务区**（ctx.json / requestLog.jsonl / backups/），不是模型作业区。缺省时对应变量为空串 */
	conversationDir?: string;
	/** 该实例实际可见的工具（已按白名单过滤） */
	tools: PromptToolInfo[];
	/** 父 Agent 下发的任务（子会话根实例才有；`task` 里已含 `[来自父 Agent 的任务]` 前缀） */
	parentPrompt?: string;
	/** 该实例的完整子实例名册（有子时才有） */
	childAgentInstances?: AgentInstance[];
	/** 尚未完成的子实例 */
	unfinishedAgentInstances?: AgentInstance[];
	/**
	 * 本会话当前上下文占用比例（0~1），由 Runner 从用量账本 + 模型窗口算出。
	 * 没配窗口 / 算不出来时不传：`ctx*` 变量按 0 计算、所有 `ctxWarn<N>` 全灭，模板不会误触发。
	 */
	contextUsage?: number;
	/** 委托是否已达最大深度 */
	depthExhausted?: boolean;
	todoList?: string;
	/** 后台任务（含已结束的；进程本体在 Service 内存里，这里只用于提示词展示） */
	backgroundTasks?: BackgroundTask[];
	/** MCP 外部工具说明（按策略过滤后的） */
	mcpSection?: string;
}

/**
 * 工具清单里的「人话说明」：模板输出的是一行用途，不是 JSON Schema 的复制品。
 * 未登记的工具（MCP / 动态源）退回自己的 description。
 */
const TOOL_USAGE: Record<string, string> = {
	file_read: '读取文件内容（支持 offset/limit 分段）',
	file_list: '列出目录内容',
	file_search: '按关键词 / 正则搜索文件内容',
	file_write: '写入文件（默认只新建；整份覆盖已有文件要传 force=true）',
	file_edit: '按行号区间替换文件内容',
	file_delete: '删除文件',
	file_rename: '重命名 / 移动文件（高风险操作请先 ask_user）',
	shell: '执行 shell 命令（Windows 下为 cmd.exe；git / 构建 / 跑脚本等）',
	web_search: '多引擎网络搜索：合并各引擎候选 → 独立模型按相关性打分 → 直接返回最相关页面的正文',
	web_fetch: '抓取一个 URL 的正文（先 HTTP 直取，页面是 JS 空壳时自动改用无头浏览器渲染）',
	todo_list_read: '读取当前待办清单',
	todo_list_write: '添加与更新待办清单',
	background_start: '在后台启动一条常驻 shell 命令（dev server / watch / 长跑服务），立刻返回任务 id',
	background_output: '读取某个后台任务的终端输出（默认只给增量，full=true 给全文）',
	background_wait: '等一个后台任务结束并取走它的输出（相当于把它当普通 shell 用）',
	background_stop: '停止一个后台任务（连子进程一起收掉）',
	delegate: '把子任务委托给其他 Agent（可一次委托多条，并行执行）',
	resume_child: '恢复 / 唤醒一个子 Agent，让它接着做（正在运行的不能恢复）',
	ask_child: '向某个子 Agent 提问（只读它已有的记录，不改变它的状态）',
	ask_user: '向用户提问并等待回答（会暂停你的进程，用户回答后继续）',
};

/** 后台任务状态的人话标签（模板里 `{{statusLabel}}` 用） */
const BACKGROUND_STATUS_LABEL: Record<BackgroundTask['status'], string> = {
	running: '运行中',
	completed: '已正常退出',
	failed: '已异常退出',
	stopped: '已被停止',
};

function platformLabel(): string {
	const p = process.platform;
	if (p === 'win32') return 'Windows';
	if (p === 'darwin') return 'macOS';
	return 'Linux';
}

function shellLabel(): string {
	return process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
}

function nowLabel(): string {
	try {
		return new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
	} catch {
		return new Date().toISOString();
	}
}

function statusLabel(status: AgentInstance['status']): string {
	switch (status) {
		case 'running': return '运行中';
		case 'pending': return '等待中';
		case 'succeeded': return '已完成';
		case 'failed': return '已失败';
		case 'interrupted': return '已中断';
		default: return String(status);
	}
}

function oneLine(text?: string): string {
	if (!text) return '(未说明)';
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

/** 子实例在模板里的形状（名册 / 未完成清单共用） */
function childEntry(agentInstance: AgentInstance): Record<string, unknown> {
	return {
		agentInstanceId: agentInstance.agentInstanceId,
		conversationId: agentInstance.conversationId,
		agentId: agentInstance.agentId,
		agentName: agentInstance.agentName,
		depth: agentInstance.depth,
		status: agentInstance.status,
		statusLabel: statusLabel(agentInstance.status),
		taskLine: oneLine(agentInstance.task),
		interruptReason: agentInstance.interruptReason ?? '',
	};
}

/** 一条警告阈值：档位号 N 与它对应的「剩余量」门槛 */
interface WarnThreshold {
	level: number;
	atRemaining: number;
}

/**
 * 从 `mode.limits` 里扫出某一组警告阈值。
 *
 * 键名是开放集合：`roundsWarnAtRemaining1/2/3/4…` 或 `ctxWarnAtRemaining1/2/3/4…`，
 * 后缀数字就是档位号，**数字越高余量越少**。用键名扫描而不是写死三档，是为了让模式作者
 * 想加一档时只改 mode.json，不用回来改代码；解析不到的引用（`"[foo]"` 还留在字段里）直接跳过。
 */
function readWarnThresholds(limits: ModeLimits | undefined, prefix: 'roundsWarnAtRemaining' | 'ctxWarnAtRemaining'): WarnThreshold[] {
	const pattern = new RegExp(`^${prefix}(\\d+)$`);
	const out: WarnThreshold[] = [];
	for (const [key, raw] of Object.entries(limits ?? {})) {
		const match = pattern.exec(key);
		if (!match || raw === undefined || raw === null || raw === '') continue;
		const atRemaining = Number(raw);
		if (!Number.isFinite(atRemaining)) continue;
		out.push({ level: Number(match[1]), atRemaining });
	}
	return out.sort((a, b) => a.level - b.level);
}

/**
 * 算出当前该亮的**唯一**一档（0 = 还没进警告区）。
 *
 * 命中条件是「剩余量 <= 该档阈值」，所以余量越少命中的档越多；这时取**档位号最大**的，
 * 低档全部压灭 —— 三段文案是递进关系，同时出现会自相矛盾。
 */
function activeWarnLevel(remaining: number, thresholds: WarnThreshold[]): number {
	let active = 0;
	for (const threshold of thresholds) {
		if (remaining <= threshold.atRemaining && threshold.level > active) active = threshold.level;
	}
	return active;
}

/** 给模板读的电平量：配置里出现的每一档都给一个布尔值，只有命中档为 true */
function warnFlags(varPrefix: 'roundsWarn' | 'ctxWarn', active: number, thresholds: WarnThreshold[]): Record<string, boolean> {
	const flags: Record<string, boolean> = {};
	for (const threshold of thresholds) flags[`${varPrefix}${threshold.level}`] = threshold.level === active;
	return flags;
}

/** 供 Runner 判断「是否已在警告区」（结束路径要不要压掉反思）。模板不直接用它。 */
export function roundsWarnLevel(limits: ModeLimits | undefined, roundsRemaining: number): number {
	return activeWarnLevel(roundsRemaining, readWarnThresholds(limits, 'roundsWarnAtRemaining'));
}

/**
 * 模板里可见的**全部**变量 —— 这是提示词与运行时之间唯一的接口。
 * 加变量只改这里，md 里用不用由模板作者决定。
 *
 * 按「会不会每轮变」分组，同时也是模板里建议的书写顺序：
 * A 组一次 run 内不变，写进 `prompt.md` 不会破坏缓存前缀；
 * B 组每轮都变，**只能**写进 `prompt.state.md`（拼在请求尾部、不进 messages）。
 *
 * ── A. 身份 / 位置 / 环境（稳定） ──────────────────────────────
 * | `agentId` `agentName` `agentInstanceId` | 本实例是谁 |
 * | `modeId` `modeName` `depth` `maxDepth` | 所处模式与层级 |
 * | `isRoot` `isSubAgent` `parentAgentInstanceId` | 树上位置（根实例没有父实例） |
 * | `platform` `shell` `time` | 运行环境（`time` 每次渲染都变，别放进 system prompt） |
 * | `runningDir` `workspaceDir` `docsDir` `tmpDir` | 工作目录、临时工作空间与建议子目录 |
 * | `conversationDir` `backupsDir` `mtgBinaryDir` | 内务区、删除兜底目录、MTG 安装目录；`conversationDir` 缺省时相关变量为空串 |
 * | `safety` `safetyReadOnly` `safetyShellReview` `readOnly` | 工具安全性档位 |
 * | `basePrompt` | 基座提示词（模板里不写这个占位符就不会出现在 system prompt 里） |
 * | `parentPrompt` `hasParentPrompt` | 父 Agent 下发的任务（子实例才有） |
 * | `tools` `hasTools` `hasTool` | 工具清单与 `hasTool.delegate` / `hasTool.shell` 之类的开关 |
 * | `delegatableAgents` `canDelegate` `depthExhausted` | 委托能力 |
 * | `mcpSection` `hasMcp` | MCP 外部工具说明 |
 *
 * ── B. 每轮变化的运行状态（只放 state.md） ─────────────────────
 * | `todoList` `hasTodoList` `todoListEnabled` | 待办清单 |
 * | `children` `hasChildren` `unfinished` `hasUnfinished` | 子实例名册与尚未完成的子实例（含 `interruptReason`） |
 * | `backgroundTasks` `hasBackgroundTasks` `runningBackgroundTasks` `endedBackgroundTasks` | 后台任务（含已结束的；结束通知由 Runner 另拼尾部 system 消息） |
 * | `maxRounds` `rounds` `roundsRemaining` | 轮数上限、已跑轮数、剩余轮数 |
 * | `roundsWarn1` … `roundsWarnN` | 剩余轮数警告**电平**，互斥，只亮最高一档 |
 * | `ctxUsage` `ctxUsagePercent` `ctxRemaining` `ctxRemainingPercent` | 上下文用量（0~1 / 0~100）；模型没配上下文窗口时按 0 处理 |
 * | `ctxWarn1` … `ctxWarnN` | 剩余上下文警告**电平**，互斥；用量未知时全灭 |
 *
 * ── C. 模式参数与自动派生 ────────────────────────────────────
 * | `params` `mode.<var>` `<var>` | 模式参数三种等价写法；平铺时内置变量优先 |
 * | `stateChanged.<var>` | **边沿**量，只在值跟上轮不同时为真；判断「当前是什么状态」一律用上面的电平量 |
 *
 * `children` / `unfinished` 的每一项：`agentInstanceId` `agentId` `agentName` `depth`
 * `status` `statusLabel` `taskLine` `interruptReason`。
 *
 * ⚠️ 档位号 N 由 `limits` 里 `roundsWarnAtRemaining<N>` / `ctxWarnAtRemaining<N>` 的键名决定
 *    （1、2、3、4…都行），数字越高余量越少。命中条件「剩余量 <= 该档阈值」，
 *    同时命中多档时只亮档位号最大的那档；没配置的档位不会出现在作用域里。
 */
export function buildPromptScope(ctx: PromptContext): Record<string, unknown> {
	const agentInstance = ctx.agentInstance;
	const tools = ctx.tools.map((t) => ({ name: t.name, description: TOOL_USAGE[t.name] ?? t.description }));
	const delegatableAgents = (ctx.def.delegatable ?? [])
		.filter((id) => ctx.mode.agents[id])
		.map((id) => ({ id, name: ctx.mode.agents[id].name }));
	const children = (ctx.childAgentInstances ?? []).map(childEntry);
	const unfinished = (ctx.unfinishedAgentInstances ?? []).map(childEntry);
	const todoList = (ctx.todoList ?? '').trim();
	const backgroundTasks = (ctx.backgroundTasks ?? []).map((t) => ({
		id: t.id,
		command: t.command,
		description: t.description,
		status: t.status,
		statusLabel: BACKGROUND_STATUS_LABEL[t.status],
		startedAt: t.startedAt,
		endedAt: t.endedAt ?? 0,
		exitCode: t.exitCode ?? null,
	}));
	const runningBackgroundTasks = backgroundTasks.filter((t) => t.status === 'running');
	const endedBackgroundTasks = backgroundTasks.filter((t) => t.status !== 'running');
	const mcpSection = (ctx.mcpSection ?? '').trim();
	const isSubAgent = !!agentInstance.parentAgentInstanceId;

	// ⭐ 轮数：一道上限、一个剩余量、一组互斥的警告电平。子 Agent 在独立 conversation 里跑，
	//   它的轮数不进本会话的账，所以这里只需要 `instance.rounds`，不再有「本实例 / 总计」两套口径。
	const maxRounds = ctx.maxRounds;
	const roundsRemaining = Math.max(0, maxRounds - agentInstance.rounds);
	const roundsThresholds = readWarnThresholds(ctx.mode.limits, 'roundsWarnAtRemaining');
	const roundsFlags = warnFlags('roundsWarn', activeWarnLevel(roundsRemaining, roundsThresholds), roundsThresholds);

	// ⭐ 上下文用量：比例与百分比两套写法，外加一组互斥的警告电平。
	// ⚠️ 模型没配上下文窗口时 Runner 不传 contextUsage：此时各电平全灭、用量按 0 记，
	//   `prompt.state.md` 里那几段提醒不会误触发。
	const ctxUsageKnown = typeof ctx.contextUsage === 'number' && Number.isFinite(ctx.contextUsage);
	const ctxUsage = ctxUsageKnown ? Math.min(1, Math.max(0, ctx.contextUsage as number)) : 0;
	const ctxRemaining = 1 - ctxUsage;
	const ctxThresholds = readWarnThresholds(ctx.mode.limits, 'ctxWarnAtRemaining');
	const ctxActive = ctxUsageKnown ? activeWarnLevel(ctxRemaining, ctxThresholds) : 0;
	const ctxFlags = warnFlags('ctxWarn', ctxActive, ctxThresholds);

	// 根实例的 task 就是用户的原话（由 messages 里的 user 消息承载），不在 system prompt 里重复
	const parentPrompt = isSubAgent ? (ctx.parentPrompt ?? agentInstance.task ?? '').trim() : '';

	const scope: Record<string, unknown> = {
		// 身份 / 位置
		agentId: agentInstance.agentId,
		agentName: agentInstance.agentName,
		agentInstanceId: agentInstance.agentInstanceId,
		modeId: ctx.mode.id,
		modeName: ctx.mode.name,
		depth: agentInstance.depth,
		maxDepth: ctx.mode.maxDepth,
		isRoot: !isSubAgent,
		isSubAgent,
		parentAgentInstanceId: agentInstance.parentAgentInstanceId ?? '',

		// 运行环境
		platform: platformLabel(),
		shell: shellLabel(),
		time: nowLabel(),
		// 两个目录概念，够用了：
		//   runningDir   —— **工作目录**（文件相对路径基准 + shell cwd）。用户选了文件夹就是它；
		//                   没选时 = 本会话的临时工作空间，所以它和 workspaceDir 会是同一个路径。
		//   workspaceDir —— **临时工作空间**（会话目录下的 workspace，模型的作业区）
		// ⚠️ 两者都**不再**回退 process.cwd()（那是 MTG 自己的安装目录）。
		runningDir: ctx.runningDir || '(未指定)',
		safety: ctx.safety,
		safetyReadOnly: isReadonlySafety(ctx.safety),
		safetyShellReview: ctx.safety === 'readonly-smart' || ctx.safety === 'smart',
		readOnly: isReadonlySafety(ctx.safety),
		...(ctx.conversationDir ? {
			// conversationDir 是**内务区**（ctx.json / requestLog.jsonl / backups/），只读地告诉模型「别动」
			conversationDir: ctx.conversationDir,
			workspaceDir: join(ctx.conversationDir, 'workspace'),
			// docs / tmp 只是「建议落点」：workspace 下不预建子目录，模型写文件时自动创建
			docsDir: join(ctx.conversationDir, 'workspace', 'docs'),
			backupsDir: join(ctx.conversationDir, 'backups'),
			tmpDir: join(ctx.conversationDir, 'workspace', 'tmp'),
		} : {}),
		mtgBinaryDir: process.cwd(),

		// 基座（先占位，最后再渲染，避免自引用）
		basePrompt: '',

		// 父 Agent 下发的任务
		parentPrompt,
		hasParentPrompt: !!parentPrompt,

		// 工具
		tools,
		hasTools: tools.length > 0,
		hasTool: Object.fromEntries(tools.map((t) => [t.name, true])),

		// 委托
		delegatableAgents,
		canDelegate: delegatableAgents.length > 0,
		depthExhausted: !!ctx.depthExhausted,

		// 待办清单
		todoList,
		hasTodoList: !!todoList,
		todoListEnabled: !!ctx.mode.todoList?.enabled,

		// 子实例
		children,
		hasChildren: children.length > 0,
		unfinished,
		hasUnfinished: unfinished.length > 0,

		// 轮数（都随轮变化，只属于 prompt.state.md）
		maxRounds,
		rounds: agentInstance.rounds,
		roundsRemaining,
		...roundsFlags,

		// 上下文用量（压缩功能未上线时恒为「未使用」，各电平全灭）
		ctxUsage,
		ctxUsagePercent: Math.round(ctxUsage * 100),
		ctxRemaining,
		ctxRemainingPercent: Math.round(ctxRemaining * 100),
		...ctxFlags,

		// MCP
		mcpSection,
		hasMcp: !!mcpSection,

		// 后台任务（结束通知由 Runner 直接拼尾部 system 消息，模板只用得到「当前状态」）
		backgroundTasks,
		hasBackgroundTasks: backgroundTasks.length > 0,
		runningBackgroundTasks,
		hasRunningBackgroundTasks: runningBackgroundTasks.length > 0,
		endedBackgroundTasks,
		hasEndedBackgroundTasks: endedBackgroundTasks.length > 0,
	};

	// ⭐ 模式参数（mode.json 的 params + Composer 下方表单的选择）。三种写法都认：
	//    `{{ r }}`（平铺） / `{{ params.r }}` / `{{ mode.r }}`
	// ⚠️ 平铺时**内置变量优先**：参数起名 `time` / `tools` 盖不掉内建语义，要用自己的就写 `{{ params.time }}`。
	const params = ctx.params ?? {};
	scope.params = params;
	scope.mode = { id: ctx.mode.id, name: ctx.mode.name, ...params };
	for (const [key, value] of Object.entries(params)) {
		if (!(key in scope)) scope[key] = value;
	}

	// stateChanged：把当前 scope 快照与上轮逐键比对，供 prompt.state.md 用 `{{#if stateChanged.xxx}}` 消费。
	// **边沿语义**：只在值跟上轮不同时为真 —— 模板里判断「当前是什么状态」要用 `roundsWarn1` / `hasTodoList`
	// 这类电平变量，别用 stateChanged。这里不提供 any：各块自己判断要不要出现，全都不出现时
	// renderStatePrompt 渲染出空串，调用方自然就不拼这条消息。
	const currentSnap: Record<string, string> = {};
	for (const [k, v] of Object.entries(scope)) {
		currentSnap[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
	}
	const prevSnap = agentInstance.stateSnapshot ?? {};
	const stateChangedEntries: Record<string, boolean> = {};
	for (const key of Object.keys(currentSnap)) {
		stateChangedEntries[key] = currentSnap[key] !== prevSnap[key];
	}
	scope.stateChanged = stateChangedEntries;
	scope._stateSnapshot = currentSnap;

	// 基座自己也可以带 {{platform}} / {{time}} 之类的变量：
	// 用当前作用域再渲染一遍。此刻 scope.basePrompt 还是空串，所以基座里写 {{ basePrompt }}
	// 不会自引用。要不要把基座放进 system prompt，由 prompt.md 里有没有 {{ basePrompt }} 决定。
	scope.basePrompt = renderTemplate(ctx.basePrompt ?? '', scope).trim();
	return scope;
}

// #endregion

// #region 主入口

/**
 * 渲染某个实例的**头部** system prompt：**模板就是该 Agent 的 `prompt.md`**。
 * 返回空串时调用方**不应下发 system message**（「空」模式的 prompt.md 就是空的）。
 */
export function renderSystemPrompt(ctx: PromptContext): string {
	const template = ctx.def.prompt ?? '';
	if (!template.trim()) return '';
	return tidyTemplateText(renderTemplate(template, buildPromptScope(ctx)));
}

/**
 * 渲染动态状态提示词（`prompt.state.md`），仅在内容非空时由调用方拼入 LLM 请求尾部。
 * 不写入 instance.messages，以保持首条 system 消息不变从而利用 KV Cache。
 *
 * 返回渲染结果与新的快照（由调用方写回 instance.stateSnapshot）。
 */
export function renderStatePrompt(ctx: PromptContext): { content: string; snapshot: Record<string, string> } {
	const template = ctx.def.statePrompt ?? '';
	if (!template.trim()) return { content: '', snapshot: {} };
	const scope = buildPromptScope(ctx);
	const content = tidyTemplateText(renderTemplate(template, scope));
	const snapshot = (scope._stateSnapshot ?? {}) as Record<string, string>;
	return { content, snapshot };
}

/**
 * 渲染反思轮的 system 提示词（`reflection.md`）。
 *
 * ⚠️ 2026-11-11 修：此前 `reflect()` 把 `resolveReflectionPrompt().text` **原文**直接当 system
 * 发给 LLM，文件里的 `{{!-- --}}` / `{{#if ...}}` 全都没渲染就进了模型。反思提示词与 system /
 * state 一样是模板，必须走同一套 `renderTemplate` + `tidyTemplateText`。
 *
 * 它复用 `buildPromptScope(ctx)`，所以模板里能读到 `{{ rounds }}` / `{{ roundsWarn1 }}` 等；
 * 但反思是**一次性的独立请求**，不写进 instance.messages，不影响缓存前缀。
 */
export function renderReflectionPrompt(ctx: PromptContext, template: string): string {
	if (!template.trim()) return '';
	return tidyTemplateText(renderTemplate(template, buildPromptScope(ctx)));
}

/**
 * 渲染上下文压缩的 system 提示词（`compress.md`）：压缩那次独立 LLM 请求的首条消息。
 *
 * ⚠️ 与反思同一条教训：它是**模板**，必须走 `renderTemplate`，别把文件原文直接发给模型。
 * 作用域与 `prompt.md` 相同，模板里能读 `{{ agentName }}` / `{{ runningDir }}` / 模式参数等。
 */
export function renderCompressPrompt(ctx: PromptContext, template: string): string {
	if (!template.trim()) return '';
	return tidyTemplateText(renderTemplate(template, buildPromptScope(ctx)));
}

/**
 * 渲染压缩完成后的首条 user 消息（`compressResult.md`）。
 *
 * 它产出的是「压缩之后模型看到的第一句话」：模板用 `{{ compressResult }}` 把 LLM 的总结插进去，
 * 其余变量同样是完整作用域。模板为空时退回总结原文，保证压缩结果不会丢。
 */
export function renderCompressResultPrompt(ctx: PromptContext, template: string, compressResult: string): string {
	if (!template.trim()) return compressResult;
	const scope = { ...buildPromptScope(ctx), compressResult };
	return tidyTemplateText(renderTemplate(template, scope));
}

// #endregion
