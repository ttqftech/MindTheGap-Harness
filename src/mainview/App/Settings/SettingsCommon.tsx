/* ==========================================================================
   设置面板各 Tab 共用的骨架组件。

   八个 Tab 一律由这几种零件拼出来（设计稿「设置面板 · 统一规范」）：
     PageHeader  页标题 + 右上角说明 / 操作 + ⓘ
     Section     浅灰标题条 + 一行行的设置项；长说明一律进 ⓘ tooltip
     Row         标签在左、控件在右，控件列固定宽度
     RadioSwitch 横排档位切换统一改用 FFBox-UI 的 ffbox-radio-list
     Table*      表头浅灰、行高 44、只留横线、操作列文字按钮（删除 hover 才变红）

   颜色 / 字号全部吃 theme.css 的语义令牌，这里不定义任何新色值。
   -------------------------------------------------------------------------- */

import { createEffect, createSignal, onCleanup, Show, untrack, type JSX } from 'solid-js';
import { useTooltip, type MenuItem, type TooltipPosition } from 'ffbox-ui';
import common from './SettingsCommon.module.css';

export function XIcon() {
	return (
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
			<line x1="18" y1="6" x2="6" y2="18"/>
			<line x1="6" y1="6" x2="18" y2="18"/>
		</svg>
	);
}

/** 把 [{value,label}] 转成 FFBox-UI 的菜单项数组 */
export function toMenuItems(options: readonly { value: string; label: string }[]): MenuItem[] {
	return options.map((o) => ({ type: 'normal', value: o.value, label: o.label }));
}

/** 按 value 取显示文本 */
export function labelOf(options: readonly { value: string; label: string }[], value: string): string {
	return options.find((o) => o.value === value)?.label ?? '';
}

/** ffbox-radio-list 实际派发的 detail 是 `{ value, index }`（类型声明写的是 string），两种都认 */
export function radioValue(e: CustomEvent<unknown>): string {
	const detail = e.detail as { value?: string } | string | undefined;
	return typeof detail === 'string' ? detail : (detail?.value ?? '');
}

/** ⓘ：所有解释性文字的唯一落点，hover 交给 FFBox-UI 的单例 tooltip */
export function InfoIcon(props: { tip: string; position?: TooltipPosition }) {
	return (
		<span class={common.info} aria-label="说明" {...useTooltip(props.tip, props.position ?? 'tl')}>
			ⓘ
		</span>
	);
}

/** 页头：标题在左；右侧放常驻短说明 / 操作按钮 / 页面级 ⓘ */
export function PageHeader(props: {
	title: string;
	badge?: string;
	note?: string;
	noteTip?: string;
	actions?: JSX.Element;
	tip?: string;
}) {
	return (
		<div class={common.pageHead}>
			<div class={common.pageTitle}>
				{props.title}
				<Show when={props.badge}><span class={common.countPill}>{props.badge}</span></Show>
			</div>
			<div class={common.pageRight}>
				<Show when={props.note}>
					<span class={common.pageNote}>{props.note}</span>
				</Show>
				{props.actions}
				<Show when={props.noteTip || props.tip}>
					<InfoIcon tip={(props.noteTip || props.tip)!} position="tl" />
				</Show>
			</div>
		</div>
	);
}

/** 区块：标题条 + 若干行。行与行之间只有 1px 横线，组与组之间留 22px */
export function Section(props: {
	title: string;
	tip?: string;
	action?: JSX.Element;
	children: JSX.Element;
}) {
	return (
		<section class={common.section}>
			<div class={common.sectionHead}>
				<span class={common.sectionTitle}>{props.title}</span>
				<Show when={props.tip}><InfoIcon tip={props.tip!} /></Show>
				<Show when={props.action}><div class={common.sectionAction}>{props.action}</div></Show>
			</div>
			<div class={common.sectionBody}>{props.children}</div>
		</section>
	);
}

