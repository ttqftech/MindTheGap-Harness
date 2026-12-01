/**
 * 时间轴模型：把聊天视图的渲染树折成「轨道组 + 块」，并算出两套 x 坐标。
 *
 * 背景：图示模式要像视频编辑器那样按轨道看 Agent 执行过程。渲染树只有「一次 LLM 调用 = 一个块」
 *       的纵向结构，没有横向坐标、也不分轨道；子 Agent 还挂在 delegate / resume_* 的工具子块里。
 *       扁平的 `ctx.events` 不能用来当真相源 —— 它只有发生时刻、没有耗时，也不含子会话。
 * 做法：递归遍历 `RenderAgentNode` 产出块（带真实时间起止、全局事件序号、所属轨道）。
 *       「现实时间」把所有活跃时间段拼起来、压缩中间完全没有事件的空白；
 *       「事件次序」给每个事件一个等宽槽位，delegate 块要递归到子 Agent 结束才定宽。
 * 边界：纯函数，不读 store、不碰 DOM。折叠 / 悬浮 / 右键都由 DiagramView.tsx 决定。
 */

import type { RenderAgentNode, RenderLlmBlock, RenderToolSub } from '@mainview/logic/projection';
import type { UsageEntry } from '@shared/agent';

// #region 类型

export type AxisMode = 'real' | 'sequence';

/** 块的语义种类（决定颜色深浅、右键菜单与详情结构，不决定轨道） */
export type TimelineBlockKind = 'user' | 'llm' | 'reflection' | 'notice' | 'tool' | 'delegate';

/** 悬浮卡片里的一行；value 允许带换行，视图按 pre-wrap 显示 */
export interface DetailRow {
	label: string;
	value: string;
}

/** 时间轴上的一个块 = 一次用户发言 / 一次 LLM 调用 / 一次工具调用 / 一条系统提醒 */
export interface TimelineBlock {
	/** 由渲染树条目的 id 派生，折叠与 diff 都靠它 */
	key: string;
	kind: TimelineBlockKind;
	trackKey: string;
	label: string;
	/** 该块所在会话（子 Agent = 独立会话，右键导出请求日志要按它寻址） */
	conversationId: string;
	startAt: number;
	endAt: number;
	/** 是否随现实时间缩放宽度；用户发言 / 系统提醒这类瞬时事件为 false（固定长度） */
	timed: boolean;
	status?: string;
	detail: DetailRow[];
	/** 右键「复制内容」的完整文本（不截断） */
	copyText?: string;
	logId?: string;
	usageSeq?: number;
	safetyLogId?: string;
	/** delegate / resume_* 挂载的子组 key，决定这个块要延伸到哪里 */
	childKeys: string[];
	/** 事件次序坐标：起始槽与占用槽数 */
	seqStart: number;
	seqSlots: number;
	/** 首字节到达的绝对时刻；有值时块内画「等待首字节 / 生成输出」分界（老会话没有这个数据） */
	firstChunkAt?: number;
	/** 现实时间坐标：压缩空白之后的像素位置与宽度 */
	realX: number;
	realWidth: number;
}

export interface TimelineRow {
	key: string;
	label: string;
	color: string;
	blocks: TimelineBlock[];
}

/** 一个 Agent 实例 = 一组轨道；children 是它 delegate / resume 出来的子 Agent 组 */
export interface TimelineGroup {
	key: string;
	label: string;
	agentName: string;
	status: string;
	depth: number;
	task?: string;
	summary?: string;
	conversationId: string;
	/** 该组自己的轨道（空轨道不生成） */
	rows: TimelineRow[];
	/** 按时间排序的块序列，全局事件序号按它分配 */
	ordered: TimelineBlock[];
	children: TimelineGroup[];
	spanStart: number;
	spanEnd: number;
	realX: number;
	realWidth: number;
	seqX: number;
	seqWidth: number;
}

/** 一段「有事件」的真实时间，段与段之间的空白会被压缩成固定宽度 */
export interface TimeSegment {
	start: number;
	end: number;
	x: number;
	width: number;
}

export interface TimeGap {
	x: number;
	width: number;
}

export interface TrackDef {
	key: string;
	label: string;
	color: string;
}

