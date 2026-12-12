/**
 * 右侧栏 —— 待办清单 + 后台任务
 *
 * 2026-11-04：改名「待办清单」（taskList → todoList），并在下面加了「后台任务」区块：
 *   后台任务的进程活在 Service 里（`service/background.ts`），这里只做两件事 ——
 *   列表（每 2s 轮询）与终端详情弹窗（打开期间每 1.2s 轮询增量全文）。
 */

import { createSignal, createEffect, on, onCleanup, For, Index, Show, Switch, Match } from 'solid-js';
import { state, getTodoList } from '@mainview/stores';
import { parseTodoList, type TodoStatus } from '@shared/todoList';
import * as agentBridge from '@mainview/bridges/agentBridge';
import type { BackgroundTaskView } from '@mainview/bridges/agentBridge';
import Collapsible from '@mainview/components/Collapsible';
import styles from './RightSidebar.module.css';

// #region 图标

/** 折叠箭头：与左侧 Sidebar 的 ChevronIcon 同款，收起时指向左 */
function TaskCollapseIcon(props: { open: boolean }) {
	return (
		<svg
			class={styles.caret}
			width="11" height="11" viewBox="0 0 11 11"
			fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"
			style={{ transform: props.open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s' }}
		>
			<polyline points="2.2 4 5.5 7.3 8.8 4" />
		</svg>
	);
}

/** 停止按钮：实心方块 */
function StopIcon() {
	return (
		<svg width="9" height="9" viewBox="0 0 9 9" fill="currentColor">
			<rect x="1" y="1" width="7" height="7" rx="1.2" />
		</svg>
	);
}

/** 侧栏状态图标：待办清单四态，外加后台任务独有的「已停止」 */
type SidebarStatus = TodoStatus | 'stopped';

/** 空心圆 / 旋转的点环 / 绿勾 / 红叉 / 手掌加删除线，替换原先的 ⬜ / ✅ */
function TodoStatusIcon(props: { status: SidebarStatus }) {
	return (
		<svg
			class={styles.todoStatus}
			data-status={props.status}
			width="14" height="14" viewBox="0 0 14 14"
			fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"
		>
			<Switch fallback={<circle cx="7" cy="7" r="5.2" />}>
				<Match when={props.status === 'doing'}>
					<For each={[0, 45, 90, 135, 180, 225, 270, 315]}>
						{(degree) => <circle cx={7 + 5 * Math.sin(degree * Math.PI / 180)} cy={7 - 5 * Math.cos(degree * Math.PI / 180)} r="1.15" fill="currentColor" stroke="none" />}
					</For>
				</Match>
				<Match when={props.status === 'completed'}>
					<circle cx="7" cy="7" r="5.2" />
					<polyline points="4.6 7.1 6.4 9 9.5 5.5" />
				</Match>
				<Match when={props.status === 'failed'}>
					<circle cx="7" cy="7" r="5.2" />
					<path d="M5 5 L9 9 M9 5 L5 9" />
				</Match>
				<Match when={props.status === 'stopped'}>
					{/* 手掌线稿是 24×24 坐标系，缩到 14 的 viewBox 里；描边宽度反向补偿，视觉粗细与其余状态一致 */}
					<g transform="scale(0.5833)" stroke-width="2.4">
						<path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
						<path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2" />
						<path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" />
						<path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
						<path d="M3 3 L21 21" stroke-width="3.4" />
					</g>
				</Match>
			</Switch>
		</svg>
	);
}

// #endregion

/** 毫秒 → 人话时长（后台任务用；精确到秒就够了） */
function formatElapsed(ms: number): string {
	const sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	if (sec < 3600) return `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, '0')}s`;
	return `${Math.floor(sec / 3600)}h${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}m`;
}

const STATUS_TEXT: Record<BackgroundTaskView['status'], string> = {
	running: '运行中',
	completed: '已完成',
	failed: '异常退出',
	stopped: '已停止',
};

/** 后台任务四态映射到侧栏图标；stopped 是后台任务独有的「手掌加删除线」 */
const TASK_STATUS_ICON: Record<BackgroundTaskView['status'], SidebarStatus> = {
	running: 'doing',
	completed: 'completed',
	failed: 'failed',
	stopped: 'stopped',
};

export default function RightSidebar() {
	// ⚠️ 默认**展开**：折叠时界面上只有一行标题 + ▸，用户感知到的是「看不到清单」
	//   （2026-09-17 那次投诉的原话）。清单有内容时就该让它直接可见。
	const [todoOpen, setTodoOpen] = createSignal(true);
	const [tasksOpen, setTasksOpen] = createSignal(true);

	/** 侧边栏折叠 / 展开时展示过渡动画，过渡完毕后取消效果 */
	const [isToggling, setIsToggling] = createSignal(false);
	createEffect(on(
		() => state.ui.rightSidebarCollapsed,
		() => {
			setIsToggling(true);
			setTimeout(() => setIsToggling(false), 300);
		},
	));

	const conversationId = () => state.activeConversationId ?? '';

	const todoList = () => getTodoList(conversationId());
	const todoItems = () => parseTodoList(todoList());

	// #region 后台任务：列表轮询

	const [tasks, setTasks] = createSignal<BackgroundTaskView[]>([]);
	/** 每秒走一次的钟：让「已执行时间」自己往上跳，不用等下一次轮询 */
	const [tick, setTick] = createSignal(0);

	const refreshTasks = async () => {
		const id = conversationId();
		if (!id) {
			setTasks([]);
			return;
		}
		setTasks(await agentBridge.listBackgroundTasks(id));
	};

	createEffect(on(conversationId, () => void refreshTasks()));

	createEffect(() => {
		if (state.ui.rightSidebarCollapsed) return;
		const timer = setInterval(() => {
			setTick((v) => v + 1);
			void refreshTasks();
		}, 2000);
		onCleanup(() => clearInterval(timer));
	});

	// #endregion

	// #region 终端详情弹窗

	const [detailId, setDetailId] = createSignal<string | null>(null);
	const [detailText, setDetailText] = createSignal('');
	const [detailError, setDetailError] = createSignal<string | null>(null);
	let panelRef: HTMLPreElement | undefined;

	const openDetail = (task: BackgroundTaskView) => {
		setDetailText('');
		setDetailError(null);
		setDetailId(task.id);
	};

	const closeDetail = () => setDetailId(null);

	const detailTask = () => tasks().find((t) => t.id === detailId());

	/** 弹窗开着的时候轮询：拿全文（后台任务的输出本来就不大，省得维护两套游标） */
	createEffect(() => {
		const id = detailId();
		if (!id) return;
		const convId = conversationId();
		let alive = true;
		// 任务结束后就没必要继续拉全文了：pull 一次发现状态不对就把轮询停掉
		let keepPolling = true;

		const pull = async () => {
			const res = await agentBridge.getBackgroundOutput(convId, id, true);
			if (!alive) return;
			if (!res.ok) {
				setDetailError(res.error ?? '读取失败');
				keepPolling = false;
				return;
			}
			setDetailError(null);
			if (res.status && res.status !== 'running') keepPolling = false;
			// 只有「原本就贴着底」才自动滚到底：用户往上翻着看历史时别把他拽回来
			const pre = panelRef;
			const atBottom = !pre || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
			setDetailText(res.output || '（暂无输出）');
			if (atBottom) queueMicrotask(() => pre && (pre.scrollTop = pre.scrollHeight));
		};

		void pull();
		const timer = setInterval(() => {
			if (keepPolling) void pull();
		}, 1200);
		onCleanup(() => {
			alive = false;
			clearInterval(timer);
		});
	});

	/** 停止：列表与弹窗共用 */
	const stopTask = async (taskId: string) => {
		await agentBridge.stopBackgroundTask(conversationId(), taskId);
		void refreshTasks();
	};

	// #endregion

	return (
		<div
			class={styles.rightSidebar}
			classList={{ [styles.collapsed]: state.ui.rightSidebarCollapsed }}
			style={{ width: `${state.ui.rightSidebarCollapsed ? 0 : state.ui.rightSidebarWidth}px`, transition: isToggling() ? 'width 0.3s cubic-bezier(0.2, 0.2, 0.2, 1.1)' : 'none' }}
		>
			<Show when={!state.ui.rightSidebarCollapsed}>
				{/* ---- 待办清单 ---- */}
				<Collapsible
					class={styles.section}
					headClass={styles.header}
					bodyClass={styles.list}
					collapsibleClass={styles.sectionCollapsible}
					clipClass={styles.sectionClip}
					open={todoOpen()}
					onToggle={() => setTodoOpen((v) => !v)}
					head={
						<>
							<span class={styles.title}>待办清单</span>
							<span class={styles.count}>{todoItems().length}</span>
							<span class={styles.spacer} />
							<TaskCollapseIcon open={todoOpen()} />
						</>
					}
				>
					<Show when={todoItems().length === 0}>
						<div class={styles.empty}>（暂无待办清单）</div>
					</Show>
					{/* ⚠️ 用 Index 不用 For：每次 todoList 变化都会解析出全新对象，
					    For 按引用比对会拆掉整行，进行中的旋转动画每帧重启。 */}
					<Index each={todoItems()}>
						{(item) => (
							<div
								class={styles.item}
								classList={{ [styles.done]: item().status === 'completed' }}
							>
								<TodoStatusIcon status={item().status} />
								<div class={styles.todoBody}>
									<span class={styles.subject}>{item().subject}</span>
									<Show when={item().description}>
										<div class={styles.description}>{item().description}</div>
									</Show>
								</div>
							</div>
						)}
					</Index>
				</Collapsible>
				{/* <div class={styles.footer}>
					<span class={styles.footerText}>{todoItems().filter((item) => item.status === 'completed').length} / {todoItems().length} 完成</span>
				</div> */}

				{/* ---- 后台任务 ---- */}
				<Collapsible
					class={`${styles.section} ${styles.tasks}`}
					headClass={styles.header}
					bodyClass={styles.list}
					collapsibleClass={styles.sectionCollapsible}
					clipClass={styles.sectionClip}
					open={tasksOpen()}
					onToggle={() => setTasksOpen((v) => !v)}
					head={
						<>
							<span class={styles.title}>后台任务</span>
							<span class={styles.count}>{tasks().length}</span>
							<span class={styles.spacer} />
							<TaskCollapseIcon open={tasksOpen()} />
						</>
					}
				>
					<Show when={tasks().length === 0}>
						<div class={styles.empty}>（暂无后台任务）</div>
					</Show>
					{/* ⚠️ 用 Index 不用 For：列表每 2s 轮询一次、每次都是全新对象，
					    For 按引用比对会把整行 DOM 拆了重建（滚动位置与 hover 都会丢）。
					    Index 按位置复用一个行，字段变化只更新文本。 */}
					<Index each={tasks()}>
						{(task) => {
							// 读一下 tick，让「已执行时间」每秒刷新（Solid 的依赖追踪靠读信号建立）
							const elapsed = () => {
								void tick();
								const t = task();
								if (t.status !== 'running') {
									return formatElapsed((t.endedAt ?? t.startedAt) - t.startedAt);
								}
								return formatElapsed(Date.now() - t.startedAt);
							};
							return (
								<div
									class={styles.taskItem}
									classList={{ [styles.ended]: task().status !== 'running' }}
									onClick={() => openDetail(task())}
									title="点击查看终端输出"
								>
									<TodoStatusIcon status={TASK_STATUS_ICON[task().status]} />
									<div class={styles.taskMain}>
										<div class={styles.taskTitle}>{task().description || task().command}</div>
										<div class={styles.taskMeta}>
											<span class={styles.taskCommand}>{task().command}</span>
											<span class={styles.taskElapsed}>
												{STATUS_TEXT[task().status]} · {elapsed()}
											</span>
										</div>
									</div>
									<Show when={task().status === 'running'}>
										<button
											class={styles.taskStop}
											title="停止这个后台任务"
											aria-label="停止后台任务"
											onClick={(e) => {
												e.stopPropagation();
												void stopTask(task().id);
											}}
										>
											<StopIcon />
										</button>
									</Show>
								</div>
							);
						}}
					</Index>
				</Collapsible>

				{/* ---- 终端详情弹窗 ---- */}
				<Show when={detailId()}>
					<div class={styles.detailMask} onClick={closeDetail}>
						<div class={styles.detailPanel} onClick={(e) => e.stopPropagation()}>
							<div class={styles.detailHeader}>
								<TodoStatusIcon status={TASK_STATUS_ICON[detailTask()?.status ?? 'running']} />
								<span class={styles.detailTitle}>{detailTask()?.description || detailTask()?.command || detailId()}</span>
								<span class={styles.detailId}>{detailId()}</span>
								<span style="flex: 1" />
								<Show when={detailTask()?.status === 'running'}>
									<button
										class={styles.detailButton}
										onClick={() => void stopTask(detailId()!)}
									>
										停止
									</button>
								</Show>
								<button class={styles.detailClose} onClick={closeDetail} title="关闭">✕</button>
							</div>
							<div class={styles.detailSub}>
								<span class={styles.taskCommand}>$ {detailTask()?.command}</span>
								<span class={styles.taskElapsed}>
									{detailTask() ? STATUS_TEXT[detailTask()!.status] : ''}
									{detailTask()?.status === 'running' && detailTask() ? ` · ${formatElapsed(Date.now() - detailTask()!.startedAt)}` : ''}
									{detailTask()?.exitCode !== undefined && detailTask()?.exitCode !== null ? ` · exit ${detailTask()!.exitCode}` : ''}
								</span>
							</div>
							<pre class={styles.detailOutput} ref={panelRef}>
								{detailError() ?? detailText()}
							</pre>
						</div>
					</div>
				</Show>
			</Show>
		</div>
	);
}
