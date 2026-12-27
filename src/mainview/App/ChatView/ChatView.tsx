/* ==========================================================================
   主聊天视图 — MindTheGap-Harness

   渲染模型（2026-09-14 重构后）：
   - 界面内容 = `foldCtxToRenderTree(mergeOverlayCtx(ctx, overlay))`，**不再有 UI 消息**
   - ctx 是唯一真相（后端 Runner 写）；overlay 是组件内的「在飞」增量（SSE 翻译成 ctx 形状的条目）
   - **一次 LLM 调用 = 一个块**（`RenderLlmBlock`）：思考 / 正文 / 各次工具调用都是它的**子块**，工具结果贴在对应调用处（不单独成块），账本（usages）贴在块的下方
   - 子 Agent 不再靠 depth 缩进：委托工具的**子块**下面同级挂它的节点，一个实例 = 一个可整块折叠的块
   - ask_user 走 client_tool_call：渲染提问卡片，回答后 POST /api/agent/answer 续接

   设计稿：docs/设计-ctx唯一真相与动态投影.md（§5.3 是 SSE → 条目的翻译表）
   ========================================================================== */

import { createEffect, createMemo, createSignal, For, Show, onCleanup } from 'solid-js';
import { FFBoxPopup, type MenuItem } from 'ffbox-ui';
import type { Folder, ImageQuality, LlmAttachmentRef, MediaPrepareRequest, ModelConfig, ModelRef, ModeParamControl, ParamValue, VideoCodec, VideoQuality } from '@shared/agent';
import { DEFAULT_THINKING_PARAM, DRAFT_MEDIA_CONVERSATION_ID, MEDIA_MAX_BYTES } from '@shared/agent';
import { findOption, resolveModeParams, sameParamValue } from '@shared/modeParams';
import { state as appState, actions, getActiveConversation, getProviderById, loadConversationCtx, refreshConversationMeta, getOverlay, getRunError, getStreamTick, resolveConversationCtx, type UIConversation } from '@mainview/stores';
import { diffRenderTree, foldCtxToRenderTree, mergeOverlayCtx } from '@mainview/logic/projection';
import type { RenderAgentNode } from '@mainview/logic/projection';
import { collectContextUsage, rootUsageOf, type ContextUsageRow } from '@mainview/logic/contextUsage';
import { DEFAULT_CONTEXT_WINDOW } from '@shared/contextUsage';
import * as agentBridge from '@mainview/bridges/agentBridge';
import { requestFolderPath } from '@mainview/bridges/localBridge';
import { startRun, stopRun, compressContext } from '@mainview/logic/runController';
import { attachBottomFollow, type BottomFollow } from '@mainview/logic/bottomFollow';
import { folderLabel, getTimeString, sameFolderPath } from '@shared/utils';
import { alertMsgbox, showMenu } from '@mainview/bridges/ffboxBridge';
import DiagramView from './DiagramView/DiagramView';
import MTGlogo from './MTG-logo-transparent.svg';
import { FolderChipIcon, SendIcon, StopIcon, MOCK_PLACEHOLDER_MODEL, clockNow, fmtTokens } from '@mainview/App/ChatView/RenderTree/shared';
import RenderTreeView from './RenderTree/RenderTree';
import { createOpenState } from './RenderTree/openState';
import { mediaKindOf } from '@mainview/logic/mediaHash';
import { MediaTask, type MediaStageState } from '@mainview/logic/mediaTask';
import { showMediaPreviewMsgbox } from './MediaPreview';
import { createPlaceholderQuote } from './placeholderQuote';
import styles from './ChatView.module.css';

/**
 * 输入框里一个待发送的媒体。
 * ⭐ 后台动作（指纹 / 上传 / 转码）全部收在 `task` 里，chip 与预览 Msgbox **共用这一个 handle**：
 *    同一段流程只跑一遍，两边的进度天然同步（这也是「上传中点预览不会重传一份」的保证）。
 */
interface PendingMedia {
	id: string;
	task: MediaTask;
	previewUrl: string;
	/** 退订 task 的阶段广播（chip 移除时调用，避免幽灵写入） */
	stopTask: () => void;
}

/** 一条媒体当前处在哪一段：指纹 / 上传 / 转码（转码没有可靠百分比，percent 为 null） */
interface MediaTaskState {
	stage: 'hash' | 'upload' | 'encode';
	percent: number | null;
}

/** 1.2 MB / 3 分钟这种粒度就够了，不必精确到字节 */
function fmtBytes(bytes: number): string {
	return bytes >= 1000 * 1000 ? `${(bytes / 1000 / 1000).toFixed(bytes >= 100 * 1000 * 1000 ? 0 : 1)} MB` : `${Math.round(bytes / 1000)} KB`;
}

// #region 主组件

