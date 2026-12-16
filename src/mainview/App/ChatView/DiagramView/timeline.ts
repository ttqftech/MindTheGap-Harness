/**
 * 时间轴模型：把聊天视图的渲染树折成「轨道组 + 块」，并给出两套轴上的位置。
 *
 * 背景：图示模式要像视频编辑器那样按轨道看 Agent 执行过程。渲染树只有「一次 LLM 调用 = 一个块」
 *       的纵向结构，没有横向坐标、也不分轨道；子 Agent 还挂在 delegate / resume_* 的工具子块里。
 *       扁平的 `ctx.events` 不能用来当真相源 —— 它只有发生时刻、没有耗时，也不含子会话。
 * 做法：递归遍历 `RenderAgentNode` 产出块（带真实时间起止、全局事件序号、所属轨道）。
 *       「现实时间」把所有活跃时间段拼起来、压缩中间完全没有事件的空白；
 *       「事件次序」给每个事件一个等宽槽位，delegate 块要递归到子 Agent 结束才定宽。
 * 单位：现实时间轴一律是 ms（等效时间），事件次序轴一律是槽号 —— 模型里没有一个像素，
 *       ms / 槽 → px 的换算全部由 DiagramView.tsx 按当前 zoom 完成。
 * 边界：纯函数，不读 store、不碰 DOM。折叠 / 悬浮 / 右键都由 DiagramView.tsx 决定。
 */

import { requestRefOf, type RenderAgentNode, type RenderLlmBlock, type RenderToolSub } from '@mainview/logic/projection';
import { COMPRESS_TRIGGER_HINT, COMPRESS_TRIGGER_LABEL } from '../RenderTree/shared';
import type { AgentInstanceStatus, UsageEntry } from '@shared/agent';

// #region 类型

export type AxisMode = 'real' | 'sequence';

/** 块的语义种类（决定颜色深浅、右键菜单与详情结构，不决定轨道） */
export type TimelineBlockKind = 'user' | 'llm' | 'reflection' | 'notice' | 'compress' | 'tool' | 'delegate';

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
	/** 是否随现实时间缩放宽度；false = 瞬时事件，视图渲染成以轴上位置为中心的圆点 */
	timed: boolean;
	/** 工具调用的状态（'running' | 'success' | 'error'），与 Agent 实例的 AgentInstanceStatus 不是一套词表 */
	status?: RenderToolSub['status'];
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
	/** 现实时间轴坐标：压缩空白之后的等效时刻与等效时长（单位 ms，像素换算交给视图） */
	axisX: number;
	axisWidth: number;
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
	status: AgentInstanceStatus;
	depth: number;
	task?: string;
	summary?: string;
	conversationId: string;
	rows: TimelineRow[];	// 轨道（不含空轨道）
	ordered: TimelineBlock[];	// 按时间排序的块序列，全局事件序号按它分配
	children: TimelineGroup[];
	spanStart: number;
	spanEnd: number;
	/** 现实时间轴：压缩空白之后的等效区间（ms） */
	axisX: number;
	axisWidth: number;
	/** 事件次序轴：起始槽号与占用槽数 */
	seqStart: number;
	seqSlots: number;
}

/** 一段「有事件」的真实时间；axisStart / axisEnd 是它在压缩轴上的等效区间（ms） */
export interface TimeSegment {
	start: number;
	end: number;
	axisStart: number;
	axisEnd: number;
}

/** 一段被跳过的空白；只记它在压缩轴上的等效区间（ms） */
export interface TimeGap {
	axisStart: number;
	axisEnd: number;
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
	legend: TrackDef[];	// 图例
	overviewRows: OverviewRow[];	// 所有组的全部轨道按「组 DFS + 组内轨道顺序」摊平；缩略图始终画全量，不受折叠影响
	totalSlots: number;
	/** 现实时间轴的等效总长（ms）= 活跃时间 + 每段空档的等效时长 */
	axisMs: number;
	eventCount: number;
	groupCount: number;
	/** 墙钟总跨度（含被压缩掉的空白） */
	wallMs: number;
	/** 真正有事件的时间总和 */
	activeMs: number;
}

// #endregion

// #region 常量与轨道