/** 缩略图用的一条细线：把某个 Agent 组的一条轨道摊平，颜色沿用轨道色 */
export interface OverviewRow {
	key: string;
	color: string;
	blocks: TimelineBlock[];
}

export interface TimelineModel {
	root: TimelineGroup | null;
	segments: TimeSegment[];
	gaps: TimeGap[];
	legend: TrackDef[];
	/** 所有组的全部轨道按「组 DFS + 组内轨道顺序」摊平；缩略图始终画全量，不受折叠影响 */
	overviewRows: OverviewRow[];
	totalSlots: number;
	widthReal: number;
	widthSeq: number;
	eventCount: number;
	groupCount: number;
	/** 墙钟总跨度（含被压缩掉的空白） */
	wallMs: number;
	/** 真正有事件的时间总和 */
	activeMs: number;
}

// #endregion

// #region 常量与轨道

/** 事件次序模式：一个事件一个槽，槽宽固定 */
export const SLOT_WIDTH = 46;
/** 现实时间模式：一段空白压缩成这么宽 */
const GAP_WIDTH = 30;
/** 瞬时事件在时间轴上至少占这么久，保证它不会被当成空白压掉 */
const MIN_SPAN_MS = 900;
/** 瞬时块的固定宽度（px），不随缩放变化 */
const INSTANT_WIDTH = 22;
/** 有耗时块的最小可见宽度 */
const MIN_TIMED_WIDTH = 16;
/** 活跃时间总量大致铺到这么宽，再按上下限夹住 scale */
const TARGET_ACTIVE_WIDTH = 900;
const MIN_SCALE = 0.002;	// 2px/s
const MAX_SCALE = 0.12;		// 120px/s
const EDGE_PADDING = 24;

/**
 * 轨道定义 —— 顺序就是界面上从上到下的顺序。
 *
 * 「文件查看 / 文件编辑」分开成两行是刻意的：同一类操作的多次调用叠在一条轨道上，
 * 才能看出它什么时候密集、什么时候停。未知工具按名字各占一行，MCP 工具按 server 分行。
 *
 * 系统消息族（notice / reflection / 以后新增的 kind）按 kind 各占一行。反思在 ctx 里是
 * `role:'system' + kind:'reflection'`，但它同时是一次真实 LLM 调用（有账本 / 耗时 / 首字节），
 * 所以只是不混进「LLM 响应」轨道，仍按耗时缩放。新增一种系统消息只需在此加一行定义。
 */
const TRACK_DEFS: TrackDef[] = [
	{ key: 'user', label: '用户消息', color: 'hsl(210 72% 48%)' },
	{ key: 'llm', label: 'LLM 响应', color: 'hsl(160 58% 38%)' },
	{ key: 'notice', label: '系统提醒', color: 'hsl(330 62% 50%)' },
	{ key: 'reflection', label: '系统反思', color: 'hsl(305 55% 46%)' },
	{ key: 'tool:child', label: '子 Agent', color: 'hsl(275 60% 55%)' },
	{ key: 'tool:file-view', label: '文件查看', color: 'hsl(195 62% 42%)' },
	{ key: 'tool:file-edit', label: '文件编辑', color: 'hsl(28 78% 48%)' },
	{ key: 'tool:shell', label: '命令', color: 'hsl(48 72% 42%)' },
	{ key: 'tool:background', label: '后台任务', color: 'hsl(65 55% 38%)' },
	{ key: 'tool:web', label: '联网', color: 'hsl(185 55% 38%)' },
	{ key: 'tool:ask', label: '提问', color: 'hsl(320 55% 48%)' },
	{ key: 'tool:todo', label: '待办', color: 'hsl(240 40% 55%)' },
	{ key: 'tool:finish', label: '完成', color: 'hsl(145 45% 40%)' },
];

const TRACK_BY_KEY = new Map(TRACK_DEFS.map((def) => [def.key, def]));

const FILE_VIEW_TOOLS = new Set(['file_read', 'file_list', 'file_search']);
const FILE_EDIT_TOOLS = new Set(['file_write', 'file_append', 'file_edit', 'file_delete', 'file_rename']);
const WEB_TOOLS = new Set(['web_fetch', 'web_search']);
const CHILD_TOOLS = new Set(['delegate', 'resume_pending_child', 'resume_completed_child', 'ask_child']);