export default function ChatView() {

	const [inputText, setInputText] = createSignal('');
	/**
	 * 本轮待发送的媒体（存 **File 本身 + 本地预览 URL + 当前档位**）。
	 * 发送时先 prepare 判重，缺原始字节才 POST；后端转码完成才返回引用。
	 */
	const [pendingMedia, setPendingMedia] = createSignal<PendingMedia[]>([]);
	/**
	 * 每条媒体的阶段进度，按 chip id 单独存（塞进 item 里会让 `<For>` 重建缩略图）。
	 * 值来自 `task.subscribe()` 的广播 —— 与预览 Msgbox 是**同一份**状态，不是两套各算各的。
	 */
	const [mediaProgress, setMediaProgress] = createSignal<Record<string, MediaTaskState>>({});
	/**
	 * 输入区域（含附件）的 loading（建会话 → 算指纹 → 上传 / 转码 全在这段里，全完成才发 run）。
	 */
	const [sending, setSending] = createSignal(false);

	/** 更新某条媒体的阶段；同值直接返回旧引用，避免无意义的重渲染（进度回调很密集） */
	const setMediaTask = (id: string, task: MediaTaskState | null) => {
		setMediaProgress((prev) => {
			const old = prev[id];
			if (!task) {
				if (!old) return prev;
				const next = { ...prev };
				delete next[id];
				return next;
			}
			if (old && old.stage === task.stage && old.percent === task.percent) return prev;
			return { ...prev, [id]: task };
		});
	};
	/** 拖拽文件悬停在聊天界面上：显示一层投放提示 */
	const [dragActive, setDragActive] = createSignal(false);
	/** 手动压缩上下文：请求发出到后端标 running 之间的防重复点击 */
	const [compressing, setCompressing] = createSignal(false);
	const handleCompress = async () => {
		const id = appState.activeConversationId;
		if (!id || compressing()) return;
		setCompressing(true);
		try {
			await compressContext(id);
		} finally {
			setCompressing(false);
		}
	};
	/** 一个文件选择框通吃三种媒体：选完之后由 mediaKindOf 判类型，不依赖主进程对话框 */
	let mediaInputRef: HTMLInputElement | undefined;
	/**
	 * 「当前查看的会话是不是正在跑」—— 直接从后端下发的三态 runStatus 派生，不再有本地镜像。
	 *
	 * ⚠️ 为什么不需要 effect 对齐：runStatus 是 per-conversation 的，SSE 订阅跟着**会话**走
	 *   （runController.ts）而不是跟着视图走，切走再回来时 SSE 已经把新鲜值刷进 store，
	 *   直接读即可 —— 不再需要「切了才回刷、不切不刷」那套补丁。
	 *   - 'running'  → 正在产出（输入区禁用、显示「运行中」）
	 *   - 'waiting' → 等 ask_user（输入区可用、显示「等待输入」）
	 *   - 其它       → 空闲
	 */
	const isGenerating = createMemo(() => getActiveConversation()?.runStatus === 'running');
	/** 当前查看的会话属于讨论组吗：组内发言由主会话的 coordinator 扇出 */
	const inDiscussionGroup = createMemo(() => !!getActiveConversation()?.groupId);
	/** 当前查看的是讨论组的主会话吗：只有它没有自己的 LLM 上下文，用量才要按成员会话汇总 */
	const isGroupMain = createMemo(() => getActiveConversation()?.groupRole === 'main');
	/**
	 * 这次发送会不会被当成**插话**：当前会话有活着的 run（running 或 waiting）时，发言只追加进上下文、不打断它。
	 * 普通会话看自己；
	 * 讨论组的 run 挂在主会话名下（成员会话自己多半空闲），所以组内一律看主会话——与 runController.startRun 的判据保持一致，免得 UI 提示与实际行为不符。
	 */
	const canInterject = createMemo(() => {
		const conv = getActiveConversation();
		if (!conv) return false;
		const isAlive = (c: { runStatus?: string }) => c.runStatus === 'running' || c.runStatus === 'waiting';
		if (conv.groupId) {
			// 语义：当前讨论组内、主会话、活着
			return appState.conversations.some((c) => c.groupId === conv.groupId && c.groupRole === 'main' && isAlive(c));
		}
		return isAlive(conv);
	});

	// #region 讨论组主会话的配置聚合

	const MIXED_LABEL = '已使用混合设置';

	/** 一组值里挑出「全组一致」的那一个；不一致 / 组里没有成员 = mixed */
	function uniformOf<T>(values: T[], equal: (a: T, b: T) => boolean = (a, b) => a === b): { mixed: boolean; value?: T } {
		if (values.length === 0) return { mixed: true };
		const first = values[0];
		return values.every((v) => equal(v, first)) ? { mixed: false, value: first } : { mixed: true };
	}
	const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

	/** 组内成员（只在查看主会话时非空）；老会话没有 chatConfig，用全局默认模板兜底 */
	const groupMembers = createMemo<UIConversation[]>(() => {
		const conv = getActiveConversation();
		if (!conv?.groupId || conv.groupRole !== 'main') return [];
		return appState.conversations.filter((c) => c.groupId === conv.groupId && c.groupRole === 'member');
	});
	const memberConfigOf = (c: UIConversation) => c.chatConfig ?? appState.chatDefaults;
	const memberModeIdOf = (c: UIConversation) => c.modeId ?? memberConfigOf(c).modeId;

	/**
	 * 主会话 chip 显示的是**全部成员**的配置，不是主会话自己的（它不存这些值）。
	 * 每一项单独判一致：模式相同但强度不同，只有强度那一颗 chip 显示混合。
	 */
	const groupConfig = createMemo(() => {
		const members = groupMembers();
		return {
			modeId: uniformOf(members.map(memberModeIdOf)),
			standardModel: uniformOf(members.map((c) => memberConfigOf(c).standardModel), sameJson),
			thinkingLevels: uniformOf(members.map((c) => memberConfigOf(c).thinkingLevels), sameJson),
			modeParams: uniformOf(members.map((c) => memberConfigOf(c).modeParams?.[memberModeIdOf(c)] ?? {}), sameJson),
			safety: uniformOf(members.map((c) => memberConfigOf(c).safety)),
			folderId: uniformOf(members.map((c) => c.folderId)),
		};
	});

	/** 当前 chip 代表的模式：主会话取全组一致值，混合时为空（参数控件因此不渲染） */
	const effectiveModeId = () => isGroupMain()
		? (groupConfig().modeId.value ?? '')
		: appState.chatConfig.modeId;

	/**
	 * 配置 chip 的禁用判据：组内一律看主会话的 coordinator。
	 * ⚠️ 不能用 isGenerating() —— 它只看当前查看的那个会话，成员会话轮空时是 false。
	 */
	const configLocked = createMemo(() => {
		const conv = getActiveConversation();
		if (!conv?.groupId) return isGenerating();
		return appState.conversations.some((c) => c.groupId === conv.groupId && c.groupRole === 'main'
			&& (c.runStatus === 'running' || c.runStatus === 'waiting'));
	});

	/** 组自己的最大轮数：老组没存 = 后端兜底 8。它是组级调度参数，不属于任何会话，也不判混合 */
	const groupMaxRounds = () => appState.groups.find((g) => g.id === getActiveConversation()?.groupId)?.maxRounds ?? 8;
	const maxRoundsMenu = createMemo<MenuItem[]>(() => {
		const current = groupMaxRounds();
		const rounds = [...new Set([2, 4, 8, 12, 16, 20, 50, current])].sort((a, b) => a - b);
		return rounds.map((value) => ({
			type: 'radio' as const,
			value: String(value),
			label: `${value} 圈`,
			checked: value === current,
		}));
	});
	const applyMaxRounds = (value: string) => {
		const groupId = getActiveConversation()?.groupId;
		const rounds = Number(value);
		if (configLocked() || !groupId || !Number.isFinite(rounds)) return;
		void actions.updateGroupConfig(groupId, { maxRounds: rounds });
	};

	// #endregion

	/** 输入框占位符当前展示的名言（随机起步，30s 换一条；具体逻辑与词表见 placeholderQuote.ts） */
	const placeholderQuote = createPlaceholderQuote();
	/** 本轮 run 的即时错误（按会话隔离在全局 store，重拉 ctx 后由实例的 interruptReason 接管显示） */
	const runError = createMemo(() => getRunError(getActiveConversation()?.id ?? ''));
	/** 当前查看的会话的运行状态原始值（三态），供会话头部按状态显示不同文案 */
	const runStatus = () => getActiveConversation()?.runStatus;
	/** run 是否还活着（running 或 waiting）—— 侧边栏点亮 / 停止入口共用这个判据 */
	const isAlive = createMemo(() => {
		const s = runStatus();
		return s === 'running' || s === 'waiting';
	});

	/** 界面内容：已提交的 ctx + 在飞的 overlay，共用同一个投影函数 */
	/**
	 * 投影 diff 开关：让内容没变的块保持旧引用，`<For>` 逐项比引用时就能复用 DOM。
	 * ⚠️ 它生效的前提是「`<For>` 实例跨帧常驻」—— 见 `RenderTree/RenderTree.tsx` 里 `RenderTreeView` 的入口注释（accessor 读 props.tree + 非 keyed 的 `<Show>`）。
	 */
	const ENABLE_RENDER_TREE_DIFF = true;
	let prevTree: RenderAgentNode | null = null;
	/** 已提交 ctx + 在飞 overlay（渲染树与上下文用量共用这一份合并结果） */
	const mergedCtx = createMemo(() => {
		const conversation = getActiveConversation();
		// 在飞内容的「版本号」：overlay 是 store，但这里只取到 proxy 引用、访问不到具体属性，
		// 建立不了依赖 ⇒ 得靠这个按会话隔离的计数器把重算推起来（见 store 的 streamTickState）。
		getStreamTick(appState.activeConversationId ?? '');
		// overlay 现在是**按会话隔离的全局 store**（store 的 overlayState[convId]），
		// 只取当前查看的会话那份 —— 其它会话的在飞内容不会串进来，
		// 也不会被「给别的会话开一轮 run」清空。
		const overlayForActive = getOverlay(appState.activeConversationId ?? '');
		return mergeOverlayCtx(conversation?.agentCtx, overlayForActive);
	});
	const renderTree = createMemo(() => {
		// 子 Agent = 独立会话：投影按 childConversationId 经 resolveConversationCtx 下钻，
		// 子会话的 ctx / 在飞 overlay 在这个 memo 的跟踪作用域里被读取，它们的增量会推动这里重算
		const newTree = foldCtxToRenderTree(mergedCtx(), resolveConversationCtx);
		const result = ENABLE_RENDER_TREE_DIFF ? diffRenderTree(prevTree, newTree) : newTree;
		prevTree = result;
		return result;
	});

	/**
	 * 模型 id → 上下文窗口（input）。
	 * 优先用该实例**最近一次请求的模型**（历史会话可能已经换过模型）；找不到再退回当前选中的模型。
	 */
	const contextLimitOfModel = (modelId: string | undefined): number => {
		const lookup = (id: string | undefined) => {
			if (!id) return undefined;
			for (const provider of appState.providers) {
				const model = provider.models.find((m) => m.id === id);
				if (model?.contextWindow?.input) return model.contextWindow.input;
			}
			return undefined;
		};
		const fromLastUsage = lookup(modelId);
		if (fromLastUsage) return fromLastUsage;
		const current = appState.chatConfig.standardModel;
		// 没配上下文窗口时与后端压缩判断同源：按 100K 兜底，保证百分比一直有、和强制压缩点一致
		return lookup(current?.modelId) ?? DEFAULT_CONTEXT_WINDOW;
	};

	/**
	 * 上下文用量面板的数据源。
	 * 普通会话 / 组内成员会话 = 自己这份 ctx 的根 Agent + 各子 Agent
	 * 讨论组主会话 = 各成员会话各自的根 Agent（主会话跑的只是轮转调度，自己没有 LLM 上下文）
	 *
	 * 取该实例**最近一次主链请求**的 prompt_tokens + completion_tokens（`UsageEntry.input` / `output`），
	 * 再加上那次调用之后新追加的消息；`≈` 只看本轮是否还在生成（见 `logic/contextUsage.ts`）。
	 */
	const contextUsage = createMemo((): ContextUsageRow[] => {
		const limitOf = (modelId: string | undefined) => contextLimitOfModel(modelId);
		if (!isGroupMain()) return collectContextUsage(mergedCtx(), limitOf, isGenerating(), resolveConversationCtx);
		const group = appState.groups.find((g) => g.id === getActiveConversation()?.groupId);
		const rows: ContextUsageRow[] = [];
		for (const member of group?.members ?? []) {
			// resolveConversationCtx 会读该会话的 tick / overlay，成员自己的流式增量推动这里重算
			const row = rootUsageOf(resolveConversationCtx(member.conversationId), limitOf, isGenerating(), member.displayName);
			if (row) rows.push(row);
		}
		return rows;
	});
	/** 组内成员会话的 ctx 默认没拉（打开主会话只加载主会话自己），补上才有账本可算 */
	createEffect(() => {
		if (!isGroupMain()) return;
		const groupId = getActiveConversation()?.groupId;
		if (!groupId) return;
		const group = appState.groups.find((g) => g.id === groupId);
		for (const member of group?.members ?? []) {
			const conv = appState.conversations.find((c) => c.id === member.conversationId);
			if (conv && !conv.agentCtx) void loadConversationCtx(member.conversationId);
		}
	});
	/** chip 取哪一行：普通会话 / 组内成员 = 自己的根 Agent；讨论组主会话 = 各成员里用量最高的那个 */
	const chipContextUsage = createMemo(() => {
		const rows = contextUsage();
		if (!isGroupMain()) return rows[0];
		return rows.reduce((max, row) => (row.tokens > max.tokens ? row : max), rows[0]);
	});

	// #region 显示文本

	/** 按模型引用找 provider + model（找不到 = null） */
	const modelEntryOf = (ref: ModelRef | null) => {
		if (!ref) return null;
		const provider = getProviderById(ref.providerId);
		const model = provider?.models.find((m) => m.id === ref.modelId);
		return provider && model ? { provider, model } : null;
	};

	const currentModelEntry = () => modelEntryOf(appState.chatConfig.standardModel);

	const currentModelDisplay = () => {
		if (isGroupMain()) {
			const picked = groupConfig().standardModel;
			if (picked.mixed) return MIXED_LABEL;
			const entry = modelEntryOf(picked.value ?? null);
			if (!entry) return '未选择模型';
			const level = (groupConfig().thinkingLevels.value ?? {})[`${entry.provider.id}/${entry.model.id}`];
			return `${entry.provider.name} / ${entry.model.displayName}${level ? ` · ${level}` : ''}`;
		}
		const entry = currentModelEntry();
		if (!entry) return '未选择模型';
		const level = thinkingLevelOf(entry.provider.id, entry.model.id);
		return `${entry.provider.name} / ${entry.model.displayName}${level ? ` · ${level}` : ''}`;
	};

	const currentModelSupportsImage = () => !!currentModelEntry()?.model.supportsImage;
	const currentModelSupportsVideo = () => !!currentModelEntry()?.model.supportsVideo;
	const currentModelSupportsAudio = () => !!currentModelEntry()?.model.supportsAudio;
	const currentModelVideoCodec = (): VideoCodec => currentModelEntry()?.model.videoCodec ?? 'h264';

	/** 百分比文案：没有上下文窗口配置就显示 — */
	const percentText = (percent: number | undefined): string =>
		percent === undefined ? '—' : `${percent >= 100 ? Math.round(percent) : percent.toFixed(1)}%`;

	/**
	 * 当前的工作目录（= 会话所属的文件夹），**空白会话也有**。
	 *
	 * ⚠️ 空白会话（还没发出第一句）的目录只存在前端 `state.draftFolder` —— 它还没进 `state.folders`，
	 *   所以这里不能只在 folders 里找，否则「没会话 ⇒ 显示不出来 / 选不了目录」（就是那个症状）。
	 */
	const activeFolder = (): Folder | null => {
		const conv = getActiveConversation();
		if (isGroupMain()) {
			const picked = groupConfig().folderId;
			if (picked.mixed || picked.value === undefined) return null;
			return appState.folders.find((f) => f.id === picked.value) ?? null;
		}
		if (conv) return appState.folders.find((f) => f.id === conv.folderId) ?? null;
		return appState.draftFolder ?? appState.folders.find((f) => f.id === 'local') ?? null;
	};

	const currentFolderDisplay = () => {
		if (isGroupMain() && groupConfig().folderId.mixed) return MIXED_LABEL;
		return folderLabel(activeFolder() ?? { id: 'local', isLocal: true });
	};

	const conversationTitle = () => getActiveConversation()?.title || '新会话';

	/**
	 * 会话头部面包屑的第二段：当前工作目录的「额外信息」。
	 * ⚠️ 这是**字符串**（ConversationMeta.extraInfo），由后端经列表接口给，
	 *   前端不直接读目标目录 —— 当前实现是 `branch @ shortCommit`，
	 *   没内容时是 undefined，那一段面包屑直接不显示。
	 */
	const extraInfo = () => getActiveConversation()?.extraInfo;

	/** 会话头部「更多」菜单：视图模式 + 重新同步 */
	const openSessionMenu = (el: HTMLElement) => {
		const conv = getActiveConversation();
		const menu: MenuItem[] = [
			{
				type: 'submenu',
				label: '视图模式',
				subMenu: [
					{ type: 'radio', value: 'chat', checked: appState.ui.viewMode === 'chat', label: '聊天', onClick: () => actions.setViewMode('chat') },
					{ type: 'radio', value: 'diagram', checked: appState.ui.viewMode === 'diagram', label: '图示', onClick: () => actions.setViewMode('diagram') },
				],
			},
			{ type: 'separator' },
			{
				type: 'normal',
				value: 'resync',
				label: '重新同步当前会话',
				disabled: !conv,
				onClick: () => {
					if (!conv) return;
					void loadConversationCtx(conv.id, true);
					void refreshConversationMeta(conv.id);
				},
			},
		];
		const rect = el.getBoundingClientRect();
		showMenu({
			menu,
			type: 'action',
			triggerRect: { xMin: rect.left, yMin: rect.bottom, xMax: rect.right, yMax: rect.bottom },
		});
	};

	/**
	 * 输入区那排「标记」chip 的通用弹菜单。
	 *
	 * 用 chip + 命令式菜单取代了原来的 `<ffbox-dropdown-input>`：那个控件选中后会把
	 * 自己的 text 设成菜单项的 `value`（我们又是受控写法），导致「选完显示成 __new__」
	 * 这类问题必须靠 `resyncDropdownText()` 手工兜。改成 chip 之后显示值只由 state 决定。
	 */
	/** 菜单里当前勾选项的 value：FFBox 打开时靠它展开父级子菜单、滚到并聚焦选中项 */
	const checkedValueOf = (menu: MenuItem[]): unknown => {
		for (const item of menu) {
			if (item.type === 'radio' && item.checked) return item.value;
			if (item.type === 'submenu') {
				const found = checkedValueOf(item.subMenu);
				if (found !== undefined) return found;
			}
		}
		return undefined;
	};

	const openChipMenu = (menu: MenuItem[], onPick: (value: string) => void, el: HTMLElement) => {
		const rect = el.getBoundingClientRect();
		showMenu({
			menu,
			type: 'action',
			triggerRect: { xMin: rect.left, yMin: rect.bottom, xMax: rect.right, yMax: rect.bottom },
			// 当前值和菜单同源：菜单里已经用 checked 标了选中项，直接从它推 selectedValue，
			// 调用方不必再传一份，也不会出现菜单 value 改了、定位值没跟着改
			selectedValue: checkedValueOf(menu),
			onSelect: (_event, value) => {
				onPick(String(value));
			},
		});
	};

	// #endregion

	// #region 下拉菜单（文件夹 / 模式 / 模型）

	const folderMenu = createMemo<MenuItem[]>(() => {
		const active = activeFolder();
		const items: MenuItem[] = appState.folders.map((f) => ({
			type: 'radio' as const,
			value: f.id,
			label: folderLabel(f),
			checked: active?.id === f.id,
		}));
		// 空白会话里刚选的新目录还不在 `state.folders` 里，得在这儿补一项，否则菜单里看不出选中了谁
		if (active && !appState.folders.some((f) => f.id === active.id)) {
			items.push({ type: 'radio' as const, value: active.id, label: folderLabel(active), checked: true });
		}
		items.push({ type: 'separator' as const });
		items.push({ type: 'normal' as const, value: '__new__', label: '+ 添加文件夹…' });
		return items;
	});
	/**
	 * 选中一个运行文件夹。
	 *
	 * ⚠️ 分两条路：会话已经存在 ⇒ 回写后端（`setConversationFolder`）；
	 *   还在空白态 ⇒ 只记在前端 `draftFolder`，等首句发出时才和会话一起落地。
	 *   哨兵值 `__new__` = 去开目录对话框，选完直接切过去。
	 */
	const applyFolder = (folder: Folder) => {
		const conv = getActiveConversation();
		if (conv) {
			void actions.setConversationFolder(conv.id, folder.id);
			return;
		}
		// 在列表里就直接记它；不在（刚选的新目录）就整份记住 —— 都还不进 `state.folders`、不通知后端
		actions.setDraftFolder(appState.folders.find((f) => f.id === folder.id) ?? { id: folder.id, path: folder.path });
	};
	const onFolderChange = (value: string) => {
		if (configLocked()) return;	// 组在跑时所有配置都锁住（含在成员会话里查看的情况）
		if (value === '__new__') {
			void (async () => {
				try {
					const { path, error } = await requestFolderPath();
					if (error) {
						// 拿不到路径（对话框调不起来 / RPC 没接通）：以前这里静默 return，和「用户按了取消」在界面上完全一样 —— 就是「选完还停在本地」那个症状。
						void alertMsgbox('选择文件夹失败', error);
						return;
					}
					if (!path) return;	// 用户取消
					// 从这个菜单里选目录，意图就是「把当前会话放进这个目录」，顺手就切过去。
					// ⚠️ 同一个目录选第二次时 `addFolder()` 返回 null（它只负责「加进列表」）——这时必须复用已有的那个，否则这次选择静默失效。
					const existing = appState.folders.find((f) => sameFolderPath(f.id, path));
					if (existing) {
						applyFolder(existing);
						return;
					}
					const draft: Folder = { id: path, path };
					const conv = getActiveConversation();
					// 有会话 ⇒ 这个目录得真的进列表（侧边栏分组 + 后端 settings）；空白态 ⇒ 先只记在前端
					applyFolder(conv ? (actions.addFolder(path) ?? draft) : draft);
				} catch (err) {
					console.error('[ChatView] 选择文件夹出错', err);
					void alertMsgbox('选择文件夹出错', String((err as Error)?.message ?? err));
				}
			})();
			return;
		}
		const folder = appState.folders.find((f) => f.id === value);
		if (folder) applyFolder(folder);
	};

	const modeMenu = createMemo<MenuItem[]>(() =>
		appState.modes.map((m) => ({
			type: 'radio' as const,
			value: m.id,
			label: `${m.ui?.icon ?? ''} ${m.name}`.trim(),
			checked: effectiveModeId() === m.id,
		})),
	);
	const currentModeLabel = () => {
		if (isGroupMain() && groupConfig().modeId.mixed) return MIXED_LABEL;
		const mode = appState.modes.find((m) => m.id === effectiveModeId());
		return mode ? mode.name : '默认';
	};
	const applyMode = (value: string) => {
		if (configLocked()) return;	// 组在跑时禁止改配置
		// 普通会话写回自己；组内主会话由 store 批量下发到每个成员会话
		actions.setChatMode(value);
	};

	/** 当前模型配置的思考强度档位（缺省 = 默认 / 不传参数） */
	const thinkingLevelOf = (providerId: string, modelId: string): string =>
		(isGroupMain() ? (groupConfig().thinkingLevels.value ?? {}) : appState.chatConfig.thinkingLevels)[`${providerId}/${modelId}`] ?? '';

	const modelMenu = createMemo<MenuItem[]>(() => {
		const current = isGroupMain() ? (groupConfig().standardModel.value ?? null) : appState.chatConfig.standardModel;
		if (appState.providers.length === 0) {
			return [{ type: 'normal', value: '__none__', label: '还没有配置模型，去设置里添加吧', disabled: true }];
		}
		// 三级结构：提供商 → 模型 → 思考强度。没有配强度档位的模型直接是第二级叶子。
		return appState.providers.map((provider) => ({
			type: 'submenu' as const,
			label: provider.name,
			subMenu: provider.models.map((model) => {
				const providerModel = `${provider.id}/${model.id}`;
				const isCurrent = current?.providerId === provider.id && current?.modelId === model.id;
				const thinkingValues = model.thinking?.param ? (model.thinking.values ?? []) : [];
				if (!thinkingValues.length) {
					return {
						type: 'radio' as const,
						value: providerModel,
						label: model.displayName,
						tooltip: model.id,
						checked: isCurrent,
					};
				}
				const level = thinkingLevelOf(provider.id, model.id);
				return {
					type: 'submenu' as const,
					// 层级是 供应商 / 模型名 / 强度：当前强度由三级里的单选项表示，别串到二级标题上
					label: model.displayName,
					subMenu: [
						{
							type: 'radio' as const,
							value: `${providerModel}|`,
							label: '默认',
							checked: isCurrent && !level,
						},
						...thinkingValues.map((v) => ({
							type: 'radio' as const,
							value: `${providerModel}|${v}`,
							label: v,
							checked: isCurrent && level === v,
						})),
					],
				};
			}),
		}));
	});
	const applyModel = (value: string) => {
		if (configLocked()) return;	// 组在跑时禁止改运行语义
		if (typeof value !== 'string') return;
		// 第三级菜单的 value 形如 `provider/model|档位`；没有 `|` = 该模型没有强度档位
		const bar = value.indexOf('|');
		const level = bar >= 0 ? value.slice(bar + 1) : undefined;
		const refPart = bar >= 0 ? value.slice(0, bar) : value;
		const sep = refPart.indexOf('/');
		if (sep <= 0) return;
		const providerId = refPart.slice(0, sep);
		const modelId = refPart.slice(sep + 1);
		actions.setChatModel('standard', { providerId, modelId });
		if (level !== undefined) actions.setThinkingLevel(providerId, modelId, level || null);
	};

	// #endregion

	// #region 模式参数（mode.json 的 form → 输入框下方的动态控件）

	/** 当前模式的表单定义（`form`）与默认变量表（`params`），都来自 mode.json；组内模式混合时为空 ⇒ 参数控件不渲染 */
	const currentMode = () => appState.modes.find((m) => m.id === effectiveModeId());
	/** 真要渲染的控件：`hidden` 的只当变量用，不出现在界面上 */
	const paramControls = createMemo(() => (currentMode()?.form ?? []).filter((c) => !c.hidden && c.options.length > 0));
	/**
	 * 本次生效的变量表 + 每个控件的落点。
	 *
	 * 口径与后端完全一致（同一个 `resolveModeParams`）：控件取自己存的值（没有就 `default` /
	 * `params` / 第一个选项），按 `form` 顺序写进变量表；存的值可以**不在选项里**（来自另一档的联动）。
	 * 选中那档承诺的变量如果和最终表对不上，`overridden` 为真，界面上打 `*`（只影响显示）。
	 */
	const paramState = createMemo(() => resolveModeParams(currentMode() ?? {}, appState.chatConfig.modeParams[effectiveModeId()] ?? {}));
	const paramVars = () => paramState().vars;

	/** 参数控件按 key 单独判一致/混合：模式相同也可能只有强度不同 */
	const groupParamOf = (control: ModeParamControl): { mixed: boolean; value?: ParamValue } => {
		const mode = currentMode();
		if (!mode) return { mixed: true };
		return uniformOf(groupMembers().map((c) => {
			const cfg = memberConfigOf(c);
			return resolveModeParams(mode, cfg.modeParams?.[memberModeIdOf(c)] ?? {}).vars[control.key];
		}), sameJson);
	};

	/** 控件当前值的显示文本：能对上选项就用它的 label（值可能来自别的参数，不一定是用户点过的那项） */
	const paramLabel = (control: ModeParamControl): string => {
		if (isGroupMain()) {
			const picked = groupParamOf(control);
			if (picked.mixed) return MIXED_LABEL;
			const option = findOption(control, picked.value);
			if (option) return option.label;
			if (picked.value === undefined) return '—';
			return typeof picked.value === 'string' ? picked.value : JSON.stringify(picked.value);
		}
		const option = findOption(control, paramVars()[control.key]);
		if (option) return option.label;
		const raw = paramVars()[control.key];
		if (raw === undefined) return '—';
		return typeof raw === 'string' ? raw : JSON.stringify(raw);
	};

	/** 这一项选中的那档被后面的参数改过没（组内聚合值不判这个） */
	const isOverridden = (control: ModeParamControl): boolean =>
		isGroupMain() ? false : (paramState().byKey[control.key]?.overridden ?? false);

	const openParamMenu = (control: ModeParamControl, el: HTMLElement) => {
		if (configLocked()) return;
		const current = isGroupMain() ? groupParamOf(control).value : paramVars()[control.key];
		const menu: MenuItem[] = control.options.map((opt, index) => ({
			type: 'radio' as const,
			value: String(index),
			label: opt.label,
			tooltip: opt.description,
			checked: sameParamValue(opt.value, current),
		}));
		openChipMenu(menu, (picked) => {
			const opt = control.options[Number(picked)];
			if (opt) actions.setModeParam(effectiveModeId(), control.key, opt.value);
		}, el);
	};

	/** 本轮 run 带给后端的参数：只发**用户显式选过**的，其余由后端按 mode.json 的默认值算 */
	const runParams = (): Record<string, ParamValue> => appState.chatConfig.modeParams[effectiveModeId()] ?? {};

	// #endregion

	// #region 工具安全性（全局开关，不属于任何模式）

	const effectiveSafety = () => isGroupMain()
		? (groupConfig().safety.value ?? appState.chatConfig.safety)
		: appState.chatConfig.safety;

	/** 当前档位的显示名 */
	const safetyLabel = () => {
		if (isGroupMain() && groupConfig().safety.mixed) return MIXED_LABEL;
		return agentBridge.SAFETY_OPTIONS.find((o) => o.value === effectiveSafety())?.label ?? effectiveSafety();
	};

	/** 档位菜单：全局一份，与模式无关；改完对**之后**的 run 生效 */
	const safetyMenu = createMemo<MenuItem[]>(() =>
		agentBridge.SAFETY_OPTIONS.map((o) => ({
			type: 'radio' as const,
			value: o.value,
			label: o.label,
			tooltip: o.description,
			checked: !isGroupMain() || !groupConfig().safety.mixed ? effectiveSafety() === o.value : false,
		})),
	);

	const applySafety = (value: string) => {
		if (configLocked() || value === effectiveSafety()) return;
		// 普通会话写回自己；组内主会话由 store 批量下发到每个成员会话
		void actions.setSafety(value as agentBridge.ToolSafety);
	};

	// #endregion

	// #region 内置 mock 开关（开发用）

	/** 剧本下拉：选项由后端给（`GET /api/settings/mock` 里带 scenarios），前端不重复维护 */
	const scenarioMenu = createMemo<MenuItem[]>(() =>
		appState.mock.scenarios.map((s) => ({
			type: 'radio' as const,
			value: s.id,
			label: s.label,
			checked: appState.mock.scenario === s.id,
		})),
	);

	const currentScenarioLabel = () =>
		appState.mock.scenarios.find((s) => s.id === appState.mock.scenario)?.label ?? appState.mock.scenario;

	/** 点一下切换开/关。运行期间后端也会拒绝（409），这里把错误如实弹出来 */
	const toggleMock = async () => {
		if (isGenerating()) return;
		const result = await actions.setMock({ enabled: !appState.mock.enabled });
		if (!result.ok) void alertMsgbox('切换 mock 失败', result.error ?? '未知错误');
	};

	const applyMockScenario = async (value: string) => {
		if (isGenerating()) return;
		const result = await actions.setMock({ scenario: value });
		if (!result.ok) void alertMsgbox('切换剧本失败', result.error ?? '未知错误');
	};

	/** mock chip 的菜单：开关 + 剧本选择 */
	const openMockMenu = (el: HTMLElement) => {
		openChipMenu(
			[
				{
					type: 'checkbox',
					value: '__toggle__',
					checked: appState.mock.enabled,
					label: '启用内置 mock',
					tooltip: 'LLM 走内置 mock，工具仍真实执行',
				},
				{ type: 'separator' },
				{ type: 'submenu', label: 'mock 剧本', subMenu: scenarioMenu() },
			],
			(value) => {
				if (value === '__toggle__') void toggleMock();
				else void applyMockScenario(value);
			},
			el,
		);
	};

	// #endregion

	// #region 滚动与后端刷新

	/**
	 * 贴底跟随（实现见 `logic/bottomFollow.ts`）。
	 *
	 * ⚠️ 触发点是**内容高度变化**（ResizeObserver），不是 SSE tick：折叠块开合动画、iframe 提交、图片加载、
	 *    run 结束换 ctx …… 都会让内容长高，而且都没有 tick —— 旧实现只在 tick 里滚一次，
	 *    所以「有时候能贴住有时候不能」。
	 */
	let bottomFollow: BottomFollow | undefined;
	const chatAreaRef = (el: HTMLDivElement) => {
		// 聊天 / 图示视图切换会重建这个元素：先把旧容器的监听拆掉，否则两个 effect 会互相打架
		bottomFollow?.dispose();
		bottomFollow = attachBottomFollow(el);
	};
	onCleanup(() => bottomFollow?.dispose());

	/** 切会话 = 换了一整段内容：直接落到最新那条，之后靠跟随保持 */
	let lastFollowedConversationId: string | null = null;
	createEffect(() => {
		const id = appState.activeConversationId ?? '';
		if (id === lastFollowedConversationId) return;
		lastFollowedConversationId = id;
		bottomFollow?.jump();
	});

	// #endregion

	// #region 发送 / 停止 / 回答提问

	/**
	 * 把媒体文件收进待发送区（选择 / 粘贴 / 拖拽共用）。
	 * ⭐ 判类型、判模型能力、**判大小**都在**拿到文件之后**做：一个 ➕ 按钮事先不知道用户会选什么。
	 * 预览用本地 object URL；指纹 / 上传 / 转码由 `MediaTask` 统一编排（chip 与 Msgbox 共用）。
	 */
	const addMediaFiles = (files: File[]) => {
		if (sending()) return;	// 运行中 / 组内都允许加附件（随消息走同一条发送通路，即插话），但 sending 期间不允许
		let blocked: 'image' | 'video' | 'audio' | null = null;
		const oversize: { name: string; kind: 'image' | 'video' | 'audio'; size: number }[] = [];
		const accepted = files.filter((file) => {
			const kind = mediaKindOf(file.type, file.name);
			if (!kind) return false;
			// 组内主会话没有自己的模型：附件按各成员自己的 supports* 过滤，这里不按主会话兜底值误挡
			if (!isGroupMain() && kind === 'image' && !currentModelSupportsImage()) { blocked = 'image'; return false; }
			if (!isGroupMain() && kind === 'video' && !currentModelSupportsVideo()) { blocked = 'video'; return false; }
			if (!isGroupMain() && kind === 'audio' && !currentModelSupportsAudio()) { blocked = 'audio'; return false; }
			// ⭐ 先在这里挡掉：否则会白算一遍指纹、白传一遍字节，最后由 Service 在收字节时拒收
			if (file.size > MEDIA_MAX_BYTES[kind]) {
				oversize.push({ name: file.name, kind, size: file.size });
				return false;
			}
			return true;
		});
		if (blocked === 'image') {
			void FFBoxPopup.show({ message: '当前配置的模型不支持图片输入，请调整模型配置或更换其他模型', level: 2 });
		} else if (blocked === 'video') {
			void FFBoxPopup.show({ message: '当前配置的模型不支持视频输入，请调整模型配置或更换其他模型', level: 2 });
		} else if (blocked === 'audio') {
			void FFBoxPopup.show({ message: '当前配置的模型不支持音频输入，请调整模型配置或更换其他模型', level: 2 });
		} else if (oversize.length) {
			const big = oversize[0];
			const limit = big.kind === 'image' ? '20 MB' : big.kind === 'video' ? '500 MB' : '100 MB';
			const label = big.kind === 'image' ? '图片' : big.kind === 'video' ? '视频' : '音频';
			void FFBoxPopup.show({
				message: oversize.length > 1
					? `有 ${oversize.length} 个文件超过${label} ${limit} 上限（如「${big.name}」${fmtBytes(big.size)}），已跳过。请先压缩或剪短再添加。`
					: `「${big.name}」有 ${fmtBytes(big.size)}，超过${label} ${limit} 上限。请先压缩或剪短再添加。`,
				level: 2,
			});
		}
		if (!accepted.length) return;
		const items: PendingMedia[] = accepted.map((file) => {
			const kind = mediaKindOf(file.type, file.name)!;
			const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
			// ⭐ 指纹 / 上传 / 转码全部收进这一个 handle；chip 只是订阅它的阶段广播
			const task = new MediaTask({
				file,
				name: file.name || `${kind}-${Date.now()}`,
				kind,
				quality: kind === 'image' ? appState.media.imageQuality : kind === 'video' ? appState.media.videoQuality : 'original',
				videoCodec: currentModelVideoCodec(),
			});
			const stopTask = task.subscribe((state) => {
				// idle / error 不在 chip 上留痕迹：idle 随发送清场，error 由提示 / Msgbox 负责
				setMediaTask(id, state.stage === 'idle' || state.stage === 'error' || state.stage === 'waiting' ? null : { stage: state.stage, percent: state.percent });
			});
			return { id, task, previewUrl: URL.createObjectURL(file), stopTask };
		});
		setPendingMedia((prev) => [...prev, ...items]);
	};

	/** 点 ➕：走隐藏的 `<input type=file multiple>`（WebView2 / 远程浏览器都可用）；是否可点由按钮的 disabled 管 */
	const pickMedia = () => {
		mediaInputRef?.click();
	};

	const onMediaInputChange = (e: Event) => {
		const input = e.currentTarget as HTMLInputElement;
		addMediaFiles([...(input.files ?? [])]);
		input.value = '';	// 清空才能再次选同一份
	};

	/** Ctrl+V 粘贴文件：与选择 / 拖拽走同一条队列（纯文本粘贴仍交给 textarea 默认行为） */
	const handlePaste = (e: ClipboardEvent) => {
		const files = [...(e.clipboardData?.items ?? [])]
			.filter((item) => item.kind === 'file' && !!mediaKindOf(item.type, ''))
			.map((item) => item.getAsFile())
			.filter((f): f is File => !!f);
		if (!files.length || sending()) return;
		e.preventDefault();
		addMediaFiles(files);
	};

	/** 拖拽导入：整个聊天界面都是投放区，dragleave 只在真正离开容器时才收起提示 */
	const handleDragOver = (e: DragEvent) => {
		if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
		e.preventDefault();
		e.dataTransfer!.dropEffect = 'copy';
		if (!sending()) setDragActive(true);
	};
	const handleDragLeave = (e: DragEvent) => {
		const container = e.currentTarget as HTMLElement;
		if (!container.contains(e.relatedTarget as Node | null)) setDragActive(false);
	};
	const handleDrop = (e: DragEvent) => {
		e.preventDefault();
		setDragActive(false);
		addMediaFiles([...(e.dataTransfer?.files ?? [])]);
	};

	/** 点缩略图 → 弹 Msgbox 看后端真实转码产物，并可改这一份附件的清晰度（进度与 chip 同源） */
	const openMediaPreview = (index: number) => {
		const item = pendingMedia()[index];
		if (!item) return;
		showMediaPreviewMsgbox({
			conversationId: appState.activeConversationId ?? DRAFT_MEDIA_CONVERSATION_ID,
			task: item.task,
			// 发送中这批媒体已经定稿：只让看不让改（改档位会与已经 ensure 出来的引用脱节）
			locked: sending(),
			onApply: (quality) => { item.task.quality = quality; },
		});
	};

	const removePendingMedia = (index: number) => {
		const removed = pendingMedia()[index];
		if (removed) {
			URL.revokeObjectURL(removed.previewUrl);
			removed.stopTask();	// 退订阶段广播，避免 chip 没了还往登记簿里写
			setMediaTask(removed.id, null);
		}
		setPendingMedia((prev) => prev.filter((_, i) => i !== index));
	};

	/** 清空待发送媒体并回收本地预览 URL */
	const clearPendingMedia = () => {
		setPendingMedia((prev) => {
			for (const media of prev) {
				URL.revokeObjectURL(media.previewUrl);
				media.stopTask();
			}
			return [];
		});
		setMediaProgress({});
	};

	onCleanup(() => {
		for (const media of pendingMedia()) URL.revokeObjectURL(media.previewUrl);
	});

	const handleSend = async () => {
		const text = inputText().trim();
		const media = pendingMedia();
		if ((!text && !media.length) || sending()) return;
		const hasImages = media.some((item) => item.task.kind === 'image');
		const hasVideos = media.some((item) => item.task.kind === 'video');
		const hasAudios = media.some((item) => item.task.kind === 'audio');

		/** 从 store 组装完整的 ModelConfig（给 AgentRunRequest 用） */
		function buildModelConfig(): ModelConfig | null {
			const entry = currentModelEntry();
			if (!entry) return null;
			const { provider, model } = entry;
			const level = thinkingLevelOf(provider.id, model.id);
			return {
				providerId: provider.id,
				modelId: model.id,
				apiFormat: provider.apiFormat,
				baseUrl: provider.baseUrl,
				fullUrl: provider.fullUrl,
				apiKey: provider.apiKey,
				customParams: { ...provider.customParams, ...model.customParams },
				supportsImage: !!model.supportsImage,
				supportsVideo: !!model.supportsVideo,
				supportsAudio: !!model.supportsAudio,
				audioApi: model.audioApi ?? 'input_audio',
				videoCodec: model.videoCodec ?? 'h264',
				// 只有用户显式选过档位才写参数；「默认」= 不传。参数名没填时用 reasoning_effort
				thinking: level ? { param: model.thinking?.param || DEFAULT_THINKING_PARAM, value: level } : undefined,
			};
		}

		// mock 开着时就算没配 provider 也能跑（后端会把请求转给内置 mock）
		const modelConfig = buildModelConfig() ?? (appState.mock.enabled ? MOCK_PLACEHOLDER_MODEL : null);
		// ⚠️ 组内主会话不跑 LLM：模型由各成员会话自己装配，这里的能力校验既多余又会误挡附件
		//    （组内附件按成员各自的 supports* 过滤，主会话没配模型不该拦住用户发言）。
		if (!isGroupMain()) {
			if (!modelConfig) {
				void alertMsgbox('未配置模型', '请先在「设置 → 模型」里配置模型提供商与模型，然后再发起任务。');
				return;
			}
			if (hasImages && !modelConfig.supportsImage) {
				void alertMsgbox('当前模型不支持图片输入', '请到「设置 → 模型」为该模型打开「支持图片输入」，或切换到支持视觉的模型。');
				return;
			}
			if (hasVideos && !currentModelSupportsVideo()) {
				void alertMsgbox('当前模型不支持视频输入', '视频以转码后的 mp4 本体发给模型，请到「设置 → 模型」为该模型打开「支持视频输入」并选择编码。');
				return;
			}
			if (hasAudios && !currentModelSupportsAudio()) {
				void alertMsgbox('当前模型不支持音频输入', '请到「设置 → 模型」为该模型打开「支持音频输入」并选择音频接口。');
				return;
			}
			if (appState.modes.length === 0) {
				void alertMsgbox('没有可用模式', '插件里没有加载到任何模式，请到「设置 → 插件 / 模式」检查插件目录。');
				return;
			}
		}

		// 校验都过了才开始「真的要发」：发送按钮转 loading，期间输入区与 ➕ / 拖拽全部锁住
		setSending(true);
		try {
			let conv = getActiveConversation();
			// 首句：先摆一个裁剪出来的占位标题，随后异步让 LLM 汇总成短句再改名（见下面的独立调用）
			// ⚠️ 子会话排除在外：它的标题是父 Agent 委托时起的，用户直接进来发言也不改 ——「ctx 还没拉回来就抢发」的窗口里 agentCtx 也是空，不能凭它误判成首句把委托标题盖掉。
			const isFirstMessage = !conv?.agentCtx && !conv?.parentConversationId;
			const placeholderTitle = text.slice(0, 20) || (hasVideos ? '视频任务' : hasImages ? '图片任务' : hasAudios ? '音频任务' : '新会话');
			if (!conv) {
				// ⚠️ 会话**到这一刻才真的存在**：空白态期间选的目录（`state.draftFolder`）也是在这里才加进列表 / 写回后端 —— 点了「新建会话」但一个字没发，后端和侧边栏都不会有痕迹。
				const draft = appState.draftFolder;
				let folderId = 'local';
				if (draft) {
					const folder = appState.folders.find((f) => sameFolderPath(f.id, draft.id)) ?? actions.addFolder(draft.id);
					folderId = folder?.id ?? draft.id;
				}
				conv = await actions.createConversation(folderId, placeholderTitle);
				if (!conv) return;
			} else if (isFirstMessage) {
				// 会话还没有跑过 → 用首句当占位标题（旧逻辑用 messages 为空判断，现在等价于「没有 ctx」）
				await actions.renameConversation(conv.id, placeholderTitle);
			}
			const convId = conv.id;

			// 标题 / 描述汇总是一次**独立 LLM 调用**：不 await，发送流程照常起跑，拿到结果后再更新会话元信息。
			// 失败 / 超时一律留着占位标题，绝不影响已经发出的那一轮 run；纯媒体任务没有「第一句话」，也跳过。
			// mock 开着时后端会把请求转给内置假模型（吐不出标题），同样留占位。
			if (isFirstMessage && text.trim() && !appState.mock.enabled && !isGroupMain()) {
				void agentBridge.summarizeConversationTitle(convId, {
					text,
					modeId: appState.chatConfig.modeId,
					model: modelConfig ?? undefined,
				}).then((result) => {
					if (!result.ok || !result.title) return;
					// 异步回来的这段时间里用户可能已经手动改过名，别把它盖掉
					const current = appState.conversations.find((item) => item.id === convId);
					if (!current || current.title !== placeholderTitle) return;
					void actions.applyConversationSummary(convId, result.title, result.description ?? '');
				});
			}

			// 会话所属的文件夹就是它的工作目录：「本地」没有 path，等于不传，
			// 由后端回退到 process.cwd()。文件夹改过之后，下一轮 run 自动用新目录。
			const runningDir = appState.folders.find((f) => f.id === conv.folderId)?.path;

			/**
			 * 每条媒体三步：判重（prepare）→ 缺字节才上传（upload 只收字节）→ 转码（再 prepare）。
			 * ⭐ 全部走 `task.ensure()` —— 与预览 Msgbox 同一个 handle：同会话同档位已在飞就等同一个 Promise，进度也来自同一次广播（所以上传中点预览不会重传一份，两边状态完全同步）。
			 * ⚠️ 不能传本地路径：前端连的可能是另一台机器上的 Service（保留远程连接能力）。
			 */
			// ⭐ 按待发送队列的顺序 push，数组顺序就是用户在输入框里的添加顺序（可混排），后端照此铺开
			const attachmentRefs: LlmAttachmentRef[] = [];
			for (const item of media) {
				const result = await item.task.ensure(convId);
				if (!result.ok) {
					void alertMsgbox('媒体准备失败', `${item.task.name}：${result.error ?? '未知错误'}`);
					return;	// 输入文本与待发送媒体都保留，让用户重试
				}
				if (result.attachment) attachmentRefs.push(result.attachment);
			}

			setInputText('');
			clearPendingMedia();
			// 用户自己发的消息必须让他看见：哪怕刚才滚上去读历史，也重新贴住底部（之后靠跟随保持）
			bottomFollow?.jump();
			// 每轮开始清掉上一轮的折叠记录：根实例是永续的，不清会串到新轮次的同名块上（见块渲染区的说明）
			// openState.reset();
			prevTree = null;
			// 「发起 / 停止 / 回答」全在 runController 里，这里只负责把 UI 上的东西（输入文本、模型配置、工作目录）交给它
			// 组内主会话走 handleGroupRun：后端只取正文 / 附件，模式 / 模型 / 参数 / chatConfig 一概不读，
			// 所以这些字段都不下发（model 只为满足 AgentRunRequest 的形状留一个占位）。
			const groupMain = isGroupMain();
			void startRun({
				conversationId: convId,
				userMessage: text,
				modeId: groupMain ? '' : appState.chatConfig.modeId,
				runningDir: groupMain ? undefined : runningDir,
				model: groupMain ? MOCK_PLACEHOLDER_MODEL : modelConfig!,
				attachments: attachmentRefs,
				params: groupMain ? undefined : runParams(),
				chatConfig: groupMain ? undefined : appState.chatConfig,	// 本轮生效的聊天配置随 run 一起提交，后端固化进该会话的 ctx.json
			});
		} finally {
			setSending(false);
		}
	};

	const handleKeyDown = (e: KeyboardEvent) => {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			void handleSend();
		}
	};

	// #endregion

	/**
	 * 折叠块的开关状态（思考 / 工具卡 / 反思 / 子 Agent 共用一套）。
	 *
	 * 投影每次重算都会**重建块对象**（流式期间每来一个增量就重算一次），DOM 上的块会被换掉，不把用户的意愿记在这里就会被弹回去。
	 * ⚠️ 只记「用户点过」的：默认该不该展开由 RenderTree 现算（只有最后一组展开），写进记录就等于把它钉死，见 `RenderTree/openState.ts`。
	 */
	const openState = createOpenState();

	return (
		<div class={styles.mainContent} ondragover={handleDragOver} ondragleave={handleDragLeave} ondrop={handleDrop}>
			{/* 拖拽文件进聊天界面时的投放提示（覆盖整个视图，不拦截 drop） */}
			<Show when={dragActive()}>
				<div class={styles['drop-overlay']}>
					<div class={styles['drop-hint']}>松开即可添加图片 / 视频 / 音频</div>
				</div>
			</Show>
			{/* 会话头部：标题 + 面包屑 + 状态 / 操作 */}
			<div class={styles.header}>
				<div class={styles['session-title-block']}>
					<div class={styles['session-title']}>{conversationTitle()}</div>
					<div class={styles['session-breadcrumb']}>
						<span class={styles['breadcrumb-item']}>{currentFolderDisplay()}</span>
						<Show when={extraInfo()}>
							<span class={styles['breadcrumb-sep']}>/</span>
							<span class={styles['breadcrumb-item']}>{extraInfo()}</span>
						</Show>
					</div>
				</div>

				<div class={styles['session-actions']}>
					<Show
						when={runStatus() === 'running'}
						fallback={
							<Show when={runStatus() === 'waiting'}>
								{/* 等客户端响应（ask_user 等）：跟侧边栏的闪烁同一个语义 —— 需要你动手，所以是绿的 */}
								<span class={`${styles['session-status']} ${styles['is-waiting']}`}>等待输入</span>
							</Show>
						}
					>
						<span class={`${styles['session-status']} ${styles['is-running']}`}>
							<span class={styles['session-status-dot']} />
							运行中
						</span>
					</Show>

					<Show when={isAlive()}>
						<button class={styles['session-btn']} onclick={() => void stopRun()}>
							停止
						</button>
					</Show>

					<button
						class={styles['session-icon-btn']}
						title="更多"
						aria-label="更多"
						onclick={(e) => openSessionMenu(e.currentTarget)}
					>
						<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor">
							<circle cx="2.4" cy="7" r="1.4" />
							<circle cx="7" cy="7" r="1.4" />
							<circle cx="11.6" cy="7" r="1.4" />
						</svg>
					</button>
				</div>
			</div>

			{/* 运行进度条：2px 底槽常驻，在飞时跑一段不确定进度 */}
			<div class={styles.progressTrack}>
				<Show when={isGenerating()}>
					<div class={styles['progress-bar']} />
				</Show>
			</div>

			{/* 聊天区域 */}
			<div class={styles.chatArea} ref={chatAreaRef}>
				<Show when={!renderTree()}>
					<div class={styles.emptyState}>
						<h2>{getTimeString(new Date(clockNow()), false)}</h2>
						<MTGlogo class={styles.logo} />
						<p>请小心间隙！Please Mind The Gap！嘟嘟嘟嘟嘟嘟嘟嘟嘟嘟嘟嘟📢</p>
					</div>
				</Show>

				<Show when={appState.ui.viewMode === 'chat' && renderTree()}>
					<div
						class={styles.messageList}
						ref={(el) => {
							// 以下代码用于性能测试。不需要时可整个都去掉
							let domMutations = 0;
							let lastLogTime = 0;
							const obs = new MutationObserver((mutations) => {
								for (const m of mutations) domMutations += m.addedNodes.length + m.removedNodes.length;
								const now = performance.now();
								if (now - lastLogTime >= 50) {
									console.log(`[dom-mutations] diff=${ENABLE_RENDER_TREE_DIFF} mutations=${domMutations}`);
									lastLogTime = now;
								}
							});
							obs.observe(el, { childList: true, subtree: true });
							onCleanup(() => obs.disconnect());
						}}
					>
						{/* 任务清单已移到右侧栏（RightSidebar），这里不再渲染面板 —— 2026-09-17
						    用户反馈「找不到任务清单」，根因之一是它埋在聊天消息列表顶部、默认还折叠着。 */}
						{/* 转写：根实例直接内联渲染，让 <For> 持久化以支持 reconciliation
						    （AGENT 头插在用户发言之后，运行摘要贴在最下面） */}
						<RenderTreeView
							// 外层 <Show when={... && renderTree()}> 已保证非空
							tree={renderTree()!}
							openState={openState}
							convId={appState.activeConversationId ?? ''}
						/>

						{/* 调用 / 传输层即时错误：这类错误没进 ctx，重拉也带不出来 */}
						<Show when={runError()}>
							<div class={styles['agent-block-error']}>
								<span>✗</span>
								<span>{runError()}</span>
							</div>
						</Show>

						<Show when={isGenerating()}>
							<div class={styles['agent-reply']}>
								<span style={{ display: 'inline-flex', gap: '4px', padding: '6px 0' }}>
									<span class={styles.typingDot} style={{ animation: `${styles.typing} 1.4s infinite` }}>●</span>
									<span class={styles.typingDot} style={{ animation: `${styles.typing} 1.4s infinite 0.2s` }}>●</span>
									<span class={styles.typingDot} style={{ animation: `${styles.typing} 1.4s infinite 0.4s` }}>●</span>
								</span>
							</div>
						</Show>
					</div>
				</Show>

				{/* 图示模式 */}
				<Show when={appState.ui.viewMode === 'diagram'}>
					<DiagramView />
				</Show>
			</div>

			{/* 输入区域 */}
			<div class={styles.inputArea}>
				<div class={styles.inputWrapper}>
					<textarea
						placeholder={canInterject()
							? inDiscussionGroup()
								? '讨论进行中：发送会作为中途插话写入所有会话，不打断当前发言'
								: '运行中：发送会作为中途插话追加进上下文，不打断当前回复'
							: placeholderQuote()}
						value={inputText()}
						oninput={(e) => setInputText(e.currentTarget.value)}
						onkeydown={handleKeyDown}
						onpaste={handlePaste}
						readonly={sending()}
						rows={1}
					/>

					{/* 一个选择框通吃三种媒体；选完由 mediaKindOf 判类型，不在这里分流 */}
					<input
						ref={mediaInputRef}
						type="file"
						accept="image/*,video/*,audio/*"
						multiple
						style={{ display: 'none' }}
						onchange={onMediaInputChange}
					/>

					{/* 待发送的媒体：本地 object URL 出缩略图；点缩略图弹 Msgbox 调清晰度 */}
					<Show when={pendingMedia().length > 0}>
						<div class={styles.attachmentList}>
							<For each={pendingMedia()}>{(item, index) => {
								const media = item.task;
								const task = () => mediaProgress()[item.id];
								/** 状态文案直接顶掉文件名（chip 只有 28px 缩略图，塞不进去） */
								const label = () => {
									const current = task();
									if (!current) return media.name;
									if (current.stage === 'hash') return `指纹 ${current.percent ?? 0}%`;
									if (current.stage === 'upload') return `上传 ${current.percent ?? 0}%`;
									return media.kind === 'audio' ? '读取时长…' : media.kind === 'image' ? '压缩中…' : '转码中…';
								};
								return (
									<span class={styles['attachment-chip']} classList={{ [styles['is-busy']]: !!task() }} title={`${media.name} · 点击预览`}>
										<button class={styles['attachment-thumb-btn']} title="预览" onclick={() => openMediaPreview(index())}>
											<Show when={media.kind === 'image'}>
												<img class={styles['attachment-thumb']} src={item.previewUrl} alt={media.name} />
											</Show>
											<Show when={media.kind === 'video'}>
												<video class={styles['attachment-thumb']} src={item.previewUrl} muted preload="metadata" />
											</Show>
											<Show when={media.kind === 'audio'}>
												<span class={styles['attachment-audio-icon']} aria-hidden="true">♫</span>
											</Show>
											{/* 缩略图底部 2px：有百分比按宽度走，转码中跑不确定动画 */}
											<Show when={task()}>
												<span class={styles['attachment-progress']}>
													<span
														class={styles['attachment-progress-fill']}
														classList={{ [styles['is-indeterminate']]: task()!.percent === null }}
														style={task()!.percent === null ? undefined : { width: `${task()!.percent}%` }}
													/>
												</span>
											</Show>
										</button>
										<span class={styles['attachment-name']}>{label()}</span>
										<button
											class={styles['attachment-remove']}
											title="移除附件"
											disabled={sending()}
											onclick={() => removePendingMedia(index())}
										>
											×
										</button>
									</span>
								);
							}}</For>
						</div>
					</Show>

					<div class={styles.inputToolbar}>
						<div class={styles.left}>
							<button
								class={`${styles.toolButton} ${styles['add-media-chip']}`}
								title="添加图片 / 视频 / 音频，也可以直接拖进窗口"
								disabled={sending()}
								onclick={pickMedia}
							>
								<span class={styles['ctx-chip-text']}>➕</span>
							</button>
						</div>

						<div class={styles.middle}>
							{/* 运行文件夹 */}
							<button
								class={styles.toolButton}
								title="运行文件夹（决定 Agent 的工作目录）"
								disabled={configLocked()}
								onclick={(e) => openChipMenu(folderMenu(), onFolderChange, e.currentTarget)}
							>
								<FolderChipIcon />
								<span class={styles['ctx-chip-text']}>{currentFolderDisplay()}</span>
							</button>

							{/* 运行模式 */}
							<button
								class={styles.toolButton}
								title="运行模式"
								disabled={configLocked()}
								onclick={(e) => openChipMenu(modeMenu(), applyMode, e.currentTarget)}
							>
								<span class={styles['ctx-chip-text']}>{currentModeLabel()}</span>
							</button>

							{/* 模型 */}
							<button
								class={styles.toolButton}
								title="选择模型"
								disabled={configLocked()}
								onclick={(e) => openChipMenu(modelMenu(), applyModel, e.currentTarget)}
							>
								<span class={styles['ctx-chip-text']}>{currentModelDisplay()}</span>
							</button>

							{/* 工具安全性（全局开关：与模式无关，所有插件共用） */}
							<button
								class={`${styles.toolButton} ${styles['safety-chip']}`}
								classList={{
									[styles['is-danger']]: effectiveSafety() === 'off',
									[styles['is-warn']]: effectiveSafety() === 'readonly-strict' || effectiveSafety() === 'readonly-smart',
								}}
								disabled={configLocked()}
								title="工具安全性：换模式不影响它；组内主会话改它会同步到每个成员，讨论在跑时不可改"
								onclick={(e) => openChipMenu(safetyMenu(), applySafety, e.currentTarget)}
							>
								<span class={styles['ctx-chip-text']}>{safetyLabel()}</span>
							</button>

							<For each={paramControls()}>
								{(control) => (
									<button
										class={`${styles.toolButton} ${styles['param-chip']}`}
										title={control.description ?? `${control.label}（覆盖变量 ${control.key}）`}
										disabled={configLocked()}
										onclick={(e) => openParamMenu(control, e.currentTarget)}
									>
										<span class={styles['param-chip-label']}>{control.label}</span>
										<span class={styles['param-chip-value']}>{paramLabel(control)}</span>
										<Show when={isOverridden(control)}>
											<span
												class={styles['param-chip-star']}
												title="这一档承诺的配置被后面的参数改过（表单里越靠后优先级越高）"
											>
												*
											</span>
										</Show>
									</button>
								)}
							</For>

							{/* 讨论组最大轮数：组级设置，只在主会话出现，不参与成员配置的聚合 / 混合 */}
							<Show when={isGroupMain()}>
								<button
									class={styles.toolButton}
									title="讨论组最大轮数（组级设置，讨论在跑时不可改）"
									disabled={configLocked()}
									onclick={(e) => openChipMenu(maxRoundsMenu(), applyMaxRounds, e.currentTarget)}
								>
									<span class={styles['ctx-chip-text']}>{groupMaxRounds()} 圈</span>
								</button>
							</Show>

							{/* 内置 mock（开发用） */}
							<button
								class={`${styles.toolButton} ${styles['mock-chip']}`}
								classList={{ [styles['is-on']]: appState.mock.enabled }}
								title="内置 mock：LLM 走假模型，工具仍真实执行"
								disabled={configLocked()}
								onclick={(e) => openMockMenu(e.currentTarget)}
							>
								<span class={styles['ctx-chip-text']}>
									{appState.mock.enabled ? `mock · ${currentScenarioLabel()}` : 'mock 关'}
								</span>
							</button>

						</div>

					<div class={styles.right}>
						{/* 手动压缩上下文：会话空闲时用一次 LLM 调用生成交接总结，聊天记录仍完整保留 */}
						<button
							class={styles.toolButton}
							title="压缩上下文：用一次 LLM 调用生成交接总结，之后模型只从这份总结继续；界面上的历史消息仍完整保留"
							disabled={configLocked() || canInterject() || compressing() || !getActiveConversation()?.agentCtx}
							onclick={() => void handleCompress()}
						>
							<span class={styles['ctx-chip-text']}>{compressing() ? '压缩中…' : '压缩上下文'}</span>
						</button>

						{/* 上下文用量：发送按钮左边。普通会话 / 组内成员显示自己的根 Agent，讨论组主会话显示用量最高的成员；悬停弹出明细 */}
							<Show when={contextUsage().length > 0}>
								<div class={styles.ctxUsage}>
									<div class={styles.popup}>
										<div class={`${styles.title} ${styles.row}`}>
											{/* 上下文用量算法：上次主链请求的输入 + 输出 + 之后新增消息 */}
											{isGroupMain() ? '各成员会话的上下文用量' : '上下文用量'}
										</div>
										<For each={contextUsage()}>{(row) => (
											<div
												class={styles.row}
												style={{ 'padding-left': `${Math.min(row.depth, 4) * 12}px` }}
											>
												<span class={styles.name} title={row.agentName}>
													{row.label ?? (row.depth === 0 ? '根 Agent' : row.agentName)}
												</span>
												<span class={styles.count}>
													{row.estimated ? '≈' : ''}{fmtTokens(row.tokens)}{row.limit ? ` / ${fmtTokens(row.limit)}` : ''}
												</span>
												<span
													class={styles.percent}
													classList={{ [styles['is-warn']]: !!row.percent && row.percent >= 80 }}
												>
													{percentText(row.percent)}
												</span>
											</div>
										)}</For>
									</div>
									<button
										class={styles.toolButton}
										title={isGroupMain() ? '讨论组主会话：显示用量最高的成员；悬停可看全部成员' : '根 Agent 的上下文占用；悬停可看每个子 Agent'}
									>
										<span class={styles['ctx-chip-text']}>
											{isGroupMain() ? `${chipContextUsage()!.label} ` : ''}{chipContextUsage()!.estimated ? '≈' : ''}{fmtTokens(chipContextUsage()!.tokens)} · {percentText(chipContextUsage()!.percent)}
										</span>
									</button>
								</div>
							</Show>

							<button
								class={styles['input-send-btn']}
								classList={{ [styles['is-busy']]: sending() }}
								title={sending() ? '正在准备媒体…' : canInterject() ? '发送（作为中途插话，不打断当前运行）' : '发送'}
								onclick={() => void handleSend()}
								disabled={sending() || (!inputText().trim() && !pendingMedia().length)}
							>
								<Show when={sending()} fallback={<SendIcon />}>
									<span class={styles['send-spinner']} />
								</Show>
							</button>
							<Show when={isGenerating()}>
								<button
									class={styles['input-stop-btn']}
									title="停止生成"
									onclick={() => void stopRun()}
								>
									<StopIcon />
								</button>
							</Show>
						</div>
					</div>
				</div>

				<div class={styles['input-hint']}>{sending() ? '正在发送…' : canInterject() ? 'enter 插话 · shift + enter 换行 · esc 中断运行' : 'enter 发送 · shift + enter 换行 · esc 中断运行'}</div>
			</div>
		</div>
	);
}

// #endregion