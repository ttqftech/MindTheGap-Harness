/**
 * 图示模式 — Agent 执行时间轴（轨道式，参照 Chrome 性能火焰图的排布 + 视频编辑器的时间轴）。
 *
 * 做法：数据与坐标全在 `timeline.ts` —— 从渲染树递归产出轨道组，一次算出「现实时间（压缩空白）」和「事件次序（等宽槽位）」两套 x 坐标；
 *       这里只负责切换坐标轴、缩放 / 平移、折叠子 Agent、悬浮详情与右键菜单。
 * 边界：不读 `ctx.events`（它没有耗时、也不含子会话），不写任何会话数据；
 *       在飞内容靠 `mergeOverlayCtx` + `resolveConversationCtx` 与聊天视图共用同一份真相。
 */

import { Index, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';
import { state as appState, getActiveConversation, getOverlay, getStreamTick, resolveConversationCtx } from '@mainview/stores';
import { diffRenderTree, foldCtxToRenderTree, mergeOverlayCtx, type RenderAgentNode } from '@mainview/logic/projection';
import { showMenu, type MenuItem } from '@mainview/bridges/ffboxBridge';
import { copyText, showRequestDetailMsgbox } from '../RenderTree/requestDetail';
import { STATUS_LABEL as AGENT_STATUS_LABEL } from '../RenderTree/shared';
import styles from './DiagramView.module.css';
import { buildTimelineModel, fmtClock, fmtDuration, type AxisMode, type TimelineBlock, type TimelineGroup } from './timeline';

const LABEL_WIDTH = 172;	// 左侧轨道名列固定宽度；所有轨道的块区左边缘都对齐在它之后，坐标系才能全局共用
const MAX_ZOOM = 10;	// 缩略图选区最多能把主视图放大到几倍
const OVERVIEW_HEIGHT = 58;	// 缩略图绘图区高度（CSS 里 .overview-plot 的 height 必须与它一致）
const PX_PER_SLOT = 46;	// 事件次序模式：一个事件槽的基准宽度
const TARGET_AXIS_PX = 900;	// 现实时间模式：活跃轴大致铺到这么宽，再按上下限夹住 px/ms
const MIN_PX_PER_MS = 0.002;	// 2px/s
const MAX_PX_PER_MS = 0.12;	// 120px/s
const EDGE_PX = 24;	// 轴尾留白

const KIND_LABEL: Record<TimelineBlock['kind'], string> = {
	user: '用户发言',
	llm: 'LLM 调用',
	reflection: '反思',
	notice: '系统提醒',
	compress: '上下文压缩',
	tool: '工具调用',
	delegate: '子 Agent',
};

// #region 递归视图的共享上下文

/**
 * 递归组件需要的响应式入口打包成一份常量对象传下去。
 * 里面全是 accessor / 回调，本身不参与 diff —— 折叠态、坐标轴切换都只改 signal。
 * `width` 已经是缩放后的像素宽度；`rect` / `span` 给的是基准 px（1:1），显示时再乘 `zoom`。
 */
interface ViewContext {
	mode: () => AxisMode;
	width: () => number;
	zoom: () => number;
	rect: (block: TimelineBlock) => { left: number; width: number };
	span: (group: TimelineGroup) => { left: number; width: number };
	collapsed: () => Set<string>;
	toggle: (key: string) => void;
	hover: (block: TimelineBlock, event: MouseEvent) => void;
	leave: () => void;
	menu: (block: TimelineBlock, event: MouseEvent) => void;
}

/**
 * 一个 Agent 实例 = 一组轨道 + 它下方若干子 Agent 组；点组标题整组折叠。
 *
 * ⚠️ 这里一律用 `<Index>`，不能用 `<For>`：`buildTimelineModel()` 没有 diff 层，每个 SSE chunk 都会产出一批全新的 TimelineBlock 对象。`<For>` 按引用比对会把整片 DOM 拆掉重建。
 *    `<Index>` 按位置复用 DOM，值通过 accessor 读，只有真正变化的表达式更新。
 */
function GroupSection(props: { group: TimelineGroup; ctx: ViewContext }): JSX.Element {
	// ⚠️ props.group 是响应式的：两个都非空的会话之间切换时 <Show> 不会重建本组件，
	//    把它缓存成普通常量会让轨道数量 / 块永远停在第一次打开视图的那棵树。
	const group = () => props.group;
	const isCollapsed = () => props.ctx.collapsed().has(group().key);
	const span = () => props.ctx.span(group());

	return (
		<div class={styles.group} data-depth={group().depth}>
			<div class={styles.header} onclick={() => props.ctx.toggle(group().key)} title="点击折叠 / 展开">
				<div class={styles.label} style={{ 'padding-left': `${8 + group().depth * 10}px` }}>
					<span class={styles.chevron}>{isCollapsed() ? '▸' : '▾'}</span>
					<span class={styles.name}>{group().label}</span>
					<span class={styles.status} data-status={group().status}>{AGENT_STATUS_LABEL[group().status] ?? group().status}</span>
				</div>
				<div class={styles.span} style={{ width: `${props.ctx.width()}px` }}>
					<div class={styles.bar} style={{ left: `${span().left * props.ctx.zoom()}px`, width: `${span().width * props.ctx.zoom()}px` }} />
				</div>
			</div>

			<Show when={!isCollapsed()}>
				<Index each={group().rows}>
					{(row) => (
						<div class={styles.track}>
							<div class={styles.label} style={{ 'padding-left': `${12 + group().depth * 14}px` }}>
								<span class={styles.swatch} style={{ background: row().color }} />
								<span class={styles.name}>{row().label}</span>
								<span class={styles.count}>{row().blocks.length}</span>
							</div>
							<div class={styles.lane} style={{ width: `${props.ctx.width()}px`, '--lane-color': row().color }}>
								<Index each={row().blocks}>
									{(block) => {
										const rect = () => props.ctx.rect(block());
										// 现实时间下把有耗时的调用块（含反思）按「等待首字节 / 生成输出」拆成两段
										const waitPct = (): number => {
											const b = block();
											if (b.firstChunkAt === undefined || b.endAt <= b.startAt) return 0;
											return Math.min(100, Math.max(0,
												((b.firstChunkAt - b.startAt) / (b.endAt - b.startAt)) * 100));
										};
										return (
											<div
												class={styles.block}
												classList={{ [styles.instant]: !block().timed, [styles.delegate]: block().kind === 'delegate' }}
												data-kind={block().kind}
												data-status={block().status}
												style={{
													left: `${rect().left * props.ctx.zoom()}px`,
													width: block().timed ? `${rect().width * props.ctx.zoom()}px` : ``,
													'--block-color': row().color,
												}}
												onmousemove={(event) => props.ctx.hover(block(), event)}
												onmouseleave={props.ctx.leave}
												oncontextmenu={(event) => props.ctx.menu(block(), event)}
											>
												<Show when={props.ctx.mode() === 'real' && block().timed && waitPct() > 0}>
													<span class={styles.wait} style={{ width: `${waitPct()}%` }} title="斜纹 = 等待首字节" />
												</Show>
												<span class={styles.label}>{block().label}</span>
											</div>
										);
									}}
								</Index>
							</div>
						</div>
					)}
				</Index>

				{/* 每次 delegate / resume 都在下方新起一组；不同子代理自然落在不同行 */}
				<Index each={group().children}>
					{(child) => <GroupSection group={child()} ctx={props.ctx} />}
				</Index>
			</Show>
		</div>
	);
}

// #endregion

// #region 缩放 / 选区

/** 缩略图选中的范围，用「占整条时间轴的比例」表示，切坐标轴时不用换算 */
interface Range {
	start: number;
	end: number;
}

type DragKind = 'left' | 'right' | 'pan';

interface DragState {
	kind: DragKind;
	origin: number;
	start: number;
	end: number;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

// #endregion

// #region 主视图

interface HoverState {
	/** 只存块的 key：模型每次重算都是新对象，存对象会留下一份不再跟着流走的快照 */
	key: string;
	x: number;
	y: number;
}

export default function DiagramView(): JSX.Element {
	const [axisMode, setAxisMode] = createSignal<AxisMode>('real');
	const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
	const [hover, setHover] = createSignal<HoverState | null>(null);
	const [range, setRange] = createSignal<Range>({ start: 0, end: 1 });
	const [viewportWidth, setViewportWidth] = createSignal(0);
	let canvasEl: HTMLDivElement | undefined;

	// 与聊天视图同一份真相：已提交 ctx + 在飞 overlay，子会话按 childConversationId 下钻
	const mergedCtx = createMemo(() => {
		const conversation = getActiveConversation();
		getStreamTick(appState.activeConversationId ?? '');
		return mergeOverlayCtx(conversation?.agentCtx, getOverlay(appState.activeConversationId ?? ''));
	});
	// diff 让内容没变的树保持旧引用，下面的时间轴模型就不会在流式期间无谓重算
	let prevTree: RenderAgentNode | null = null;
	const renderTree = createMemo(() => {
		const stable = diffRenderTree(prevTree, foldCtxToRenderTree(mergedCtx(), resolveConversationCtx));
		prevTree = stable;
		return stable;
	});
	const model = createMemo(() => buildTimelineModel(renderTree()));
	/**
	 * 悬浮卡片按 key 回查当前模型。`overviewRows` 汇总了所有组的所有块，正好当索引；
	 * 这样流式期间即使鼠标一动不动，卡片里的正文 / 耗时拆分也跟着最新模型更新。
	 */
	const blockByKey = createMemo(() => {
		const map = new Map<string, TimelineBlock>();
		for (const row of model().overviewRows) {
			for (const block of row.blocks) map.set(block.key, block);
		}
		return map;
	});
	const hoverBlock = createMemo(() => {
		const state = hover();
		return state ? blockByKey().get(state.key) ?? null : null;
	});
	/**
	 * 现实时间轴的基准像素比例：活跃轴大致铺到 TARGET_AXIS_PX 附近，再夹住可读的上下限。
	 * 模型只给 ms，这里是唯一把 ms 变成 px 的地方；事件次序模式则按「槽」换算。
	 */
	const pxPerMs = createMemo(() => {
		const axisMs = model().axisMs;
		if (axisMs <= 0) return MAX_PX_PER_MS;
		return clamp(TARGET_AXIS_PX / axisMs, MIN_PX_PER_MS, MAX_PX_PER_MS);
	});
	/** 基准宽度（px，1:1）；所有显示坐标 = 基准坐标 × zoom */
	const totalWidth = createMemo(() =>
		(axisMode() === 'real' ? model().axisMs * pxPerMs() : model().totalSlots * PX_PER_SLOT) + EDGE_PX);

	/**
	 * 块 / 组的基准 px 矩形：现实时间轴按 ms 换算，事件次序轴按槽换算。
	 * 瞬时块（!timed）返回的是「中心点」——宽度为 0，真正的可见尺寸由 CSS 的圆点样式给定，
	 * 这样轴上的位置永远精确，不会因为最小宽度被挤偏。
	 */
	const rectOf = (block: TimelineBlock): { left: number; width: number } => {
		if (axisMode() === 'real') {
			return { left: block.axisX * pxPerMs(), width: block.axisWidth * pxPerMs() };
		}
		const slotLeft = block.seqStart * PX_PER_SLOT;
		if (!block.timed) return { left: slotLeft + (block.seqSlots * PX_PER_SLOT) / 2, width: 0 };
		return { left: slotLeft, width: block.seqSlots * PX_PER_SLOT - 6 };
	};
	const spanOf = (group: TimelineGroup): { left: number; width: number } => {
		if (axisMode() === 'real') return { left: group.axisX * pxPerMs(), width: group.axisWidth * pxPerMs() };
		return { left: group.seqStart * PX_PER_SLOT, width: group.seqSlots * PX_PER_SLOT };
	};

	/** canvas 可视的块区宽度靠 ResizeObserver 量，面板宽度变化也能跟上 */
	const attachCanvas = (el: HTMLDivElement): void => {
		canvasEl = el;
		const measure = (): void => {
			const width = el.clientWidth - LABEL_WIDTH;
			setViewportWidth(width > 0 ? width : 0);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		onCleanup(() => {
			observer.disconnect();
			if (canvasEl === el) canvasEl = undefined;
		});
	};

	/** 当前视口在 1:1 下能覆盖全轴的多少比例；缩放上限就是它除以 MAX_ZOOM */
	const viewportRatio = createMemo(() => {
		const vw = viewportWidth();
		const tw = totalWidth();
		return vw > 0 && tw > 0 ? Math.min(1, vw / tw) : 1;
	});
	const minSpan = createMemo(() => Math.max(0.004, viewportRatio() / MAX_ZOOM));

	/**
	 * 选区宽度决定缩放：视口要正好装下选区，所以 zoom = 视口宽 / 选区逻辑宽。
	 * 夹住上限后主视图最多放大 MAX_ZOOM 倍；范围再小也不会让文字被拉爆。
	 */
	const zoom = createMemo(() => {
		const vw = viewportWidth();
		const tw = totalWidth();
		if (vw <= 0 || tw <= 0) return 1;
		const span = Math.max((range().end - range().start) * tw, vw / MAX_ZOOM);
		return Math.min(MAX_ZOOM, vw / span);
	});
	const viewWidth = createMemo(() => Math.max(1, totalWidth() * zoom()));
	const resetRange = (): void => {
		// 默认 / 重置都是「全览」：窗口覆盖整条轴、不暗化任何区间；拖手柄收窄窗口才放大
		setRange({ start: 0, end: 1 });
	};

	// 只在「首次量到画布」和「换坐标轴 / 换会话」时归位；流式新增事件不能冲掉用户的缩放
	let measured = false;
	createEffect(() => {
		if (viewportWidth() > 0 && !measured) {
			measured = true;
			resetRange();
		}
	});
	createEffect(on([axisMode, () => appState.activeConversationId], () => resetRange(), { defer: true }));

	/** 选区起点就是滚动位置；反过来主视图手动横滚也要把选区推过去（保持宽度不变） */
	const expectedScroll = createMemo(() => range().start * totalWidth() * zoom());
	createEffect(() => {
		if (viewportWidth() <= 0) return;
		const el = canvasEl;
		if (!el) return;
		const target = expectedScroll();
		if (Math.abs(el.scrollLeft - target) > 1) el.scrollLeft = target;
	});
	const onCanvasScroll = (): void => {
		const el = canvasEl;
		const tw = totalWidth();
		const z = zoom();
		if (!el || tw <= 0 || z <= 0) return;
		// 这次滚动是我们自己按选区同步的，别再回写，否则拖手柄时会互相打架
		if (Math.abs(el.scrollLeft - expectedScroll()) < 1.5) return;
		const span = range().end - range().start;
		const start = clamp(el.scrollLeft / (tw * z), 0, 1 - span);
		if (Math.abs(start - range().start) > 0.0005) setRange({ start, end: start + span });
	};

	/** 缩略图一律画全量轨道：折叠只影响主视图，预览范围不跟着跳 */
	const mini = createMemo(() => {
		const rows = model().overviewRows;
		const rowH = Math.min(6, OVERVIEW_HEIGHT / Math.max(rows.length, 9));
		return { rows, rowH, top: (OVERVIEW_HEIGHT - rows.length * rowH) / 2 };
	});
	const axisTotal = createMemo(() => Math.max(1, totalWidth()));

	let drag: DragState | null = null;
	const ratioAt = (el: HTMLElement, clientX: number): number => {
		const rect = el.getBoundingClientRect();
		return clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
	};
	const onOverviewDown = (event: PointerEvent): void => {
		const plot = event.currentTarget as HTMLDivElement;
		const side = (event.target as HTMLElement).dataset.side as DragKind | undefined;
		const current = range();
		const span = current.end - current.start;
		const at = ratioAt(plot, event.clientX);
		let start = current.start;
		let end = current.end;
		let kind: DragKind;

		if (side === 'left' || side === 'right') kind = side;
		else if (at >= current.start && at <= current.end) kind = 'pan';
		else {
			// 点在窗口之外：把视口中心挪过去，宽度不变（Chrome 火焰图预览的跳转手感）
			kind = 'pan';
			start = clamp(at - span / 2, 0, 1 - span);
			end = start + span;
			setRange({ start, end });
		}
		drag = { kind, origin: at, start, end };
		plot.setPointerCapture(event.pointerId);
	};
	const onOverviewMove = (event: PointerEvent): void => {
		if (!drag) return;
		const at = ratioAt(event.currentTarget as HTMLElement, event.clientX);
		const span = drag.end - drag.start;
		if (drag.kind === 'left') {
			setRange({ start: Math.max(0, Math.min(at, drag.end - minSpan())), end: drag.end });
		} else if (drag.kind === 'right') {
			setRange({ start: drag.start, end: Math.min(1, Math.max(at, drag.start + minSpan())) });
		} else {
			const start = clamp(drag.start + at - drag.origin, 0, 1 - span);
			setRange({ start, end: start + span });
		}
	};
	const onOverviewUp = (event: PointerEvent): void => {
		drag = null;
		const plot = event.currentTarget as HTMLElement;
		if (plot.hasPointerCapture(event.pointerId)) plot.releasePointerCapture(event.pointerId);
	};

	const toggle = (key: string): void => {
		const next = new Set(collapsed());
		if (next.has(key)) next.delete(key);
		else next.add(key);
		setCollapsed(next);
	};
	const toggleMany = (keys: string[]): void => {
		const next = new Set(collapsed());
		const open = keys.some((key) => !next.has(key));
		for (const key of keys) {
			if (open) next.add(key);
			else next.delete(key);
		}
		setCollapsed(next);
	};

	/** 块的右键菜单：LLM 块导出请求日志，工具块看安全审核，delegate 块折叠子 Agent */
	const openBlockMenu = (block: TimelineBlock, event: MouseEvent): void => {
		event.preventDefault();
		event.stopPropagation();
		setHover(null);
		const menu: MenuItem[] = [];
		if (block.copyText) {
			menu.push({ type: 'normal', value: 'copy', label: '复制内容', onClick: () => void copyText(block.copyText!) });
		}
		if (block.logId) {
			menu.push({
				type: 'normal', value: 'export', label: '查看这次 LLM 请求的详细信息…',
				onClick: () => showRequestDetailMsgbox(block.conversationId, block.logId!, block.usageSeq),
			});
		}
		if (block.safetyLogId) {
			menu.push({
				type: 'normal', value: 'safety', label: '查看这次命令的安全审核…',
				onClick: () => showRequestDetailMsgbox(block.conversationId, block.safetyLogId!),
			});
		}
		if (block.childKeys.length) {
			menu.push({ type: 'normal', value: 'toggle', label: '展开 / 折叠子 Agent', onClick: () => toggleMany(block.childKeys) });
		}
		menu.push({
			type: 'normal', value: 'time', label: '复制时间信息',
			onClick: () => void copyText(`${block.label} · ${fmtClock(block.startAt, true)} → ${fmtClock(block.endAt, true)} · ${fmtDuration(block.endAt - block.startAt)}`),
		});
		showMenu({
			type: 'action',
			triggerRect: { xMin: event.clientX, yMin: event.clientY, xMax: event.clientX, yMax: event.clientY },
			menu,
		});
	};

	const ctx: ViewContext = {
		mode: axisMode,
		width: viewWidth,
		zoom,
		rect: rectOf,
		span: spanOf,
		collapsed,
		toggle,
		hover: (block, event) => setHover({ key: block.key, x: event.clientX, y: event.clientY }),
		leave: () => setHover(null),
		menu: openBlockMenu,
	};

	// 刻度文字不随 zoom 缩放，所以阈值得按 zoom 反向放大：全览时少画几个，放大后自动变密
	// 现实时间：每段活跃时间的起点一个刻度；事件次序：默认每 5 格一个刻度
	const tickGap = createMemo(() => 74 / Math.max(0.05, zoom()));
	const realTicks = createMemo(() => {
		const result: { left: number; label: string }[] = [];
		let lastX = -Infinity;
		for (const segment of model().segments) {
			const left = segment.axisStart * pxPerMs();
			if (left - lastX < tickGap()) continue;
			result.push({ left, label: fmtClock(segment.start) });
			lastX = left;
		}
		return result;
	});
	const seqTicks = createMemo(() => {
		const step = Math.max(5, Math.ceil(tickGap() / PX_PER_SLOT));
		return Array.from({ length: Math.ceil(model().totalSlots / step) }, (_, index) => ({
			left: index * step * PX_PER_SLOT,
			label: `#${index * step + 1}`,
		}));
	});
	const hoverPos = () => {
		const state = hover();
		if (!state) return { left: '0px', top: '0px' };
		return {
			left: `${Math.max(8, Math.min(state.x + 18, window.innerWidth - 440))}px`,
			top: `${Math.max(8, Math.min(state.y + 18, window.innerHeight - 340))}px`,
		};
	};

	return (
		<div class={styles.container}>
			<Show when={!model().root}>
				<div class={styles.empty}>
					<div class={styles.icon}>🎬</div>
					<h3>还没有 Agent 执行数据</h3>
					<p>在聊天中发送消息让 Agent 工作后，这里会按轨道展示执行时间轴。</p>
				</div>
			</Show>

			<Show when={model().root}>
				{(root) => (
					<>
						<div class={styles.toolbar}>
							<div class={styles.title}>Agent 执行时间轴</div>
							<div class={styles.axisSwitch}>
								<ffbox-radio-list
									data-direction="row"
									prop:list={[{ value: 'real', caption: '现实时间' }, { value: 'sequence', caption: '事件次序' },]}
									prop:value={axisMode()}
									onchange={(event) => {
										// 组件实际派发的 detail 是 { value, index }（类型声明写的是 string），两种都认
										const detail = event.detail as unknown as { value?: string } | string;
										const value = typeof detail === 'string' ? detail : detail?.value;
										if (value === 'real' || value === 'sequence') setAxisMode(value);
									}}
								/>
							</div>
							<div class={styles.stats}>
								<span>📊 {model().eventCount} 个事件</span>
								<span>🤖 {model().groupCount} 个 Agent</span>
								<span>⏱️ {fmtDuration(model().wallMs)}</span>
								<Show when={axisMode() === 'real'}>
									<span>⋯ 跳过 {model().gaps.length} 段空白（{fmtDuration(Math.max(0, model().wallMs - model().activeMs))}）</span>
								</Show>
							</div>
						</div>

						<div class={styles.canvas} ref={attachCanvas} onscroll={onCanvasScroll}>
							<div class={styles.inner} style={{ width: `${LABEL_WIDTH + viewWidth()}px` }}>
								{/* 空白时间的斜纹贯穿所有轨道，直接盖在内容之下 */}
								<Show when={axisMode() === 'real'}>
									<div class={styles.gapLayer} style={{ left: `${LABEL_WIDTH}px`, width: `${viewWidth()}px` }}>
										<Index each={model().gaps}>
											{(gap) => (
												<div
													class={styles.band}
													style={{ left: `${gap().axisStart * pxPerMs() * zoom()}px`, width: `${(gap().axisEnd - gap().axisStart) * pxPerMs() * zoom()}px` }}
													title="这段会话 ctx 里没有任何事件记录（常见于 LLM 请求失败重试 / 用户离开）"
												/>
											)}
										</Index>
									</div>
								</Show>

								<div class={styles.ruler}>
									<div class={styles.label}>时间轴</div>
									<div class={styles.scale} style={{ width: `${viewWidth()}px` }}>
										<Show when={axisMode() === 'real'}>
											<Index each={realTicks()}>
												{(tick) => <span class={styles.tick} style={{ left: `${tick().left * zoom()}px` }}>{tick().label}</span>}
											</Index>
										</Show>
										<Show when={axisMode() === 'sequence'}>
											<Index each={seqTicks()}>
												{(tick) => <span class={styles.tick} style={{ left: `${tick().left * zoom()}px` }}>{tick().label}</span>}
											</Index>
										</Show>
									</div>
								</div>

								<GroupSection group={root()} ctx={ctx} />
							</div>
						</div>

						{/* 全局缩略图：所有轨道压成细线，窗口两侧手柄决定主视图的缩放与可见范围 */}
						<div class={styles.overview}>
							{/* <div class={styles.head}>
								<span class={styles.title}>全局预览</span>
								<span class={styles.info}>
									缩放 {zoom().toFixed(1)}× · 显示全轴 {Math.round((range().end - range().start) * 100)}% · {mini().rows.length} 条轨道
								</span>
								<button class={styles.reset} onClick={() => resetRange()}>全览</button>
							</div> */}
							<div
								class={styles.plot}
								onpointerdown={onOverviewDown}
								onpointermove={onOverviewMove}
								onpointerup={onOverviewUp}
								onpointercancel={onOverviewUp}
								ondblclick={() => resetRange()}
								title="拖两侧手柄缩放，拖窗口平移，点击窗口外跳转，双击重置"
							>
							<Index each={mini().rows}>
								{(row, index) => (
									<Index each={row().blocks}>
										{(block) => {
											const rect = () => rectOf(block());
											return (
												<i
													class={styles.bar}
													style={{
														left: `${(rect().left / axisTotal()) * 100}%`,
														width: `${Math.max(0.18, (rect().width / axisTotal()) * 100)}%`,
														top: `${mini().top + index * mini().rowH}px`,
														height: `${Math.max(1, mini().rowH - 0.5)}px`,
														background: row().color,
														transform: block().timed ? undefined : 'translateX(-50%)',
													}}
												/>
											);
										}}
									</Index>
								)}
							</Index>
								<div class={styles.shade} style={{ left: '0%', width: `${range().start * 100}%` }} />
								<div class={styles.shade} style={{ left: `${range().end * 100}%`, right: '0%' }} />
								<div
									class={styles.window}
									style={{ left: `${range().start * 100}%`, width: `${(range().end - range().start) * 100}%` }}
								>
									<span class={styles.handle} data-side="left" />
									<span class={styles.handle} data-side="right" />
								</div>
							</div>
						</div>

						{/* <div class={styles.hint}>
							{axisMode() === 'real'
								? '块宽 = 实际耗时（LLM 调用 / 工具调用）；用户发言、系统提醒等瞬时事件画成圆点，圆心就是它发生的时刻；斜纹 = 已跳过的空白时间。点组标题折叠子 Agent，悬浮看详情，右键导出日志。'
								: '每格 = 一个事件，所有事件等宽；瞬时事件在格子中央画成圆点，等待子 Agent 的块会一直延伸到子 Agent 结束。点组标题折叠子 Agent，悬浮看详情，右键导出日志。'}
							{' 下方缩略图可拖两侧手柄缩放、拖窗口平移；主视图横向滚动也会同步选区。LLM 块内斜纹段 = 等待首字节（老会话无此数据）；画布竖斜纹 = ctx 无事件记录的时间，常见于失败重试 / 用户离开。'}
						</div> */}
					</>
				)}
			</Show>

			{/* 悬浮卡片必须 Portal 到 body：.container 的 isolation:isolate 会把 z-index 锁在时间轴内部，跨到输入区就只剩 0 级 */}
			<Show when={hoverBlock()}>
				{(block) => (
					<Portal>
						<div class={styles.hoverCard} style={hoverPos()}>
							<div class={styles.head}>
								<span class={styles.kind}>{KIND_LABEL[block().kind]}</span>
								<span class={styles.title}>{block().label}</span>
							</div>
							<div class={styles.time}>
								{/* 瞬时事件起止相同，只显示一个时刻，别把同一时间写两遍 */}
								<Show
									when={block().endAt > block().startAt}
									fallback={`${fmtClock(block().startAt, true)} · 瞬时事件`}
								>
									{fmtClock(block().startAt, true)} → {fmtClock(block().endAt, true)}
									{' · '}{fmtDuration(block().endAt - block().startAt)}
								</Show>
							</div>
							<Index each={block().detail}>
								{(row) => (
									<div class={styles.row}>
										<div class={styles.label}>{row().label}</div>
										<pre class={styles.value}>{row().value}</pre>
									</div>
								)}
							</Index>
							<div class={styles.foot}>右键查看操作（复制 / 导出日志 / 折叠子 Agent）</div>
						</div>
					</Portal>
				)}
			</Show>
		</div>
	);
}

// #endregion