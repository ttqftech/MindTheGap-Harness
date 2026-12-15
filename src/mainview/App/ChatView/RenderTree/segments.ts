/**
 * 大回合（Turn）与工作段（WorkSegment）的分组：把根实例的块序列切成两层可折叠的区间。
 *
 * 背景：一次 LLM 调用就是一个块。agentLoop 连着跑十几轮时，中间那些「只调工具、没说话」的块
 * 会把最终回复挤到很下面；这里先把它们归成组，界面再按组折叠（见 RenderTree.tsx）。
 *
 * 做法：以用户发言（user 块）切「大回合」；每个大回合内，再以「有正文的 llm 块」为界切「工作段」——
 * 有正文的块开启新的一段，它后面连续的无正文块都归这一段，直到下一句正文出现。
 *
 * 边界：只处理**根实例**的块序列（子 Agent 节点没有用户发言，也就没有大回合，仍走原来的逐块渲染）；
 *       这里只产出分组与统计，折叠状态（openState）、开关与 DOM 都在渲染层。
 * ⚠️ 命名：「大回合 / Turn」= 用户一次发言到下一次发言之间；「轮次 / round」= agentLoop 内的循环计数
 *        （`UsageEntry.round` / `RunUsage.rounds`）。两者不是一回事，别混用。
 */
import type { RenderAgentNode, RenderBlock, RenderLlmBlock, RenderTextSub, RenderUserBlock, RunUsage } from '@mainview/logic/projection';
import { runOfTurn } from '@mainview/logic/projection';

/**
 * 工作段是否**全部**默认折叠。
 * - false（默认）：最后一组自动展开，其余自动折叠；
 * - true：连最后一组也自动折叠，聊天区一律只留概览。
 * ⚠️ 只管默认值：用户手动点过之后由 openState 固定，这个开关不再影响它。
 */
export const AUTO_COLLAPSE_ALL_WORK_SEGMENTS = false;

/** 工作段：一段连续的「沉默工作」（中间可能以一句正文开头） */
export interface WorkSegment {
	/** 段内第一个 llm 块的 key：正文出现导致分界移动时，旧段仍认得自己 */
	key: string;
	blocks: RenderLlmBlock[];
	text?: string;	// 工作段内第一块正文，折叠概览里正常渲染
	speaker?: string;	// 讨论组主会话里镜像过来的成员显示名（普通会话没有）：折叠概览要显示是谁说的
	toolCalls: number;
	toolFailures: number;
	llmCalls: number;
	isLast: boolean;	// 全树最后一个工作段：默认展开的只有它。由 groupTurns 统一标记，渲染层不再自己按 key 比
}

/** 不参与合并的块（错误 / 组公告 / 孤儿子 Agent）：按原顺序原样渲染 */
export interface StandaloneItem {
	kind: 'standalone';
	key: string;
	block: RenderBlock;
}

/** 一组要合并展示的 LLM 块 */
export interface SegmentItem {
	kind: 'segment';
	key: string;
	segment: WorkSegment;
}

export type TurnItem = SegmentItem | StandaloneItem;

/** 大回合：一条用户发言 + 它引发的全部 assistant 工作 */
export interface TurnGroup {
	key: string;
	user?: RenderUserBlock;
	items: TurnItem[];
	finalText?: string;	// 最终回复：本回合最后一块正文（折叠后唯一保留的正文）
	run: RunUsage;	// 这一轮的账本（runOfTurn 取，不是实例终身累加）
	startedAt: number;
	lastUpdatedAt: number;
	showAgentHeader: boolean;	// 讨论组主会话里成员发言自带头部，不再叠一层 AGENT 头
}

/** 从两种 item 里挑出内容（给 <Switch>/<Match> 用，避免在 JSX 里写类型断言） */
export function segmentItemOf(item: TurnItem): WorkSegment | undefined {
	return item.kind === 'segment' ? item.segment : undefined;
}
export function standaloneBlockOf(item: TurnItem): RenderBlock | undefined {
	return item.kind === 'standalone' ? item.block : undefined;
}