const MERGE_GAP_MS = 30000;			// 真实空档短于此就并进相邻活跃段，不为它单开一条「跳过」标记
// const GAP_EQUIV_RATIO = 30;			// 一段空档在轴上的等效时长 = 活跃总时长的 1/30（基准宽度下约 30px）
const GAP_EQUIV_MS = 30000;			// 一段空档在轴上的等效时长 = 活跃总时长的 1/30（基准宽度下约 30px）
const SEGMENT_FLOOR_RATIO = 45;		// 一段活跃时间的等效时长下限 = 活跃总时长的 1/45，免得整段塌成一个点
const INSTANT_TOOL_MS = 1;			// 工具耗时不超过这么长（编排类秒回工具）按瞬时事件画成圆点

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
	{ key: 'user', label: '用户消息', color: 'hsl(210 72% 50%)' },
	{ key: 'llm', label: 'LLM 响应', color: 'hsl(160 58% 40%)' },
	{ key: 'notice', label: '系统提醒', color: 'hsl(345 65% 55%)' },
	{ key: 'reflection', label: '系统反思', color: 'hsl(15 55% 50%)' },
	{ key: 'compress', label: '上下文压缩', color: 'hsl(48 72% 42%)' },
	{ key: 'tool:child', label: '子 Agent', color: 'hsl(275 60% 55%)' },
	{ key: 'tool:file-view', label: '文件查看', color: 'hsl(195 62% 42%)' },
	{ key: 'tool:file-edit', label: '文件编辑', color: 'hsl(28 78% 48%)' },
	{ key: 'tool:shell', label: '命令', color: 'hsl(48 72% 42%)' },
	{ key: 'tool:background', label: '后台任务', color: 'hsl(65 55% 38%)' },
	{ key: 'tool:web', label: '联网', color: 'hsl(185 55% 38%)' },
	{ key: 'tool:ask', label: '提问', color: 'hsl(315 55% 48%)' },
	{ key: 'tool:todo', label: '待办', color: 'hsl(105 40% 45%)' },
];

const TRACK_BY_KEY = new Map(TRACK_DEFS.map((def) => [def.key, def]));