/** 工具名 → 轨道；没归类的工具（含 MCP）按名字 / server 单独成行 */
function trackOfTool(name: string): TrackDef {
	let key: string;
	if (CHILD_TOOLS.has(name)) key = 'tool:child';
	else if (FILE_VIEW_TOOLS.has(name)) key = 'tool:file-view';
	else if (FILE_EDIT_TOOLS.has(name)) key = 'tool:file-edit';
	else if (name === 'shell') key = 'tool:shell';
	else if (name.startsWith('background_')) key = 'tool:background';
	else if (WEB_TOOLS.has(name)) key = 'tool:web';
	else if (name === 'ask_user') key = 'tool:ask';
	else if (name.startsWith('todo_list_')) key = 'tool:todo';
	else if (name === 'finish') key = 'tool:finish';
	else if (name.startsWith('mcp__')) key = `tool:mcp:${name.split('__')[1] ?? 'unknown'}`;
	else key = `tool:${name}`;

	const known = TRACK_BY_KEY.get(key);
	if (known) return known;
	const server = key.startsWith('tool:mcp:') ? key.slice('tool:mcp:'.length) : undefined;
	return {
		key,
		label: server ? `MCP · ${server}` : name,
		color: `hsl(${hashHue(key)} 52% 45%)`,
	};
}

/** 兜底轨道的色相：按 key 稳定散列，不随每次建模变化 */
function hashHue(key: string): number {
	let hash = 0;
	for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
	return Math.abs(hash) % 360;
}

function trackByKey(key: string): TrackDef {
	const known = TRACK_BY_KEY.get(key);
	if (known) return known;
	return { key, label: key.startsWith('tool:') ? key.slice(5) : key, color: `hsl(${hashHue(key)} 52% 45%)` };
}

// #endregion

// #region 格式化 / 小工具

export function fmtDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return '0ms';
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 10_000) return `${(ms / 1000).toFixed(2)}s`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60_000);
	const seconds = Math.round((ms % 60_000) / 1000);
	return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}

/**
 * 时刻显示。`withMs` 只用在悬浮卡片 / 复制时间信息这类看单个事件的地方：
 * 底层 `updatedAt` 本来就是 `Date.now()` 的毫秒时间戳，标尺保持秒级避免刻度太长。
 */
export function fmtClock(ts: number, withMs = false): string {
	if (!ts || !Number.isFinite(ts)) return '--:--:--';
	const date = new Date(ts);
	const base = date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
	return withMs ? `${base}.${String(date.getMilliseconds()).padStart(3, '0')}` : base;
}

/** 悬浮卡片里的长正文截一下；右键复制的仍是全文 */
function clip(text: string, limit = 1400): string {
	if (!text) return '';
	return text.length > limit ? `${text.slice(0, limit)}\n…（右键「复制内容」取全文）` : text;
}

function usageLines(usages: UsageEntry[] | undefined): string {
	if (!usages?.length) return '';
	return usages.map((u) =>
		`${u.model} · ↑${u.input ?? 0} ↓${u.output ?? 0}${u.cached ? ` ⟳${u.cached}` : ''} · ${fmtDuration(u.durationMs)} · ${u.purpose}`,
	).join('\n');
}

/**
 * LLM 块的耗时取本次调用里最长的一笔（不是求和）：工具内部子请求的账会顺延挂到下一次调用上。
 * 返回那笔 usage 本身，首字节时间才能与耗时配对，别从别的请求上取。
 */
function longestUsage(usages: UsageEntry[] | undefined): UsageEntry | undefined {
	let longest: UsageEntry | undefined;
	for (const u of usages ?? []) {
		if (!longest || (u.durationMs ?? 0) > (longest.durationMs ?? 0)) longest = u;
	}
	return longest;
}

function primaryUsage(usages: UsageEntry[] | undefined): UsageEntry | undefined {
	return usages?.find((u) => u.logId) ?? usages?.[0];
}

// #endregion

// #region 建模：渲染树 → 轨道组

interface GroupBuild {
	group: TimelineGroup;
	allBlocks: TimelineBlock[];
	allGroups: TimelineGroup[];
}

/**
 * 递归构造一个 Agent 实例的轨道组，同时把所有块摊平交给上层算时间尺度。
 *
 * ⚠️ 遇到带 `children` 的工具子块时，先建完子组再定这个块的 `endAt` —— 子 Agent 可能比
 *    占位结果晚很久才 finish，delegate 块必须一直延伸到那时候，否则时间轴上会凭空出现一段空白。
 */