/** 一个 llm 块的正文（没有正文 / 只有空格都算「没说话」） */
function textOf(block: RenderLlmBlock): string | undefined {
	const parts = block.subBlocks
		.filter((sub): sub is RenderTextSub => sub.type === 'text')
		.map((sub) => sub.content.trim())
		.filter(Boolean);
	return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/**
 * 一次「发言」的身份，用来决定两块是不是同一位成员的同一轮。
 *
 * 讨论组主会话里：已落盘的镜像条目都带 `groupSeq`（一次扇出一个号，能区分同一成员连续两轮）；
 * 在飞的镜像条目只有 `speaker`（SSE 事件不带 groupSeq），用发言人兜底。
 * ⚠️ 普通会话两者都没有 ⇒ undefined，退回「有正文才切段」的老规则。
 */
function speechKeyOf(block: RenderLlmBlock): string | undefined {
	if (block.groupSeq !== undefined) return `seq:${block.groupSeq}`;
	return block.speaker ? `spk:${block.speaker}` : undefined;
}

/** 一组 llm 块 → 一行概览需要的统计 */
function makeSegment(blocks: RenderLlmBlock[]): WorkSegment {
	let toolCalls = 0;
	let toolFailures = 0;
	let text: string | undefined;
	let speaker: string | undefined;
	for (const block of blocks) {
		if (!text) text = textOf(block);
		// 讨论组主会话里整轮镜像条目都带同一个 speaker，取第一个就够了
		if (!speaker && block.speaker) speaker = block.speaker;
		for (const sub of block.subBlocks) {
			if (sub.type !== 'tool') continue;
			toolCalls += 1;
			if (sub.status === 'error') toolFailures += 1;
		}
	}
	return { key: blocks[0]?.key ?? '', blocks, text, speaker, toolCalls, toolFailures, llmCalls: blocks.length, isLast: false };
}

/** 概览文案：`n 次工具调用（其中 n 次失败），n 次 LLM 调用`；失败数为 0 时省掉括号 */
export function segmentStatText(segment: WorkSegment): string {
	const tool = `${segment.toolCalls} 次工具调用${segment.toolFailures > 0 ? `（其中 ${segment.toolFailures} 次失败）` : ''}`;
	return `${tool}，${segment.llmCalls} 次 LLM 调用`;
}

/**
 * 切分组。纯函数，每次投影重算都会得到新对象 —— 渲染层用 `<Index>` 按位置复用 DOM，
 * 所以**段的 key 必须只由消息 id 派生**（= 第一个块的 key），不能用位置序号：
 * 流式时中途冒出一句正文会让分界往前移，序号会整体错位、折叠状态跟着串位。
 */
export function groupTurns(node: RenderAgentNode): TurnGroup[] {
	const groups: TurnGroup[] = [];
	let current: TurnGroup | undefined;
	let pendingLlm: RenderLlmBlock[] = [];
	let pendingSpeechKey: string | undefined;
	let headerChecked = false;

	/** 把攒着的 llm 块收成一段，挂到当前回合 */
	const flushLlm = () => {
		if (pendingLlm.length === 0 || !current) return;
		const segment = makeSegment(pendingLlm);
		current.items.push({ kind: 'segment', key: segment.key, segment });
		pendingLlm = [];
		pendingSpeechKey = undefined;
	};

	const ensureGroup = (block: RenderBlock): TurnGroup => {
		if (current) return current;
		// 用户发言之前就有块（正常流程不会有；投影会跳掉 system prompt）：兜底开一个回合
		current = {
			key: `head:${block.key}`,
			items: [],
			run: runOfTurn(node, block.turn),
			startedAt: block.updatedAt,
			lastUpdatedAt: block.updatedAt,
			showAgentHeader: false,
		};
		groups.push(current);
		return current;
	};

	for (const block of node.blocks) {
		if (block.type === 'user') {
			flushLlm();
			current = {
				key: block.key,
				user: block,
				items: [],
				run: runOfTurn(node, block.turn),
				startedAt: block.updatedAt,
				lastUpdatedAt: block.updatedAt,
				showAgentHeader: false,
			};
			groups.push(current);
			headerChecked = false;
			continue;
		}

		const group = ensureGroup(block);
		group.lastUpdatedAt = Math.max(group.lastUpdatedAt, block.updatedAt);

		// AGENT 头与旧 isTurnStart 等价：回合内第一个非 user / system / compress 块；讨论组成员发言自带头部
		if (!headerChecked && block.type !== 'system' && block.type !== 'compress') {
			headerChecked = true;
			group.showAgentHeader = !(block.type === 'llm' && !!block.speaker);
		}

		if (block.type === 'llm') {
			const speechKey = speechKeyOf(block);
			/**
			 * 讨论组：换一次扇出（或换人）就换段。⚠️ 不能只看「有没有正文」——
			 * 弃权那轮只有思考 / 工具、没有正文，光按正文切会把它并进相邻成员的段里，
			 * 折叠后一个段里出现好几位成员。普通会话没有发言身份，仍按「有正文的块开启新段」。
			 */
			const startsNewSegment = pendingLlm.length > 0 && (
				speechKey !== undefined ? speechKey !== pendingSpeechKey : !!textOf(block)
			);
			if (startsNewSegment) flushLlm();
			if (pendingSpeechKey === undefined) pendingSpeechKey = speechKey;
			pendingLlm.push(block);
		} else {
			flushLlm();	// 非 llm 块按原顺序独立渲染，先前的段排在它前面
			group.items.push({ kind: 'standalone', key: block.key, block });
		}
	}
	flushLlm();

	/**
	 * 全树只标一个「最后一段」为默认展开。
	 * ⚠️ 不要用渲染层的 `item().key === lastSegmentKey()` 判：流式时正文出现会让分界往前移，
	 *    两个不同来源的 accessor 可能短暂给出两个「最后一段」，于是倒数第二段也跟着展开、收不回去。
	 *    分组是纯函数，每次重算都重新标一次，天然只有一个 true。
	 */
	let lastSegment: WorkSegment | undefined;
	for (let i = groups.length - 1; i >= 0 && !lastSegment; i--) {
		const items = groups[i].items;
		for (let j = items.length - 1; j >= 0; j--) {
			const item = items[j];
			if (item.kind === 'segment') {
				lastSegment = item.segment;
				break;
			}
		}
	}
	if (lastSegment) lastSegment.isLast = true;

	// 最终回复 = 最后一句正文。按分组规则只有每段的第一个块可能带正文，从后往前找即可
	for (const group of groups) {
		for (let i = group.items.length - 1; i >= 0 && !group.finalText; i--) {
			const item = group.items[i];
			if (item.kind !== 'segment') continue;
			for (let j = item.segment.blocks.length - 1; j >= 0; j--) {
				const text = textOf(item.segment.blocks[j]);
				if (text) {
					group.finalText = text;
					break;
				}
			}
		}
	}
	return groups;
}
