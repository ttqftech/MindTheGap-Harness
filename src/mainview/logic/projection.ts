/**
 * 投影：ctx → 渲染树（**纯函数，不落盘**）
 *
 * ① **一次 LLM 调用 = 一个块**（`role:'assistant'` 是一次调用，反思也是一次调用 —— 两者都走 `RenderLlmBlock`，不留例外）。这次调用的思考 / 正文 / 各次工具调用 / 反思，都是它的**子块**。
 * ② 遇到 delegate / resume_* 的工具调用，就按该次调用创建的子实例递归下钻。
 *
 * ⚠️ 工具结果（`role:'tool'`）不单独成块 —— 它贴在对应 toolCall 子块里（调用请求 + 返回结果同处）。
 * ⚠️ 账本（`usages`）不单独成块 —— 它是 assistant 条目自带的字段，渲染在该 LLM 块的下方。
 *
 * 设计稿：docs/设计-ctx唯一真相与动态投影.md §4
 */

import type { AgentCtx, AgentInstance, AgentInstanceMessage, AgentInstanceStatus, AskUserStructured, CompressTrigger, GroupSpeechSource, LlmAttachmentRef, ReflectionInfo, ToolResultInfo, UsageEntry } from '@shared/agent';

// #region 渲染树类型

/** 一个 Agent 实例 = 一个可整块折叠的节点 */
export interface RenderAgentNode {
	agentInstanceId: string;
	conversationId: string;	// 该实例所在的会话（子 Agent = 独立会话；附件 URL / 请求详情 / 回答提问都要按它寻址）
	agentId: string;
	agentName: string;
	depth: number;
	status: AgentInstanceStatus;
	task?: string;	// 该实例的任务（子 Agent 头部显示；根实例 = 用户首条发言）
	summary?: string;	// 最后一次结束路径写下的总结
	turnRuns: RunUsage[];	// 每一轮发言的消耗，渲染时插在**每一轮的末尾**
	blocks: RenderBlock[];
}

/**
 * 子会话 ctx 的解析器：投影遇到 delegate / resume_* 时按 `childConversationId` 下钻。
 * 由调用方（ChatView / DiagramView）提供，内部读 store 里该会话的「已提交 ctx + 在飞 overlay」——
 * 读取发生在投影的跟踪作用域里，子会话的流式增量因此能推动父视图重算。
 */
export type CtxResolver = (conversationId: string) => AgentCtx | null | undefined;

/** 一组 token 账（run 统计的分项与合计都用它） */
export interface UsageBucket {
	calls: number;
	input: number;
	output: number;
	cached: number;
}

/**
 * 一轮发言（run）的消耗统计。
 * 这里只统计**这一轮发言期间**发生的请求，并非 `AgentInstance.tokens` / `llmCalls`——那两个是**实例终身累加**
 */
export interface RunUsage {
	total: UsageBucket;	// 合计：本源实例（含反思 / 工具内请求）+ 全部子 Agent
	own: UsageBucket;	// 分项：本源实例的 agentLoop 主调用（purpose='agent_loop'）
	reflection: UsageBucket;	// 分项：反思（purpose='reflection'）
	toolSub: UsageBucket;	// 分项：本源实例里工具内部发起的子请求（web_rank / ask_child…）
	children: UsageBucket;	// 分项：全部子 Agent（递归，含它们各自的反思与子请求）
	childAgents: number;	// 本次发言里真消耗过 token 的子 Agent 个数（递归计数）
	rounds: number;	// 本发言里真消耗过 token 的子 Agent 个数（递归计数）（不统计预算耗尽 / 报错的那一轮，不统计子 Agent 的轮号）
}

interface BlockBase {
	/**
	 * Solid 的 For 需要稳定的 key。
	 *
	 * ⭐ 一律由**消息条目的 id** 派生（`${entry.id}` / `${entry.id}:think` / `${entry.id}:tool:${callId}`），
	 *    不用「实例 + 序号」：序号是位置性的，一旦中间插入或删除一条（比如切会话重拉 ctx 后前后两个来源的条目略有差异），它后面所有块的 key 就会集体错位 ⇒ diff 认不出来 ⇒ 整段被当成新项重挂。
	 */
	key: string;
	/**
	 * 这一块的**最近更新时间**（毫秒时间戳）。
	 *
	 * ⚠️ 来源只能是后端：已提交的部分来自 `AgentInstanceMessage.updatedAt`（Runner `message()` 盖的），
	 * 在飞的部分来自 SSE 事件的 `timestamp`。投影**不许自己取时间** —— 每来一条事件就重算一次投影，
	 * 自己取的时间会跟着变，任何靠它算出来的计时（提问卡阻塞时长、工具耗时）都会被清零重数。
	 */
	updatedAt: number;
	/**
	 * 这一块属于**第几轮发言**（从 0 起，`turnRuns` 的下标）。
	 * 只有顶层块有意义：遇到 `user` 块就 +1，之后的所有块都归这一轮，直到下一个 `user`。
	 */
	turn?: number;
}

// #region 子块

export interface RenderReasoningSub extends BlockBase {
	type: 'reasoning';
	content: string;
}

export interface RenderTextSub extends BlockBase {
	type: 'text';
	content: string;
}

/** ask_user 中单个问题的渲染信息 */
export interface RenderAskQuestion {
	question: string;
	selectionMode: 'single' | 'multi';
	options: { label: string; description?: string }[];
}

/** ask_user 的提问卡片内容（它没有「工具输出」，结果是「用户回答」） */
export interface RenderAskInfo {
	callId: string;
	questions: RenderAskQuestion[];
	status: AskUserStructured['askUserStatus'];
	answer?: string;
	/** 这条提问的最新状态时间：waiting = 提问被提出的那一刻，answered = 用户回答的那一刻 */
	updatedAt: number;
}

