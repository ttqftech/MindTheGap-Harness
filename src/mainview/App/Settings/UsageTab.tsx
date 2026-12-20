/* ==========================================================================
   用量 Tab — 数据全由 Agent Service 的 usage.jsonl 账本提供（服务组 Tab）。

   前端只做两件事：把筛选条件发给 GET /api/usage，再把返回的明细 / 汇总 / 趋势画出来。
   ⚠️ 这里不存任何用量真相：时间范围、排序、维度只是本机交互状态（组件内 signal），
      刷新页面会回到默认档；账本真相在后端，删会话 / 清请求日志都不影响它。
   每条明细带 conversationId + logId，点「回放」直接复用 RenderTree 的 showRequestDetailMsgbox
   （按 id 取回 messages 全文、给用户复制）；日志被删掉时如实提示 —— 用量记录本身仍然保留。

   布局：页头 + 筛选条固定，下面只剩一个滚动区；滚动区里「汇总 + 趋势」撑满一屏，
   明细表在下一屏（自己再滚），排序只作用于明细列表。
   ========================================================================== */

import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import type { UsageData, UsageRecord, UsageTimeRange, UsageTrendPoint } from '@shared/agent';
import type { MenuItem } from 'ffbox-ui';
import { getUsage, rebuildUsage } from '@mainview/bridges/agentBridge';
import { alertMsgbox, showMenu } from '@mainview/bridges/ffboxBridge';
import { showRequestDetailMsgbox } from '@mainview/App/ChatView/RenderTree/requestDetail';
import { getModeSummary, getProviderById } from '@mainview/stores';
import { InfoIcon, PageHeader, Section, RadioSwitch } from './SettingsCommon';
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

type TrendMetric = 'requests' | 'rounds' | 'toolCalls' | 'input' | 'inputCached' | 'output';

interface MetricMeta {
	key: TrendMetric;
	label: string;
	short: string;
	color: string;
}

/** 趋势曲线分组：三条「次数」/ 三条「Token」分别合并到一张图 */
type TrendGroup = 'counts' | 'tokens';
const GROUP_OPTIONS: { value: TrendGroup; label: string }[] = [
	{ value: 'counts', label: '次数' },
	{ value: 'tokens', label: 'Token' },
];

/** 按模型分色时的颜色盘（不够就循环） */
const MODEL_COLORS = [
	'var(--accent)',
	'oklch(0.7 0.2 120)',
	'oklch(0.7 0.2 180)',
	'oklch(0.7 0.2 330)',
	'oklch(0.7 0.2 240)',
	'oklch(0.7 0.2 270)',
	'oklch(0.7 0.2 0)',
	'oklch(0.7 0.2 150)',
	'oklch(0.7 0.2 30)',
	'oklch(0.7 0.2 210)',
];

/** 同色系下三种指标的线型 / 透明度（按模型分色时用） */
const DASH_STYLES = ['5 3', '2 6', ''];
const METRIC_OPACITY = [1, 0.8, 0.62];

const fmt = (n: number) => n.toLocaleString();
const timeOf = (ts: number) => new Date(ts).toLocaleString('zh-CN', { hour12: false });

/** 坐标轴刻度用紧凑写法，免得 Token 数字把左边距撑爆 */
function axisFmt(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
	if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
	return String(Math.round(n));
}

/**
 * 「输入」的显示口径：true = 总量（含缓存命中），false = 无缓存（本次新增）。
 * 账本里 `input` 始终是总量、`inputCached` 是它的子集（见 shared/agent.ts 的 UsageRecord），
 * 所以「无缓存」= input - inputCached。卡片 / 明细表 / 趋势曲线 / 悬浮框共用这一个开关。
 */
const inputValue = (input: number, cached: number, total: boolean) =>
	total ? input : Math.max(0, input - cached);

/** 缓存命中率 = 缓存命中量 ÷ 总输入；输入为 0 时没有意义，给个占位符 */
function hitRateText(input: number, cached: number): string {
	if (input <= 0) return '—';
	return `${((cached / input) * 100).toFixed(1)}%`;
}