function buildGroup(node: RenderAgentNode, path: string, depth: number): GroupBuild {
	const allBlocks: TimelineBlock[] = [];
	const allGroups: TimelineGroup[] = [];
	const rowMap = new Map<string, TimelineRow>();
	const ordered: TimelineBlock[] = [];
	const children: TimelineGroup[] = [];

	const push = (block: TimelineBlock): void => {
		ordered.push(block);
		allBlocks.push(block);
		let row = rowMap.get(block.trackKey);
		if (!row) {
			const def = trackByKey(block.trackKey);
			row = { key: def.key, label: def.label, color: def.color, blocks: [] };
			rowMap.set(def.key, row);
		}
		row.blocks.push(block);
	};

	for (const entry of node.blocks) {
		// ① 用户发言：无耗时，固定长度
		if (entry.type === 'user') {
			push({
				key: `${path}/${entry.key}`, kind: 'user', trackKey: 'user', label: '用户发言',
				conversationId: node.conversationId,
				startAt: entry.updatedAt, endAt: entry.updatedAt, timed: false,
				detail: [
					{ label: '全文', value: clip(entry.content) },
					...(entry.attachments?.length ? [{ label: '附件', value: entry.attachments.map((a) => a.name).join('\n') }] : []),
				],
				copyText: entry.content,
				childKeys: [], seqStart: 0, seqSlots: 1, realX: 0, realWidth: 0,
			});
			continue;
		}

		// ② 系统事件（预算耗尽 / 用户取消 / 出错）：同样是瞬时点
		if (entry.type === 'error') {
			push({
				key: `${path}/${entry.key}`, kind: 'notice', trackKey: 'notice', label: '系统提醒',
				conversationId: node.conversationId,
				startAt: entry.updatedAt, endAt: entry.updatedAt, timed: false,
				detail: [{ label: '内容', value: clip(entry.message) }],
				copyText: entry.message,
				childKeys: [], seqStart: 0, seqSlots: 1, realX: 0, realWidth: 0,
			});
			continue;
		}

		// ③ 没有被任何工具调用认领的子实例（旧数据兜底）
		if (entry.type === 'agent') {
			const childKey = `${path}/${entry.key}/${entry.node.agentInstanceId}`;
			const child = buildGroup(entry.node, childKey, depth + 1);
			children.push(child.group);
			allBlocks.push(...child.allBlocks);
			allGroups.push(...child.allGroups);
			push({
				key: `${path}/${entry.key}`, kind: 'delegate', trackKey: 'tool:child',
				label: `子 Agent · ${entry.node.agentName}`,
				conversationId: node.conversationId,
				startAt: entry.updatedAt, endAt: Math.max(entry.updatedAt, child.group.spanEnd), timed: false,
				detail: [{ label: '子 Agent', value: `${entry.node.agentName} · ${entry.node.task ?? ''}` }],
				childKeys: [childKey], seqStart: 0, seqSlots: 1, realX: 0, realWidth: 0,
			});
			continue;
		}

		// ④ 一次 LLM 调用 = 一个块；工具调用是它的子块，各自单独成块落到自己的轨道
		const llm = entry as RenderLlmBlock;
		const spanUsage = longestUsage(llm.usages);
		const durationMs = spanUsage?.durationMs ?? 0;
		const firstChunkMs = spanUsage?.firstChunkMs;
		const llmEnd = llm.updatedAt;
		const llmStart = durationMs > 0 ? llmEnd - durationMs : llmEnd;
		const reasoning = llm.subBlocks.filter((s) => s.type === 'reasoning').map((s) => s.content).join('\n\n');
		const text = llm.subBlocks.filter((s) => s.type === 'text').map((s) => s.content).join('\n\n');
		const reflected = llm.subBlocks.find((s) => s.type === 'reflection');
		const isReflection = !!reflected;
		const usage = primaryUsage(llm.usages);
		const llmDetail: DetailRow[] = [];
		if (usageLines(llm.usages)) llmDetail.push({ label: '请求', value: usageLines(llm.usages) });
		if (firstChunkMs !== undefined && durationMs > 0) {
			llmDetail.push({
				label: '耗时拆分',
				value: `等待首字节 ${fmtDuration(firstChunkMs)} → 生成 ${fmtDuration(Math.max(0, durationMs - firstChunkMs))}（合计 ${fmtDuration(durationMs)}）`,
			});
		}
		if (isReflection) llmDetail.push({ label: '反思', value: clip(reflected!.content) });
		if (text) llmDetail.push({ label: '正文', value: clip(text) });
		if (reasoning) llmDetail.push({ label: '思考', value: clip(reasoning) });

		push({
			// 反思按系统消息族单独成轨，但它仍是一次 LLM 调用：账本 / 耗时 / 首字节一律照常带上
			key: `${path}/${llm.key}`, kind: isReflection ? 'reflection' : 'llm',
			trackKey: isReflection ? 'reflection' : 'llm',
			label: isReflection ? '反思' : (text ? firstLine(text) : 'LLM 调用'),
			conversationId: node.conversationId,
			// 老会话 / 没留下账本的反思 durationMs=0，自然降级成瞬时点
			startAt: llmStart, endAt: llmEnd, timed: durationMs > 0,
			detail: llmDetail.length ? llmDetail : [{ label: '说明', value: '这次调用没有留下正文与账本' }],
			copyText: text || reasoning || reflected?.content || '',
			logId: usage?.logId, usageSeq: usage?.seq,
			childKeys: [],
			firstChunkAt: firstChunkMs !== undefined && firstChunkMs >= 0 && firstChunkMs < durationMs
				? llmStart + firstChunkMs : undefined,
			seqStart: 0, seqSlots: 1, realX: 0, realWidth: 0,
		});

		// 同一次调用里的多个工具是顺序执行的，用游标把它们串起来，别都从 LLM 结束时刻起算
		let toolCursor = llmEnd;
		for (const sub of llm.subBlocks) {
			if (sub.type !== 'tool') continue;
			const tool = sub as RenderToolSub;
			const toolStart = Math.max(llmEnd, toolCursor);
			let toolEnd = Math.max(toolStart + (tool.status === 'running' ? 0 : 1), tool.updatedAt);
			const childKeys: string[] = [];
			const childNames: string[] = [];

			for (const childNode of tool.children ?? []) {
				const childKey = `${path}/${llm.key}/${tool.callId}/${childNode.agentInstanceId}`;
				const child = buildGroup(childNode, childKey, depth + 1);
				children.push(child.group);
				allBlocks.push(...child.allBlocks);
				allGroups.push(...child.allGroups);
				childKeys.push(childKey);
				childNames.push(childNode.agentName);
				toolEnd = Math.max(toolEnd, child.group.spanEnd);
			}
			toolCursor = toolEnd;

			const def = trackOfTool(tool.name);
			const toolDetail: DetailRow[] = [
				{ label: '工具', value: tool.name },
				{ label: '状态', value: STATUS_LABEL[tool.status] ?? tool.status },
			];
			if (tool.reason) toolDetail.push({ label: '理由', value: clip(tool.reason) });
			if (childNames.length) toolDetail.push({ label: '等待子 Agent', value: childNames.join('\n') });
			if (tool.ask?.questions.length) {
				toolDetail.push({ label: '提问', value: clip(tool.ask.questions.map((q) => q.question).join('\n')) });
			}
			toolDetail.push({ label: '入参', value: clip(tool.args) });
			if (tool.error) toolDetail.push({ label: '错误', value: clip(tool.error) });
			if (tool.output) toolDetail.push({ label: '输出', value: clip(tool.output) });

			push({
				key: `${path}/${tool.key}`, kind: childKeys.length ? 'delegate' : 'tool', trackKey: def.key,
				label: tool.name,
				conversationId: node.conversationId,
				startAt: toolStart, endAt: toolEnd, timed: toolEnd > toolStart,
				status: tool.status,
				detail: toolDetail,
				copyText: tool.output || tool.args,
				safetyLogId: tool.safetyLogId,
				childKeys, seqStart: 0, seqSlots: 1, realX: 0, realWidth: 0,
			});
		}
	}

	// 按真实时间排序：全局事件序号按它分配，同刻的保持建模顺序
	ordered.sort((a, b) => a.startAt - b.startAt);

	let spanStart = Infinity;
	let spanEnd = 0;
	for (const block of ordered) {
		spanStart = Math.min(spanStart, block.startAt);
		spanEnd = Math.max(spanEnd, block.endAt);
	}
	for (const child of children) {
		spanStart = Math.min(spanStart, child.spanStart);
		spanEnd = Math.max(spanEnd, child.spanEnd);
	}
	if (!Number.isFinite(spanStart)) { spanStart = 0; spanEnd = 0; }

	const rows = [...rowMap.values()].sort((a, b) => trackOrder(a.key) - trackOrder(b.key) || a.key.localeCompare(b.key));
	const group: TimelineGroup = {
		key: path,
		label: depth === 0 ? (node.agentName || '根 Agent') : node.agentName,
		agentName: node.agentName,
		status: node.status,
		depth,
		task: node.task,
		summary: node.summary,
		conversationId: node.conversationId,
		rows, ordered, children,
		spanStart, spanEnd,
		realX: 0, realWidth: 0, seqX: 0, seqWidth: 0,
	};
	allGroups.push(group);
	return { group, allBlocks, allGroups };
}