/** 一次工具调用：调用请求 + 返回结果贴在**同一处**（结果不单独成块） */
export interface RenderToolSub extends BlockBase {
	type: 'tool';
	callId: string;
	name: string;
	reason: string;
	status: 'running' | 'success' | 'error';
	args: string;	// 入参 JSON 文本
	output: string;
	attachments?: LlmAttachmentRef[];
	error?: string;
	/** 这次调用创建 / 唤醒的子实例，整块嵌套渲染（delegate 是挂载点） */
	children?: RenderAgentNode[];
	ask?: RenderAskInfo;	// ask_user 渲染成提问卡片而不是工具块
	safetyLogId?: string;	// 这次调用过 shell 安全审核时，审核请求的 logId（`structured.safety.logId`）。界面上靠它右键回放审核员的入参 / 输出；没审过（其他档位 / 非 shell）就是 undefined。
}

/** 反思：它也是一次 LLM 调用，只是产出形态固定（一句追问），所以照样是 llm 块里的一个子块 */
export interface RenderReflectionSub extends BlockBase {
	type: 'reflection';
	content: string;
	remaining?: number;	// 本轮反思后还剩几次
}

export type RenderSubBlock = RenderReasoningSub | RenderTextSub | RenderToolSub | RenderReflectionSub;

// #endregion

// #region 顶层块

export interface RenderUserBlock extends BlockBase {
	type: 'user';
	content: string;
	attachments?: LlmAttachmentRef[];
	speaker?: string;	// 讨论组分会话里别人发言的补写（entry.speaker）：'user' = 用户本人，其余是成员显示名；undefined = 普通会话
	interjection?: boolean;	// 讨论组 run 在飞时的用户插话（D6），气泡上加「插话」标记
}

/**
 * ⭐ **一次 LLM 调用 = 一个块**。
 *
 * 子块 = 这次调用产出的思考 / 正文 / 各次工具调用（结果贴在调用处）；
 */
export interface RenderLlmBlock extends BlockBase {
	type: 'llm';
	subBlocks: RenderSubBlock[];
	usages?: UsageEntry[];	// 本次调用花了多少（通常 1 条；工具内部发起的子请求会顺延挂到下一次调用上）
	speaker?: string;	// 讨论组主会话里成员发言的补写（entry.speaker = 成员显示名）：块头部显示发言人而不是 AGENT
	source?: GroupSpeechSource;	// 讨论组主会话：这条发言的来源会话 + 那轮账本（D2 修订后由扇出时直接落盘）
	groupSeq?: number;	// 讨论组一次扇出（= 一位成员的一次发言）的组内序号：分组时用它把不同成员切到不同的段，不混人
}

/** 一次 LLM 请求在后端日志里的定位信息 */
export interface RequestRef {
	conversationId: string;
	logId: string;
	seq?: number;
}

/**
 * 从 LLM 块解析出「去哪个会话、查哪条请求日志」—— 聊天视图与图示模式共用。
 *
 * 讨论组主会话里的成员消息是**镜像**：块画在主会话的树上，请求日志却存在成员会话里。
 * 所以只要带 `source`，寻址一律用 `source.conversationId`；优先用发言正文那条主链账本，
 * 其余镜像条目用自己那份 `usages`。普通会话（没有来源指针）才看当前会话 id。
 * 边界：只产出定位信息，不发请求；弹窗与读取交给 `RenderTree/requestDetail.ts`。
 */
export function requestRefOf(block: { source?: GroupSpeechSource; usages?: UsageEntry[] }, currentConversationId: string): RequestRef | undefined {
	const source = block.source;
	if (source?.usage?.logId) {
		return { conversationId: source.conversationId, logId: source.usage.logId, seq: source.usage.seq };
	}
	const usage = block.usages?.find((u) => u.logId) ?? block.usages?.[0];
	if (!usage?.logId) return undefined;
	return { conversationId: source?.conversationId ?? currentConversationId, logId: usage.logId, seq: usage.seq };
}

export interface RenderErrorBlock extends BlockBase {
	type: 'error';
	message: string;
}

/** 讨论组的建组 / 移除等公告（根实例里 system prompt 之后的 system 条目）：轻量居中一行，不是错误 */
export interface RenderSystemBlock extends BlockBase {
	type: 'system';
	content: string;
}

/**
 * 一次上下文压缩在时间线上只占**一个块**，展开是 LLM 写的交接总结。
 * 它前后的消息照旧完整渲染（压缩不改 `messages`），只是发给模型时从这个点重建视图。
 * `pending` = 后端还没发 `message_appended`（流式生成中），账本也还没挂上。
 */
export interface RenderCompressBlock extends BlockBase {
	type: 'compress';
	content: string;
	trigger: CompressTrigger;
	usages?: UsageEntry[];
	pending: boolean;
}

/** 没有被任何工具调用认领的子实例（兜底，正常流程不会出现） */
export interface RenderAgentBlock extends BlockBase {
	type: 'agent';
	node: RenderAgentNode;
}

/**
 * ⚠️ 这里**没有** `reflection` 块：反思也是一次 LLM 调用，同样走 `RenderLlmBlock`
 * （它的 `subBlocks` 里只有一个 `reflection` 子块）。「一次 LLM 调用 = 一个块」不留例外。
 */
export type RenderBlock = RenderUserBlock | RenderLlmBlock | RenderErrorBlock | RenderSystemBlock | RenderCompressBlock | RenderAgentBlock;

// #endregion

// #region 本次发言（run）的消耗统计

function emptyBucket(): UsageBucket {
	return { calls: 0, input: 0, output: 0, cached: 0 };
}

