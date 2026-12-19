/* ==========================================================================
   用量 Tab — 数据全由 Agent Service 的 usage.jsonl 账本提供（服务组 Tab）。

   前端只做两件事：把筛选条件发给 GET /api/usage，再把返回的明细 / 汇总 / 趋势画出来。
   ⚠️ 这里不存任何用量真相：时间范围、排序、维度只是本机交互状态（组件内 signal），
      刷新页面会回到默认档；账本真相在后端，删会话 / 清请求日志都不影响它。
   每条明细带 conversationId + logId，点「回放」直接复用 RenderTree 的 showRequestDetailMsgbox
   （按 id 取回 messages 全文、给用户复制）；日志被删掉时如实提示 —— 用量记录本身仍然保留。
   ========================================================================== */

import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type { UsageData, UsageRecord, UsageTimeRange, UsageTrendPoint } from '@shared/agent';
import { getUsage, rebuildUsage } from '@mainview/bridges/agentBridge';
import { alertMsgbox } from '@mainview/bridges/ffboxBridge';
import { showRequestDetailMsgbox } from '@mainview/App/ChatView/RenderTree/requestDetail';
import { PageHeader, Section, RadioSwitch, toMenuItems } from './SettingsCommon';
import common from './SettingsCommon.module.css';
import styles from './UsageTab.module.css';

// #region 常量

const RANGE_OPTIONS: { value: UsageTimeRange; label: string }[] = [
	{ value: '4h', label: '4 小时' },
	{ value: '1d', label: '24 小时' },
	{ value: 'today', label: '今天' },
	{ value: '7d', label: '7 天' },
	{ value: '30d', label: '30 天' },
	{ value: 'all', label: '全部' },
];

const ORDER_OPTIONS = [
	{ value: 'desc', label: '倒序（新→旧）' },
	{ value: 'asc', label: '正序（旧→新）' },
] as const;

/** 趋势图可切换的维度：key 既是图例名也是 UsageTrendPoint 上的数值字段 */
type TrendMetric = 'requests' | 'rounds' | 'toolCalls' | 'input' | 'inputCached' | 'output';
const METRICS: { key: TrendMetric; label: string; color: string }[] = [
	{ key: 'requests', label: 'LLM 请求次数', color: 'var(--accent)' },
	{ key: 'rounds', label: '用户交互轮次', color: 'var(--warning, #e5a50a)' },
	{ key: 'toolCalls', label: '工具调用次数', color: 'var(--success)' },
	{ key: 'input', label: '输入 Token', color: 'var(--info)' },
	{ key: 'inputCached', label: '缓存输入 Token', color: 'var(--purple, #9b7ede)' },
	{ key: 'output', label: '输出 Token', color: 'var(--pink, #e06c9f)' },
];

const fmt = (n: number) => n.toLocaleString();
const timeOf = (ts: number) => new Date(ts).toLocaleString('zh-CN', { hour12: false });

/** 把 facets 字符串数组变成下拉项（首项「全部」用空 value） */
const facetOptions = (values: string[] | undefined): { value: string; label: string }[] => [
	{ value: '', label: '全部' },
	...(values ?? []).map((v) => ({ value: v, label: v })),
];

// #endregion