function trackOrder(key: string): number {
	const index = TRACK_DEFS.findIndex((def) => def.key === key);
	return index < 0 ? 100 : index;
}

function firstLine(text: string): string {
	const line = text.trim().split('\n').find((l) => l.trim().length > 0) ?? 'LLM 调用';
	return line.length > 26 ? `${line.slice(0, 26)}…` : line;
}

const STATUS_LABEL: Record<string, string> = {
	running: '执行中',
	success: '成功',
	error: '失败',
};

// #endregion

// #region 坐标：事件次序（递归定宽）

/**
 * 给所有块分配全局事件序号。
 *
 * ⚠️ 遇到 delegate 块必须**立刻**递归它的子组：子 Agent 的整段事件因此紧跟在 delegate 之后，
 *    父实例后续的事件排在子组结束之后。这样 delegate 块的 `seqSlots` 天然覆盖到子 Agent finish，
 *    子组渲染在下方时 x 坐标也正好落在父块覆盖的区间里。
 */
function assignSequence(root: TimelineGroup, byKey: Map<string, TimelineGroup>): number {
	let cursor = 0;
	const visited = new Set<string>();

	const walk = (group: TimelineGroup): void => {
		if (visited.has(group.key)) return;
		visited.add(group.key);
		const groupStart = cursor;
		for (const block of group.ordered) {
			block.seqStart = cursor;
			cursor += 1;
			for (const childKey of block.childKeys) {
				const child = byKey.get(childKey);
				if (child) walk(child);
			}
			block.seqSlots = Math.max(1, cursor - block.seqStart);
		}
		group.seqX = groupStart * SLOT_WIDTH;
		group.seqWidth = Math.max(SLOT_WIDTH, (cursor - groupStart) * SLOT_WIDTH);
	};

	walk(root);
	return cursor;
}