/** 从一条明细上取某个指标的数值（与后端汇总口径一致；输入按当前口径折算） */
function metricValue(rec: UsageRecord, key: TrendMetric, inputTotal: boolean): number {
	switch (key) {
		case 'requests': return 1;
		case 'rounds': return rec.isUserRound ? 1 : 0;
		case 'toolCalls': return rec.toolCalls;
		case 'input': return inputValue(rec.input, rec.inputCached, inputTotal);
		case 'inputCached': return rec.inputCached;
		case 'output': return rec.output;
	}
}

/** 菜单里当前勾选项的 value：FFBox 打开时靠它展开父级子菜单、滚到并聚焦选中项 */
function checkedValueOf(menu: MenuItem[]): unknown {
	for (const item of menu) {
		if (item.type === 'radio' && item.checked) return item.value;
		if (item.type === 'submenu') {
			const found = checkedValueOf(item.subMenu);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

// #endregion

export function UsageTab() {
	// 筛选条件：纯本机交互状态，不进 store、不落盘
	const [range, setRange] = createSignal<UsageTimeRange>('7d');
	const [order, setOrder] = createSignal<'asc' | 'desc'>('desc');
	const [providerId, setProviderId] = createSignal('');
	const [model, setModel] = createSignal('');
	const [modeId, setModeId] = createSignal('');
	const [group, setGroup] = createSignal<TrendGroup>('counts');
	const [splitByModel, setSplitByModel] = createSignal(false);
	/** 「输入」显示总量还是无缓存：卡片 / 明细表 / 趋势 / 悬浮框联动，点任意一处「输入」即可切换 */
	const [inputTotal, setInputTotal] = createSignal(true);
	const toggleInputMode = () => setInputTotal(!inputTotal());
	const inputModeText = () => (inputTotal() ? '总量' : '缓外');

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

	// ---------- 显示名（供应商 / 模型 / 模式一律显示名称，不回退到 id） ----------
	const providerName = (id: string) => getProviderById(id)?.name || id;
	const modelDisplayName = (pid: string, mid: string) =>
		getProviderById(pid)?.models.find((m) => m.id === mid)?.displayName || mid;
	const modeName = (id?: string) => (id ? getModeSummary(id)?.name || id : '—');

	// ---------- 筛选 ----------
	const changeRange = (v: UsageTimeRange) => { setRange(v); void refresh(); };
	/** 排序只影响下方明细列表：本地重排即可，不重新拉接口 */
	const changeOrder = (v: 'asc' | 'desc') => { setOrder(v); };

	/** 合并选择：'' = 全部；`providerId` = 该供应商全部模型；`providerId/modelId` = 指定模型 */
	const applyModelSelection = (value: string) => {
		if (!value) {
			setProviderId('');
			setModel('');
		} else {
			const slash = value.indexOf('/');
			if (slash < 0) {
				setProviderId(value);
				setModel('');
			} else {
				setProviderId(value.slice(0, slash));
				setModel(value.slice(slash + 1));
			}
		}
		if (value) setSplitByModel(false);
		void refresh();
	};

	const modelSelectionText = createMemo(() => {
		const pid = providerId();
		if (!pid) return '全部';
		const pName = providerName(pid);
		const mid = model();
		if (!mid) return `${pName} · 全部模型`;
		return `${pName} / ${modelDisplayName(pid, mid)}`;
	});

	const modelMenu = createMemo<MenuItem[]>(() => {
		const byProvider = data()?.facets.modelsByProvider ?? {};
		const pids = Object.keys(byProvider).sort((a, b) =>
			providerName(a).localeCompare(providerName(b), 'zh-CN'));
		const items: MenuItem[] = [
			{ type: 'radio', value: '', label: '全部', checked: !providerId() },
		];
		for (const pid of pids) {
			const models = byProvider[pid] ?? [];
			items.push({
				type: 'submenu',
				label: providerName(pid),
				subMenu: [
					{
						type: 'radio',
						value: pid,
						label: '全部模型',
						checked: providerId() === pid && !model(),
					},
					...models.map((mid) => ({
						type: 'radio' as const,
						value: `${pid}/${mid}`,
						label: modelDisplayName(pid, mid),
						tooltip: mid,
						checked: providerId() === pid && model() === mid,
					})),
				],
			});
		}
		return items;
	});

	const modeMenu = createMemo<MenuItem[]>(() => {
		const modes = (data()?.facets.modes ?? [])
			.slice()
			.sort((a, b) => modeName(a).localeCompare(modeName(b), 'zh-CN'));
		return [
			{ type: 'radio', value: '', label: '全部', checked: !modeId() },
			...modes.map((id) => ({
				type: 'radio' as const,
				value: id,
				label: modeName(id),
				checked: modeId() === id,
			})),
		];
	});

	const modeSelectionText = createMemo(() => {
		const id = modeId();
		return id ? modeName(id) : '全部';
	});

	const orderMenu = createMemo<MenuItem[]>(() => [
		{ type: 'radio', value: 'desc', label: '倒序（新→旧）', checked: order() === 'desc' },
		{ type: 'radio', value: 'asc', label: '正序（旧→新）', checked: order() === 'asc' },
	]);

	// ---------- 明细列表：本地按时间重排 ----------
	const sortedRecords = createMemo(() => {
		const recs = data()?.records ?? [];
		const dir = order() === 'asc' ? 1 : -1;
		return [...recs].sort((a, b) => (a.startedAt - b.startedAt) * dir);
	});

	// ---------- 趋势：分组 / 分模型 ----------
	/** 当前档位的指标；「输入」的标签跟着口径开关走，图例 / 悬浮框表头读的就是它 */
	const activeMetrics = createMemo<MetricMeta[]>(() => {
		if (group() === 'counts') {
			return [
				{ key: 'requests', label: 'LLM 请求次数', short: '请求', color: 'var(--accent)' },
				{ key: 'rounds', label: '用户交互轮次', short: '轮次', color: 'oklch(0.7 0.2 30)' },
				{ key: 'toolCalls', label: '工具调用次数', short: '工具', color: 'var(--success)' },
			];
		}
		return [
			{ key: 'input', label: `输入 Token（${inputModeText()}）`, short: inputTotal() ? '输入·总量' : '输入·新增', color: 'var(--info)' },
			{ key: 'inputCached', label: '输入 Token（缓存）', short: '缓存', color: 'var(--purple, #9b7ede)' },
			{ key: 'output', label: '输出 Token', short: '输出', color: 'var(--pink, #e06c9f)' },
		];
	});

	/** 只有「供应商 + 模型」都选全部时才允许按模型分色 */
	const canSplit = createMemo(() => !providerId() && !model());

	interface SplitModel {
		providerId: string;
		model: string;
		label: string;
		color: string;
	}

	/** 当前明细里实际出现的模型（按供应商、模型名排序） */
	const splitModels = createMemo<SplitModel[]>(() => {
		const seen = new Map<string, { providerId: string; model: string }>();
		for (const r of data()?.records ?? []) {
			if (!r.providerId || !r.model) continue;
			const key = `${r.providerId}/${r.model}`;
			if (!seen.has(key)) seen.set(key, { providerId: r.providerId, model: r.model });
		}
		return Array.from(seen.values())
			.sort((a, b) =>
				providerName(a.providerId).localeCompare(providerName(b.providerId), 'zh-CN')
				|| modelDisplayName(a.providerId, a.model).localeCompare(modelDisplayName(b.providerId, b.model), 'zh-CN'))
			.map((m, i) => ({
				...m,
				label: `${providerName(m.providerId)} / ${modelDisplayName(m.providerId, m.model)}`,
				color: MODEL_COLORS[i % MODEL_COLORS.length],
			}));
	});

	const splitActive = createMemo(() => splitByModel() && canSplit() && splitModels().length > 1);

	const trendWidth = createMemo(() => {
		const pts = data()?.trend ?? [];
		return pts.length > 1 ? pts[1].bucket - pts[0].bucket : 0;
	});

	const series = createMemo<ChartSeries[]>(() => {
		const d = data();
		if (!d) return [];
		const metrics = activeMetrics();
		if (splitActive()) {
			const models = splitModels();
			const pts = d.trend;
			const width = trendWidth();
			const sums = models.map(() => metrics.map(() => new Array(pts.length).fill(0)));
			for (const rec of d.records) {
				if (pts.length === 0) break;
				const idx = width > 0
					? Math.max(0, Math.min(pts.length - 1, Math.floor((rec.startedAt - pts[0].bucket) / width)))
					: 0;
				const mi = models.findIndex((m) => m.providerId === rec.providerId && m.model === rec.model);
				if (mi < 0) continue;
				metrics.forEach((metric, k) => { sums[mi][k][idx] += metricValue(rec, metric.key, inputTotal()); });
			}
			const out: ChartSeries[] = [];
			models.forEach((m, mi) => {
				metrics.forEach((metric, k) => {
					out.push({
						key: `${mi}:${metric.key}`,
						metricKey: metric.key,
						metricLabel: metric.label,
						color: m.color,
						dash: DASH_STYLES[k % DASH_STYLES.length],
						opacity: METRIC_OPACITY[k % METRIC_OPACITY.length],
						values: sums[mi][k],
						modelIndex: mi,
					});
				});
			});
			return out;
		}
		return metrics.map((metric) => ({
			key: metric.key,
			metricKey: metric.key,
			metricLabel: metric.label,
			color: metric.color,
			values: d.trend.map((p) => (metric.key === 'input'
				? inputValue(p.input, p.inputCached, inputTotal())
				: p[metric.key])),
		}));
	});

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
				noteTip="每次 LLM 请求实时记一条；「重建」可把存量会话的请求日志补进来，重复重建不会重复计入。各维度汇总与趋势由后端计算。"
				actions={
					<div class={styles.toolbar}>
						<ffbox-button prop:disabled={rebuilding()} onclick={() => void rebuild()}>
							{rebuilding() ? '重建中…' : '重建历史数据'}
						</ffbox-button>
						<ffbox-button type="primary" prop:disabled={loading()} onclick={() => void refresh()}>
							刷新
						</ffbox-button>
					</div>
				}
			/>

			{/* 筛选条：固定在上方，去掉外框，只留一行控件 */}
			<div class={styles.filterBar}>
				<div class={styles.filterItem}>
					<span class={styles.filterLabel}>时间范围</span>
					<RadioSwitch options={RANGE_OPTIONS} value={range()} onChange={changeRange} />
				</div>
				<div class={styles.filterItem}>
					<span class={styles.filterLabel}>
						模型
					</span>
					<MenuButton
						text={modelSelectionText()}
						menu={modelMenu()}
						onPick={applyModelSelection}
						wide
					/>
				</div>
				<div class={styles.filterItem}>
					<span class={styles.filterLabel}>工作模式</span>
					<MenuButton
						text={modeSelectionText()}
						menu={modeMenu()}
						onPick={(v) => { setModeId(v); void refresh(); }}
					/>
				</div>
			</div>

			<div class={styles.scrollArea}>
				<div class={styles.heroPanel}>
					{/* 趋势 */}
					<Section
						class={styles.trendSection}
						title="趋势"
						action={
							<div class={styles.trendActions}>
								<Show when={canSplit() && splitModels().length > 1}>
									<div class={styles.splitToggle}>
										<ffbox-checkbox
											prop:checked={splitByModel()}
											onchange={(e) => setSplitByModel(!!e.detail)}
										/>
										<span
											class={styles.splitToggleText}
											onclick={() => setSplitByModel(!splitByModel())}
										>
											按模型分色
										</span>
									</div>
								</Show>
								<RadioSwitch options={GROUP_OPTIONS} value={group()} onChange={(v) => setGroup(v)} />
							</div>
						}
					>
						<TrendChart
							points={data()?.trend ?? []}
							series={series()}
							metrics={activeMetrics()}
							splitModels={splitModels()}
							split={splitActive()}
							inputTotal={inputTotal()}
						/>
					</Section>

					{/* 汇总 */}
						<div class={styles.cards}>
							<Card label="LLM 请求次数" value={fmt(data()?.summary.requests ?? 0)} accent="accent" />
							<Card label="用户交互轮次" value={fmt(data()?.summary.rounds ?? 0)} accent="warning" />
							<Card label="工具调用次数" value={fmt(data()?.summary.toolCalls ?? 0)} accent="success" />
							<Card
								label={`Token · 输入（${inputModeText()}）`}
								value={fmt(inputValue(data()?.summary.input ?? 0, data()?.summary.inputCached ?? 0, inputTotal()))}
								accent="info"
								labelTip="点标签切换「总量 / 无缓存」，与明细表头联动"
								onLabelClick={toggleInputMode}
							/>
							<Card label="Token · 输入（缓存）" value={fmt(data()?.summary.inputCached ?? 0)} accent="purple" />
							<Card label="Token · 输出" value={fmt(data()?.summary.output ?? 0)} accent="pink" />
						</div>
				</div>

				{/* 明细：排序只作用于这张表，控件放在表头 */}
				<Section
					class={styles.detailSection}
					title="请求明细"
					tip="每条对应一次 LLM 请求，带当时各种 id；点「回放」按 id 取原请求日志与 messages 全文"
					action={
						<div class={styles.listActions}>
							<span class={styles.listCount}>{fmt(sortedRecords().length)} 条</span>
							<MenuButton
								mini
								text={order() === 'desc' ? '时间倒序' : '时间正序'}
								menu={orderMenu()}
								onPick={(v) => changeOrder(v as 'asc' | 'desc')}
							/>
						</div>
					}
				>
					<Show when={sortedRecords().length > 0} fallback={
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
										<th class={styles.numCell}>
											轮
											<InfoIcon tip="本次 agentLoop 是否由用户发言触发" />
										</th>
										<th class={`${styles.numCell} ${styles.thToggle}`} onclick={toggleInputMode}>
											<span class={styles.thToggleText}>输入（{inputModeText()}）</span>
										</th>
										<th class={styles.numCell}>缓存</th>
										<th class={styles.numCell}>输出</th>
										<th class={styles.numCell}>工具</th>
										<th>状态</th>
										<th>操作</th>
									</tr>
								</thead>
								<tbody>
									<For each={sortedRecords()}>{(rec) => (
										<tr>
											<td class={styles.timeCell}>{timeOf(rec.startedAt)}</td>
											<td>
												<span class={styles.modelCell}>{modelDisplayName(rec.providerId, rec.model)}</span>
												<span class={styles.providerCell}>{providerName(rec.providerId)}</span>
											</td>
											<td><span class={styles.modeChip}>{modeName(rec.modeId)}</span></td>
											<td class={styles.purposeCell}>{rec.purpose}</td>
											<td class={styles.numCell}>{rec.isUserRound ? <span class={styles.roundYes}>✔</span> : <span class={styles.roundNo}>—</span>}</td>
											<td class={styles.numCell}>{fmt(inputValue(rec.input, rec.inputCached, inputTotal()))}</td>
											<td class={styles.numCell}>{fmt(rec.inputCached)}</td>
											<td class={styles.numCell}>{fmt(rec.output)}</td>
											<td class={styles.numCell}>{rec.toolCalls}</td>
											<td><span class={styles.statusBadge} data-status={rec.status}>{rec.status === 'success' ? '成功' : rec.status === 'error' ? '失败' : '中止'}</span></td>
											<td><ffbox-button type="noBg" size="small" onclick={() => showRequestDetailMsgbox(rec.conversationId, rec.logId, rec.seq)}>回放</ffbox-button></td>
										</tr>
									)}</For>
								</tbody>
							</table>
						</div>
					</Show>
				</Section>
			</div>
		</div>
	);
}

// #region 子组件

/** 菜单按钮：替代体积较大的下拉框 / radio-list，点开走 FFBox 命令式菜单 */
function MenuButton(props: { text: string; menu: MenuItem[]; onPick: (value: string) => void; wide?: boolean; mini?: boolean }) {
	let el: HTMLButtonElement | undefined;
	const open = () => {
		if (!el) return;
		const rect = el.getBoundingClientRect();
		showMenu({
			menu: props.menu,
			type: 'action',
			triggerRect: { xMin: rect.left, yMin: rect.bottom, xMax: rect.right, yMax: rect.bottom },
			selectedValue: checkedValueOf(props.menu),
			onSelect: (_event, value) => props.onPick(String(value)),
		});
	};
	return (
		<button
			ref={el}
			type="button"
			class={styles.menuButton}
			classList={{ [styles.menuButtonWide]: !!props.wide, [styles.menuButtonMini]: !!props.mini }}
			onclick={open}
		>
			<span class={styles.menuButtonText}>{props.text}</span>
			<span class={styles.menuButtonCaret}>▾</span>
		</button>
	);
}

/** 汇总卡片：顶部彩条 + 大数字 + 小标签；label 可点（用于切换「输入」口径） */
function Card(props: { label: string; value: string; accent: string; labelTip?: string; onLabelClick?: () => void }) {
	return (
		<div class={styles.card} data-accent={props.accent}>
			<span class={styles.cardValue}>{props.value}</span>
			<span
				class={styles.cardLabel}
				classList={{ [styles.cardLabelToggle]: !!props.onLabelClick }}
				title={props.labelTip}
				onclick={props.onLabelClick}
			>
				{props.label}
			</span>
		</div>
	);
}

interface ChartSeries {
	key: string;
	metricKey: TrendMetric;
	metricLabel: string;
	color: string;
	dash?: string;
	opacity?: number;
	values: number[];
	modelIndex?: number;
}

interface SplitModelView {
	providerId: string;
	model: string;
	label: string;
	color: string;
}

/**
 * 趋势折线图：宽高都随容器自适应（高度撑满汇总之后的剩余空间）。
 * 普通模式 = 同组三条曲线不同颜色；分模型模式 = 每个模型一种颜色，
 * 组内三条指标用同色不同线型 / 透明度区分。
 */
function TrendChart(props: { points: UsageTrendPoint[]; series: ChartSeries[]; metrics: MetricMeta[]; splitModels: SplitModelView[]; split: boolean; inputTotal: boolean }) {
	let canvasEl: HTMLDivElement | undefined;
	const [width, setWidth] = createSignal(0);
	const [height, setHeight] = createSignal(0);
	const [hover, setHover] = createSignal<number | null>(null);

	const attach = (el: HTMLDivElement) => {
		canvasEl = el;
		const measure = () => {
			setWidth(Math.max(1, Math.round(el.clientWidth)));
			setHeight(Math.max(1, Math.round(el.clientHeight)));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		onCleanup(() => {
			observer.disconnect();
			if (canvasEl === el) canvasEl = undefined;
		});
	};

	const PAD = { l: 48, r: 16, t: 16, b: 26 };

	const geo = createMemo(() => {
		const pts = props.points;
		const w = width();
		const h = height();
		const values = props.series.flatMap((s) => s.values);
		const max = Math.max(1, ...values);
		const innerW = Math.max(1, w - PAD.l - PAD.r);
		const innerH = Math.max(1, h - PAD.t - PAD.b);
		const stepX = pts.length > 1 ? innerW / (pts.length - 1) : 0;
		const xOf = (i: number) => PAD.l + (pts.length > 1 ? i * stepX : innerW / 2);
		const yOf = (v: number) => PAD.t + innerH - (v / max) * innerH;
		return { w, h, max, innerH, xOf, yOf, stepX };
	});

	const labelStep = createMemo(() => Math.max(1, Math.ceil(props.points.length / 10)));

	/** 网格线 / 刻度的 y 坐标：函数形式，调用点写在 JSX 属性里才会跟着尺寸重算 */
	const tickY = (ratio: number) => {
		const g = geo();
		return PAD.t + g.innerH - ratio * g.innerH;
	};

	const pathOf = (values: number[]) => values
		.map((v, i) => `${i === 0 ? 'M' : 'L'}${geo().xOf(i).toFixed(1)},${geo().yOf(v).toFixed(1)}`)
		.join(' ');

	/** mousemove → 算最近列的下标 */
	const onMove = (e: MouseEvent) => {
		if (!canvasEl || props.points.length === 0) return;
		const rect = canvasEl.getBoundingClientRect();
		const x = e.clientX - rect.left;
		const g = geo();
		const idx = g.stepX > 0 ? Math.round((x - PAD.l) / g.stepX) : 0;
		setHover(Math.max(0, Math.min(props.points.length - 1, idx)));
	};

	/** 悬浮竖线位置 */
	const hoverX = createMemo(() => {
		const i = hover();
		return i === null ? null : geo().xOf(i);
	});

	/** 悬浮框里有没有「输入 / 输出」这一组：只有 Token 档位才有，命中率也跟着它出现 */
	const showHitRate = createMemo(() => !props.split || props.metrics.some((m) => m.key === 'input'));

	/** 悬浮信息卡的位置与内容：整体做成 memo，尺寸 / 悬浮列一变就重算 */
	const tip = createMemo(() => {
		const i = hover();
		if (i === null) return null;
		const point = props.points[i];
		if (!point) return null;
		const g = geo();
		const ys = props.series.map((s) => g.yOf(s.values[i] ?? 0));
		const topY = ys.length > 0 ? Math.min(...ys) : PAD.t;
		const half = props.split ? (showHitRate() ? 190 : 170) : 100;
		const left = Math.min(Math.max(g.xOf(i), half), Math.max(half, g.w - half));
		/** 卡片高度随行数变化：多一行「缓存命中率」就多抬一点，避免压住曲线 */
		const height = props.split ? 150 : (showHitRate() ? 176 : 150);
		const top = Math.max(0, Math.min(topY - height, g.h - height - 20));
		return { index: i, point, left, top };
	});

	/** 分模型模式下，取某模型某指标在悬浮列的值 */
	const valueAt = (modelIndex: number, key: TrendMetric, index: number): number => {
		const s = props.series.find((item) => item.modelIndex === modelIndex && item.metricKey === key);
		return s ? s.values[index] ?? 0 : 0;
	};

	/** 某模型某列的「总输入」：输入已按口径折算成无缓存时，要把缓存加回去再算命中率 */
	const totalInputAt = (modelIndex: number, index: number): number => {
		const shown = valueAt(modelIndex, 'input', index);
		const cached = valueAt(modelIndex, 'inputCached', index);
		return props.inputTotal ? shown : shown + cached;
	};

	return (
		<div class={styles.chartWrap}>
			<Show when={props.points.length > 0} fallback={<div class={styles.emptyChart}>当前筛选条件下没有趋势数据</div>}>
				<div class={styles.chartCanvas} ref={attach} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
					<svg viewBox={`0 0 ${geo().w} ${geo().h}`} width="100%" height="100%" preserveAspectRatio="none">
						{/* 网格 + y 轴刻度：坐标一律写在属性表达式里，Solid 才会在尺寸变化时重算 */}
						<For each={[0, 0.25, 0.5, 0.75, 1]}>{(ratio) => (
							<>
								<line x1={PAD.l} y1={tickY(ratio)} x2={geo().w - PAD.r} y2={tickY(ratio)} stroke="var(--border)" stroke-width="1" stroke-dasharray={ratio === 0 ? undefined : '3 3'} />
								<text x={PAD.l - 8} y={tickY(ratio) + 3} text-anchor="end" fill="var(--text-tertiary)" font-size="10">{axisFmt(geo().max * ratio)}</text>
							</>
						)}</For>

						{/* 曲线 */}
						<For each={props.series}>{(s) => (
							<path
								d={pathOf(s.values)}
								fill="none"
								stroke={s.color}
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
								stroke-dasharray={s.dash || undefined}
								opacity={s.opacity ?? 1}
							/>
						)}</For>

						{/* x 轴标签 */}
						<For each={props.points}>{(p, i) => (
							<Show when={i() % labelStep() === 0 || i() === props.points.length - 1}>
								<text x={geo().xOf(i())} y={geo().h - 8} text-anchor="middle" fill="var(--text-tertiary)" font-size="10">{p.label}</text>
							</Show>
						)}</For>

						{/* 悬浮竖线 + 各曲线上的标记点 */}
						<Show when={hoverX() !== null}>
							<line x1={hoverX()!} y1={PAD.t} x2={hoverX()!} y2={geo().h - PAD.b} stroke="var(--text-tertiary)" stroke-width="1" stroke-dasharray="4 3" opacity="0.55" />
							<For each={props.series}>{(s) => (
								<Show when={(s.values[hover() ?? 0] ?? 0) > 0}>
									<circle
										cx={hoverX()!}
										cy={geo().yOf(s.values[hover() ?? 0] ?? 0)}
										r={4}
										fill={s.color}
										stroke="var(--bg-app)"
										stroke-width="1.5"
										opacity={s.opacity ?? 1}
									/>
								</Show>
							)}</For>
						</Show>
					</svg>

					{/* 悬浮信息卡：位置与数值都从 tip() 取，读数写在属性 / 子节点表达式里才会跟着悬浮列更新 */}
					<Show when={tip()}>
						{(t) => (
							<div
								class={styles.tooltip}
								data-split={props.split ? '' : undefined}
								style={{ left: `${t().left}px`, top: `${t().top}px` }}
							>
								<div class={styles.tipTitle}>{t().point.label}</div>
								<Show when={!props.split} fallback={
									<div class={styles.tipSplit} data-cols={props.metrics.length + (showHitRate() ? 1 : 0)}>
										<div class={styles.tipSplitHead}>
											<span />
											<For each={props.metrics}>{(m) => <span>{m.short}</span>}</For>
											<Show when={showHitRate()}><span>命中率</span></Show>
										</div>
										<For each={props.splitModels.slice(0, 6)}>{(m, mi) => (
											<div class={styles.tipSplitRow}>
												<span class={styles.tipSplitModel}>
													<i style={{ 'background-color': m.color }} />
													<span>{m.label}</span>
												</span>
												<For each={props.metrics}>{(metric) => (
													<b>{fmt(valueAt(mi(), metric.key, t().index))}</b>
												)}</For>
												<Show when={showHitRate()}>
													<b>{hitRateText(totalInputAt(mi(), t().index), valueAt(mi(), 'inputCached', t().index))}</b>
												</Show>
											</div>
										)}</For>
										<Show when={props.splitModels.length > 6}>
											<div class={styles.tipSplitMore}>…其余 {props.splitModels.length - 6} 个模型</div>
										</Show>
									</div>
								}>
									<div class={styles.tipGrid}>
										<span>请求次数</span><b>{fmt(t().point.requests)}</b>
										<span>交互轮次</span><b>{fmt(t().point.rounds)}</b>
										<span>工具调用</span><b>{fmt(t().point.toolCalls)}</b>
										<span>输入 Token（{props.inputTotal ? '总量' : '缓外'}）</span>
										<b>{fmt(inputValue(t().point.input, t().point.inputCached, props.inputTotal))}</b>
										<span>输入 Token（缓存）</span><b>{fmt(t().point.inputCached)}</b>
										<span>输出 Token</span><b>{fmt(t().point.output)}</b>
										<span>缓存命中率</span><b>{hitRateText(t().point.input, t().point.inputCached)}</b>
									</div>
								</Show>
							</div>
						)}
					</Show>
				</div>
			</Show>

			{/* 图例 */}
			<div class={styles.chartLegend}>
				<Show when={!props.split} fallback={
					<>
						<For each={props.splitModels}>{(m) => (
							<span class={styles.legendItem}>
								<span class={styles.legendSwatch} style={{ 'background-color': m.color }} />
								{m.label}
							</span>
						)}</For>
						<span class={styles.legendDivider} />
						<For each={props.metrics}>{(m, k) => (
							<span class={styles.legendItem}>
								<svg width="16" height="8" class={styles.legendLine}>
									<line x1="1" y1="4" x2="15" y2="4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray={DASH_STYLES[k() % DASH_STYLES.length] || undefined} />
								</svg>
								{m.label}
							</span>
						)}</For>
					</>
				}>
					<For each={props.metrics}>{(m) => (
						<span class={styles.legendItem}>
							<span class={styles.legendSwatch} style={{ 'background-color': m.color }} />
							{m.label}
						</span>
					)}</For>
				</Show>
				{/* <span class={styles.legendHint}>悬浮查看每个时段的详细数据</span> */}
			</div>
		</div>
	);
}

// #endregion