export function UsageTab() {
	// 筛选条件：纯本机交互状态，不进 store、不落盘
	const [range, setRange] = createSignal<UsageTimeRange>('7d');
	const [order, setOrder] = createSignal<'asc' | 'desc'>('desc');
	const [providerId, setProviderId] = createSignal('');
	const [model, setModel] = createSignal('');
	const [modeId, setModeId] = createSignal('');
	const [metric, setMetric] = createSignal<TrendMetric>('requests');

	const [data, setData] = createSignal<UsageData | null>(null);
	const [loading, setLoading] = createSignal(false);
	const [rebuilding, setRebuilding] = createSignal(false);

	/** 拉一次接口：筛选条件变了就重新拉 */
	const refresh = async () => {
		setLoading(true);
		const result = await getUsage({
			range: range(), order: order(),
			providerId: providerId() || undefined,
			model: model() || undefined,
			modeId: modeId() || undefined,
		});
		if (result) setData(result);
		setLoading(false);
	};

	onMount(() => { void refresh(); });

	const changeRange = (v: UsageTimeRange) => { setRange(v); void refresh(); };
	const changeOrder = (v: 'asc' | 'desc') => { setOrder(v); void refresh(); };

	/** 重建：扫各会话请求日志补历史，幂等。完成后刷新 */
	const rebuild = async () => {
		setRebuilding(true);
		const result = await rebuildUsage();
		setRebuilding(false);
		if (!result.ok) {
			void alertMsgbox('重建失败', result.error ?? '未知错误');
			return;
		}
		void alertMsgbox('重建完成', `扫描 ${result.conversations ?? 0} 个会话，新增 ${result.added ?? 0} 条，现有 ${result.total ?? 0} 条。`);
		await refresh();
	};

	return (
		<div class={styles.usageRoot}>
			<PageHeader
				title="用量"
				badge={data() ? `${fmt(data()!.totalRecords)} 条` : undefined}
				note="数据存储于服务，删除会话或清理请求日志不影响用量"
				noteTip="每次 LLM 请求实时记一条；「重建」可把存量会话的请求日志补进来，重复重建不会重复计入。各维度汇总与趋势由后端计算。"
				actions={
					<div class={styles.toolbar}>
						<ffbox-button size="small" prop:disabled={loading()} onclick={() => void refresh()}>
							刷新
						</ffbox-button>
						<ffbox-button type="primary" size="small" prop:disabled={rebuilding()} onclick={() => void rebuild()}>
							{rebuilding() ? '重建中…' : '重建历史数据'}
						</ffbox-button>
					</div>
				}
			/>

			{/* 筛选条件 */}
			<Section title="筛选" tip="所有筛选都在后端账本上执行；下拉选项来自全库，不随当前筛选变化">
				<div class={styles.filters}>
					<div class={styles.filterItem}>
						<span class={styles.filterLabel}>时间范围</span>
						<RadioSwitch options={RANGE_OPTIONS} value={range()} onChange={changeRange} />
					</div>
					<div class={styles.filterItem}>
						<span class={styles.filterLabel}>排序</span>
						<RadioSwitch options={ORDER_OPTIONS} value={order()} onChange={changeOrder} />
					</div>
					<FacetDropdown
						label="模型供应商"
						options={facetOptions(data()?.facets.providers)}
						value={providerId()}
						onPick={(v) => { setProviderId(v); void refresh(); }}
					/>
					<FacetDropdown
						label="模型名称"
						options={facetOptions(data()?.facets.models)}
						value={model()}
						onPick={(v) => { setModel(v); void refresh(); }}
					/>
					<FacetDropdown
						label="工作模式"
						options={facetOptions(data()?.facets.modes)}
						value={modeId()}
						onPick={(v) => { setModeId(v); void refresh(); }}
					/>
				</div>
			</Section>

			{/* 汇总 */}
			<Section title="汇总" tip="轮次 = 用户发言引发的请求的起点数（trigger=user_message）；请求次数 = 发往 LLM 的请求条数">
				<div class={styles.cards}>
					<Card label="LLM 请求次数" value={fmt(data()?.summary.requests ?? 0)} accent="accent" />
					<Card label="用户交互轮次" value={fmt(data()?.summary.rounds ?? 0)} accent="warning" />
					<Card label="工具调用次数" value={fmt(data()?.summary.toolCalls ?? 0)} accent="success" />
					<Card label="Token · 输入（无缓存）" value={fmt(data()?.summary.input ?? 0)} accent="info" />
					<Card label="Token · 输入（缓存）" value={fmt(data()?.summary.inputCached ?? 0)} accent="purple" />
					<Card label="Token · 输出" value={fmt(data()?.summary.output ?? 0)} accent="pink" />
				</div>
			</Section>

			{/* 趋势 */}
			<Section
				title="趋势"
				tip="按时间分桶统计。鼠标悬浮某一列可查看该时段的全部指标；切换维度看不同曲线的变化"
				action={
					<ffbox-dropdown-input
						class={common.ffboxDropdown}
						prop:list={toMenuItems(METRICS.map((m) => ({ value: m.key, label: m.label })))}
						prop:text={METRICS.find((m) => m.key === metric())?.label ?? ''}
						prop:readonly={true}
						onchange={(e) => setMetric((e.detail as string) as TrendMetric)}
					/>
				}
			>
				<TrendChart points={data()?.trend ?? []} metric={metric()} />
			</Section>

			{/* 明细 */}
			<Section title="请求明细" tip="每条对应一次 LLM 请求，带当时各种 id；点「回放」按 id 取原请求日志与 messages 全文">
				<Show when={(data()?.records.length ?? 0) > 0} fallback={
					<div class={styles.emptyState}>
						<div class={styles.emptyIcon}>∅</div>
						<div>当前筛选条件下没有用量记录</div>
						<div class={styles.emptyHint}>试试放宽时间范围，或点「重建历史数据」把存量会话补进来</div>
					</div>
				}>
					<div class={styles.tableWrap}>
						<table class={styles.table}>
							<thead>
								<tr>
									<th>时间</th>
									<th>供应商 / 模型</th>
									<th>模式</th>
									<th>用途</th>
									<th class={styles.numCell}>轮</th>
									<th class={styles.numCell}>输入</th>
									<th class={styles.numCell}>缓存</th>
									<th class={styles.numCell}>输出</th>
									<th class={styles.numCell}>工具</th>
									<th>状态</th>
									<th>操作</th>
								</tr>
							</thead>
							<tbody>
								<For each={data()!.records}>{(rec) => (
									<tr>
										<td class={styles.timeCell}>{timeOf(rec.startedAt)}</td>
										<td><span class={styles.modelCell}>{rec.model}</span><span class={styles.providerCell}>{rec.providerId}</span></td>
										<td><span class={styles.modeChip}>{rec.modeId ?? '—'}</span></td>
										<td class={styles.purposeCell}>{rec.purpose}</td>
										<td class={styles.numCell}>{rec.isUserRound ? <span class={styles.roundYes}>●</span> : <span class={styles.roundNo}>—</span>}</td>
										<td class={styles.numCell}>{fmt(rec.input)}</td>
										<td class={styles.numCell}>{fmt(rec.inputCached)}</td>
										<td class={styles.numCell}>{fmt(rec.output)}</td>
										<td class={styles.numCell}>{rec.toolCalls}</td>
										<td><span class={styles.statusBadge} data-status={rec.status}>{rec.status === 'success' ? '成功' : rec.status === 'error' ? '失败' : '中止'}</span></td>
										<td><button class={common.btnSecondary} onclick={() => showRequestDetailMsgbox(rec.conversationId, rec.logId, rec.seq)}>回放</button></td>
									</tr>
								)}</For>
							</tbody>
						</table>
					</div>
				</Show>
			</Section>
		</div>
	);
}

