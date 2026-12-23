import { Index, For, Show, Switch, Match, createSignal, createMemo } from 'solid-js';
import { useTooltip, type MenuItem } from 'ffbox-ui';
import type { RenderAgentNode, RenderBlock, RenderCompressBlock, RenderLlmBlock, RenderSubBlock, RenderToolSub, RunUsage } from '@mainview/logic/projection';
import { runOfTurn, requestRefOf } from '@mainview/logic/projection';
import type { UsageEntry, LlmAudioRef } from '@shared/agent';
import { answerAskUser } from '@mainview/logic/runController';
import { showMenu } from '@mainview/bridges/ffboxBridge';
import { getAttachmentUrl } from '@mainview/bridges/agentBridge';
import AskUserCard from '@mainview/App/ChatView/AskUserCard/AskUserCard';
import MarkdownText from './MarkdownText';
import { copyText, showRequestDetailMsgbox } from './requestDetail';
import type { OpenState } from './openState';
import Collapsible from '@mainview/components/Collapsible';
import {
	ReflectionIcon, McpIcon,
	TOOL_ARGS_LIMIT, TOOL_OUTPUT_LIMIT, PURPOSE_LABEL, COMPRESS_TRIGGER_LABEL, COMPRESS_TRIGGER_HINT, STATUS_LABEL,
	truncateWithNote, fmtUsageTriple, USAGE_GLYPH, fmtDuration, fmtClock, fmtSize, parseMcpName,
	fmtElapsed, clockNow,
} from './shared';
import {
	AUTO_COLLAPSE_ALL_WORK_SEGMENTS, groupTurns, segmentStatText, segmentItemOf, standaloneBlockOf,
	type TurnGroup, type WorkSegment,
} from './segments';
import styles from './RenderTree.module.css';

/** 音频那行小字：文件名 · 格式 · 时长（时长拿不到就省略） */
function audioMeta(audio: LlmAudioRef): string {
	return `${audio.name} · ${audio.format}${audio.duration ? ` · ${audio.duration.toFixed(1)}s` : ''}`;
}

/** 大回合耗时：短用时给小数秒，超过一分钟换 mm:ss */
function fmtTaskDuration(ms: number): string {
	return ms < 60000 ? fmtDuration(ms) : fmtElapsed(ms);
}

/**
 * 摘要胶囊的悬浮明细：表面只显示合计，这里摊开「合计是怎么加起来的」。
 */
function runSummaryTooltip(run: RunUsage): string {
	const lines = ['本次发言（含子 Agent 与反思）'];
	// 图例只在真有缓存命中时给：没有 ⟳ 的账本不需要解释 ⟳
	if (run.total.cached > 0) {
		lines.push(`${USAGE_GLYPH.cached} 命中缓存　${USAGE_GLYPH.input} 新增输入　${USAGE_GLYPH.output} 输出`);
	}
	lines.push(`本 Agent · ${run.own.calls} 次  ${fmtUsageTriple(run.own.input, run.own.cached, run.own.output)}`);
	if (run.reflection.calls > 0) {
		lines.push(`反思 · ${run.reflection.calls} 次  ${fmtUsageTriple(run.reflection.input, run.reflection.cached, run.reflection.output)}`);
	}
	if (run.toolSub.calls > 0) {
		lines.push(`工具内请求 · ${run.toolSub.calls} 次  ${fmtUsageTriple(run.toolSub.input, run.toolSub.cached, run.toolSub.output)}`);
	}
	if (run.children.calls > 0) {
		lines.push(`子 Agent · ${run.childAgents} 个 / ${run.children.calls} 次  ${fmtUsageTriple(run.children.input, run.children.cached, run.children.output)}`);
	}
	return lines.join('\n');
}

/**
 * 渲染树组件：把 RenderAgentNode 树投影成 JSX。
 *
 * 聊天视图和图示视图共享同一份渲染树数据，只是投影方式不同——
 * 本组件负责「聊天消息列表」这种投影。
 */