function addUsage(bucket: UsageBucket, u: UsageEntry): void {
	bucket.calls += 1;
	bucket.input += u.input ?? 0;
	bucket.output += u.output ?? 0;
	bucket.cached += u.cached ?? 0;
}

function sameBucket(a: UsageBucket, b: UsageBucket): boolean {
	return a.calls === b.calls && a.input === b.input && a.output === b.output && a.cached === b.cached;
}

/** 附件引用按产物文件名比较；引用本身不可变，不需要逐字段深比（顺序变了也算变） */
function sameAttachments(a?: LlmAttachmentRef[], b?: LlmAttachmentRef[]): boolean {
	if (!a?.length && !b?.length) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((attachment, i) => attachment.file === b[i].file);
}

/** `run` 每次投影都是新对象，所以 diff 必须**按值**比较，否则每帧都判定「变了」→ 整块重建 DOM */
export function sameRunUsage(a: RunUsage, b: RunUsage): boolean {
	return (
		a.childAgents === b.childAgents
		&& a.rounds === b.rounds
		&& sameBucket(a.total, b.total)
		&& sameBucket(a.own, b.own)
		&& sameBucket(a.reflection, b.reflection)
		&& sameBucket(a.toolSub, b.toolSub)
		&& sameBucket(a.children, b.children)
	);
}