// #region 子组件

/** 筛选用下拉框（ffbox-dropdown-input + label 显示值，避开受控 text 坑） */
function FacetDropdown(props: {
	label: string;
	options: { value: string; label: string }[];
	value: string;
	onPick: (value: string) => void;
}) {
	return (
		<div class={styles.filterItem}>
			<span class={styles.filterLabel}>{props.label}</span>
			<ffbox-dropdown-input
				class={styles.facetDropdown}
				prop:list={toMenuItems(props.options)}
				prop:text={props.options.find((o) => o.value === props.value)?.label ?? '全部'}
				prop:readonly={true}
				onchange={(e) => props.onPick(e.detail as string)}
			/>
		</div>
	);
}

/** 汇总卡片：顶部彩条 + 大数字 + 小标签 */
function Card(props: { label: string; value: string; accent: string }) {
	return (
		<div class={styles.card} data-accent={props.accent}>
			<span class={styles.cardValue}>{props.value}</span>
			<span class={styles.cardLabel}>{props.label}</span>
		</div>
	);
}

/** 趋势折线图：宽度自适应填满容器，鼠标悬浮列高亮 + 信息卡显示该桶全部指标 */
function TrendChart(props: { points: UsageTrendPoint[]; metric: TrendMetric }) {
	let wrapEl: HTMLDivElement | undefined;
	const [width, setWidth] = createSignal(600);
	const [hover, setHover] = createSignal<number | null>(null);
	const meta = createMemo(() => METRICS.find((m) => m.key === props.metric) ?? METRICS[0]);

	const attach = (el: HTMLDivElement) => {
		wrapEl = el;
		const measure = () => setWidth(Math.max(240, el.clientWidth - 24));
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		onCleanup(() => { observer.disconnect(); if (wrapEl === el) wrapEl = undefined; });
	};

	const HEIGHT = 200;
	const PAD = { l: 48, r: 16, t: 16, b: 30 };
	const geo = createMemo(() => {
		const pts = props.points;
		const w = width();
		const values = pts.map((p) => p[props.metric]);
		const max = Math.max(1, ...values);
		const innerW = w - PAD.l - PAD.r;
		const innerH = HEIGHT - PAD.t - PAD.b;
		const stepX = pts.length > 1 ? innerW / (pts.length - 1) : 0;
		const xOf = (i: number) => PAD.l + (pts.length > 1 ? i * stepX : innerW / 2);
		const yOf = (v: number) => PAD.t + innerH - (v / max) * innerH;
		const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p[props.metric]).toFixed(1)}`).join(' ');
		const area = pts.length > 0
			? `${path} L${xOf(pts.length - 1).toFixed(1)},${(PAD.t + innerH).toFixed(1)} L${xOf(0).toFixed(1)},${(PAD.t + innerH).toFixed(1)} Z`
			: '';
		return { w, max, innerH, xOf, yOf, path, area, stepX };
	});

	/** mousemove → 算最近列的下标 */
	const onMove = (e: MouseEvent) => {
		if (!wrapEl || props.points.length === 0) return;
		const rect = wrapEl.getBoundingClientRect();
		const x = e.clientX - rect.left - 12;
		const g = geo();
		const idx = g.stepX > 0 ? Math.round((x - PAD.l) / g.stepX) : 0;
		setHover(Math.max(0, Math.min(props.points.length - 1, idx)));
	};

	const hoverPoint = createMemo(() => {
		const i = hover();
		return i === null ? null : props.points[i];
	});

	/** 悬浮竖线的 x 坐标（无悬浮时为 null） */
	const hoverX = createMemo(() => {
		const i = hover();
		return i === null ? null : geo().xOf(i);
	});

	return (
		<div class={styles.chartWrap} ref={attach} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
			<Show when={props.points.length > 0} fallback={<div class={styles.emptyChart}>当前筛选条件下没有趋势数据</div>}>
				<div class={styles.chartCanvas} style={{ height: `${HEIGHT}px` }}>
					<svg viewBox={`0 0 ${geo().w} ${HEIGHT}`} width="100%" height={HEIGHT}>
						<defs>
							<linearGradient id="usageAreaFill" x1="0" y1="0" x2="0" y2="1">
								<stop offset="0%" stop-color={meta().color} stop-opacity="0.28" />
								<stop offset="100%" stop-color={meta().color} stop-opacity="0" />
							</linearGradient>
						</defs>
						{/* 网格 + y 轴刻度 */}
						<For each={[0, 0.25, 0.5, 0.75, 1]}>{(ratio) => {
							const g = geo();
							const y = PAD.t + g.innerH - ratio * g.innerH;
							return (
								<>
									<line x1={PAD.l} y1={y} x2={g.w - PAD.r} y2={y} stroke="var(--border)" stroke-width="1" stroke-dasharray={ratio === 0 ? undefined : '3 3'} />
									<text x={PAD.l - 8} y={y + 3} text-anchor="end" fill="var(--text-tertiary)" font-size="10">{fmt(Math.round(g.max * ratio))}</text>
								</>
							);
						}}</For>
						{/* 面积 + 折线 */}
						<path d={geo().area} fill="url(#usageAreaFill)" />
						<path d={geo().path} fill="none" stroke={meta().color} stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
						{/* 数据点 + x 轴标签 */}
						<For each={props.points}>{(p, i) => {
							const g = geo();
							const step = Math.max(1, Math.ceil(props.points.length / 10));
							const active = hover() === i();
							return (
								<>
									<circle cx={g.xOf(i())} cy={g.yOf(p[props.metric])} r={active ? 5 : 2.5} fill={meta().color} stroke="var(--bg-app)" stroke-width={active ? 2 : 0} />
									<Show when={i() % step === 0 || i() === props.points.length - 1}>
										<text x={g.xOf(i())} y={HEIGHT - 8} text-anchor="middle" fill="var(--text-tertiary)" font-size="10">{p.label}</text>
									</Show>
								</>
							);
						}}</For>
						{/* 悬浮竖线 */}
						<Show when={hoverX() !== null}>
							<line x1={hoverX()!} y1={PAD.t} x2={hoverX()!} y2={HEIGHT - PAD.b} stroke={meta().color} stroke-width="1" stroke-dasharray="4 3" opacity="0.6" />
						</Show>
					</svg>
					{/* 悬浮信息卡：定位到悬浮列上方，显示该桶全部指标 */}
					<Show when={hoverPoint()}>
						{(p) => {
							const g = geo();
							const i = hover()!;
							const left = Math.min(Math.max(g.xOf(i), 90), g.w - 90);
							const top = Math.max(0, g.yOf(p()[props.metric]) - 116);
							return (
								<div class={styles.tooltip} style={{ left: `${left}px`, top: `${top}px` }}>
									<div class={styles.tipTitle}>{p().label}</div>
									<div class={styles.tipGrid}>
										<span>请求次数</span><b>{fmt(p().requests)}</b>
										<span>交互轮次</span><b>{fmt(p().rounds)}</b>
										<span>工具调用</span><b>{fmt(p().toolCalls)}</b>
										<span>输入 Token</span><b>{fmt(p().input)}</b>
										<span>缓存输入</span><b>{fmt(p().inputCached)}</b>
										<span>输出 Token</span><b>{fmt(p().output)}</b>
									</div>
								</div>
							);
						}}
					</Show>
				</div>
			</Show>
			<div class={styles.chartLegend}>
				<span class={styles.legendItem}>
					<span class={styles.legendSwatch} style={{ 'background-color': meta().color }} />
					{meta().label}
				</span>
				<span class={styles.legendHint}>悬浮查看每个时段的详细数据</span>
			</div>
		</div>
	);
}

// #endregion
