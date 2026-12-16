/**
 * 侧边栏组件（设计稿：新建会话按钮 + 会话列表 + 底部运行时状态）
 *
 * 分组沿用既有语义：一个「文件夹」= 一个工作目录，`id` 就是路径，
 * 显示名由 `folderLabel()` 现算（Folder 没有 name 字段）。
 */

import { createSignal, createMemo, createEffect, on, For, Show, Switch, Match } from 'solid-js';
import { state, actions, isConversationAlive, isConversationUnread, hasPermission, serviceOriginLabel } from '@mainview/stores';
import { showMenu, alertMsgbox, confirmMsgbox, type MenuItem } from '@mainview/bridges/ffboxBridge';
import { addFolderViaDialog, newConversation } from '@mainview/logic/appCommands';
import { disconnect, reconnect } from '@mainview/logic/authController';
import { useTooltip } from 'ffbox-ui';
import Collapsible from '@mainview/components/Collapsible';
import { folderLabel, getTimeString } from '@shared/utils';
import type { ConversationSort, UIConversation } from '@mainview/stores';
import type { DiscussionGroup, Folder } from '@shared/agent';
import GroupPicker, { type GroupPickerRequest } from './GroupPicker';
import styles from './Sidebar.module.css';

// ⚠️ 「哪个会话还活着」由后端经 ConversationMeta.runStatus（三态）给，前端按会话自己读，
//   状态标记的三种样子（见 Sidebar.module.css）：
//     running  → 主题色常亮（正在产出）
//     waiting  → 主题色 → 灭 → 绿 → 灭 循环闪烁（需要客户端响应：ask_user，将来的沙箱确认等）
//     unread   → 绿色常亮（跑完了但你还没点开看，点开即清）
//   未读与运行态正交：会话还活着时不显示绿点。

// #region 图标