/** `turnRuns` 同理：逐项按值比（长度变了就算变） */
export function sameRunUsageList(a: RunUsage[], b: RunUsage[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (!sameRunUsage(a[i], b[i])) return false;
	return true;
}

/** 空账（还没开始 / 没有调用的那一轮）：常量只读，别改它 */
const EMPTY_RUN: RunUsage = {
	total: { calls: 0, input: 0, output: 0, cached: 0 },
	own: { calls: 0, input: 0, output: 0, cached: 0 },
	reflection: { calls: 0, input: 0, output: 0, cached: 0 },
	toolSub: { calls: 0, input: 0, output: 0, cached: 0 },
	children: { calls: 0, input: 0, output: 0, cached: 0 },
	childAgents: 0,
	rounds: 0,
};

/** 每轮的起点都来自**用户消息的时间戳**：`[since, until)`，`until` = 下一轮用户消息的起点 */
type Window = { since: number; until?: number };

/**
 * 一条消息是否落在这一轮的区间里。
 *
 * - 起点：本轮 user 消息的 `updatedAt`（每次 run 必然 push 一条 user 消息：新实例在
 *   `createInstance`、老实例在 `run()`、子 Agent 在 delegate / `resume_*`），后端不需要再落 run 标记。
 * - 用时间戳而不是 `usage.seq`：seq 是会话级序号，`requestLog` 轮转后会从头续号（会回退），时间戳单调。
 */
function inWindow(msg: AgentInstanceMessage, w: Window): boolean {
	if (msg.updatedAt < w.since) return false;
	return w.until === undefined || msg.updatedAt < w.until;
}

/** 一次 usage 计入某一轮：按 purpose 分到 own / reflection / toolSub，并计入合计 */
function addToTurn(stats: RunUsage, u: UsageEntry): void {
	addUsage(stats.total, u);
	if (u.purpose === 'reflection') addUsage(stats.reflection, u);
	else if (u.purpose === 'agent_loop') addUsage(stats.own, u);
	else addUsage(stats.toolSub, u);
	// 轮号只认本源实例的（子 Agent 的 round 是它自己的，混进来会跳号）
	if (u.round && u.round > stats.rounds) stats.rounds = u.round;
}

/**
 * 子 Agent：它自己的账全部计入 `children`（不再细分它内部的反思 / 子请求），并递归下钻。
 * ⚠️ 区间沿用**父实例这一轮**的窗口：子实例里更早任务留下的旧条目因此被过滤掉，
 *    被 `resume_*` 唤醒的子实例只有这一轮新产生的条目会算进来。
 */
function collectChildUsage(ctx: AgentCtx, instance: AgentInstance, w: Window, stats: RunUsage, resolve?: CtxResolver): void {
	// 旧数据：子实例还在本 ctx 里（子 Agent 改 conversation 维度之前跑的会话）
	for (const childId of instance.childAgentInstanceIds ?? []) {
		const child = ctx.agentInstances[childId];
		if (!child) continue;
		collectInstanceUsage(child, w, stats);
		collectChildUsage(ctx, child, w, stats, resolve);
	}
	// 新模型：子 Agent 是独立会话，链接记在 ctx.childLinks（只有根实例持有）。
	// 同一个子会话可能被多次唤醒（多条 link），按会话去重 —— 消息按时间窗口过滤，不会重复计。
	if (instance.agentInstanceId !== ctx.rootAgentInstanceId || !resolve) return;
	const seen = new Set<string>();
	for (const link of ctx.childLinks ?? []) {
		if (seen.has(link.childConversationId)) continue;
		seen.add(link.childConversationId);
		const childCtx = resolve(link.childConversationId);
		if (!childCtx) continue;
		const child = childCtx.agentInstances[link.childAgentInstanceId] ?? childCtx.agentInstances[childCtx.rootAgentInstanceId];
		if (!child) continue;
		collectInstanceUsage(child, w, stats);
		collectChildUsage(childCtx, child, w, stats, resolve);
	}
}

/** 单个实例落在窗口内的账计入 children + total；真消耗过 token 才算一个子 Agent */
function collectInstanceUsage(instance: AgentInstance, w: Window, stats: RunUsage): void {
	const before = stats.children.calls;
	for (const msg of instance.messages) {
		if (!msg.usages?.length || !inWindow(msg, w)) continue;
		for (const u of msg.usages) {
			addUsage(stats.children, u);
			addUsage(stats.total, u);
		}
	}
	if (stats.children.calls > before) stats.childAgents += 1;
}

function emptyRunUsage(): RunUsage {
	return {
		total: emptyBucket(),
		own: emptyBucket(),
		reflection: emptyBucket(),
		toolSub: emptyBucket(),
		children: emptyBucket(),
		childAgents: 0,
		rounds: 0,
	};
}

/**
 * 逐轮统计：以实例里**每一条 `role:'user'` 消息**为一轮的起点，区间到下一轮起点为止。
 * 返回数组与 `blocks` 里用户块的顺序一一对应（`BlockBase.turn` 就是它的下标）。
 *
 * 本源实例走**一次遍历**分桶（`user` 消息处开新桶），别写成「每轮扫一遍全部消息」——
 * 长会话里那是「轮数 × 消息数」，流式时每帧都要算。
 */
function buildTurnRuns(ctx: AgentCtx, instance: AgentInstance, resolve?: CtxResolver): RunUsage[] {
	const runs: RunUsage[] = [];
	const starts: number[] = [];
	let turn = -1;
	for (const msg of instance.messages) {
		if (msg.role === 'user') {
			turn += 1;
			starts.push(msg.updatedAt);
			runs.push(emptyRunUsage());
			continue;
		}
		if (turn < 0 || !msg.usages?.length) continue;
		for (const u of msg.usages) addToTurn(runs[turn], u);
	}

	// 子 Agent 的时间窗口由「父实例这一轮」决定，只能逐轮递归
	for (let k = 0; k < runs.length; k++) {
		collectChildUsage(ctx, instance, { since: starts[k], until: starts[k + 1] }, runs[k], resolve);
	}
	return runs;
}

/** 取某一轮的账（越界 / 空实例 → 空账，胶囊自然不显示） */
export function runOfTurn(node: RenderAgentNode, turn: number | undefined): RunUsage {
	return node.turnRuns[turn ?? 0] ?? EMPTY_RUN;
}

// #endregion

// #region 编排类工具

/** 会创建 / 唤醒子实例的工具：它们的工具调用是子节点的挂载点（两个旧 resume 名保留，历史会话里落盘的工具调用还要认） */
const ORCHESTRATING_TOOLS = ['delegate', 'resume_child', 'resume_pending_child', 'resume_completed_child'];

/** 从工具结果的结构化字段里取出它关联的子实例 id */
function childIdsOf(info: ToolResultInfo | undefined): string[] {
	const structured = info?.structured;
	if (!structured) return [];
	if (Array.isArray(structured.childAgentInstanceIds)) return structured.childAgentInstanceIds as string[];
	if (typeof structured.agentInstanceId === 'string') return [structured.agentInstanceId];
	return [];
}

// #endregion

// #region 主函数

/**
 * 把整份 ctx 折叠成渲染树。ctx 为空 / 还没有根实例时返回 null。
 * 纯函数：同样的 ctx 一定得到同样的结果；结果**不落盘**、也不需要版本号。
 * @param resolve 子会话 ctx 解析器（子 Agent = 独立会话，按 childConversationId 下钻）；不传则只渲染本 ctx 内的旧式子实例
 */
export function foldCtxToRenderTree(ctx: AgentCtx | null | undefined, resolve?: CtxResolver): RenderAgentNode | null {
	if (!ctx?.agentInstances) return null;
	const root = ctx.agentInstances[ctx.rootAgentInstanceId];
	if (!root) return null;
	return buildNode(ctx, root, resolve);
}

/** 单个实例 → 节点（含递归下钻） */
function buildNode(ctx: AgentCtx, instance: AgentInstance, resolve?: CtxResolver): RenderAgentNode {
	const entries = instance.messages ?? [];

	// 索引：callId → 工具结果条目
	const resultByCallId = new Map<string, AgentInstanceMessage>();
	for (const entry of entries) {
		if (entry.role === 'tool' && entry.toolCallId) resultByCallId.set(entry.toolCallId, entry);
	}

	const blocks: RenderBlock[] = [];
	const claimedChildIds = new Set<string>();
	/** 块所属的轮次：遇到 user 块 +1（0 起）；块出现在任何 user 之前时算第 0 轮 */
	let turn = -1;
	const curTurn = () => (turn < 0 ? 0 : turn);
	/** 第一条 plain system 是 system prompt（不渲染）；之后的 system 是讨论组公告（见 ④） */
	let seenSystemPrompt = false;

	for (const entry of entries) {
		// ①.a 压缩块：完整历史照旧渲染，这里只多一个「压缩」块（展开看交接总结 + 这次调用的账本）。
		//     ⚠️ 必须判在 role 之前：它是 `role:'system'` 且 `uiOnly`，否则会被当成首条 system prompt 吞掉、或在之后被当成讨论组公告渲染成一行文字。
		if (entry.kind === 'compress') {
			blocks.push({
				type: 'compress',
				key: entry.id,
				updatedAt: entry.updatedAt,
				turn: curTurn(),
				content: entry.content,
				trigger: entry.compress?.trigger ?? 'manual',
				usages: entry.usages,
				pending: !entry.usages?.length,
			});
			continue;
		}

		// ① 反思条目：正文在 content 里，它本身就是**一次 LLM 调用**（所以照样出一个 llm 块，里面只有一个 reflection 子块）。
		//    有追问的那条同时进 LLM 上下文（没有 uiOnly 标记），没追问的那条只给界面看 —— 两者都要渲染，所以这个判断必须放在 role 之前。
		if (entry.kind === 'reflection') {
			blocks.push({
				type: 'llm',
				key: `${entry.id}:refl`,
				updatedAt: entry.updatedAt,
				turn: curTurn(),
				subBlocks: [{
					type: 'reflection',
					key: `${entry.id}:refl-sub`,
					updatedAt: entry.updatedAt,
					content: entry.content,
					remaining: (entry.data as ReflectionInfo | undefined)?.remaining,
				}],
				usages: entry.usages,
				// 讨论组主会话里镜像过来的反思：头部与请求日志寻址同样要跟着来源会话走
				speaker: entry.speaker,
				source: entry.source,
				groupSeq: entry.groupSeq,
			});
			continue;
		}

		// ①.b 系统事件（预算耗尽 / 用户取消 / 出错）：它就是时间线上的一条，**按发生顺序**渲染成错误块。
		//      这类事件是 `uiOnly` 的（不进 LLM 上下文），但界面必须看得见；顺序天然正确，不需要任何时间字段兜。
		if (entry.kind === 'notice') {
			blocks.push({
				type: 'error',
				key: entry.id,
				updatedAt: entry.updatedAt,
				turn: curTurn(),
				message: entry.content,
			});
			continue;
		}

		// ② 工具结果：贴在对应 toolCall 的位置（见 ⑥），不单独成块
		if (entry.role === 'tool') continue;

		// ④ system：第一条是本实例的 system prompt，不进转写；之后的 system 是讨论组公告（建组 / 移除），
		//    按发生顺序渲染成轻量一行（groupManager.appendEntry 补写的都是这类）
		if (entry.role === 'system') {
			if (!seenSystemPrompt) {
				seenSystemPrompt = true;
				continue;
			}
			blocks.push({ type: 'system', key: entry.id, updatedAt: entry.updatedAt, turn: curTurn(), content: entry.content });
			continue;
		}

		// ⑤ 用户发言（根实例 = 用户每轮的原话；子实例的任务在节点头部显示）
		if (entry.role === 'user') {
			turn += 1;	// 用户消息 = 新一轮的开始
			// 讨论组补写的条目带着 <role> / <interjection> 标签（给 LLM 看的原文），展示时剥掉标签、还原成头部标记
			const stripped = stripGroupTags(entry.content);
			blocks.push({
				type: 'user',
				key: entry.id,
				updatedAt: entry.updatedAt,
				turn,
				content: stripped.content,
				attachments: entry.attachments,
				speaker: entry.speaker,
				interjection: entry.interjection || stripped.interjection || undefined,
			});
			continue;
		}

		// ⑥ assistant = **一次 LLM 调用 → 一个块**；思考 / 正文 / 工具调用都是它的子块
		const subBlocks: RenderSubBlock[] = [];
		if (entry.reasoningContent) {
			subBlocks.push({ type: 'reasoning', key: `${entry.id}:think`, updatedAt: entry.updatedAt, content: entry.reasoningContent });
		}
		if (entry.content?.trim()) {
			subBlocks.push({ type: 'text', key: `${entry.id}:text`, updatedAt: entry.updatedAt, content: entry.content });
		}
		for (const toolCall of entry.toolCalls ?? []) {
			const resultEntry = resultByCallId.get(toolCall.id);
			const resultInfo = resultEntry?.data as ToolResultInfo | undefined;
			const args = parseArgs(toolCall.function.arguments);
			const reason = typeof args?.reason === 'string' ? args.reason : '';
			// 这一次工具调用的最近更新时间：有结果算结果的，没有（还在跑）算这次 LLM 调用的
			const toolUpdatedAt = resultEntry?.updatedAt ?? entry.updatedAt;

			// ask_user 的工具调用渲染成提问卡片（它的「结果」是用户回答）
			if (toolCall.function.name === 'ask_user') {
				const askStructured = resultInfo?.structured as AskUserStructured | undefined;
				const askStatus = askStructured?.askUserStatus ?? 'waiting';
				const rawQuestions = Array.isArray(args?.questions) ? args.questions as unknown[] : [];
				const questions: RenderAskQuestion[] = rawQuestions.length > 0
					? rawQuestions.map((q) => {
							const obj = q as Record<string, unknown>;
							return {
								question: typeof obj?.question === 'string' ? obj.question : '对齐颗粒度',
								selectionMode: obj?.selectionMode === 'multi' ? 'multi' as const : 'single' as const,
								options: Array.isArray(obj?.options) ? (obj.options as RenderAskQuestion['options']) : [],
							};
						})
					: [{ question: typeof args?.question === 'string' ? args.question : '对齐颗粒度', selectionMode: 'single', options: Array.isArray(args?.options) ? (args.options as RenderAskQuestion['options']) : [] }];
				subBlocks.push({
					type: 'tool',
					key: `${entry.id}:tool:${toolCall.id}`,
					updatedAt: toolUpdatedAt,
					callId: toolCall.id,
					name: toolCall.function.name,
					reason,
					status: askStatus === 'waiting' ? 'running' : 'success',
					args: toolCall.function.arguments,
					output: '',
					ask: {
						callId: toolCall.id,
						questions,
						status: askStatus,
						answer: askStructured?.askUserAnswer,
						updatedAt: resultEntry?.updatedAt ?? entry.updatedAt,
					},
				});
				continue;
			}

			// 子实例挂载：delegate / resume_* 的子块里嵌它的子节点。
			// 新模型：子 Agent 是独立会话，按结果里的 childConversationId 解析它的 ctx 下钻；
			// 旧数据（改造前跑的会话）：子实例还在本 ctx 里，按 childAgentInstanceIds 挂载。
			let children: RenderAgentNode[] | undefined;
			if (ORCHESTRATING_TOOLS.includes(toolCall.function.name)) {
				children = [];
				const childConversationId = (resultInfo?.structured as { childConversationId?: string } | undefined)?.childConversationId;
				const childCtx = childConversationId ? resolve?.(childConversationId) : undefined;
				if (childCtx) {
					const child = childCtx.agentInstances[childIdsOf(resultInfo)[0]] ?? childCtx.agentInstances[childCtx.rootAgentInstanceId];
					if (child) children.push(buildNode(childCtx, child, resolve));
				} else if (!childConversationId) {
					for (const childId of childIdsOf(resultInfo)) {
						const child = ctx.agentInstances[childId];
						if (!child) continue;
						claimedChildIds.add(childId);
						children.push(buildNode(ctx, child, resolve));
					}
				}
			}

			// ⚠️ delegate / resume_* 的占位结果 success 也是 true（`structured.status === 'pending'`），
			//    这时子 Agent 还在跑，显示 ✓ 会让人以为已经拿到结论 —— 一律按「执行中」渲染，
			//    等子实例全部终态后 handleChildTerminal 会用同一 callId 覆盖成终态结果。
			const awaitingChild = (resultInfo?.structured?.status as string | undefined) === 'pending';
			subBlocks.push({
				type: 'tool',
				key: `${entry.id}:tool:${toolCall.id}`,
				updatedAt: toolUpdatedAt,
				callId: toolCall.id,
				name: toolCall.function.name,
				reason,
				status: !resultEntry || awaitingChild ? 'running' : resultInfo?.success === false ? 'error' : 'success',
				args: toolCall.function.arguments,
				output: resultEntry?.content ?? '',
				attachments: resultInfo?.attachments,
				error: resultInfo?.error,
				children: children && children.length > 0 ? children : undefined,
				safetyLogId: (resultInfo?.structured as { safety?: { logId?: string } } | undefined)?.safety?.logId,
			});
		}

		// 空 assistant（没正文没思考没工具调用）就不出行了，免得界面上多一个空壳
		if (subBlocks.length === 0 && !entry.usages?.length) continue;
		blocks.push({ type: 'llm', key: entry.id, updatedAt: entry.updatedAt, turn: curTurn(), subBlocks, usages: entry.usages, speaker: entry.speaker, source: entry.source, groupSeq: entry.groupSeq });
	}

	// 兜底：没被任何工具调用认领的子实例（正常流程不会发生，比如结果结构化字段缺失）
	for (const childId of instance.childAgentInstanceIds ?? []) {
		if (claimedChildIds.has(childId)) continue;
		const child = ctx.agentInstances[childId];
		if (child) {
			blocks.push({ type: 'agent', key: `${childId}:orphan`, updatedAt: child.lastUpdatedAt ?? child.startedAt, turn: curTurn(), node: buildNode(ctx, child, resolve) });
		}
	}

	// ⚠️ 这里**不再**为 `interruptReason` 补错误块：失败 / 中断的原因已经由 runner 写成
	//    `kind:'notice'` 的消息条目，位置就在它发生的那一刻（见上面的 ①.b）。
	//    字段 `interruptReason` 仍保留，但它只服务提示词里「尚未完成的子 Agent」段落，不参与渲染。

	const summaries = instance.summaries ?? [];
	return {
		agentInstanceId: instance.agentInstanceId,
		conversationId: instance.conversationId || ctx.conversationId,
		agentId: instance.agentId,
		agentName: instance.agentName,
		depth: instance.depth,
		status: instance.status,
		task: instance.task,
		summary: summaries.length > 0 ? summaries[summaries.length - 1] : undefined,
		turnRuns: buildTurnRuns(ctx, instance, resolve),
		blocks,
	};
}

/** 工具入参是 JSON 文本，解析失败就当空对象（拿不到 reason / 选项时不影响渲染） */
function parseArgs(raw: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 剥掉讨论组补写消息里的展示标签（groupManager.fanout* 写入的原文）：
 * `<role>当前发言：X</role>` 前缀（分会话里别人的发言）与 `<interjection>用户中途插话</interjection>` 前缀（D6 插话）。
 * 标签本身是给 LLM 看的，界面上还原成头部标记；entry.speaker / entry.interjection 字段已带同等信息，这里只管正文干净。
 */
function stripGroupTags(content: string): { content: string; interjection: boolean } {
	let rest = content;
	let interjection = false;
	const roleMatch = rest.match(/^<role>当前发言：([^<]*)<\/role>/);
	if (roleMatch) rest = rest.slice(roleMatch[0].length);
	const interjectionMatch = rest.match(/^<interjection>[^<]*<\/interjection>\n?/);
	if (interjectionMatch) {
		interjection = true;
		rest = rest.slice(interjectionMatch[0].length);
	}
	return { content: rest, interjection };
}

// #endregion

// #region 渲染树 diff

/**
 * 深层 diff：让内容没变的节点保持旧引用，使 Solid <For> 能复用 DOM。
 * 规则：按 key 匹配数组项 → 递归比较内容 → 全等返回旧引用，有变返回新对象（未变子字段用旧引用）。
 */
export function diffRenderTree(oldNode: RenderAgentNode | null, newNode: RenderAgentNode | null): RenderAgentNode | null {
	if (oldNode === newNode) return oldNode;
	if (!oldNode || !newNode) return newNode;

	const blocks = diffKeyedArray(oldNode.blocks, newNode.blocks, diffBlock, (b) => b.key);
	// 如果 blocks 没有变化，renderTree 所有属性也没变化，直接返回旧数组
	if (
		blocks === oldNode.blocks
		&& oldNode.agentInstanceId === newNode.agentInstanceId
		&& oldNode.conversationId === newNode.conversationId
		&& oldNode.agentId === newNode.agentId
		&& oldNode.agentName === newNode.agentName
		&& oldNode.depth === newNode.depth
		&& oldNode.status === newNode.status
		&& oldNode.task === newNode.task
		&& oldNode.summary === newNode.summary
		&& sameRunUsageList(oldNode.turnRuns, newNode.turnRuns)
	) return oldNode;

	return { ...newNode, blocks };
}

function diffBlock(old: RenderBlock, nu: RenderBlock): RenderBlock {
	if (old.key !== nu.key || old.type !== nu.type) return nu;

	switch (nu.type) {
		case 'user': {
			const o = old as RenderUserBlock;
			if (o.content === nu.content && o.updatedAt === nu.updatedAt && o.speaker === nu.speaker && o.interjection === nu.interjection && sameAttachments(o.attachments, nu.attachments)) return old;
			return nu;
		}
		case 'llm': {
			const o = old as RenderLlmBlock;
			const subBlocks = diffKeyedArray(o.subBlocks, nu.subBlocks, diffSubBlock, (s) => s.key);
			if (subBlocks === o.subBlocks && o.usages === nu.usages && o.source === nu.source && o.updatedAt === nu.updatedAt && o.speaker === nu.speaker && o.groupSeq === nu.groupSeq) return old;
			return { ...nu, subBlocks };
		}
		case 'error': {
			const o = old as RenderErrorBlock;
			if (o.message === nu.message && o.updatedAt === nu.updatedAt) return old;
			return nu;
		}
		case 'system': {
			const o = old as RenderSystemBlock;
			if (o.content === nu.content && o.updatedAt === nu.updatedAt) return old;
			return nu;
		}
		case 'compress': {
			const o = old as RenderCompressBlock;
			if (o.content === nu.content && o.updatedAt === nu.updatedAt && o.pending === nu.pending
				&& o.trigger === nu.trigger && o.usages === nu.usages) return old;
			return nu;
		}
		case 'agent': {
			const o = old as RenderAgentBlock;
			const node = diffRenderTree(o.node, nu.node)!;
			if (node === o.node && o.updatedAt === nu.updatedAt) return old;
			return { ...nu, node };
		}
	}
}

function diffSubBlock(oldNode: RenderSubBlock, newNode: RenderSubBlock): RenderSubBlock {
	if (oldNode.key !== newNode.key || oldNode.type !== newNode.type) return newNode;

	switch (newNode.type) {
		case 'reasoning': {
			const o = oldNode as RenderReasoningSub;
			if (o.content === newNode.content && o.updatedAt === newNode.updatedAt) return oldNode;
			return newNode;
		}
		case 'text': {
			const o = oldNode as RenderTextSub;
			if (o.content === newNode.content && o.updatedAt === newNode.updatedAt) return oldNode;
			return newNode;
		}
		case 'reflection': {
			const o = oldNode as RenderReflectionSub;
			if (o.content === newNode.content && o.remaining === newNode.remaining && o.updatedAt === newNode.updatedAt) return oldNode;
			return newNode;
		}
		case 'tool': {
			const o = oldNode as RenderToolSub;
			const children = diffKeyedArray(
				o.children ?? [], newNode.children ?? [],
				(old, nu) => diffRenderTree(old, nu)!,
				(n) => n.agentInstanceId,
			);
			const sameChildren = children === (o.children ?? []);
			if (
				sameChildren
				&& o.updatedAt === newNode.updatedAt
				&& o.callId === newNode.callId
				&& o.name === newNode.name
				&& o.reason === newNode.reason
				&& o.status === newNode.status
				&& o.args === newNode.args
				&& o.output === newNode.output
				&& o.error === newNode.error
				&& o.safetyLogId === newNode.safetyLogId
				&& sameAsk(o.ask, newNode.ask)
			) return oldNode;
			return { ...newNode, children: children.length > 0 ? children : undefined };
		}
	}
}

/**
 * 提问卡片内容是否没变（**按值比**，不是按引用）。
 *
 * ⚠️ 为什么不能 `o.ask === nu.ask`：每次 fold 都会新建一个 `ask` 对象，引用永远不等，
 *    于是每次重算投影都被判定成「变了」→ `<For>` 当成增删项 → AskUserCard 整块重挂，
 *    组件里的局部 state（阻塞计时的秒数）跟着清零重数（2026-09-17）。
 */
function sameAsk(a: RenderAskInfo | undefined, b: RenderAskInfo | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.callId !== b.callId
		|| a.status !== b.status
		|| a.answer !== b.answer
		|| a.updatedAt !== b.updatedAt
		|| a.questions.length !== b.questions.length
	) return false;
	return a.questions.every((q, i) => {
		const bq = b.questions[i];
		return q.question === bq.question
			&& q.selectionMode === bq.selectionMode
			&& q.options.length === bq.options.length
			&& q.options.every((opt, j) => opt.label === bq.options[j].label && opt.description === bq.options[j].description);
	});
}

/**
 * 数组元素发生了变化（新增、删除、数组内元素的修改（通过 differ 返回是否原始对象判断））：返回新的数组
 * 完全没变化：返回旧数组（以保持引用稳定性）
 *
 * @param oldArr  旧数组
 * @param newArr  新数组
 * @param differ  差异函数，接收同一 key 的旧元素与新元素，返回合并后的元素（可以是新引用，可以是旧引用）
 *                如果有其中一个元素 changed（或者只在 newArr 出现，oldArr 中没有），那么整个函数的返回值就是新的结果数组
 * @param getKey  从元素中提取唯一 key 的函数（通常为 (item) => item.key）
 * @returns 若有变化则返回新的结果数组，否则返回旧数组引用
 */
function diffKeyedArray<T>(oldArr: T[], newArr: T[], differ: (o: T, n: T) => T, getKey: (item: T) => string): T[] {
	if (oldArr === newArr) return oldArr;
	if (oldArr.length === 0 && newArr.length === 0) return oldArr;

	const oldMap = new Map<string, T>();
	for (const o of oldArr) oldMap.set(getKey(o), o);

	let changed = oldArr.length !== newArr.length;
	const result: T[] = [];
	for (const newNode of newArr) {
		const oldNode = oldMap.get(getKey(newNode));
		if (oldNode) {
			const diffed = differ(oldNode, newNode);
			result.push(diffed);
			if (diffed !== oldNode) changed = true;
		} else {
			result.push(newNode);
			changed = true;
		}
	}

	return changed ? result : oldArr;
}

// #endregion

// #region 在飞 overlay（SSE 增量）

/**
 * 在飞 overlay：**与 ctx 同形状的增量**，由前端把 SSE 事件翻译着累积起来。它必须与 ctx 同形状（实例 → 条目）
 */
export interface OverlayCtx {
	conversationId?: string;
	modeId?: string;
	rootAgentInstanceId?: string;	// 本轮第一个 agent_start 带来的根实例（ctx 还没重建起来时用它兜底）
	instances: Record<string, { messages: AgentInstanceMessage[] }>;	// instanceId → 该实例在飞的条目
	meta: Record<string, Partial<AgentInstance>>;	// instanceId → 该实例在飞的展示信息
}

/** 空 overlay（一次 run 开始时用） */
export function createEmptyOverlay(conversationId?: string, modeId?: string): OverlayCtx {
	return { conversationId, modeId, instances: {}, meta: {} };
}

/**
 * 从 overlay 的增量消息中剔除已存在于 committed ctx 的重复消息。
 *
 * 场景：run 在飞期间（如 ask_user 等待用户回答），用户切走再切回来。
 * 切回来时 loadConversationCtx 会从后端拉取 ctx（后端已通过 persist() 持久化了部分消息），
 * 而 overlay 里仍保留着同一轮 run 的全部在飞消息 —— 如果简单拼接就会重复。
 */
function dedupOverlayMessages(committed: AgentInstanceMessage[], overlay: AgentInstanceMessage[]): AgentInstanceMessage[] {
	if (committed.length === 0 || overlay.length === 0) return overlay;
	const committedIds = new Set(committed.map((m) => m.id));
	return overlay.filter((m) => !committedIds.has(m.id));
}

/**
 * 合成「已提交的 ctx」与「在飞的 overlay」→ 一份可直接交给 `foldCtxToRenderTree()` 的 ctx。
 * 同名实例的 messages 是「已提交 + 在飞」拼接；overlay 里独有的实例用 meta 补成完整实例。
 * 纯函数，不改动入参（只做浅拷贝）。
 */
export function mergeOverlayCtx(ctx: AgentCtx | null | undefined, overlay: OverlayCtx | null | undefined): AgentCtx | null {
	if (!overlay || Object.keys(overlay.instances).length === 0) return ctx ?? null;

	const base: AgentCtx = ctx ?? {
		conversationId: overlay.conversationId ?? '',
		modeId: overlay.modeId ?? '',
		rootAgentInstanceId: overlay.rootAgentInstanceId ?? '',
		agentInstances: {},
		events: [],
		todoList: '',
		createdAt: 0,
		updatedAt: 0,
	};

	// 将 base 中已提交的实例浅拷贝一份，再逐个合入 overlay 中的增量数据
	const agentInstances: Record<string, AgentInstance> = { ...base.agentInstances };
	for (const [id, delta] of Object.entries(overlay.instances)) {
		const committed = agentInstances[id];
		const meta = overlay.meta[id];
		agentInstances[id] = committed
			// 实例已存在：保留已有字段，将增量消息追加到已有消息列表末尾（跳过已持久化的重复消息）。
			// ⚠️ 状态必须让在飞的 meta 覆盖：因为新一轮发言时前端不会重拉 ctx
			? {
				...committed,
				...(meta?.status ? { status: meta.status } : {}),
				messages: [...committed.messages, ...dedupOverlayMessages(committed.messages, delta.messages)],
			}
			// 实例不存在（首次出现）：用 overlay.meta 中的展示信息创建空实例，再填入增量消息
			: createEmptyAgentInstance(base, id, meta ?? {}, delta.messages);
	}

	// 根实例 id 取值顺序：ctx 已提交的 → overlay 记下的 → 推断
	// 推断场景：SSE 建连超时（2s）导致 agent_start 丢失，overlay.rootAgentInstanceId 为空，
	// fold 会因 agentInstances[''] 不存在而返回 null，界面一片空白。
	// 推断规则：取 depth=0 的实例，或仅有一个实例时取那一个。
	let rootAgentInstanceId = base.rootAgentInstanceId || overlay.rootAgentInstanceId || '';
	if (!rootAgentInstanceId) {
		const ids = Object.keys(agentInstances);
		const depthZeroInstanceId = ids.find((id) => (overlay.meta[id]?.depth ?? 0) === 0);
		rootAgentInstanceId = depthZeroInstanceId ?? (ids.length === 1 ? ids[0] : '');
	}

	return {
		...base,
		rootAgentInstanceId,
		agentInstances,
	};
}

/** 用 overlay 的 meta 补出一个完整实例（本轮新建、ctx 里还没有的那个） */
function createEmptyAgentInstance(base: AgentCtx, id: string, meta: Partial<AgentInstance>, messages: AgentInstanceMessage[]): AgentInstance {
	return {
		agentInstanceId: id,
		conversationId: base.conversationId,
		modeId: base.modeId,
		agentId: meta.agentId ?? '',
		agentName: meta.agentName ?? '',
		parentAgentInstanceId: meta.parentAgentInstanceId,
		depth: meta.depth ?? 0,
		status: meta.status ?? 'running',
		task: meta.task,
		messages,
		pendingCallIds: [],
		summaries: [],
		reflectionsRemaining: 0,
		rounds: 0,
		llmCalls: 0,
		childAgentInstanceIds: [],
		startedAt: meta.startedAt ?? 0,
	};
}

// #endregion