export default function RenderTreeView(props: { tree: RenderAgentNode; openState: OpenState; convId: string }) {
	// ⚠️ `convId` 不能解构：本组件跨会话常驻（`<For>` 要持久化做 reconciliation），
	//    解构会把首次挂载时的会话 id 永久钉死，切回会话后图片 URL 指向旧会话 → 404（图片空白）。
	//    读取一律走 `props.convId`，让 img src 跟着当前会话走。
	const { openState } = props;

	/**
	 * 「原始输出」开关：按 text 子块的 key 记。
	 *
	 * ⚠️ 不塞 `openState`：那是折叠用的（只表达「用户想让它开着还是关着」，且只有流式/自动折叠才需要它参与响应式），
	 *    而「切换原始 / 渲染」是另一件事，另开一个 signal。
	 */
	const [preferRawBlocks, setPreferRawBlocks] = createSignal<ReadonlySet<string>>(new Set());
	const togglePreferRaw = (key: string, raw: boolean) => {
		setPreferRawBlocks((prev) => {
			const next = new Set(prev);
			if (raw) next.add(key); else next.delete(key);
			return next;
		});
	};

	/** 一次 LLM 调用的账本：贴在所属块的**下方**（它是那次调用自带的一条数据，不是独立条目） */
	const renderUsage = (usage: UsageEntry) => {
		const parts: string[] = []
		parts.push(`#${usage.seq ?? '?'}`);
		if (usage.round) parts.push(`第 ${usage.round} 轮`);
		parts.push(fmtUsageTriple(usage.input, usage.cached, usage.output));
		const duration = fmtDuration(usage.durationMs);
		if (duration) parts.push(duration);
		if (usage.purpose && usage.purpose !== 'agent_loop') {
			parts.push(PURPOSE_LABEL[usage.purpose] ?? usage.purpose);
		}
		parts.push(usage.model);
		return (
			<div class={styles['agent-block-usage']}>
				<span class={styles['agent-usage-text']}>{parts.join(' · ')}</span>
			</div>
		);
	};

	/**
	 * 一个 LLM 块的右键菜单：复制选中 / 复制全文 / 切换原始输出，最后是这次请求的详细信息。
	 *
	 * 请求定位统一走 `requestRefOf`：讨论组主会话的成员发言按 `source` 去成员会话找日志，
	 * 普通会话看块自己的账本；两者都还没落地时置灰。
	 * 菜单挂在鼠标处而不是块上 —— 一次调用的块可能很长，用块矩形会飘到很远。
	 *
	 * ⚠️ 必须 `stopPropagation`：子 Agent 的块是**嵌在**父块的 `.block-llm` 里的
	 *    （委托工具 → `.agent-tool-children` → 子节点 → 子块），不拦的话右键子块
	 *    会一路冒到外层，最后弹出来的是外层那次调用的菜单。
	 */
	const openLlmBlockMenu = (e: MouseEvent, block: RenderLlmBlock, convId: string) => {
		e.preventDefault();
		e.stopPropagation();
		/**
		 * 右键那一刻给这条消息来一道扫光，**菜单关闭时**再把类摘掉。
		 *
		 * 只加/删一个 class，不参与投影与 diff —— 纯视觉反馈，不能让它进入渲染树（否则每次扫光都触发重算）。
		 * 同一元素连点要能重放：先摘类、强制回流、再挂类。
		 * 动画本身是 `forwards` 的，挂到菜单关闭为止不会残留光带，只保证菜单开着时这一块一直是「被选中」的那一条。
		 */
		const blockEl = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
		if (blockEl) {
			blockEl.classList.remove(styles.sweep);
			void blockEl.offsetWidth;	// 强制回流，否则第二次点同一个块动画不会重播
			blockEl.classList.add(styles.sweep);
		}

		/**
		 * 右键落在正文里吗？`data-text-block` 是投影里每个 text 子块根节点上的 key。
		 * 落在思考 / 工具卡里时它是 null —— 那两处不提供「复制全文 / 切换原始输出」。
		 */
		const textEl = e.target instanceof HTMLElement ? e.target.closest('[data-text-block]') : null;
		const textKey = textEl?.getAttribute('data-text-block') ?? null;

		const requestRef = requestRefOf(block, convId);

		const menu: MenuItem[] = [];
		const selection = window.getSelection()?.toString() ?? '';
		if (selection.trim()) {
			menu.push({
				type: 'normal',
				value: 'copy-selection',
				label: `复制选中文本（${selection.length} 字符）`,
				onClick: () => void copyText(selection),
			});
		}
		if (textKey) {
			/**
			 * 一个 LLM 块里所有正文子块的可见文本。
			 * 走 DOM 而不是走投影数据：这样「原始输出」状态下拿到的是源码、「渲染」状态下拿到的是渲染结果（表格/列表都成了纯文本），与用户眼前看到的一致；一个消息被工具调用截断成多段正文时也自然拼得回来。
			 */
			function allTextOf(root: HTMLElement): string {
				return [...root.querySelectorAll('[data-text-block]')]
					.map((el) => (el as HTMLElement).innerText.trim())
					.filter(Boolean)
					.join('\n\n');
			}
			menu.push({
				type: 'normal',
				value: 'copy-all',
				label: '复制全文',
				onClick: () => {
					const text = blockEl ? allTextOf(blockEl) : '';
					if (text) void copyText(text);
				},
			});
			const raw = preferRawBlocks().has(textKey);
			menu.push({
				type: 'normal',
				value: 'toggle-raw',
				label: raw ? '切换至 Markdown 渲染输出' : '切换至原始输出',
				onClick: () => togglePreferRaw(textKey, !raw),
			});
		}
		if (menu.length > 0) menu.push({ type: 'separator' });
		menu.push({
			type: 'normal',
			value: 'export-detail',
			label: '查看这条 LLM 请求的详细信息…',
			disabled: !requestRef,
			onClick: () => {
				if (requestRef) showRequestDetailMsgbox(requestRef.conversationId, requestRef.logId, requestRef.seq);
			},
		});

		showMenu({
			type: 'action',
			triggerRect: { xMin: e.clientX, yMin: e.clientY, xMax: e.clientX, yMax: e.clientY },
			menu,
			onClose: () => {
				blockEl?.classList.remove(styles.sweep);
			}
		});
	};

	/**
	 * 压缩块的右键菜单：复制交接说明 + 查看这次压缩那次 LLM 请求的详细信息。
	 *
	 * 压缩本身是一次独立调用，账本就挂在块的 `usages` 上，寻址复用 `requestRefOf()`。
	 * ⚠️ 流式生成中（`pending`）账本还没挂上，「查看请求」置灰但保留菜单项，免得菜单高度跳动。
	 */
	const openCompressBlockMenu = (e: MouseEvent, block: RenderCompressBlock, convId: string) => {
		e.preventDefault();
		e.stopPropagation();
		const blockEl = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
		if (blockEl) {
			blockEl.classList.remove(styles.sweep);
			void blockEl.offsetWidth;
			blockEl.classList.add(styles.sweep);
		}
		const requestRef = requestRefOf(block, convId);
		const menu: MenuItem[] = [];
		const selection = window.getSelection()?.toString() ?? '';
		if (selection.trim()) {
			menu.push({
				type: 'normal', value: 'copy-selection',
				label: `复制选中文本（${selection.length} 字符）`,
				onClick: () => void copyText(selection),
			});
		}
		if (block.content.trim()) {
			menu.push({
				type: 'normal', value: 'copy-summary', label: '复制交接说明',
				onClick: () => void copyText(block.content),
			});
		}
		if (menu.length > 0) menu.push({ type: 'separator' });
		menu.push({
			type: 'normal', value: 'export-detail',
			label: '查看这次压缩的 LLM 请求…',
			disabled: !requestRef,
			onClick: () => {
				if (requestRef) showRequestDetailMsgbox(requestRef.conversationId, requestRef.logId, requestRef.seq);
			},
		});
		showMenu({
			type: 'action',
			triggerRect: { xMin: e.clientX, yMin: e.clientY, xMax: e.clientX, yMax: e.clientY },
			menu,
			onClose: () => { blockEl?.classList.remove(styles.sweep); },
		});
	};

	/** 某个位置当前的子块是什么类型（类型不符给 undefined，让 `<Match>` 判假落到下一个分支） */
	function subTypeEquals<T extends RenderSubBlock['type']>(sub: () => RenderSubBlock, type: T): Extract<RenderSubBlock, { type: T }> | undefined {
		const s = sub();
		return s.type === type ? (s as Extract<RenderSubBlock, { type: T }>) : undefined;
	}

	/**
	 * 一次工具调用的卡片：一行摘要（状态 + 工具名 + 理由 + 输出预览）+ 可展开的入参与完整输出。
	 *
	 * ⚠️ 参数是 accessor，不是值：同一个位置上流式更新（状态翻转、输出变长）时只有这几处表达式在动，
	 *    卡片元素本身不重建 —— 否则每次 fold 都换掉整张卡，连它下面的子 Agent 子树一起重挂。
	 */
	/**
	 * 工具卡的右键菜单：目前只有一个入口 —— 回放这条命令的**安全审核**请求。
	 *
	 * 安全审核也是一次独立的 LLM 调用，但它不是对话里的 LLM 块（它的产物是「放行 / 拦下」，不是消息），logId 藏在工具结果的 `structured.safety` 里，投影时取到 `safetyLogId`。
	 * 所以挂载点和 LLM 块不同，**弹窗与 logId 用法完全一致**（同一个 `showRequestDetailMsgbox`）。
	 */
	const openToolCardMenu = (e: MouseEvent, tool: RenderToolSub, convId: string) => {
		const safetyLogId = tool.safetyLogId;
		e.preventDefault();
		e.stopPropagation();	// 工具卡在 `.block-llm` 内部，不拦就冒泡成「看这次 LLM 调用」的菜单
		// 与 LLM 块同一套扫光反馈：让用户看清右键的是哪一张卡
		const sweepTarget = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
		if (sweepTarget) {
			sweepTarget.classList.remove(styles.sweep);
			void sweepTarget.offsetWidth;
			sweepTarget.classList.add(styles.sweep);
		}
		const menu: MenuItem[] = [];
		const selection = window.getSelection()?.toString() ?? '';
		if (selection.trim()) {
			menu.push({
				type: 'normal',
				value: 'copy-selection',
				label: `复制选中文本（${selection.length} 字符）`,
				onClick: () => void copyText(selection),
			});
			menu.push({ type: 'separator' });
		}
		menu.push({
			type: 'normal',
			value: 'safety-review-detail',
			label: safetyLogId ? '查看这次命令的安全审核…' : '（这次调用没有安全审查记录）',
			disabled: !safetyLogId,
			onClick: () => {
				if (safetyLogId) showRequestDetailMsgbox(convId, safetyLogId);
			},
		});
		showMenu({
			type: 'action',
			triggerRect: { xMin: e.clientX, yMin: e.clientY, xMax: e.clientX, yMax: e.clientY },
			menu,
			onClose: () => {
				sweepTarget?.classList.remove(styles.sweep);
			}
		});
	};

	const renderToolCard = (tool: () => RenderToolSub, tail: () => boolean, convId: () => string) => {
		const mcpName = () => parseMcpName(tool().name);
		const openKey = () => `tool:${tool().callId}`;
		const isOpen = () => openState.isOpen(openKey(), tail());
		return (
			<Collapsible
				class={styles['tool-card']}
				classList={{
					[styles['is-error']]: tool().status === 'error',
					[styles['is-mcp']]: !!mcpName(),
				}}
				/* 默认展开与否只取决于「它是不是最后那一组」（见 openState.ts）；用户点过之后固定 */
				open={isOpen()}
				onToggle={() => openState.toggle(openKey(), !isOpen())}
				onContextMenu={(e) => openToolCardMenu(e, tool(), convId())}
				headClass={styles['tool-head']}
				bodyClass={styles['tool-body']}
				head={
					<>
						<span class={styles['tool-head-caret']}>▶</span>
						<span class={styles['tool-status']}>
							{tool().status === 'running' ? '⏳' : tool().status === 'success' ? '✓' : '✗'}
						</span>
						<Show
							when={mcpName()}
							fallback={<span class={styles['tool-name']}>{tool().name}</span>}
						>
							{(m) => (
								<>
									<span class={styles['tool-icon']}>
										<McpIcon />
									</span>
									<span class={styles['tool-name']}>mcp:{m().server}</span>
									<span class={styles['tool-name-sub']}>tools/call · {m().method}</span>
								</>
							)}
						</Show>
						<Show when={(tool().children?.length ?? 0) > 0}>
							{/* 子 Agent 渲染在这个块**下面**（同级），这里只提示它委托出去了几个 */}
							<span class={styles['tool-owner']}>↳ {tool().children!.length} 个子 Agent</span>
						</Show>
						<Show when={tool().reason}>
							<span class={styles['tool-reason']}>{tool().reason}</span>
						</Show>
						<Show when={mcpName()}>
							<span class={styles['tool-chip']}>JSON-RPC</span>
						</Show>
						{/* <Show
							when={tool().output}
							fallback={
								<Show when={tool().status === 'running'}>
									<span class={styles['tool-preview']}>执行中…</span>
								</Show>
							}
						>
							<span class={styles['tool-preview']}>
								{tool().output.replace(/\s+/g, ' ').trim().slice(0, 120)}
							</span>
						</Show> */}
					</>
				}
			>
				{/* MCP 卡用设计稿的「→ request / ← response」行；普通工具用「入参 / 输出」小标 */}
				<Show
					when={mcpName()}
					fallback={
						<>
							<Show when={tool().args}>
								<div class={styles['tool-section']}>入参</div>
								<pre class={styles['tool-pre']}>{truncateWithNote(tool().args, TOOL_ARGS_LIMIT)}</pre>
							</Show>
							<Show when={tool().output}>
								<div class={styles['tool-section']}>输出</div>
								<pre class={styles['tool-pre']}>{truncateWithNote(tool().output, TOOL_OUTPUT_LIMIT)}</pre>
							</Show>
						</>
					}
				>
					<>
						<Show when={tool().args}>
							<div class={styles['tool-line']}>→ request</div>
							<pre class={styles['tool-pre']}>{truncateWithNote(tool().args, TOOL_ARGS_LIMIT)}</pre>
						</Show>
						<Show when={tool().output}>
							<div class={`${styles['tool-line']} ${styles['is-response']}`}>
								← response · {tool().status === 'success' ? '200 OK' : tool().status} · {fmtSize(tool().output.length)}
							</div>
							<pre class={styles['tool-pre']}>{truncateWithNote(tool().output, TOOL_OUTPUT_LIMIT)}</pre>
						</Show>
					</>
				</Show>
				{/* 工具直接产出的媒体（read_media 等），随工具卡片渲染，与用户气泡同形；MCP/普通工具都显示 */}
				<Show when={tool().attachments?.length}>
					<div class={styles['tool-section']}>媒体</div>
					<div class={styles['tool-media']}>
						<For each={tool().attachments}>{(attachment) => (
							<Switch>
								<Match when={attachment.kind === 'image' ? attachment : null}>
									{(img) => (
										<a
											class={styles['tool-image']}
											href={getAttachmentUrl(convId(), img().file)}
											target="_blank"
											rel="noreferrer"
											title={`${img().name} · ${img().mime}`}
										>
											<img src={getAttachmentUrl(convId(), img().file)} alt={img().name} loading="lazy" />
											<span class={styles['tool-image-name']}>{img().name}</span>
										</a>
									)}
								</Match>
								<Match when={attachment.kind === 'video' ? attachment : null}>
									{(video) => (
										<div class={styles['tool-video']} title={`${video().name} · ${video().codec}`}>
											<video src={getAttachmentUrl(convId(), video().file)} controls preload="metadata" />
											<span class={styles['tool-video-name']}>
												{video().name} · {video().quality} · {video().codec}
											</span>
										</div>
									)}
								</Match>
								<Match when={attachment.kind === 'audio' ? attachment : null}>
									{(audio) => (
										<div class={styles['tool-audio']} title={`${audio().name} · ${audio().mime}`}>
											<audio src={getAttachmentUrl(convId(), audio().file)} controls preload="metadata" />
											<span class={styles['tool-audio-name']}>{audioMeta(audio())}</span>
										</div>
									)}
								</Match>
							</Switch>
						)}</For>
					</div>
				</Show>
				<Show when={!tool().args && !tool().output}>
					<div class={styles['tool-hint']}>
						{tool().status === 'running' ? '等待工具返回…' : '（该工具没有输出）'}
					</div>
				</Show>
			</Collapsible>
		);
	};

	/**
	 * 委托 / 唤醒类工具：卡片 + 它下面的子 Agent。
	 *
	 * ⚠️ 子 Agent **不嵌在卡片的内容区里**（`.clip` 里），而是同级渲染在它下面：
	 *    ① 折叠卡片不该把整棵子 Agent 树一起藏起来
	 *    ② 子 Agent 有自己的左边距，使「哪一块是一个完整的子 Agent」从结构上就看得出来
	 * ⚠️ 子节点列表用 `<Index>`：子 Agent 流式时它的节点对象每帧都是新的，`<For>` 会按引用判定成「换了个人」→ 整棵子树重挂（`.block-llm` 是全新 DOM，:hover 的边条过渡会反复重播）。
	 */
	const renderToolGroup = (tool: () => RenderToolSub, tail: () => boolean, convId: () => string) => (
		<div class={styles['agent-tool-group']}>
			{renderToolCard(tool, tail, convId)}
			<Show when={(tool().children?.length ?? 0) > 0}>
				<div class={styles['agent-tool-children']}>
					<Index each={tool().children ?? []}>
						{/* 子节点只有「挂在最后一组的最后一个工具上」才算尾：「最后一组」是整棵树的概念，不是每层各自算 */}
						{(child, ci) => renderNode(child, false, () => tail() && ci === (tool().children?.length ?? 0) - 1)}
					</Index>
				</div>
			</Show>
		</div>
	);

	/**
	 * LLM 调用块里的**一个子块**：思考 / 正文 / 一次工具调用。
	 * 工具调用的结果贴在同一处（`role:'tool'` 的条目由投影合并进来），不单独成块。
	 *
	 * ⚠️ 与顶层块同理：参数是 accessor、分派用 `<Switch>`，让「同一位置上的内容变了」只更新表达式，
	 *    不重建元素。用值 + switch 的话流式时每个 chunk 都会换一个新的子块 DOM。
	 */
	const renderSubBlock = (sub: () => RenderSubBlock, tail: () => boolean, convId: () => string) => (
		<Switch fallback={null}>
			{/* 思考过程默认折叠（除非它是最后一组），头部里实时滚出末尾几个字，这样即使折叠着也能看出「模型还在动」 */}
			<Match when={subTypeEquals(sub, 'reasoning')}>
				{(r) => {
					const openKey = () => `reasoning:${r().key}`;
					const isOpen = () => openState.isOpen(openKey(), tail());
					return (
						/* ⚠️ 展开态必须自己记（与工具卡 / 反思 / 子 Agent 同一套 openState）：
						   这块一旦被重建（换 key / 短暂消失再出现 / 树整体重挂）不该弹回折叠；
						   默认值也不是写死的 false —— 见 openState.ts，只有「最后一组」默认展开。 */
						<Collapsible
							class={styles.reasoning}
							open={isOpen()}
							onToggle={() => openState.toggle(openKey(), !isOpen())}
							headClass={styles['reasoning-head']}
							bodyClass={styles['reasoning-body']}
							followBottom
							head={
								<>
									<span class={styles['reasoning-caret']}>▶</span>
									<span class={styles['reasoning-label']}>思考</span>
									<span class={styles['reasoning-peek']}>{r().content.slice(0, 256)}</span>
								</>
							}
						>
							{/* ⚠️ 必须包一层元素：贴底跟随靠 ResizeObserver，而 RO 观察不了纯文本节点 */}
							<div>{r().content}</div>
						</Collapsible>
					);
				}}
			</Match>

			{/* 正文走 markdown 渲染（marked 词法 + 自绘，见 MarkdownText.tsx）；思考 / 反思仍是纯文本。
			    `data-text-block` 是这一块的 key，右键菜单靠它判断「点在正文里」并定位切换目标 */}
			<Match when={subTypeEquals(sub, 'text')}>
				{(textBlock) => (
					<div data-text-block={textBlock().key}>
						<Show when={preferRawBlocks().has(textBlock().key)} fallback={<MarkdownText text={textBlock().content} />}>
							<div class={styles['raw-text']}>{textBlock().content}</div>
						</Show>
					</div>
				)}
			</Match>

			{/* 反思同样是「一次 LLM 调用」，所以它也走 llm 块 —— 只是内容形态固定。默认与同组其他块一致（只有最后一组展开） */}
			<Match when={subTypeEquals(sub, 'reflection')}>
				{(r) => {
					const openKey = () => `reflection:${r().key}`;
					const isOpen = () => openState.isOpen(openKey(), tail());
					return (
						<Collapsible
							class={styles.reflection}
							open={isOpen()}
							onToggle={() => openState.toggle(openKey(), !isOpen())}
							headClass={styles['reflection-head']}
							bodyClass={styles['reflection-body']}
							head={
								<>
									<span class={styles['reflection-icon']}>
										<ReflectionIcon />
									</span>
									<span class={styles['reflection-title']}>REFLECTION</span>
									<Show when={r().remaining !== undefined}>
										<span class={styles['reflection-chip']}>剩 {r().remaining} 次</span>
									</Show>
									<span class={styles['reflection-caret']}>▶</span>
								</>
							}
						>
							{r().content}
						</Collapsible>
					);
				}}
			</Match>

			<Match when={subTypeEquals(sub, 'tool')}>
				{(tool) => (
					<Show
						when={tool().ask}
						fallback={renderToolGroup(tool, tail, convId)}
					>
						{/* ask_user 的工具调用渲染成提问卡片（它的「结果」是用户回答，不是工具输出） */}
						{(ask) => (
							<AskUserCard
								block={ask()}
								onSubmit={(text) => void answerAskUser(convId(), tool().callId, text)}
							/>
						)}
					</Show>
				)}
			</Match>
		</Switch>
	);

	/**
	 * 「用户 → assistant」回合边界 —— AGENT 头就插在这些块前面。
	 * 消息列表可能是 [user][agent][tool][agent][user][agent]…：agent 自主连续执行的块不重复加头，
	 * 只在每个用户消息**之后的第一个块**加一次。开头没有用户块时也算边界（避免头缺席）。
	 * （头部必须跟在用户消息**下面**，不能跑到整段对话的最上面。）
	 */
	function isTurnStart(node: RenderAgentNode, i: number): boolean {
		const block = node.blocks[i];
		if (!block || block.type === 'user' || block.type === 'system' || block.type === 'compress') return false;
		// 讨论组主会话里成员发言自带发言人头部，别再叠一层 AGENT 头
		if (block.type === 'llm' && block.speaker) return false;
		// 组公告 / 压缩块对回合边界透明：跳过它们往前找，用户消息之后仍是回合起点
		let previous = i - 1;
		while (previous >= 0 && (node.blocks[previous].type === 'system' || node.blocks[previous].type === 'compress')) previous -= 1;
		return previous < 0 || node.blocks[previous].type === 'user';
	}

	/** 消息头 / AGENT：指示灯 + AGENT + Agent 名 + 状态标记 */
	const renderAgentHeaderFor = (node: () => RenderAgentNode) => (
		<div class={styles['message-head']}>
			<span class={styles['message-head-dot']} />
			<span class={`${styles['message-head-label']} ${styles['is-agent']}`}>AGENT</span>
			<span class={styles['message-head-meta']}>{node().agentName || node().agentId}</span>
			<span class={styles['message-head-chip']}>{STATUS_LABEL[node().status] ?? node().status}</span>
			<span class={styles['message-head-spacer']} />
		</div>
	);

	/**
	 * 运行摘要：**某一轮发言**的消耗（该轮用户消息之后、下一轮用户消息之前）。
	 *
	 * ⚠️ 别退回成读 `instance.tokens` / `instance.llmCalls`：那两个是**实例终身累加**，根实例又是永续的（一个会话一个根），显示出来会让人误以为「这一句话就花了这么多」。
	 * 表面是含子 Agent 与反思的合计；悬浮看分项（FFBox-UI 的 tooltip，见 `runSummaryTooltip`）。
	 * 每轮末尾各一个 —— 历史每一轮的成本都留在原地，不只最后一轮。
	 */
	const renderRunSummaryFor = (run: () => RunUsage) => (
		<Show when={run().total.calls > 0}>
			<div class={styles['run-summary']} {...useTooltip(runSummaryTooltip(run()), 'tl')}>
				<span class={styles['summary-chip']}>
					<span class={styles['summary-chip-key']}>LLM 调用</span>
					{run().total.calls}
				</span>
				<span class={styles['summary-chip']}>
					<span class={styles['summary-chip-key']}>tokens</span>
					{fmtUsageTriple(run().total.input, run().total.cached, run().total.output)}
				</span>
				<Show when={run().rounds > 0}>
					<span class={styles['summary-chip']}>
						<span class={styles['summary-chip-key']}>轮次</span>
						{run().rounds}
					</span>
				</Show>
			</div>
		</Show>
	);

	/** 某个位置当前的块（类型不符给 undefined，让 `<Match>` 判假落到下一个分支） */
	function blockTypeEquals<T extends RenderBlock['type']>(block: () => RenderBlock, type: T): Extract<RenderBlock, { type: T }> | undefined {
		const b = block();
		return b.type === type ? (b as Extract<RenderBlock, { type: T }>) : undefined;
	}

	/** 单个顶层块（`isRoot` 决定用户发言是否渲染成气泡：子 Agent 的任务已在头部显示；`isTail` = 它是全树最后一块） */
	const renderBlock = (block: () => RenderBlock, isRoot: boolean, isTail: () => boolean, convId: () => string) => (
		<Switch fallback={null}>
			{/* 用户发言：子 Agent 的那条已经在它自己的节点头部显示，不再重复成气泡 */}
			<Match when={isRoot && blockTypeEquals(block, 'user')}>
				{(user) => (
					<div class={styles['block-userMessage']}>
						<div class={styles['message-head']}>
							{/* 分会话里补写的别人发言：原文带 <role> 标签，界面上还原成发言人头部 */}
							<span class={styles['message-head-label']}>
								{user().speaker && user().speaker !== 'user' ? user().speaker : '用户'}
							</span>
							<Show when={user().speaker && user().speaker !== 'user'}>
								<span class={styles.speakerChip}>成员发言</span>
							</Show>
							<Show when={user().interjection}>
								<span class={styles.interjectionChip}>插话</span>
							</Show>
							<span class={styles['message-head-spacer']} />
							<span class={styles['message-head-time']}>{fmtClock(user().updatedAt)}</span>
						</div>
						<div class={styles['user-bubble']}>
							<Show when={user().content?.trim()}>
								<div>{user().content}</div>
							</Show>
							{/* 附件按添加顺序渲染（图片 / 视频 / 音频可交错），与发给模型、清单编号完全一致 */}
							<Show when={user().attachments?.length}>
								<div class={styles['user-media']}>
									<For each={user().attachments}>{(attachment) => (
										<Switch>
											<Match when={attachment.kind === 'image' ? attachment : null}>
												{(img) => (
													<a
														class={styles['user-image']}
														href={getAttachmentUrl(convId(), img().file)}
														target="_blank"
														rel="noreferrer"
														title={`${img().name} · ${img().mime}`}
													>
														<img src={getAttachmentUrl(convId(), img().file)} alt={img().name} loading="lazy" />
														<span class={styles['user-image-name']}>{img().name}</span>
													</a>
												)}
											</Match>
											{/* 视频按所选编码转好后存在会话附件目录里；<video> 直接读这份 mp4，不设 poster */}
											<Match when={attachment.kind === 'video' ? attachment : null}>
												{(video) => (
													<div class={styles['user-video']} title={`${video().name} · ${video().codec}`}>
														<video
															src={getAttachmentUrl(convId(), video().file)}
															controls
															preload="metadata"
														/>
														<span class={styles['user-video-name']}>
															{video().name} · {video().quality} · {video().codec}
														</span>
													</div>
												)}
											</Match>
											{/* 音频不压缩，<audio> 直接读原始字节那份产物 */}
											<Match when={attachment.kind === 'audio' ? attachment : null}>
												{(audio) => (
													<div class={styles['user-audio']} title={`${audio().name} · ${audio().mime}`}>
														<audio src={getAttachmentUrl(convId(), audio().file)} controls preload="metadata" />
														<span class={styles['user-audio-name']}>
															{audioMeta(audio())}
														</span>
													</div>
												)}
											</Match>
										</Switch>
									)}</For>
								</div>
							</Show>
						</div>
					</div>
				)}
			</Match>

			{/* ⭐ 一次 LLM 调用 = 一个块：思考 / 正文 / 工具调用 / 反思都缩在它里面，账本贴在它下方。
			    「最后一组」= 这块是全树最后一块，它里面的子块因此默认全展开（见 openState.ts） */}
			<Match when={blockTypeEquals(block, 'llm')}>
				{(llm) => (
					<div class={styles['block-llm']} oncontextmenu={(e) => openLlmBlockMenu(e, llm(), convId())}>
						{/* 主会话里补写的成员发言：把 §0.3 的「assistant A:」发言人标记还原成块头部 */}
						<Show when={llm().speaker}>
							{(speaker) => (
								<div class={styles['message-head']}>
									<span class={styles['message-head-dot']} />
									<span class={`${styles['message-head-label']} ${styles['is-agent']}`}>{speaker()}</span>
									<span class={styles.speakerChip}>讨论组发言</span>
									<span class={styles['message-head-spacer']} />
									<span class={styles['message-head-time']}>{fmtClock(llm().updatedAt)}</span>
								</div>
							)}
						</Show>
						<Index each={llm().subBlocks}>{(sub) => renderSubBlock(sub, isTail, convId)}</Index>
						<Show when={llm().usages}>{(usages) => (
							<>
								<For each={usages()}>{(usage) => renderUsage(usage)}</For>
								<Show when={fmtClock(llm().updatedAt)}>{(time) => (
									<div class={styles['agent-block-time']}>{time()}</div>
								)}</Show>
							</>
						)}</Show>
					</div>
				)}
			</Match>

			{/* 上下文压缩：时间线上只多这一个块，展开看 LLM 写的交接总结与这次调用的花费。
			    前后的消息照旧完整渲染 —— 压缩改的是「发给模型的视图」，不是聊天记录。 */}
			<Match when={blockTypeEquals(block, 'compress')}>
				{(compress) => (
					<div class={styles.compressBlock} classList={{ [styles['is-pending']]: compress().pending }}
						oncontextmenu={(e) => openCompressBlockMenu(e, compress(), convId())}>
						<div class={styles.compressHead}>
							<span class={styles.compressIcon}>⇲</span>
							<span class={styles.compressTitle}>上下文压缩</span>
							<span class={styles.compressTrigger} title={COMPRESS_TRIGGER_HINT[compress().trigger] ?? '触发原因未知'}>
								{COMPRESS_TRIGGER_LABEL[compress().trigger] ?? compress().trigger}
							</span>
							<Show when={compress().pending}>
								<span class={styles.compressPending}>正在生成交接总结…</span>
							</Show>
							<span class={styles['message-head-spacer']} />
							<span class={styles['message-head-time']}>{fmtClock(compress().updatedAt)}</span>
						</div>
						<Show when={compress().content.trim()}>
							<div class={styles.compressBody}><MarkdownText text={compress().content} /></div>
						</Show>
						<For each={compress().usages ?? []}>{(usage) => renderUsage(usage)}</For>
					</div>
				)}
			</Match>

			<Match when={blockTypeEquals(block, 'error')}>
				{(err) => (
					<div class={styles['block-error']}>
						<span>✗</span>
						<span>{err().message}</span>
					</div>
				)}
			</Match>

			{/* 讨论组公告（建组 / 移除）：常驻消息列表里的独立一行，不是尾部固定 state */}
			<Match when={blockTypeEquals(block, 'system')}>
				{(notice) => (
					<div class={styles.groupNotice}>
						<span class={styles.groupNoticeLabel}>讨论组</span>
						<span class={styles.groupNoticeText}>{notice().content}</span>
						<span class={styles['message-head-time']}>{fmtClock(notice().updatedAt)}</span>
					</div>
				)}
			</Match>

			<Match when={blockTypeEquals(block, 'agent')}>
				{(agent) => renderNode(() => agent().node, false, isTail)}
			</Match>
		</Switch>
	);

	/**
	 * 一个 Agent 实例 = 一个块序列（含它的子节点）。
	 * 子 Agent 用 `Collapsible` 整块折叠（名字 + 状态 + 任务在头部，展开才是它自己的产出）。
	 *
	 * ⚠️ `currentNode` 参数是 accessor（访问器），不是值——这是「流式可见」和「逐块复用」能同时成立的前提：
	 * - 传值：`node.blocks` 在组件体（只执行一次）里就被求值，闭包捕获首帧快照 ⇒ 之后的流式增量全看不到。
	 * - 传 accessor：`<Index each={currentNode().blocks}>` 的 `each` 是编译出的 getter，读取落在组件自己的 memo 里，才能实现每次投影重算都会重新取数组、逐个位置更新
	 *   同理，节点自身的字段（status / tokens / …）都在 JSX 表达式里读 `currentNode().x`，天生响应式。
	 */
	/**
	 * 每轮的**最后一块**：摘要胶囊插在它后面。
	 * 下一块是新的 `user`（= 新一轮开始），或者它已经是最后一块（正在进行 / 已结束的一轮）—— 两种都是轮末。
	 */
	function isTurnEnd(node: RenderAgentNode, i: number): boolean {
		// 组公告 / 压缩块是独立的一行，不挂运行摘要
		if (node.blocks[i].type === 'system' || node.blocks[i].type === 'compress') return false;
		const next = node.blocks[i + 1];
		return !next || next.type === 'user' || next.type === 'system' || next.type === 'compress';
	}

	/**
	 * 块序列（根节点与子节点共用）：AGENT 头（仅根）→ 块 → **本轮末尾的摘要胶囊**。
	 * 胶囊按 `block.turn` 取账，所以历史每一轮都有自己的胶囊，不是只在最后出现一个。
	 *
	 * ⭐ 用 `<Index>` 而不是 `<For>`：
	 *    `<For>` 按**引用**比对项，流式时「当前这个 llm 块的正文长了两个字」就会产生一个新对象 ⇒ 整块（连同它里面的所有工具卡）被拆掉重建；
	 *    `<Index>` 按**位置**给该项一个 signal，值变了只更新读到它的那些表达式 —— 只剩那一段正文节点在动。
	 *    （代价是「位置」变了 DOM 会被复用：所以分支选择也必须是响应式的，用 `<Switch>` 而不是 switch，否则某个位置上的块换了类型，旧的 DOM 会留在原位。块类型本身通过 messageId 派生的 key 保持稳定。）
	 */
	const renderBlocks = (node: () => RenderAgentNode, isRoot: boolean, isTail: () => boolean, convId: () => string) => (
		<Index each={node().blocks}>
			{(block, index) => {
				/**
				 * 「最后一块」按**位置**现算，不缓存快照：
				 * 新块一来 `node().blocks.length` 就变了，读它的表达式（折叠块的 open）跟着重判 ⇒ 上一组自动收起来。
				 * `isTail` 是父层传下来的「到这一层还是不是全树的末尾」，所以嵌套子 Agent 里也只有真正最末尾的那条算尾。
				 */
				const atTail = () => isTail() && index === node().blocks.length - 1;
				return (
					<>
						<Show when={isRoot && isTurnStart(node(), index)}>{renderAgentHeaderFor(node)}</Show>
						{renderBlock(block, isRoot, atTail, convId)}
						<Show when={isTurnEnd(node(), index)}>
							{renderRunSummaryFor(() => runOfTurn(node(), block().turn))}
						</Show>
					</>
				);
			}}
		</Index>
	);

	/**
	 * 工作段（WorkSegment）：一段「沉默工作」的概览，展开后是它包含的原始 LLM 块。
	 *
	 * 折叠态 = 左侧按钮 + 一行统计 + 一行正文；展开态那两行一起藏起来，头部只剩一个收起按钮。
	 * ⚠️ 这不是 Collapsible 的变形：Collapsible 的头部常驻，而这里展开后只留按钮，所以自己画 DOM，
	 *    只复用 `.collapsible` / `.clip` 那套 0fr↔1fr 高度动画。
	 */
	const renderWorkSegment = (segment: () => WorkSegment, convId: () => string) => {
		const openKey = () => `segment:${segment().key}`;
		// 默认只有全树最后一段自动展开；isLast 由 groupTurns 标记，常量开关可以改成所有段一律折叠
		const autoOpen = () => !AUTO_COLLAPSE_ALL_WORK_SEGMENTS && segment().isLast;
		const isOpen = () => openState.isOpen(openKey(), autoOpen());
		const showStat = () => segment().toolCalls > 0 || segment().llmCalls > 1;	// 有后续工作才显示 stat。否则「0 次工具调用，1 次 LLM 调用」没有意义
		return (
			<div class={styles.workSegment}>
				<button
					class={styles.workToggle}
					type="button"
					title={isOpen() ? '收起这段工作' : '展开这段工作'}
					aria-expanded={isOpen()}
					onclick={() => openState.toggle(openKey(), !isOpen())}
				>
					{isOpen() ? '▼' : '▶'}
				</button>
				<div>
					<div class={styles.collapsible} data-open={isOpen() ? '' : undefined}>
						<div class={styles.clip}>
							<div class={styles.workBody}>
								<Index each={segment().blocks}>
									{(block, bi) => renderBlock(
										block,
										true,
										() => segment().isLast && bi === segment().blocks.length - 1,
										convId,
									)}
								</Index>
							</div>
						</div>
					</div>
					<Show when={!isOpen()}>
						{/* 当这个会话是讨论组主会话时，segment().speaker 会挂上值（在概览处挂值，而不是在工作段外面挂值，因为工作段内可以有多个 LLM 发言） */}
						<Show when={segment().speaker}>
							{(speaker) => (
								<div class={styles['message-head']}>
									<span class={styles['message-head-dot']} />
									<span class={`${styles['message-head-label']} ${styles['is-agent']}`}>{speaker()}</span>
									<span class={styles.speakerChip}>讨论组发言</span>
								</div>
							)}
						</Show>
						{/* 正文出现在最早、工具调用都是它之后的事，所以正文在上、概览在下且裸露渲染 */}
						<Show when={segment().text}>
							{(text) => <div class={styles.workText}><MarkdownText text={text()} /></div>}
						</Show>
						<Show when={showStat()}>
							<div class={styles.workStat}>{segmentStatText(segment())}</div>
						</Show>
					</Show>
				</div>
			</div>
		);
	};

	/**
	 * 大回合（Turn）：一条用户发言及其引发的全部工作。
	 *
	 * 折叠态只留最终正文 + 常驻开销；展开态把正文藏起来（完整内容里本来就有它），露出工作段列表。
	 * ⚠️ 默认策略与工作段不同：历史大回合一律折叠；最后一个在 agentLoop 还在跑时展开、跑完自动收起。
	 */
	const renderTurnSection = (
		group: () => TurnGroup,
		renderAgentNode: () => RenderAgentNode,
		isLastTurn: () => boolean,
		loopRunning: () => boolean,
		convId: () => string,
	) => {
		const openKey = () => `turn:${group().key}`;
		const autoOpen = () => isLastTurn() && loopRunning();
		const isOpen = () => openState.isOpen(openKey(), autoOpen());
		const flag = () => (isOpen() ? '' : undefined);
		/** 耗时只认后端时间戳；还在跑的最后一个回合用 clockNow() 往前走 */
		const elapsedMs = () => Math.max(0, (isLastTurn() && loopRunning() ? clockNow() : group().lastUpdatedAt) - group().startedAt);
		return (
			<div class={styles.turnSection} data-open={flag()}>
				<Show when={group().user}>
					{(user) => renderBlock(() => user(), true, () => false, convId)}
				</Show>
				<div class={styles.turnHeader}>
					<button
						class={styles.turnToggle}
						type="button"
						title={isOpen() ? '收起这次发言的过程' : '展开这次发言的过程'}
						aria-expanded={isOpen()}
						onclick={() => openState.toggle(openKey(), !isOpen())}
					>
						{isOpen() ? '▼' : '▶'}
					</button>
					<Show when={group().showAgentHeader}>{renderAgentHeaderFor(renderAgentNode)}</Show>
					<div class={styles['run-summary']} style={{ 'margin-left': 'auto' }} {...useTooltip(runSummaryTooltip(group().run), 'tl')}>
						<span class={styles['summary-chip']}>
							<span class={styles['summary-chip-key']}>耗时</span>
							{fmtTaskDuration(elapsedMs())}
						</span>
						<Show when={group().run.total.calls > 0}>
							<span class={styles['summary-chip']}>
								<span class={styles['summary-chip-key']}>LLM 调用</span>
								{group().run.total.calls}
							</span>
							<span class={styles['summary-chip']}>
								<span class={styles['summary-chip-key']}>tokens</span>
								{fmtUsageTriple(group().run.total.input, group().run.total.cached, group().run.total.output)}
							</span>
						</Show>
					</div>
				</div>
				<Show when={!isOpen() ? group().finalText : undefined}>
					{(text) => <div class={styles.turnAnswer}><MarkdownText text={text()} /></div>}
				</Show>
				<div class={styles.collapsible} data-open={flag()}>
					<div class={styles.clip}>
						<div class={styles.turnBody}>
							<Index each={group().items}>
								{(item) => (
									<Switch>
										<Match when={segmentItemOf(item())}>
											{/* 一组被合并起来的 LLM 块（一段「沉默工作」） */}
											{(segment) => renderWorkSegment(() => segment(), convId)}
										</Match>
										<Match when={standaloneBlockOf(item())}>
											{/* 不参与合并的单个块（错误块、组公告、孤儿子 Agent 等） */}
											{(block) => renderBlock(() => block(), true, () => false, convId)}
										</Match>
									</Switch>
								)}
							</Index>
						</div>
					</div>
				</div>
			</div>
		);
	};

	/**
	 * 根实例的块序列 → 大回合列表。
	 * 大回合：一条用户发言 + 它引发的全部 assistant 工作
	 */
	const renderTurns = (node: () => RenderAgentNode, convId: () => string) => {
		// ⚠️ 分组结果每次投影都是新对象，所以三层都用 `<Index>` 按位置复用 DOM（与 renderBlocks 同理）；
		// `createMemo` 只算一次分组，避免每个表达式各算一遍。
		const groups = createMemo(() => groupTurns(node()));
		const loopRunning = () => node().status === 'running' || node().status === 'pending';	// agentLoop 还在跑，最后一个大回合默认展开
		return (
			<Index each={groups()}>
				{(group, gi) => renderTurnSection(group, node, () => gi === groups().length - 1, loopRunning, convId)}
			</Index>
		);
	};

	const renderNode = (currentNode: () => RenderAgentNode, isRoot: boolean, isTail: () => boolean) => {
		// 附件 URL / 请求详情 / 回答提问都按**节点自己的会话**寻址（子 Agent = 独立会话）。
		// ⚠️ 必须是 accessor：根节点跨会话常驻，捕获字符串会把首次挂载时的会话 id 钉死（同 props.convId 的教训）
		const convId = () => currentNode().conversationId || props.convId;
		if (isRoot) {
			// 根实例走「大回合 → 工作段」两层折叠；子 Agent 没有用户发言，仍走原来的逐块渲染
			return <div class={styles['agent-reply']}>{renderTurns(currentNode, convId)}</div>;
		}
		const openKey = () => `node:${currentNode().agentInstanceId}`;
		const isOpen = () => openState.isOpen(openKey(), isTail());
		return (
			/* 默认展开与否同样只看「它是不是最后一条」：跑到一半的子 Agent 一定在尾部，所以看得见；
			   历史轮次里的子 Agent 自动收起（头部仍显示名字 / 状态 / 任务，点一下就能看）。 */
			<Collapsible
				class={styles['agent-node']}
				open={isOpen()}
				onToggle={() => openState.toggle(openKey(), !isOpen())}
				headClass={styles['agent-node-header']}
				bodyClass={styles['agent-node-body']}
				head={
					<>
						<span class={styles['agent-node-caret']}>▶</span>
						<span class={styles['agent-node-name']}>{currentNode().agentName || currentNode().agentId}</span>
						<span class={styles['agent-node-status']}>{STATUS_LABEL[currentNode().status] ?? currentNode().status}</span>
						<Show when={currentNode().task}>
							<span class={styles['agent-node-task']}>{currentNode().task}</span>
						</Show>
					</>
				}
			>
				{renderBlocks(currentNode, false, isTail, convId)}
			</Collapsible>
		);
	};

	/**
	 * 渲染入口。
	 * 
	 * 注意：`props.tree` 必须在**会被重新执行的跟踪作用域里**读——
	 *    组件体顶层不是跟踪作用域，`return renderNode(props.tree, true)` 会把第一帧的树捕获进闭包，会导致后续更新没有被追踪，导致「流式输出要等整块跑完才出现」。
	 */
	return renderNode(() => props.tree!, true, () => true);
}