// #endregion

// #region 坐标：现实时间（压缩空白）

interface TimeScale {
	segments: TimeSegment[];
	gaps: TimeGap[];
	width: number;
	activeMs: number;
	wallMs: number;
	map: (t: number) => number;
}

/**
 * 把「有事件的时间」拼成连续段，段与段之间完全没有事件的时间压成固定宽度的缺口。
 *
 * 一次遍历就能知道 agentLoop 在哪儿断过：把所有块的区间按起点排序、合并重叠，
 * 剩下的空隙就是用户没发言 / Agent 没跑的空档。瞬时事件也占一小段，不会被当成空白压掉。
 */
function buildTimeScale(allBlocks: TimelineBlock[]): TimeScale {
	const intervals = allBlocks
		.filter((b) => Number.isFinite(b.startAt) && b.startAt > 0)
		.map((b) => ({ start: b.startAt, end: Math.max(b.endAt, b.startAt + MIN_SPAN_MS) }))
		.sort((a, b) => a.start - b.start);

	const merged: { start: number; end: number }[] = [];
	for (const interval of intervals) {
		const last = merged[merged.length - 1];
		if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
		else merged.push({ ...interval });
	}

	const activeMs = merged.reduce((sum, seg) => sum + seg.end - seg.start, 0);
	const wallMs = merged.length ? merged[merged.length - 1].end - merged[0].start : 0;
	const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, TARGET_ACTIVE_WIDTH / Math.max(activeMs, 1)));

	let cursor = 0;
	const segments: TimeSegment[] = [];
	const gaps: TimeGap[] = [];
	for (let i = 0; i < merged.length; i++) {
		const seg = merged[i];
		const segment: TimeSegment = { ...seg, x: cursor, width: (seg.end - seg.start) * scale };
		segments.push(segment);
		cursor += segment.width;
		if (i < merged.length - 1) {
			gaps.push({ x: cursor, width: GAP_WIDTH });
			cursor += GAP_WIDTH;
		}
	}

	const map = (t: number): number => {
		for (const segment of segments) {
			if (t < segment.start) return segment.x;
			if (t <= segment.end) return segment.x + (t - segment.start) * scale;
		}
		return cursor;
	};

	return { segments, gaps, width: cursor + EDGE_PADDING, activeMs, wallMs, map };
}