/** 一行设置：标签（可带 ⓘ 与浅色小字）在左，控件 / 只读值在右 */
export function Row(props: {
	label: string;
	tip?: string;
	hint?: string;
	value?: string;
	tall?: boolean;
	children?: JSX.Element;
}) {
	return (
		<div class={common.row} classList={{ [common.tall]: props.tall }}>
			<div class={common.rowLabel}>
				<div class={common.rowLabelLine}>
					<span class={common.rowTitle}>{props.label}</span>
					<Show when={props.tip}><InfoIcon tip={props.tip!} /></Show>
				</div>
				<Show when={props.hint}><span class={common.rowHint}>{props.hint}</span></Show>
			</div>
			<div class={common.rowControl}>
				<Show when={props.value !== undefined} fallback={props.children}>
					<span class={common.rowValue}>{props.value}</span>
				</Show>
			</div>
		</div>
	);
}

/**
 * 档位切换：统一用 FFBox-UI 的 RadioList，靠 data-direction="row" 让它横排
 * （组件默认 flex-direction: column + min-height: 120px；横向规则是 FFBox-UI 组件内建的）。
 * 选项多时自然换行，不再用固定高宽把竖排列表框住。
 */
export function RadioSwitch<T extends string>(props: {
	options: readonly { value: T; label: string }[];
	value: T;
	onChange: (value: T) => void;
}) {
	return (
		<div class={common.radioBox}>
			<ffbox-radio-list
				data-direction="row"
				prop:list={props.options.map((option) => ({ value: option.value, caption: option.label }))}
				prop:value={props.value}
				onchange={(e) => {
					const value = radioValue(e) as T;
					if (value) props.onChange(value);
				}}
			/>
		</div>
	);
}

/** 表格操作列的文字按钮：常态是链接色，删除只在 hover 时变危险色 */
export function TableAction(props: {
	label: string;
	danger?: boolean;
	disabled?: boolean;
	title?: string;
	onclick: () => void;
}) {
	return (
		<button
			type="button"
			class={common.tableAction}
			classList={{ [common.tableActionDanger]: props.danger }}
			title={props.title}
			disabled={props.disabled}
			onclick={props.onclick}
		>
			{props.label}
		</button>
	);
}

/**
 * 表格行内展开：与 RenderTree 的 Collapsible 同款高度折叠（`grid-template-rows: 0fr ↔ 1fr`）。
 * 内容是按需挂载的（不像消息块那样常驻），所以展开时要等 0fr 的起始帧渲染出来再置 data-open，
 * 收起时等 180ms 过渡播完再卸载。children 传函数，保证只在挂载时求值一次。
 */
export function ExpandRow(props: {
	when: boolean;
	colSpan?: number;
	children: () => JSX.Element;
}) {
	const [mounted, setMounted] = createSignal(props.when);
	const [opened, setOpened] = createSignal(props.when);
	let raf: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	createEffect(() => {
		if (raf !== undefined) {
			cancelAnimationFrame(raf);
			raf = undefined;
		}
		if (props.when) {
			clearTimeout(timer);
			if (untrack(mounted)) setOpened(true);
			else {
				setMounted(true);
				// 两次 rAF：第一帧确保 0fr 的起始帧已经被绘制，第二帧再切到 1fr，
				// 否则浏览器会把刚插入的元素直接按终态渲染，过渡不触发。
				raf = requestAnimationFrame(() => {
					raf = requestAnimationFrame(() => setOpened(true));
				});
			}
		} else if (untrack(mounted)) {
			setOpened(false);
			timer = setTimeout(() => setMounted(false), 180);
		}
	});
	onCleanup(() => {
		if (raf !== undefined) cancelAnimationFrame(raf);
		clearTimeout(timer);
	});

	return (
		<Show when={mounted()}>
			<tr class={common.tableEdit}>
				<td colspan={props.colSpan ?? 5}>
					<div class={common.collapsible} data-open={opened() ? '' : undefined}>
						<div class={common.clip}>{props.children()}</div>
					</div>
				</td>
			</tr>
		</Show>
	);
}

/** 表格里的状态文字 / 圆点 */
const STATUS_CLASS_KEY: Record<string, string> = {
	ok: 'statusOk',
	warn: 'statusWarn',
	info: 'statusInfo',
	error: 'statusError',
	muted: 'statusMuted',
};

export function StatusText(props: {
	kind?: 'ok' | 'warn' | 'info' | 'error' | 'muted';
	dot?: boolean;
	children: JSX.Element;
}) {
	return (
		<span class={`${common.status} ${common[STATUS_CLASS_KEY[props.kind ?? 'muted']]}`}>
			<Show when={props.dot}><span class={common.statusDot} /></Show>
			{props.children}
		</span>
	);
}