const FILE_VIEW_TOOLS = new Set(['file_read', 'file_list', 'file_search']);
const FILE_EDIT_TOOLS = new Set(['file_write', 'file_append', 'file_edit', 'file_delete', 'file_rename']);
const WEB_TOOLS = new Set(['web_fetch', 'web_search']);
const CHILD_TOOLS = new Set(['delegate', 'resume_child', 'resume_pending_child', 'resume_completed_child', 'ask_child']);	// 两个旧 resume 名保留给历史会话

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
	// 讨论组主会话：每个成员各占一条「LLM 响应」轨道，颜色按会话名稳定散列
	if (key.startsWith('llm:')) {
		return { key, label: `LLM 响应 · ${key.slice(4)}`, color: `hsl(${hashHue(key)} 58% 38%)` };
	}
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
 *    占位结果晚很久才结束，delegate 块必须一直延伸到那时候，否则时间轴上会凭空出现一段空白。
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
		// ① 讨论组公告（建组 / 移除）：瞬时系统事件，落 notice 轨道。
		//    ⚠️ 必须先拦下：下面 ⑤ 把没匹配到的块一律当 RenderLlmBlock 解析，system 没有 subBlocks 会直接抛错。
		if (entry.type === 'system') {
			push({
				key: `${path}/${entry.key}`, kind: 'notice', trackKey: 'notice', label: clip(entry.content),
				conversationId: node.conversationId,
				startAt: entry.updatedAt, endAt: entry.updatedAt, timed: false,
				detail: [{ label: '组公告', value: entry.content }],
				copyText: entry.content,
				childKeys: [], seqStart: 0, seqSlots: 1, axisX: 0, axisWidth: 0,
			});
			continue;
		}

		// ② 用户发言：无耗时，固定长度
		if (entry.type === 'user') {
			push({
				key: `${path}/${entry.key}`, kind: 'user', trackKey: 'user', label: clip(entry.content),
				conversationId: node.conversationId,
				startAt: entry.updatedAt, endAt: entry.updatedAt, timed: false,
				detail: [
					{ label: '全文', value: clip(entry.content) },
					...(entry.attachments?.length ? [{ label: '附件', value: entry.attachments.map((a) => a.name).join('\n') }] : []),
				],
				copyText: entry.content,
				childKeys: [], seqStart: 0, seqSlots: 1, axisX: 0, axisWidth: 0,
			});
			continue;
		}

		// ③ 系统事件（预算耗尽 / 用户取消 / 出错）：同样是瞬时点
		if (entry.type === 'error') {
			push({
				key: `${path}/${entry.key}`, kind: 'notice', trackKey: 'notice', label: clip(entry.message),
				conversationId: node.conversationId,
				startAt: entry.updatedAt, endAt: entry.updatedAt, timed: false,
				detail: [{ label: '内容', value: clip(entry.message) }],
				copyText: entry.message,
				childKeys: [], seqStart: 0, seqSlots: 1, axisX: 0, axisWidth: 0,
			});
			continue;
		}

		// ④ 没有被任何工具调用认领的子实例（旧数据兜底）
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
				childKeys: [childKey], seqStart: 0, seqSlots: 1, axisX: 0, axisWidth: 0,
			});
			continue;
		}

		// ④.b 上下文压缩（交接总结）：它本身也是一次独立的 LLM 调用，账本 / 耗时照常带上、按耗时缩放；
		//     老会话或流式生成中（`pending`）没有账本，自然降级成瞬时点。它没有子块，别落进下面的 LLM 兜底分支。
		if (entry.type === 'compress') {
			const trigger = COMPRESS_TRIGGER_LABEL[entry.trigger] ?? entry.trigger;
			const hint = COMPRESS_TRIGGER_HINT[entry.trigger];
			const usage = longestUsage(entry.usages);
			const durationMs = usage?.durationMs ?? 0;
			const compressEnd = entry.updatedAt;
			const ref = requestRefOf(entry, node.conversationId);
			const compressDetail: DetailRow[] = [{ label: '触发', value: hint ? `${trigger}（${hint}）` : trigger }];
			if (entry.pending) compressDetail.push({ label: '状态', value: '正在生成交接总结…' });
			if (usageLines(entry.usages)) compressDetail.push({ label: '请求', value: usageLines(entry.usages) });
			if (entry.content.trim()) compressDetail.push({ label: '交接总结', value: clip(entry.content) });
			push({
				key: `${path}/${entry.key}`, kind: 'compress', trackKey: 'compress',
				label: `上下文压缩 · ${trigger}`,
				conversationId: ref?.conversationId ?? node.conversationId,
				startAt: durationMs > 0 ? compressEnd - durationMs : compressEnd, endAt: compressEnd, timed: durationMs > 0,
				detail: compressDetail,
				copyText: entry.content,
				logId: ref?.logId, usageSeq: ref?.seq,
				childKeys: [], seqStart: 0, seqSlots: 1, axisX: 0, axisWidth: 0,
			});
			continue;
		}

		// ⑤ 一次 LLM 调用 = 一个块；工具调用是它的子块，各自单独成块落到自己的轨道
		const llm = entry as RenderLlmBlock;
		// 讨论组主会话里的成员发言：扇出时落的 source 直接给出来原会话 + 那轮主链账本，
		// 不用再按显示名 / 时间猜；普通会话仍看块自己的账本。两个视图共用 requestRefOf 定位请求日志。
		const source = llm.source;
		const ref = requestRefOf(llm, node.conversationId);
		const usages = source?.usage ? [source.usage] : llm.usages;
		const spanUsage = source?.usage ?? longestUsage(llm.usages);
		const durationMs = spanUsage?.durationMs ?? 0;
		const firstChunkMs = spanUsage?.firstChunkMs;
		const llmEnd = llm.updatedAt;
		const llmStart = durationMs > 0 ? llmEnd - durationMs : llmEnd;
		const reasoning = llm.subBlocks.filter((s) => s.type === 'reasoning').map((s) => s.content).join('\n\n');
		const text = llm.subBlocks.filter((s) => s.type === 'text').map((s) => s.content).join('\n\n');
		const reflected = llm.subBlocks.find((s) => s.type === 'reflection');
		const isReflection = !!reflected;
		const llmDetail: DetailRow[] = [];
		if (llm.speaker) llmDetail.push({ label: '来源会话', value: `${llm.speaker}${source ? ` · ${source.conversationId}` : '（没有来源指针）'}` });
		if (usageLines(usages)) llmDetail.push({ label: '请求', value: usageLines(usages) });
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
			// 讨论组主会话：按发言来源会话各占一条轨道，别把所有成员挤进同一条「LLM 响应」
			trackKey: llm.speaker && !isReflection ? `llm:${llm.speaker}` : (isReflection ? 'reflection' : 'llm'),
			label: isReflection ? '反思' : (text ? firstLine(text) : 'LLM 调用'),
			// 右键导出这次请求的日志：讨论组按来源会话寻址，普通会话按当前会话
			conversationId: ref?.conversationId ?? node.conversationId,
			// 老会话 / 没留下账本的反思 durationMs=0，自然降级成瞬时点
			startAt: llmStart, endAt: llmEnd, timed: durationMs > 0,
			detail: llmDetail.length ? llmDetail : [{ label: '说明', value: '这次调用没有留下正文与账本' }],
			copyText: text || reasoning || reflected?.content || '',
			logId: ref?.logId, usageSeq: ref?.seq,
			childKeys: [],
			firstChunkAt: firstChunkMs !== undefined && firstChunkMs >= 0 && firstChunkMs < durationMs
				? llmStart + firstChunkMs : undefined,
			seqStart: 0, seqSlots: 1, axisX: 0, axisWidth: 0,
		});

		// 同一次调用里的多个工具是顺序执行的，用游标把它们串起来，别都从 LLM 结束时刻起算
		let toolCursor = llmEnd;
		for (const sub of llm.subBlocks) {
			if (sub.type !== 'tool') continue;
			const tool = sub as RenderToolSub;
			const toolStart = Math.max(llmEnd, toolCursor);
			let toolEnd = tool.updatedAt;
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
				{ label: '状态', value: TOOL_STATUS_LABEL[tool.status] ?? tool.status },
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
				startAt: toolStart, endAt: toolEnd, timed: toolEnd - toolStart > INSTANT_TOOL_MS,
				status: tool.status,
				detail: toolDetail,
				copyText: tool.output || tool.args,
				safetyLogId: tool.safetyLogId,
				childKeys, seqStart: 0, seqSlots: 1, axisX: 0, axisWidth: 0,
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
		axisX: 0, axisWidth: 0, seqStart: 0, seqSlots: 0,
	};
	allGroups.push(group);
	return { group, allBlocks, allGroups };
}