function ChevronIcon(props: { open: boolean }) {
	return (
		<svg
			width="11" height="11" viewBox="0 0 11 11"
			fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"
			style={{ transform: props.open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s' }}
		>
			<polyline points="2.2 4 5.5 7.3 8.8 4" />
		</svg>
	);
}

function NewIcon() {
	return (
		<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
			<line x1="7" y1="2.6" x2="7" y2="11.4" />
			<line x1="2.6" y1="7" x2="11.4" y2="7" />
		</svg>
	);
}

function SearchIcon() {
	return (
		<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
			<circle cx="6.2" cy="6.2" r="4.2" />
			<line x1="9.4" y1="9.4" x2="12.2" y2="12.2" />
		</svg>
	);
}

/** 列表选项：三行递短 + 一个节点，对应设计稿的「排序筛选」图标 */
function ListOptionsIcon() {
	return (
		<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round">
			<line x1="2" y1="4.2" x2="12" y2="4.2" />
			<line x1="2" y1="7.6" x2="9.4" y2="7.6" />
			<line x1="2" y1="11" x2="6.8" y2="11" />
			<circle cx="11.2" cy="7.6" r="1.3" fill="currentColor" stroke="none" />
		</svg>
	);
}

function SettingsIcon() {
	return (
		<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
			<circle cx="12" cy="12" r="3" />
			<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
		</svg>
	);
}

function EnterIcon() {
	return (
		<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
			<polyline points="4.4 3.2 7.6 6 4.4 8.8" />
		</svg>
	);
}

function TrashIcon() {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
			<polyline points="3 6 5 6 21 6" />
			<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
		</svg>
	);
}

// #endregion

// #region 时间短标签

/**
 * 列表右侧的时间：今天给 HH:mm，昨天给「昨天」，一周内给「Nd」，更早给 MM-DD。
 * 设计稿用的就是这种短形式（09:41 / 2d），比完整时间戳省地方。
 */
function compactTime(timestamp: number): string {
	const d = new Date(timestamp);
	const now = new Date();
	const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();	// 今天 0 时
	if (timestamp >= dayStart && timestamp <= now.getTime()) {
		return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
	} else if (timestamp > now.getTime()) {
		return '未来';
	}
	const dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const days = Math.floor((dayStart - dStart) / 86400000);
	if (days === 1) return '昨天';
	if (days < 7) return `${days} 天前`;
	return `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SORT_OPTIONS: Array<{ id: ConversationSort; label: string }> = [
	{ id: 'updated', label: '按更新时间' },
	{ id: 'created', label: '按创建时间' },
	{ id: 'title', label: '按名称' },
];

/** 侧栏顶层条目：文件夹与讨论组共用一张列表，按同一套排序键排在一起 */
type SidebarContainer =
	| { kind: 'folder'; id: string; folder: Folder }
	| { kind: 'group'; id: string; group: DiscussionGroup };

// #endregion

// #region 讨论组行

/**
 * 组内会话行（主会话 / 成员共用）：比普通会话行多一个身份徽章（「主」/「会话 A」），
 * 状态标记 / 悬浮提示 / 右键菜单与普通行同一套。成员显示名来自组数据（入组时分配），标题仍是会话自己的。
 */
function GroupConversationRow(props: { conv: UIConversation; badge: string; onMenu: (el: HTMLElement, conv: UIConversation) => void }) {
	return (
		<div
			class={styles.treeItem}
			classList={{
				[styles.active]: state.activeConversationId === props.conv.id,
				[styles['is-running']]: props.conv.runStatus === 'running',
				[styles['is-waiting']]: props.conv.runStatus === 'waiting',
				[styles['is-unread']]: !isConversationAlive(props.conv) && isConversationUnread(props.conv.id),
			}}
			onclick={() => actions.setActiveConversation(props.conv.id)}
			oncontextmenu={(e) => {
				e.preventDefault();
				e.stopPropagation();	// 外层折叠块自己也挂了右键菜单（组菜单），不拦会同时弹出两个
				props.onMenu(e.currentTarget, props.conv);
			}}
			{...useTooltip([
				`${props.badge}｜${props.conv.title}`,
				props.conv.description || '',
				`更新：${getTimeString(new Date(props.conv.updatedAt), false)}`,
			].filter(Boolean).join('\n'), 'tr')}
		>
			<span class={styles['tree-item-marker']} />
			<span class={styles.treeItemBadge}>{props.badge}</span>
			<span class={styles['tree-item-title']}>{props.conv.title}</span>
			<span class={styles['tree-item-time']}>{compactTime(props.conv.updatedAt)}</span>
		</div>
	);
}

// #endregion

// #region 组件

export default function Sidebar() {
	const [expandedFolders, setExpandedFolders] = createSignal<Set<string>>(new Set(['local']));
	const [searchText, setSearchText] = createSignal('');
	const [showSearch, setShowSearch] = createSignal(false);

	/** 侧边栏折叠 / 展开时展示过渡动画，过渡完毕后取消效果 */
	const [isToggling, setIsToggling] = createSignal(false);
	createEffect(on(
		() => state.ui.leftSidebarCollapsed,
		() => {
			setIsToggling(true);
			setTimeout(() => setIsToggling(false), 300);
		},
	));

	const serviceVersion = createMemo(() => {
		const h = state.serviceHealth;
		if (!h) return '';
		return `${h.build.gitCommit}`;
	});

	/**
	 * 悬浮提示：构建 / 运行信息 + 这次连的是谁、服务是谁起的。
	 * 第一行给的是接入地址（spawn 的会缀「已托管」），比「接入的现有服务」这种描述更好定位问题。
	 */
	const serviceTooltipContent = createMemo(() => {
		const h = state.serviceHealth;
		const lines = [
			`服务地址: ${serviceOriginLabel()}`,
			`登录用户: ${state.auth.username || '(管理员)'}`,
		];
		if (!h) {
			lines.unshift('服务未连接');
			return lines.join('\n');
		}
		const buildType = h.build.isDev ? '开发' : '生产';
		const buildTime = getTimeString(new Date(h.build.buildTime), false);
		const startedAt = getTimeString(new Date(h.startedAt), false);
		return [
			...lines,
			`通道: ${h.channel}`,
			`PID: ${h.pid}　端口: ${h.port}`,
			`构建: ${h.build.gitCommit} (${buildType})`,
			`构建时间: ${buildTime}`,
			`启动时间: ${startedAt}`,
		].join('\n');
	});

	/**
	 * 运行时状态行点开的菜单：断开 / 重连（FFBox 是关标签页 = 断开，MTG 单连接没有标签页，
	 * 所以把这个动作挂到状态行上）。「用户管理」只有拿到权限才出现。
	 */
	const openConnectionMenu = (el: HTMLElement) => {
		const menu: MenuItem[] = [
			{ type: 'normal', value: 'reconnect', label: '重新连接', onClick: () => void reconnect() },
			{ type: 'normal', value: 'disconnect', label: '断开连接', onClick: () => void disconnect() },
			...(hasPermission('userManagement')
				? [
					{ type: 'separator' as const },
					{ type: 'normal' as const, value: 'users', label: '用户管理…', onClick: () => actions.openSettings('用户管理') },
				]
				: []),
		];
		const rect = el.getBoundingClientRect();
		showMenu({
			menu,
			type: 'action',
			triggerRect: { xMin: rect.left, yMin: rect.top, xMax: rect.right, yMax: rect.bottom },
		});
	};

	const toggleFolder = (id: string) => {
		setExpandedFolders((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	/** 折叠 / 展开全部分组 */
	const setAllFoldersExpanded = (expanded: boolean) => {
		setExpandedFolders(expanded ? new Set(state.folders.map((f) => f.id)) : new Set<string>());
	};

	/** 列表选项菜单：加目录 + 排序 + 折叠全部（都挂在这个图标上，表头保持干净） */
	const openListOptions = (el: HTMLElement) => {
		const menu: MenuItem[] = [
			{ type: 'normal', value: 'add-folder', label: '添加工作目录…', onClick: () => void addFolderViaDialog() },
			{ type: 'separator' },
			{
				type: 'submenu',
				label: '排序方式',
				subMenu: SORT_OPTIONS.map((item) => ({
					type: 'radio',
					value: item.id,
					checked: state.ui.conversationSort === item.id,
					label: item.label,
					onClick: () => actions.setConversationSort(item.id),
				})),
			},
			{ type: 'separator' },
			{ type: 'normal', value: 'expand-all', label: '展开全部分组', onClick: () => setAllFoldersExpanded(true) },
			{ type: 'normal', value: 'collapse-all', label: '折叠全部分组', onClick: () => setAllFoldersExpanded(false) },
		];
		const rect = el.getBoundingClientRect();
		showMenu({
			menu,
			type: 'action',
			triggerRect: { xMin: rect.left, yMin: rect.bottom, xMax: rect.right, yMax: rect.bottom },
		});
	};

	/**
	 * 会话右键菜单：重新生成标题和描述 + 组相关的出入组动作 + 删除。
	 *
	 * ⚠️ 主会话那一行**不能给普通的「删除会话」**：后端删主会话 = 删整组（成员全部释放），跟界面上写的「删除会话」完全不是一回事。这里按组的两档删除明说清楚。
	 */
	const openConversationMenu = (el: HTMLElement, conv: UIConversation) => {
		const isGroupMain = !!conv.groupId && conv.groupRole === 'main';
		const menu: MenuItem[] = [
			{
				type: 'normal',
				value: 'regenerate-summary',
				label: '重新生成标题和描述',
				onClick: () => void actions.regenerateConversationSummary(conv.id).then((ok) => {
					if (!ok) void alertMsgbox('重新生成失败', '没能拿到模型汇总结果，标题与描述保持原样。');
				}),
			},
			...(conv.groupId && conv.groupRole === 'member'
				? [{
					type: 'normal' as const,
					value: 'leave-group',
					label: '移出讨论组',
					onClick: () => void actions.leaveGroup(conv.id).then((result) => {
						if (!result.ok) void alertMsgbox('移出失败', result.error ?? '后端拒绝了这次操作');
					}),
				}]
				: []),
			{ type: 'separator' },
			...(isGroupMain
				? [
					{
						type: 'normal' as const,
						value: 'dissolve-group',
						label: '解散讨论组（删除主会话）',
						onClick: () => void confirmMsgbox('解散讨论组', '成员将全部移出，主会话与讨论组一起删除。成员会话与各自的历史保留。此操作不可撤销。', '解散', 'primary').then((ok) => {
							if (!ok) return;
							void actions.dissolveGroup(conv.groupId as string).then((result) => {
								if (!result.ok) void alertMsgbox('解散失败', result.error ?? '后端拒绝了这次操作');
							});
						}),
					},
					{
						type: 'normal' as const,
						value: 'delete-group',
						label: '完全删除讨论组（含成员会话）',
						onClick: () => void confirmMsgbox('完全删除讨论组', '主会话与全部成员会话都会被删除（各会话的历史与目录一起没）。此操作不可撤销。', '完全删除').then((ok) => {
							if (!ok) return;
							void actions.deleteGroup(conv.groupId as string).then((result) => {
								if (!result.ok) void alertMsgbox('删除失败', result.error ?? '后端拒绝了这次操作');
							});
						}),
					},
				]
				: [{ type: 'normal' as const, value: 'delete', label: '删除会话', onClick: () => { void actions.deleteConversation(conv.id); } }]),
		];
		const rect = el.getBoundingClientRect();
		showMenu({
			menu,
			type: 'action',
			triggerRect: { xMin: rect.left, yMin: rect.top, xMax: rect.right, yMax: rect.bottom },
		});
	};

	// ---- 讨论组（v4）----

	const [groupPicker, setGroupPicker] = createSignal<GroupPickerRequest | null>(null);
	/** 展开的组 id（默认全部折叠：顶层列表里组和文件夹平级，只占一行才看得清整体；点小三角展开） */
	const [expandedGroups, setExpandedGroups] = createSignal<Set<string>>(new Set());
	const toggleGroup = (id: string) => {
		setExpandedGroups((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	/**
	 * 组右键菜单：三档生死分开列，别混成一个「删除」——
	 * ① 移出全部成员：只拆人，主会话与组都留着（空组，之后还能再加）；
	 * ② 解散讨论组：拆人 + 删主会话 + 删组，成员会话与历史保留；
	 * ③ 完全删除：连成员会话一起删（各自历史与目录一起没），不可撤销。
	 */
	const openGroupMenu = (el: HTMLElement, group: DiscussionGroup) => {
		const count = group.members.length;
		const runGroupAction = (action: () => Promise<{ ok: boolean; error?: string }>, failTitle: string) => {
			void action().then((result) => {
				if (!result.ok) void alertMsgbox(failTitle, result.error ?? '后端拒绝了这次操作');
			});
		};
		const menu: MenuItem[] = [
			{ type: 'normal', value: 'join', label: '添加会话…', onClick: () => { setGroupPicker({ mode: 'join', groupId: group.id }); } },
			{ type: 'separator' },
			{
				type: 'normal',
				value: 'clear-members',
				label: '移出全部成员',
				disabled: count === 0,
				onClick: () => void confirmMsgbox('移出全部成员', `组内 ${count} 个成员会话将全部移出，各自回到普通会话列表并保留历史。主会话与讨论组保留，之后还能再加入会话。`).then((ok) => {
					if (ok) runGroupAction(() => actions.removeAllMembers(group.id), '移出失败');
				}),
			},
			{
				type: 'normal',
				value: 'dissolve',
				label: '解散讨论组',
				onClick: () => void confirmMsgbox('解散讨论组', `成员将全部移出，主会话与讨论组一起删除。成员会话与各自的历史保留。此操作不可撤销。`, '解散', 'primary').then((ok) => {
					if (ok) runGroupAction(() => actions.dissolveGroup(group.id), '解散失败');
				}),
			},
			{
				type: 'normal',
				value: 'delete-group',
				label: '完全删除讨论组',
				onClick: () => void confirmMsgbox('完全删除讨论组', `主会话与 ${count} 个成员会话都会被删除（各会话的历史与目录一起没）。此操作不可撤销。`, '完全删除').then((ok) => {
					if (ok) runGroupAction(() => actions.deleteGroup(group.id), '删除失败');
				}),
			},
		];
		const rect = el.getBoundingClientRect();
		showMenu({
			menu,
			type: 'action',
			triggerRect: { xMin: rect.left, yMin: rect.top, xMax: rect.right, yMax: rect.bottom },
		});
	};

	// 会话按 folderId 分组（createMemo 确保 Solid 追踪 state.conversations 变化）；组内会话从普通列表消失，归到上面的讨论组区
	const conversationsByFolder = createMemo(() => {
		const map = new Map<string, typeof state.conversations>();
		for (const conversation of state.conversations) {
			if (conversation.groupId) continue;
			const list = map.get(conversation.folderId) || [];
			list.push(conversation);
			map.set(conversation.folderId, list);
		}
		return map;
	});

	// 某文件夹下过滤+排序后的会话（createMemo 返回响应式数组，供 <For> 追踪）
	const conversationsInFolder = (folderId: string) =>
		createMemo(() => {
			const map = conversationsByFolder();
			const items = map.get(folderId) || [];
			const s = searchText().toLowerCase();
			const filtered = s ? items.filter((c) => c.title.toLowerCase().includes(s)) : items;
			const sort = state.ui.conversationSort;
			return [...filtered].sort((a, b) => {
				if (sort === 'created') return b.createdAt - a.createdAt;
				if (sort === 'title') return a.title.localeCompare(b.title, 'zh-Hans-CN');
				return b.updatedAt - a.updatedAt;
			});
		});

	const sidebarContainers = createMemo<SidebarContainer[]>(() => {
		const conversationById = new Map(state.conversations.map((c) => [c.id, c]));
		/**
		 * 文件夹本身没有时间字段（不落盘）：创建时间取目录内**最早**的一条会话，更新时间取**最新**的一条；
		 * 讨论组同理，创建时间用组自己的，更新时间取主会话 + 成员会话里最新的一条。
		 * 两者与文件夹一起按当前排序键排序，合成同一张顶层列表。
		 */
		const folderTimes = new Map<string, { createdAt: number; updatedAt: number }>();
		for (const conv of state.conversations) {
			const times = folderTimes.get(conv.folderId);
			if (!times) folderTimes.set(conv.folderId, { createdAt: conv.createdAt, updatedAt: conv.updatedAt });
			else {
				times.createdAt = Math.min(times.createdAt, conv.createdAt);
				times.updatedAt = Math.max(times.updatedAt, conv.updatedAt);
			}
		}

		const entries: Array<{ item: SidebarContainer; name: string; createdAt: number; updatedAt: number }> = [];
		for (const folder of state.folders) {
			// 空目录（如默认的「本地」）没有任何会话可算，只能垫底
			const times = folderTimes.get(folder.id) ?? { createdAt: 0, updatedAt: 0 };
			entries.push({
				item: { kind: 'folder', id: folder.id, folder },
				name: folderLabel(folder),
				createdAt: times.createdAt,
				updatedAt: times.updatedAt,
			});
		}
		for (const group of state.groups) {
			const main = conversationById.get(group.mainConversationId);
			let updatedAt = group.createdAt;
			for (const member of group.members) {
				const conv = conversationById.get(member.conversationId);
				if (conv && conv.updatedAt > updatedAt) updatedAt = conv.updatedAt;
			}
			if (main && main.updatedAt > updatedAt) updatedAt = main.updatedAt;
			entries.push({
				item: { kind: 'group', id: group.id, group },
				name: group.name || main?.title || '讨论组',
				createdAt: group.createdAt,
				updatedAt,
			});
		}

		const sort = state.ui.conversationSort;
		entries.sort((a, b) => {
			if (sort === 'created') return b.createdAt - a.createdAt;
			if (sort === 'title') return a.name.localeCompare(b.name, 'zh-Hans-CN');
			return b.updatedAt - a.updatedAt;
		});
		return entries.map((entry) => entry.item);
	});

	return (
		<div
			class={styles.sidebar}
			classList={{ [styles.collapsed]: state.ui.leftSidebarCollapsed }}
			style={{ width: `${state.ui.leftSidebarCollapsed ? 0 : state.ui.leftSidebarWidth}px`, transition: isToggling() ? 'width 0.3s cubic-bezier(0.2, 0.2, 0.2, 1.1)' : 'none' }}
		>
			<Show when={!state.ui.leftSidebarCollapsed}>
				{/* 顶部：新建会话 + 列表表头 */}
				<div class={styles['sidebar-top']}>
					<button class={styles['new-task-btn']} onclick={() => void newConversation()}>
						<NewIcon />
						<span class={styles['new-task-text']}>新建会话</span>
						<span style="flex: 1" />
						<span class={styles['new-task-shortcut']}>Ctrl N</span>
					</button>
					{/* 讨论组（v4）：比「新建会话」小一号；点击弹会话选择框，后端新建主会话 + 写组关系 */}
					<button class={styles.newGroupBtn} onclick={() => setGroupPicker({ mode: 'create' })}>
						<NewIcon />
						<span>新建讨论组</span>
					</button>

					<div class={styles['list-header']}>
						<span class={styles['list-header-title']}>会话列表</span>
						<span style="flex: 1" />
						<button class={styles['list-header-btn']} title="搜索会话" aria-label="搜索会话" onclick={() => setShowSearch((v) => !v)}>
							<SearchIcon />
						</button>
						<button class={styles['list-header-btn']} title="列表选项" aria-label="列表选项" onclick={(e) => openListOptions(e.currentTarget)}>
							<ListOptionsIcon />
						</button>
					</div>

					<Show when={showSearch()}>
						<input type="text" class={styles['search-input']} placeholder="搜索会话..." value={searchText()} oninput={(e) => setSearchText(e.currentTarget.value)} />
					</Show>
				</div>

				{/* 树形目录：文件夹与讨论组共用一张列表，按排序方式统一排列 */}
				<div class={styles['sidebar-tree']}>
					<For each={sidebarContainers()}>{(item) => (
						<Switch>
							<Match when={item.kind === 'group' ? item.group : null}>
								{(groupAccessor) => {
									const group = groupAccessor();
									const main = () => state.conversations.find((c) => c.id === group.mainConversationId);
									const open = () => expandedGroups().has(group.id);
									return (
										<Collapsible
											class={styles['tree-folder']}
											headClass={styles['tree-folder-header']}
											/* 折叠（默认）时这一行代表整个组：折叠 + 主会话选中 → 整行给选中底色（展开时由主会话行自己高亮） */
											headClassList={{ [styles.active]: !open() && state.activeConversationId === group.mainConversationId }}
											bodyClass={styles.treeItems}
											open={open()}
											onToggle={() => {
												// 折叠时点这一栏 = 进主会话（展开交给小三角）；展开后点这一栏 = 收起来
												if (open()) {
													toggleGroup(group.id);
													return;
												}
												const mainConv = main();
												if (mainConv) actions.setActiveConversation(mainConv.id);
											}}
											onContextMenu={(e) => {
												e.preventDefault();
												// 菜单锚在最近的那一行：展开时整块很高，按整块定位会把菜单顶到很下面
												const head = (e.target as HTMLElement).closest(`.${styles['tree-folder-header']}`);
												openGroupMenu((head as HTMLElement | null) ?? (e.currentTarget as HTMLElement), group);
											}}
											head={
												<>
													<span
														class={styles['tree-expand-indicator']}
														onclick={(e) => {
															e.stopPropagation();
															toggleGroup(group.id);
														}}
													>
														<ChevronIcon open={open()} />
													</span>
													<span class={styles['tree-folder-name']}>{group.name || main()?.title || '讨论组'}</span>
													<span style="flex: 1; min-width: 4px;" />
													<span class={styles['tree-folder-count']}>{compactTime(main()?.updatedAt ?? group.createdAt)}</span>
												</>
											}
										>
											<Show when={main()}>
												{(mainConv) => <GroupConversationRow conv={mainConv()} badge="主" onMenu={openConversationMenu} />}
											</Show>
											<For each={group.members}>{(member) => {
												const conv = () => state.conversations.find((c) => c.id === member.conversationId);
												return (
													<Show when={conv()}>
														{(memberConv) => <GroupConversationRow conv={memberConv()} badge={member.displayName.replace('会话 ', '')} onMenu={openConversationMenu} />}
													</Show>
												);
											}}</For>
											<Show when={group.members.length === 0}>
												<div class={styles['tree-empty']}>（空组，右键添加会话）</div>
											</Show>
										</Collapsible>
									);
								}}
							</Match>
							<Match when={item.kind === 'folder' ? item.folder : null}>
								{(folderAccessor) => {
									const folder = folderAccessor();
									const conversations = conversationsInFolder(folder.id);
									return (
										<Collapsible
											class={styles['tree-folder']}
											headClass={styles['tree-folder-header']}
											bodyClass={styles.treeItems}
											open={expandedFolders().has(folder.id)}
											onToggle={() => toggleFolder(folder.id)}
											head={
												<>
													<span class={styles['tree-expand-indicator']}>
														<ChevronIcon open={expandedFolders().has(folder.id)} />
													</span>
													<span class={styles['tree-folder-name']}>{folderLabel(folder)}</span>
													<span style="flex: 1; min-width: 4px;" />
													<span class={styles['tree-folder-count']}>{conversations().length}</span>
													<Show when={!folder.isLocal && expandedFolders().has(folder.id)}>
														<button
															class={styles['row-action']}
															title="移除工作目录"
															aria-label="移除工作目录"
															onclick={(e) => {
																e.stopPropagation();
																actions.removeFolder(folder.id);
															}}
														>
															<TrashIcon />
														</button>
													</Show>
												</>
											}
										>
											<For each={conversations()}>{(conv) => {
												const isActive = () => state.activeConversationId === conv.id;
												const parentConversation = () => state.conversations.find((c) => c.id === conv.parentConversationId);
												return (
													<div
														class={styles.treeItem}
														classList={{
															[styles.active]: isActive(),
															// ⚠️ 只取**这个会话自己**的运行态（后端 activeRunners + 根实例 status），
															[styles['is-running']]: conv.runStatus === 'running',
															[styles['is-waiting']]: conv.runStatus === 'waiting',
															[styles['is-unread']]: !isConversationAlive(conv) && isConversationUnread(conv.id),
														}}
														onclick={() => actions.setActiveConversation(conv.id)}
														oncontextmenu={(e) => {
															e.preventDefault();
															openConversationMenu(e.currentTarget, conv);
														}}
														{...useTooltip([
															conv.title,
															conv.description || '',
															// 子会话（平铺 + 标记）：悬浮能看到它是谁委托出来的
															conv.parentConversationId
																? `父会话：${state.conversations.find((c) => c.id === conv.parentConversationId)?.title ?? '（已删除）'}`
																: '',
															`创建：${getTimeString(new Date(conv.createdAt), false)}`,
															`更新：${getTimeString(new Date(conv.updatedAt), false)}`,
														].filter(Boolean).join('\n'), 'tr')}
													>
														<span class={styles['tree-item-marker']} />
														<Show when={conv.parentConversationId}>
															<button
																class={styles['tree-item-child']}
																title={parentConversation() ? '跳转到父会话' : '父会话已删除'}
																aria-label="跳转到父会话"
																disabled={!parentConversation()}
																onclick={(e) => {
																	e.stopPropagation();
																	const parent = parentConversation();
																	if (!parent) return;
																	setExpandedFolders((prev) => new Set(prev).add(parent.folderId));
																	actions.setActiveConversation(parent.id);
																}}
															>
																🔗
															</button>
														</Show>
														<span class={styles['tree-item-title']}>{conv.title}</span>
														<span class={styles['tree-item-time']}>{compactTime(conv.updatedAt)}</span>
														<button
															class={styles['row-action']}
															title="删除会话"
															aria-label="删除会话"
															onclick={(e) => {
																e.stopPropagation();
																actions.deleteConversation(conv.id);
															}}
														>
															<TrashIcon />
														</button>
													</div>
												);
											}}</For>
											<Show when={conversations().length === 0}>
												<div class={styles['tree-empty']}>{searchText() ? '（无匹配会话）' : '（暂无会话）'}</div>
											</Show>
										</Collapsible>
									);
								}}
							</Match>
						</Switch>
					)}</For>
				</div>

				{/* 底部：运行时状态 + 设置 */}
				<div class={styles['sidebar-footer-divider']} />
				<div class={styles['sidebar-footer']}>
					{/* 这一行同时是「接的是哪个服务」的唯一常驻指示：直接显示 IP:端口，
					    spawn 出来的会缀「（已托管）」。点开是断开 / 重连 / 用户管理（MTG 单连接，没有标签页可关） */}
					<div
						class={styles['runtime-status']}
						title="点击：重新连接 / 断开连接"
						onclick={(e) => openConnectionMenu(e.currentTarget)}
						{...useTooltip(serviceTooltipContent(), 'tl')}
					>
						<span class={styles['status-dot']} />
						<span class={styles['runtime-text']}>{serviceOriginLabel()}</span>
						<span style="flex: 1" />
						<span class={styles['runtime-version']}>{serviceVersion()}</span>
					</div>
					<button class={styles['settings-btn']} onclick={() => actions.openSettings('外观')}>
						<SettingsIcon />
						<span class={styles['settings-text']}>设置</span>
						<span style="flex: 1" />
						<span class={styles['settings-chevron']}>
							<EnterIcon />
						</span>
					</button>
				</div>
			</Show>
			<Show when={groupPicker()}>
				{(request) => <GroupPicker request={request()} onClose={() => setGroupPicker(null)} />}
			</Show>
		</div>
	);
}
