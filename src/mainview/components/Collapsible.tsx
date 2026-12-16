/**
 * 公用折叠块 —— 可点击的头部 + 带高度动画的内容区。
 *
 * 做法：`data-open` 同时挂外层与过渡层；过渡层是一格 grid，`0fr ↔ 1fr` 过渡，
 *   裁剪层不带 padding。头部是 `role=button`，接 Enter / 空格；`followBottom` 给内容区挂贴底跟随。
 *   调用方可用 `collapsibleClass` / `clipClass` 追加自己的差异（例如右栏要让内容区吃掉剩余高度并内部滚动）。
 *
 * 边界：不决定展开策略 —— `open` / `onToggle` 由调用方的 `openState` 或 signal 给；
 *   头部、内容、区块的类名一律由调用方传入，本组件不认识任何业务样式。
 *   ⚠️ 另有两处折叠（大回合 / 工作段）展开后要藏掉概览，头部不是常驻结构，
 *   因此它们继续复用 `RenderTree.module.css` 里的同名动画类，不套这个组件。
 */

import { onCleanup, type JSX } from 'solid-js';
import { attachBottomFollow, type BottomFollow } from '@mainview/logic/bottomFollow';
import styles from './Collapsible.module.css';

/**
 * ⭐ 高度动画**不测量**：`grid-template-rows: 0fr ↔ 1fr`（见 `Collapsible.module.css`）。
 *    - 展开态高度由内容自己撑，流式变高时 `1fr` 即时跟上，不会每来一个字重新计时；
 *    - 只有 0 与 1 之间才有过渡，新块插入 / 老组自动收起也自带动画。
 *    （`height: auto` 不能过渡；量高度写 px 在流式下每帧过期，还要跟 transitionend 抢时序。）
 *
 * ⚠️ `data-open` 用空串 / undefined 表达有无，不能写 "false" ——
 *    `data-open="false"` 也是**存在**的属性，`[data-open]` 照样命中。
 */
export default function Collapsible(props: {
	open: boolean;	// 受控
	onToggle: () => void;
	class?: string;
	classList?: Record<string, boolean | undefined>;
	headClass: string;
	headClassList?: Record<string, boolean | undefined>;
	bodyClass: string;
	collapsibleClass?: string;	// 追加到过渡层 / 裁剪层的差异样式，基础动画由本组件提供
	clipClass?: string;
	head: JSX.Element;
	onContextMenu?: (e: MouseEvent) => void;
	/** 给 children 挂贴底跟随 */
	followBottom?: boolean;
	children: JSX.Element;
}) {
	let bottomFollow: BottomFollow | undefined;
	const bodyRef = (el: HTMLDivElement) => {
		bottomFollow?.dispose();
		bottomFollow = props.followBottom ? attachBottomFollow(el) : undefined;
	};
	onCleanup(() => bottomFollow?.dispose());

	return (
		<div
			class={props.class}
			classList={props.classList ?? {}}
			data-open={props.open ? '' : undefined}
			oncontextmenu={props.onContextMenu}
		>
			<div
				class={props.headClass}
				classList={props.headClassList ?? {}}
				role="button"
				tabindex="0"
				aria-expanded={props.open}
				onclick={() => props.onToggle()}
				onkeydown={(e) => {
					// 只接 Enter / 空格（`role="button"` 的约定）；别拦 Tab 之类的键盘导航
					if (e.key === 'Enter' || e.key === ' ') {
						e.preventDefault();
						props.onToggle();
					}
				}}
			>
				{props.head}
			</div>
			<div class={`${styles.collapsible} ${props.collapsibleClass ?? ''}`} data-open={props.open ? '' : undefined}>
				<div class={`${styles.clip} ${props.clipClass ?? ''}`}>
					<div class={props.bodyClass} ref={bodyRef}>{props.children}</div>
				</div>
			</div>
		</div>
	);
}