function trackOrder(key: string): number {
	// 各成员的 LLM 轨道紧跟在标准「LLM 响应」之后，彼此再按会话名排
	if (key.startsWith('llm:')) return TRACK_DEFS.findIndex((def) => def.key === 'llm') + 0.5;
	const index = TRACK_DEFS.findIndex((def) => def.key === key);
	return index < 0 ? 100 : index;
}

function firstLine(text: string): string {
	const line = text.trim().split('\n').find((l) => l.trim().length > 0) ?? 'LLM 调用';
	return line.length > 26 ? `${line.slice(0, 26)}…` : line;
}

/** 工具调用状态 → 中文标签（'running' | 'success' | 'error'） */
const TOOL_STATUS_LABEL: Record<string, string> = {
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
 *    父实例后续的事件排在子组结束之后。这样 delegate 块的 `seqSlots` 天然覆盖到子 Agent 结束，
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
		group.seqStart = groupStart;
		group.seqSlots = Math.max(1, cursor - groupStart);
	};

	walk(root);
	return cursor;
}

// #endregion

// #region 坐标：现实时间（压缩空白）

interface TimeAxis {
	segments: TimeSegment[];
	gaps: TimeGap[];
	axisMs: number;
	wallMs: number;
	activeMs: number;
	map: (t: number) => number;
}

/**
 * 把「有事件的时间」拼成连续段，段与段之间的空白换成一段固定「等效时长」。
 *
 * 轴上的单位统一是 ms，但它是「等效时间」：真实空档不管多久都只占 `gapEquivMs`。
 * 所以模型里没有一个像素，ms → px 只在视图里发生。
 *
 * 这里唯一的「地板」加在段上：一段活跃时间的等效长度不低于 `segmentFloorMs`，
 * 否则全是瞬时事件的一段会塌成一个点、整条轴只剩空档。块自身的可见宽度不归模型管 ——
 * 那是 CSS `min-width` 的事（见 DiagramView.module.css），和轴的缩放无关。
 *
 * 一次遍历就能知道 agentLoop 在哪儿断过：把所有块的区间按起点排序、合并重叠，
 * 剩下的空隙就是用户没发言 / Agent 没跑的空档。间隔短于 `MERGE_GAP_MS` 的空隙不值得单开一条，
 * 直接并进相邻段 —— 这里只做容差，绝不篡改任何块的 `endAt`。
 */