// #endregion

// #region 对外开放：建模型 / 取坐标

/** 块在指定 x 轴模式下的矩形（视图只读这个，不自己算坐标） */
export function blockRect(block: TimelineBlock, mode: AxisMode): { left: number; width: number } {
	if (mode === 'real') return { left: block.realX, width: block.realWidth };
	return { left: block.seqStart * SLOT_WIDTH, width: Math.max(INSTANT_WIDTH, block.seqSlots * SLOT_WIDTH - 6) };
}

/** 组在指定 x 轴模式下的范围条（画在组标题右侧，标出这个 Agent 覆盖了哪一段） */
export function groupRect(group: TimelineGroup, mode: AxisMode): { left: number; width: number } {
	return mode === 'real'
		? { left: group.realX, width: group.realWidth }
		: { left: group.seqX, width: group.seqWidth };
}

/**
 * 渲染树 → 时间轴模型。树引用不变时（投影 diff 命中）调用方连这一步都不会重跑，
 * 所以流式期间没有变化的块不会换 DOM。
 */
export function buildTimelineModel(root: RenderAgentNode | null): TimelineModel {
	if (!root) {
		return { root: null, segments: [], gaps: [], legend: [], overviewRows: [], totalSlots: 0, widthReal: 0, widthSeq: 0, eventCount: 0, groupCount: 0, wallMs: 0, activeMs: 0 };
	}

	const built = buildGroup(root, `agent:${root.agentInstanceId}`, 0);
	const byKey = new Map(built.allGroups.map((g) => [g.key, g]));
	const totalSlots = assignSequence(built.group, byKey);
	const scale = buildTimeScale(built.allBlocks);

	for (const block of built.allBlocks) {
		block.realX = scale.map(block.startAt);
		block.realWidth = block.timed
			? Math.max(MIN_TIMED_WIDTH, scale.map(block.endAt) - block.realX)
			: INSTANT_WIDTH;
	}
	for (const group of built.allGroups) {
		group.realX = scale.map(group.spanStart);
		group.realWidth = Math.max(MIN_TIMED_WIDTH, scale.map(group.spanEnd) - group.realX);
	}

	const legend: TrackDef[] = [];
	const seenTrack = new Set<string>();
	for (const group of built.allGroups) {
		for (const row of group.rows) {
			if (seenTrack.has(row.key)) continue;
			seenTrack.add(row.key);
			legend.push({ key: row.key, label: row.label, color: row.color });
		}
	}
	legend.sort((a, b) => trackOrder(a.key) - trackOrder(b.key) || a.key.localeCompare(b.key));

	const overviewRows: OverviewRow[] = [];
	const collectRows = (group: TimelineGroup): void => {
		for (const row of group.rows) {
			overviewRows.push({ key: `${group.key}:${row.key}`, color: row.color, blocks: row.blocks });
		}
		for (const child of group.children) collectRows(child);
	};
	collectRows(built.group);

	return {
		root: built.group,
		segments: scale.segments,
		gaps: scale.gaps,
		legend,
		overviewRows,
		totalSlots,
		widthReal: scale.width,
		widthSeq: totalSlots * SLOT_WIDTH + EDGE_PADDING,
		eventCount: built.allBlocks.length,
		groupCount: built.allGroups.length,
		wallMs: scale.wallMs,
		activeMs: scale.activeMs,
	};
}

// #endregion