function buildTimeAxis(allBlocks: TimelineBlock[]): TimeAxis {
	const intervals = allBlocks
		.filter((b) => Number.isFinite(b.startAt) && b.startAt > 0)
		.map((b) => ({ start: b.startAt, end: Math.max(b.endAt, b.startAt) }))
		.sort((a, b) => a.start - b.start);

	const merged: { start: number; end: number }[] = [];
	for (const interval of intervals) {
		const last = merged[merged.length - 1];
		if (last && interval.start - last.end <= MERGE_GAP_MS) last.end = Math.max(last.end, interval.end);
		else merged.push({ ...interval });
	}

	const activeMs = merged.reduce((sum, seg) => sum + seg.end - seg.start, 0);
	const wallMs = merged.length ? merged[merged.length - 1].end - merged[0].start : 0;
	const unitMs = activeMs > 0 ? activeMs : MERGE_GAP_MS;
	// const gapEquivMs = unitMs / GAP_EQUIV_RATIO;
	const gapEquivMs = GAP_EQUIV_MS;
	const segmentFloorMs = unitMs / SEGMENT_FLOOR_RATIO;

	let cursor = 0;
	const segments: TimeSegment[] = [];
	const gaps: TimeGap[] = [];
	for (let i = 0; i < merged.length; i++) {
		const seg = merged[i];
		const width = Math.max(segmentFloorMs, seg.end - seg.start);
		segments.push({ start: seg.start, end: seg.end, axisStart: cursor, axisEnd: cursor + width });
		cursor += width;
		if (i < merged.length - 1) {
			gaps.push({ axisStart: cursor, axisEnd: cursor + gapEquivMs });
			cursor += gapEquivMs;
		}
	}

	// 段内按各自的比例映射：被地板抬宽的段（含零时长段）内部等比拉开，段间仍是拼接
	const map = (t: number): number => {
		for (const segment of segments) {
			if (t < segment.start) return segment.axisStart;
			if (t <= segment.end) {
				const real = segment.end - segment.start;
				if (real <= 0) return segment.axisStart;
				return segment.axisStart + ((t - segment.start) / real) * (segment.axisEnd - segment.axisStart);
			}
		}
		return cursor;
	};

	return { segments, gaps, axisMs: cursor, wallMs, activeMs, map };
}

// #endregion

// #region 对外开放：建模型

/**
 * 渲染树 → 时间轴模型。树引用不变时（投影 diff 命中）调用方连这一步都不会重跑，
 * 所以流式期间没有变化的块不会换 DOM。
 *
 * 模型只输出单位：现实时间轴给 ms（等效时间），事件次序轴给槽号；px 由视图换算。
 */
export function buildTimelineModel(root: RenderAgentNode | null): TimelineModel {
	if (!root) {
		return { root: null, segments: [], gaps: [], legend: [], overviewRows: [], totalSlots: 0, axisMs: 0, eventCount: 0, groupCount: 0, wallMs: 0, activeMs: 0 };
	}

	const built = buildGroup(root, `agent:${root.agentInstanceId}`, 0);
	const byKey = new Map(built.allGroups.map((g) => [g.key, g]));
	const totalSlots = assignSequence(built.group, byKey);
	const axis = buildTimeAxis(built.allBlocks);

	for (const block of built.allBlocks) {
		block.axisX = axis.map(block.startAt);
		// 瞬时块的 axisWidth 天然是 0：视图把它画成以 axisX 为中心的圆点
		block.axisWidth = axis.map(block.endAt) - block.axisX;
	}
	for (const group of built.allGroups) {
		group.axisX = axis.map(group.spanStart);
		group.axisWidth = axis.map(group.spanEnd) - group.axisX;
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
		segments: axis.segments,
		gaps: axis.gaps,
		legend,
		overviewRows,
		totalSlots,
		axisMs: axis.axisMs,
		eventCount: built.allBlocks.length,
		groupCount: built.allGroups.length,
		wallMs: axis.wallMs,
		activeMs: axis.activeMs,
	};
}

// #endregion