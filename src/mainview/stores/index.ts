/*
 * 全局状态管理（Solid.js store）
 *
 * 重构后：
 * - 后端设置（providers, basePrompt, folders, conversations）→ Agent Service HTTP
 * - 前端设置（themeMode, ui state, usage）→ localStorage
 * - 聊天配置（模式 / 模型 / 强度 / 安全性）→ 每个会话的 ctx.json；默认模板是后端 settings.chatDefaults
 * - 会话列表从后端获取，切换时从后端拉完整数据
 * - SSE patch 更新保持前后端尽量同步
 * - 模式配置不再进 store：它就是插件目录里的 mode.json，设置页直接编辑该文件
 */

import { createStore, produce } from 'solid-js/store';
import { localSettings, isElectrobunEnv } from '@mainview/bridges/localBridge';
import * as agentBridge from '@mainview/bridges/agentBridge';
import type { AgentCtx, RuntimeParams, ChatConfig, ConversationMeta, ConversationRunStatus, DiscussionGroup, GroupConfigPatch, ImageQuality, MediaSettings, ModelProvider, ModelProviderModel, ModelRef, DiscoveredModel, ModeSummary, Folder, McpServerConfig, McpServerStatus, ParamValue, Permission, SettingsPatch, SkillCatalog, VideoQuality } from '@shared/agent';
import { DEFAULT_CHAT_CONFIG, DEFAULT_MEDIA_SETTINGS, DEFAULT_RUNTIME_PARAMS } from '@shared/agent';
import type { ServiceHealth } from '@shared/buildInfo';
import { createEmptyOverlay, mergeOverlayCtx, type OverlayCtx } from '@mainview/logic/projection';
import { sameParamValue } from '@shared/modeParams';
import { setExitThemeId } from '@mainview/App/ExitOverlay';
import type { ExitThemeId } from '@mainview/App/ExitOverlay/types';
import { flashLocalSaved, flashServiceWriting, flashServiceSaved, flashServiceFailed } from '@mainview/logic/settingsSaveFeedback';

// 转发共享类型（UI 侧统一从 store 引入，避免到处写相对路径）
export type { ModelProvider, ModelProviderModel, ModeSummary, AgentStreamEvent } from '@shared/agent';

// #region 前端扩展类型

/**
 * UI 侧会话 = 元信息 + ctx（内存快照）。
 *
 * ⚠️ **没有 messages**：界面上的内容一律由 ctx 现算（`foldCtxToRenderTree()`），
 * 不再持久化一份「UI 投影」。流式期间「在飞」的那部分放在组件自己的 overlay 里（§5.3）。
 */
export type UIConversation = ConversationMeta & {
	agentCtx?: AgentCtx;
};

export type ViewMode = 'chat' | 'diagram';

/** 侧边栏任务列表的排序方式 */
export type ConversationSort = 'updated' | 'created' | 'title';

/**
 * Service 连接状态（照抄 FFBox ServiceBridgeStatus）：
 *   idle         从未（本次运行）连上 —— 显示连接面板
 *   connecting   正在登录
 *   connected    已登录，界面正常
 *   disconnected 连过但断了（服务挂掉 / 会话失效）—— 显示「掉线」覆盖层 + 重试
 *   reconnecting 掉线后正在重连
 */
export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'reconnecting';

/**
 * Service 是谁起的：本应用 spawn 的 / 接入的现有服务 / 不知道。
 * 浏览器没有主进程，页面只可能接入已有服务 → 那边一律 `adopted`；
 * `unknown` 只留给「在壳里但 RPC 没答上来」这一种异常。
 */
export type ServiceOrigin = 'spawned' | 'adopted' | 'unknown';

/** 登录态（真相在 Service 内存里的 session，这里只是界面需要的镜像） */
export interface AuthState {
	status: ConnectionStatus;
	username: string;
	permissions: Permission[];
	/** 上一次连接失败的原因（登录失败 / 服务不可达 / 会话失效） */
	error: string | null;
	serviceOrigin: ServiceOrigin;
	/**
	 * 本次运行里**连上过**没有。
	 * 用来区分两种 `disconnected`：启动时第一次就没登上（只是密码错） vs 用着用着掉线了（该给「重试」）。
	 */
	everConnected: boolean;
	/**
	 * 当前连接目标（可手动指定 IP / 端口）。
	 * ⚠️ 这是**界面镜像**：真正的请求目标在 `agentBridge` 的 `endpoint`（由 authController 同步写两处）。
	 */
	endpoint: { host: string; port: number };
}

/** 设置面板的 Tab id。分组（本机 / 服务）见 App/Settings/Settings.tsx */
export type SettingsTabId = '外观' | '用量' | '服务' | '模型' | '媒体' | '提示词' | '插件 / 模式' | 'MCP' | '技能' | '运行参数' | '用户管理';

export type UIState = {
	leftSidebarWidth: number;
	leftSidebarCollapsed: boolean;
	rightSidebarWidth: number;
	rightSidebarCollapsed: boolean;
	exitTheme: ExitThemeId;
	conversationSort: ConversationSort;
	settingsProgress: number;	// 设置面板的打开进度：0 = 完全收起，1 = 完全展开，中间 = 拖拽中的实时位置。拖拽时逐帧写入（`setSettingsProgress`），松手 / 点击后由 store 用 rAF 缓动到 0 或 1。
	activeSettingsTab: SettingsTabId;
	viewMode: ViewMode;
	unreadConversationIds: string[];	// 「跑完了但你还没看」的会话 id（侧边栏绿点，相当于未读标记）。run 结束时由 `endRun()` 加入（用户正看着这个会话则不加），点开该会话时移除
};

export type AppState = {
	themeMode: 'light' | 'dark' | 'system';
	folders: Folder[];
	conversations: UIConversation[];
	groups: DiscussionGroup[];	// 讨论组（后端 groups.json 的镜像）；组内会话仍留在 conversations 里，侧栏按 groupId 归拢渲染
	activeConversationId: string | null;
	draftFolder: Folder | null;	// 「空白会话」（还没发出第一句话 ⇒ 后端还没有这个会话）选中的工作目录。不落盘、不通知后端。等首句发出时才由 `addFolder()` 落地。null = 本地
	ui: UIState;
	providers: ModelProvider[];
	chatConfig: ChatConfig;	// 当前会话（或空白态草稿）的聊天配置 —— 模式 / 模型 / 强度 / 安全性，切会话从后端列表的 meta 读回，改 chip 时 PUT 回该会话
	chatDefaults: ChatConfig;	// 全局「新会话默认模板」（后端 settings.chatDefaults）；新建会话时克隆成 chatConfig
	modes: ModeSummary[];	// 插件提供的全部模式（聚合自 GET /api/modes）
	skillCatalog: SkillCatalog;	// skill 目录 + 两个扫描路径 + 全局禁用列表（一份数据，来自 GET /api/skills）
	basePrompt: string;	// 基座提示词（由各 Agent 的 prompt.md 用 {{ basePrompt }} 决定是否内嵌），后端 settings.basePrompt 的镜像。没有默认值，没填就是空串
	injectAgentsMd: boolean;	// 是否允许模板 {{ agentsMd }} 读工作目录 AGENTS.md（后端 settings.injectAgentsMd 的镜像，默认开）
	serviceHealth: ServiceHealth | null;	// Agent Service 自报的构建 / 运行信息（GET /api/health）；服务不可达时为 null
	auth: AuthState;	// 登录态与 Service 连接（逻辑在 `logic/authController.ts`，这里只存界面要用的镜像）
	pluginErrors: { level: 'error' | 'warn'; pluginId?: string; modeId?: string; agentId?: string; message: string }[];	// 插件加载错误（设置页展示用）
	mcpServers: McpServerConfig[];	// MCP 服务器配置（持久化在后端 settings.json）
	mcpStatus: McpServerStatus[];	// MCP 运行态（后端内存维护，不持久化）
	media: MediaSettings;	// 图片 / 视频输入的默认清晰度（后端 settings.media 的镜像）
	mock: { enabled: boolean; scenario: string; scenarios: { id: string; label: string }[] };	// 内置 mock 开关（后端 settings.debug.mock）。开发用：LLM 走假模型，**工具仍真实执行**）
	runtimeParams: RuntimeParams;	// 运行参数常量（原硬编码常量，后端 settings.runtimeParams 的镜像；由「运行参数」设置页编辑）
};

// #endregion

// #region 初始状态、store

const uid = () => Math.random().toString(36).slice(2, 10);

/** 聊天配置要「按值」克隆：Solid store / 后端代理里的嵌套对象不能直接共用引用 */
function cloneChatConfig(config: ChatConfig): ChatConfig {
	return {
		...config,
		standardModel: config.standardModel ? { ...config.standardModel } : null,
		economyModel: config.economyModel ? { ...config.economyModel } : null,
		thinkingLevels: { ...(config.thinkingLevels ?? {}) },
		modeParams: Object.fromEntries(
			Object.entries(config.modeParams ?? {}).map(([modeId, values]) => [modeId, { ...values }]),
		),
	};
}

const initialUI: UIState = {
	leftSidebarWidth: 260,
	leftSidebarCollapsed: false,
	rightSidebarWidth: 280,
	rightSidebarCollapsed: false,
	exitTheme: 'tunnel',
	conversationSort: 'updated',
	settingsProgress: 0,
	activeSettingsTab: '外观',
	viewMode: 'chat',
	unreadConversationIds: [],
};

export const defaultState: AppState = {
	themeMode: 'system',
	folders: [{ id: 'local', isLocal: true }],
	conversations: [],
	groups: [],
	activeConversationId: null,
	draftFolder: null,
	ui: initialUI,
	providers: [],
	chatConfig: cloneChatConfig(DEFAULT_CHAT_CONFIG),
	chatDefaults: cloneChatConfig(DEFAULT_CHAT_CONFIG),
	modes: [],
	skillCatalog: { skills: [], disabledSkills: [], mindthegapDir: '', globalDir: '' },
	basePrompt: '',
	injectAgentsMd: true,
	serviceHealth: null,
	auth: {
		// 启动时默认「未连接」：authController 会自动尝试一次（保存的凭据 / 管理员无密码），
		// 失败才停下来等用户手动填 —— 所以这里不是「一定要登录」，只是「还没连」。
		status: 'idle',
		username: '',
		permissions: [],
		error: null,
		serviceOrigin: 'unknown',
		everConnected: false,
		endpoint: { ...agentBridge.LOCAL_ENDPOINT },
	},
	pluginErrors: [],
	mcpServers: [],
	mcpStatus: [],
	media: { ...DEFAULT_MEDIA_SETTINGS },
	mock: { enabled: false, scenario: 'web', scenarios: [] },
	runtimeParams: cloneRuntimeParams(DEFAULT_RUNTIME_PARAMS),
};

/** 深拷贝运行参数配置（嵌套对象多，避免改动 DEFAULT_RUNTIME_PARAMS 的活引用） */
function cloneRuntimeParams(src: RuntimeParams): RuntimeParams {
	return JSON.parse(JSON.stringify(src)) as RuntimeParams;
}

export const [state, setState] = createStore<AppState>(defaultState);

// #region 全局「在飞」overlay 与即时错误（按会话隔离）

/**
 * ⚠️ **为什么从 ChatView 的组件局部 store 移出来**：
 * ChatView 是单实例常驻组件（App.tsx:115），切会话不卸载。原来 overlay 存在组件里，
 * 一旦「A 在跑时切到 B 并给 B 发一轮」，beginRun(B) 会把 overlay 整个清成 B 的空壳，
 * 之后 A 的 SSE 事件再进来就写到了 B 的空壳上（agentInstanceId 串场）；
 * 等切回 A 时 A 的在飞内容已经没了，而 A 还在跑 —— 表现就是「切走再回来，running 状态
 * 和在飞内容一起丢」。
 *
 * 放成**按 conversationId 索引的全局 store** 后：每个会话自己的 overlay 互不干扰，
 * 生命周期 = 应用生命周期（轮 run 开始时清空、结束时清空），跟「当前看谁」无关。
 * SSE 订阅也是同一个道理 —— 见 `runController.ts`。
 */
const [overlayState, setOverlayState] = createStore<Record<string, OverlayCtx>>({});
const [runErrorState, setRunErrorState] = createStore<Record<string, string | null>>({});
/**
 * 每个会话的「在飞内容版本号」。
 *
 * ⚠️ 为什么需要一个计数器：overlay 是 store，但渲染时只取到 proxy 引用（`getOverlay(id)`），
 *   没有访问具体属性 ⇒ 建立不了依赖，`produce` 之后的深层变更推不动 `renderTree` 这个 memo。
 *   （`renderTree` 每次 fold 出的都是**新对象**，Solid 的 `<For>` 按引用比对，光靠它也不行。）
 *
 * 以前它是 ChatView 的本地 signal，由事件处理器在「事件属于当前查看的会话」时 +1 —— 方向反了：
 *   视图不该替 controller 打拍子。改成按会话隔离后，controller 只管给对应会话 +1，
 *   谁在看谁来读（只看当前那份，别的会话在飞也不会把当前消息树拆了重搭）。
 */
const [streamTickState, setStreamTickState] = createStore<Record<string, number>>({});
/** 任务清单面板的内容，同样按会话隔离（跑完的会话不该把清单写进当前视图） */
const [todoListState, setTodoListState] = createStore<Record<string, string>>({});

export function getOverlay(conversationId: string): OverlayCtx | undefined {
	return overlayState[conversationId];
}

export function getRunError(conversationId: string): string | null | undefined {
	return runErrorState[conversationId];
}

export function getStreamTick(conversationId: string): number {
	return streamTickState[conversationId] ?? 0;
}

export function getTodoList(conversationId: string): string {
	return todoListState[conversationId] ?? '';
}

/**
 * 投影用的会话 ctx 解析器：某会话「已提交 ctx + 在飞 overlay」的合并结果。
 * 子 Agent 是独立会话，父视图的投影靠它下钻（projection.ts 的 CtxResolver）。
 * ⚠️ 必须在跟踪作用域里调用：这里读 tick / store，子会话的流式增量才能推动父视图重算。
 */
export function resolveConversationCtx(conversationId: string): AgentCtx | null {
	getStreamTick(conversationId);
	const conversation = state.conversations.find((c) => c.id === conversationId);
	return mergeOverlayCtx(conversation?.agentCtx, getOverlay(conversationId));
}

export const overlayActions = {
	/** 一轮 run 开始 / 结束时清空该会话的在飞 overlay */
	clear(conversationId: string) {
		setOverlayState(conversationId, createEmptyOverlay(conversationId, state.chatConfig.modeId));
	},
	/** SSE 事件进来：把事件翻译成 ctx 形状的增量，合进该会话的 overlay */
	produce(conversationId: string, fn: (draft: OverlayCtx) => void) {
		setOverlayState(
			produce((draft) => {
				if (!draft[conversationId]) draft[conversationId] = createEmptyOverlay(conversationId, state.chatConfig.modeId);
				fn(draft[conversationId]);
			}),
		);
	},
};

export const runErrorActions = {
	set(conversationId: string, message: string | null) {
		setRunErrorState(conversationId, message);
	},
	clear(conversationId: string) {
		setRunErrorState(conversationId, null);
	},
};

export const streamTickActions = {
	/** 该会话的在飞内容又变了一批（由 runController 在每次事件后调用） */
	bump(conversationId: string) {
		setStreamTickState(conversationId, (v) => (v ?? 0) + 1);
	},
	clear(conversationId: string) {
		setStreamTickState(conversationId, 0);
	},
};

export const todoListActions = {
	set(conversationId: string, text: string) {
		setTodoListState(conversationId, text);
	},
	clear(conversationId: string) {
		setTodoListState(conversationId, '');
	},
};

// #endregion

// #region 登录态（写入方只有 logic/authController.ts）

export const authActions = {
	setStatus(status: ConnectionStatus) {
		setState('auth', 'status', status);
	},
	setError(error: string | null) {
		setState('auth', 'error', error);
	},
	/** 登录成功：记下身份与权限（sessionId 由 agentBridge 持有，不进 store） */
	setSession(params: { username: string; permissions: Permission[] }) {
		setState('auth', {
			username: params.username,
			permissions: params.permissions,
			error: null,
			everConnected: true,
		});
	},
	setPermissions(permissions: Permission[]) {
		setState('auth', 'permissions', permissions);
	},
	setServiceOrigin(origin: ServiceOrigin) {
		setState('auth', 'serviceOrigin', origin);
	},
	/** 连接目标变了（手动改 IP / 端口）—— 只改界面镜像，请求目标由 authController 同步给 agentBridge */
	setEndpoint(host: string, port: number) {
		setState('auth', 'endpoint', { host, port });
	},
	/** 断开 / 重连前清身份：界面立刻回到「未登录」，别让旧权限继续显示 */
	clearSession() {
		setState('auth', { username: '', permissions: [] });
	},
};

// #endregion

// #region 前端设置持久化（localStorage）

// TODO 我认为只有 themeMode 是需要持久化的，其他设置项（如 leftSidebarWidth、leftSidebarCollapsed、viewMode 等）都不用落盘
function saveLocalSettings() {
	localSettings.set('ui', {
		leftSidebarWidth: state.ui.leftSidebarWidth,
		leftSidebarCollapsed: state.ui.leftSidebarCollapsed,
		rightSidebarWidth: state.ui.rightSidebarWidth,
		rightSidebarCollapsed: state.ui.rightSidebarCollapsed,
		exitTheme: state.ui.exitTheme,
		conversationSort: state.ui.conversationSort,
		viewMode: state.ui.viewMode,
		unreadConversationIds: state.ui.unreadConversationIds,
	});
	localSettings.set('themeMode', state.themeMode);
}

function loadLocalSettings() {
	const theme = localSettings.get<'light' | 'dark' | 'system'>('themeMode', defaultState.themeMode);
	setState('themeMode', theme);

	// 聊天配置由后端快照 / 会话 meta 恢复（loadBackendState / setActiveConversation），这里不碰

	// TODO 不用本地持久化 ui 设置项
	const ui = localSettings.get<Partial<UIState>>('ui', {});
	setState('ui', {
		...defaultState.ui,
		...ui,
		settingsProgress: 0,
	});
	// 退场主题的真相在 ExitOverlay 自己那份 signal 里（那边不能反向依赖 store），这里回灌
	setExitThemeId(state.ui.exitTheme);
}

// #endregion

// #region 后端数据同步

const SAVE_DEBOUNCE_MS = 500;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** 上次成功提交给后端的纯数据快照。用它逐字段比对，只 PATCH 变脏的那几个 */
let lastSavedPatch: SettingsPatch | null = null;

function scheduleSaveBackend() {
	flashServiceWriting();
	if (saveTimer) clearTimeout(saveTimer);
	saveTimer = setTimeout(() => {
		void saveBackendSettings();
	}, SAVE_DEBOUNCE_MS);
}

/** 取一份「按值」的纯数据快照（不能持有 Solid store 的活代理，否则 diff 永远相等） */
function collectSettingsPatch(): SettingsPatch {
	return JSON.parse(JSON.stringify({
		providers: state.providers,
		chatDefaults: state.chatDefaults,
		basePrompt: state.basePrompt,
		injectAgentsMd: state.injectAgentsMd,
		media: state.media,
		folders: state.folders,
		disabledSkills: state.skillCatalog.disabledSkills,
		runtimeParams: state.runtimeParams,
	})) as SettingsPatch;
}

async function saveBackendSettings() {
	const next = collectSettingsPatch();
	const patch: Record<string, unknown> = {};
	for (const key of Object.keys(next) as (keyof SettingsPatch)[]) {
		// 只提交与上次写盘不同的字段：别的窗口刚改过的字段不会被本地旧值盖回去
		if (!lastSavedPatch || JSON.stringify(next[key]) !== JSON.stringify(lastSavedPatch[key])) {
			patch[key] = next[key];
		}
	}
	if (Object.keys(patch).length === 0) {
		// 没有脏字段 = 本来就已经同步，别把「正在写入服务…」留在那里
		flashServiceSaved();
		return;
	}
	const ok = await agentBridge.patchSettings(patch as SettingsPatch);
	if (ok) lastSavedPatch = next;	// 失败保留旧基线，下次继续重试这几个字段
	if (ok) flashServiceSaved();
	else flashServiceFailed();
}

/**
 * 主会话下发配置前，用成员当前那份补齐**整块**对象字段。
 * ⚠️ 后端是「每个成员自己的 chatConfig + patch 整块覆盖」：直接把 setModeParam / setThinkingLevel
 *    基于全局兜底构造的稀疏块发出去，会把成员已有的其他档位选择一并抹掉。
 *    组里配置本来就混合时，这一块以第一个成员为基准统一，符合「改一项 = 把这一项拉齐」的语义。
 */
function mergeGroupConfigPatch(groupId: string, patch: Partial<ChatConfig>): Partial<ChatConfig> {
	const members = state.conversations.filter((c) => c.groupId === groupId && c.groupRole === 'member');
	const base = members[0]?.chatConfig ?? state.chatDefaults;
	const next: Partial<ChatConfig> = { ...patch };
	if (patch.modeParams) {
		const modeId = patch.modeId ?? base.modeId;
		next.modeParams = {
			...base.modeParams,
			[modeId]: { ...(base.modeParams?.[modeId] ?? {}), ...(patch.modeParams[modeId] ?? {}) },
		};
	}
	// thinkingLevels 由 setThinkingLevel() 按「成员当前那份」构造好完整一块，直接透传；
	// 这里再合并会把用户选「默认」（删掉某个 key）的操作又加回来。
	return next;
}

/** 改当前会话的聊天配置：已有会话 PUT 回 ctx.json，空白态同时更新「新会话默认模板」 */
function applyChatConfig(patch: Partial<ChatConfig>) {
	setState('chatConfig', (prev) => ({ ...prev, ...patch }));
	const conversationId = state.activeConversationId;
	if (conversationId) {
		const active = state.conversations.find((c) => c.id === conversationId);
		// ⚠️ 组内主会话自己不存聊天配置：它的 Composer 是全组的控制面板，改一项就批量下发到每个成员会话。
		//    不下发到主会话，是为了不留一份「看着生效、其实没人读」的配置。
		if (active?.groupId && active.groupRole === 'main') {
			void agentBridge.updateGroupConfig(active.groupId, mergeGroupConfigPatch(active.groupId, patch)).then((result) => {
				if (result.ok) void syncConversationList();
			});
			return;
		}
		const chatConfig = cloneChatConfig(state.chatConfig);
		// ⚠️ 就地改：换整个数组会让侧栏 `<For>` 把每一行都当成新对象重建
		setState('conversations', produce((list) => {
			const conv = list.find((c) => c.id === conversationId);
			if (conv) {
				conv.chatConfig = chatConfig;
				conv.modeId = chatConfig.modeId;
			}
		}));
		void agentBridge.updateConversation(conversationId, { chatConfig, modeId: chatConfig.modeId });
	} else {
		// 空白态的选择 = 「当前的设置」，下次新建会话就从这份默认模板克隆
		setState('chatDefaults', (prev) => ({ ...prev, ...patch }));
		scheduleSaveBackend();
	}
}

/**
 * 从后端拉一次全量设置 + 会话列表。
 * **登录成功之后才调用**（`logic/authController.ts`）—— 所有 `/api/*` 都要带 sessionId。
 */
export async function loadBackendState(): Promise<void> {
	console.log('[Store] Harness 设置正在从 Agent Service 读取');

	// ⭐ 一次快照读取代原来 8 个并行的 settings GET；另外几个本来就不是设置类接口
	const [settingsSnapshot, modes, conversations, groups, serviceHealth, skills] = await Promise.all([
		agentBridge.getSettingsSnapshot(),
		agentBridge.getModes(),
		agentBridge.getConversations(),
		agentBridge.getGroups(),
		agentBridge.health(),
		agentBridge.getSkills(),
	]);

	if (settingsSnapshot) {
		setState('providers', settingsSnapshot.providers);
		const chatDefaults = cloneChatConfig(settingsSnapshot.chatDefaults ?? DEFAULT_CHAT_CONFIG);
		setState('chatDefaults', chatDefaults);
		setState('chatConfig', cloneChatConfig(chatDefaults));
		setState('basePrompt', settingsSnapshot.basePrompt);
		setState('injectAgentsMd', settingsSnapshot.injectAgentsMd !== false);
		setState('media', settingsSnapshot.media);
		setState('folders', settingsSnapshot.folders);
		setState('mcpServers', settingsSnapshot.mcpServers);
		setState('mock', settingsSnapshot.mock);
		setState('runtimeParams', cloneRuntimeParams(settingsSnapshot.runtimeParams ?? DEFAULT_RUNTIME_PARAMS));
	}
	setState('modes', modes);
	setState('skillCatalog', skills);
	setState('groups', groups);
	setState('serviceHealth', serviceHealth);
	// 默认模式必须真的存在于插件里，否则退回第一个可用模式
	if (modes.length > 0 && !modes.some((m) => m.id === state.chatDefaults.modeId)) {
		setState('chatDefaults', 'modeId', modes[0].id);
		setState('chatConfig', 'modeId', modes[0].id);
	}

	if (conversations.length > 0) {
		// UI 侧会话 = 元信息（ctx 按需拉，见 loadConversationCtx）；chatConfig 随 meta 一起回来
		const uiConvs: UIConversation[] = conversations.map((meta) => ({ ...meta }));
		setState('conversations', uiConvs);
		// 重连 / 刷新时可能已经打开了一个会话：把它自己那份配置读回来
		const active = state.activeConversationId;
		if (active) {
			const meta = uiConvs.find((c) => c.id === active);
			if (meta?.chatConfig) setState('chatConfig', cloneChatConfig(meta.chatConfig));
		}
	}
	pruneUnreadConversations();	// 上次运行留下的未读 id 里可能有已被删掉的会话
	lastSavedPatch = collectSettingsPatch();
}

/**
 * 拉取（或刷新）某会话的 ctx —— **这就是界面的数据源**（没有 UI 消息可拉）。
 * @param force 一轮 run 结束后无条件重拉；默认只在本地还没有 ctx 时拉（切会话时按需加载）
 */
export async function loadConversationCtx(conversationId: string, force = false): Promise<void> {
	const conv = state.conversations.find((c) => c.id === conversationId);
	if (!conv || (!force && conv.agentCtx)) return;

	const ctx = await agentBridge.getCtx(conversationId);
	if (!ctx) return;
	// ⚠️ 写回前再查一次：生成中「补拉早期快照」与 endRun 的 force 重拉可能并发，早发但晚到的那份不能把已经提交的最终 ctx 倒灌回去（force 那次不受此限）。
	if (!force && state.conversations.find((c) => c.id === conversationId)?.agentCtx) return;
	actions.setConversationCtx(conversationId, ctx);
	// ⚠️ 任务清单面板必须在这里一起回填。todoListState 是进程内 store（清空后不会自动从 ctx 恢复），
	//   而「打开一个已存在的会话」时 loadConversationCtx 是**唯一**入口 —— `done` 事件的
	//   refreshTodoList 只在「本轮刚跑完」那一瞬间发生。不在这里回填，结果就是：
	//   后端 ctx 里明明有任务清单，刷新页面 / 切会话回来之后面板永远不显示（2026-09-17 实测）。
	todoListActions.set(conversationId, ctx.todoList ?? '');
	// force = 一轮 run 刚结束：顺带从后端刷新一次 meta，让刚更新的会话在列表里上浮。
	// ⚠️ 这里必须走后端 —— 前端自己 `Date.now()` 会把「只是点开看看」也算成一次更新。
	if (force) void refreshConversationMeta(conversationId);
}

/**
 * 从后端同步会话列表（只新增 / 更新 meta，**不删除**本地条目）。
 * 子会话是后端在 delegate 时建的，前端列表里没有 —— 渲染父会话前靠这里把它补进来。
 * 不删除是为了避开竞态：拉列表的请求落在「新建会话」响应之前时，新会话还不在这份快照里。
 */
export async function syncConversationList(): Promise<void> {
	const [list, groups] = await Promise.all([agentBridge.getConversations(), agentBridge.getGroups()]);
	setState('groups', groups);
	setState(
		'conversations',
		produce((convs) => {
			for (const meta of list) {
				const existing = convs.find((c) => c.id === meta.id);
				if (existing) {
					// 只覆盖 meta 字段：agentCtx 不在 ConversationMeta 里，不会被这次同步冲掉
					Object.assign(existing, meta);
					// runStatus 单独赋一次：stopped 时后端不下发这个键，Object.assign 碰不到旧值（同 refreshConversationMeta）
					existing.runStatus = meta.runStatus;
				} else {
					convs.push({ ...meta });
				}
			}
		}),
	);
	pruneUnreadConversations();
}

/**
 * 从后端刷新单个会话的元信息（title / updatedAt / folderId 都以后端为权威）。
 *
 * ⚠️ 会话的 `updatedAt` 是**后端字段**（Runner 每步 `persist()` 时刷新）。
 * 前端不要用 `Date.now()` 自己算：那样「点开一个会话」会把它顶到列表最前面，看起来像它刚被更新过。
 */
export async function refreshConversationMeta(conversationId: string): Promise<void> {
	const list = await agentBridge.getConversations();
	const meta = list.find((c) => c.id === conversationId);
	if (!meta) return;
	setState(
		'conversations',
		produce((convs) => {
			const conv = convs.find((c) => c.id === conversationId);
			// 只覆盖 meta 字段：`agentCtx` 不在 ConversationMeta 里，不会被这次刷新冲掉
			if (conv) {
				Object.assign(conv, meta);
				// ⚠️ `runStatus` 必须**单独赋一次**：后端只在会话「还活着」时才下发它
				//   （stopped 时是 undefined），而 JSON 序列化会把 undefined 这个键整个丢掉 ——
				//   `Object.assign` 于是压根不碰旧值，前端一直停在 running，直到刷新页面重建列表才恢复。
				conv.runStatus = meta.runStatus;
			}
		}),
	);
}

// #region 未读标记（纯前端：跑完了但你还没点开看）

/**
 * 侧边栏绿点的两个动作 —— 语义就是「未读 / 已读」。
 *
 * 什么时候标未读：一轮 run 结束时，如果**用户当时不在看这个会话**（`endRun()` 判断），
 * 就把它记下来；点开该会话即已读。后端不知道用户看没看，所以这份标记只进 localStorage。
 *
 * ⚠️ 它跟运行态（runStatus）是**正交**的两件事：运行态是后端给的「现在在不在跑」，
 *   未读是前端的「跑完了你还没看」。会话在跑时不显示绿点（那时显示的是主题色 / 闪烁）。
 */
export function markConversationUnread(conversationId: string): void {
	const list = state.ui.unreadConversationIds;
	if (list.includes(conversationId)) return;
	setState('ui', 'unreadConversationIds', [...list, conversationId]);
	saveLocalSettings();
}

/** 点开（或本来就在这个会话）→ 已读，绿点消失 */
export function markConversationRead(conversationId: string): void {
	const list = state.ui.unreadConversationIds;
	if (!list.includes(conversationId)) return;
	setState('ui', 'unreadConversationIds', list.filter((id) => id !== conversationId));
	saveLocalSettings();
}

/** 这个会话是不是「跑完了还没看」 */
export function isConversationUnread(conversationId: string): boolean {
	return state.ui.unreadConversationIds.includes(conversationId);
}

/**
 * 未读标记只对**还在列表里的会话**有意义。
 *
 * ⚠️ 这个标记是纯前端的、落 localStorage 的：会话（尤其是讨论组主会话 / 成员会话）被删掉以后，
 * 那个 id 会一直留在这份数组里 —— 侧边栏没有对应行可以点开，绿点永远清不掉，而标题栏只认
 * `length > 0`，于是一直亮着一个「有未读但永远看不到」的提示。每次列表同步后兜一次底。
 */
function pruneUnreadConversations(): void {
	const alive = new Set(state.conversations.map((c) => c.id));
	const next = state.ui.unreadConversationIds.filter((id) => alive.has(id));
	if (next.length === state.ui.unreadConversationIds.length) return;
	setState('ui', 'unreadConversationIds', next);
	saveLocalSettings();
}

// #endregion

// #region Actions

/** 设置面板开合动画时长（ms）。有它就不需要 CSS transition：进度本身就是逐帧在变的值 */
const SETTINGS_ANIM_MS = 260;
let settingsAnimFrame = 0;

/**
 * 把设置面板进度缓动到 0 / 1。
 *
 * ⚠️ 动画改的是**同一个进度值**，没有第二套「视觉位置」：面板的 transform 始终等于进度，
 * 所以动画中途被拖拽打断也不会跳变（拖拽写入会先 `cancelAnimationFrame`）。
 */
function animateSettingsProgress(target: 0 | 1) {
	cancelAnimationFrame(settingsAnimFrame);
	const from = state.ui.settingsProgress;
	if (from === target) return;
	const startedAt = performance.now();
	const step = (now: number) => {
		const k = Math.min(1, (now - startedAt) / SETTINGS_ANIM_MS);
		const eased = 1 - Math.pow(1 - k, 3);	// easeOutCubic
		setState('ui', 'settingsProgress', from + (target - from) * eased);
		if (k < 1) settingsAnimFrame = requestAnimationFrame(step);
	};
	settingsAnimFrame = requestAnimationFrame(step);
}

/**
 * 后端已经把会话删掉了：本地列表、当前选中、未读标记一起摘干净。
 *
 * ⚠️ 未读是纯前端 localStorage 的标记 —— 只从列表摘掉会话、漏清它的未读，
 *   会留下一个侧栏根本点不到、标题栏却一直亮的绿点（`TitleBar` 只看 `unreadConversationIds.length`）。
 *   讨论组的两档删除都会连会话一起删，所以统一走这里。
 */
function forgetConversations(ids: string[]): void {
	if (ids.length === 0) return;
	const gone = new Set(ids);
	setState('conversations', (prev) => prev.filter((c) => !gone.has(c.id)));
	if (state.activeConversationId && gone.has(state.activeConversationId)) setState('activeConversationId', null);
	const unread = state.ui.unreadConversationIds;
	if (unread.some((id) => gone.has(id))) {
		setState('ui', 'unreadConversationIds', unread.filter((id) => !gone.has(id)));
		saveLocalSettings();
	}
}

export const actions = {
	setThemeMode(mode: 'light' | 'dark' | 'system') {
		setState('themeMode', mode);
		saveLocalSettings();
		flashLocalSaved();
	},

	/** 退场动画主题 */
	setExitTheme(exitTheme: ExitThemeId) {
		setState('ui', 'exitTheme', exitTheme);
		setExitThemeId(exitTheme);
		saveLocalSettings();
		flashLocalSaved();
	},

	/** 任务列表排序方式（侧边栏「列表选项」菜单） */
	setConversationSort(sort: ConversationSort) {
		setState('ui', 'conversationSort', sort);
		saveLocalSettings();
	},

	/**
	 * 添加一个文件夹（= 一个工作目录，比如「打开某个项目」）。
	 * 文件夹没有可自定义的名字：id 就是路径，显示名由 `folderLabel()` 现算。
	 * 同一路径不重复添加；返回 null 表示没加（空路径 / 已经有了），调用方据此决定要不要展开它。
	 */
	addFolder(path: string): Folder | null {
		const target = path.trim();
		if (!target || state.folders.some((f) => f.id === target)) return null;
		const folder: Folder = { id: target, path: target };
		setState('folders', (prev) => [...prev, folder]);
		scheduleSaveBackend();
		return folder;
	},
	removeFolder(id: string) {
		if (id === 'local') return;
		const affectedConversationIds = state.conversations
			.filter((c) => c.folderId === id)
			.map((c) => c.id);
		setState('folders', (prev) => prev.filter((f) => f.id !== id));
		setState(
			'conversations',
			(prev) => prev.map((conversation) =>
				conversation.folderId === id
					? { ...conversation, folderId: 'local', updatedAt: Date.now() }
					: conversation,
			),
		);
		scheduleSaveBackend();
		// ⚠️ 会话的 folderId 必须回写后端：只改前端的话，重启后这些会话挂在一个不存在的文件夹上，
		// 而侧边栏只按 state.folders 渲染 → 任务会「凭空消失」。
		for (const conversationId of affectedConversationIds) {
			void agentBridge.updateConversation(conversationId, { folderId: 'local' });
		}
	},
	/** 新建会话 = **只进入空白态**（`activeConversationId = null`），不碰后端、不进侧边栏。真正的会话（连带它的工作目录）在**首句发出时**才建。 */
	newConversation() {
		setState('activeConversationId', null);
		// 「以当前的设置新建会话」：从全局默认模板克隆一份聊天配置作为草稿，首句发出时随会话落盘
		setState('chatConfig', cloneChatConfig(state.chatDefaults));
	},
	/** 空白会话的工作目录（见 `AppState.draftFolder`）。已经存在的会话走 `setConversationFolder()`（要回写后端），这里只动界面。 */
	setDraftFolder(folder: Folder | null) {
		setState('draftFolder', folder);
	},
	async createConversation(folderId: string, title = '新会话') {
		// 首句发出时才真建会话：草稿期的聊天配置在这一刻一起写进 ctx.json
		const chatConfig = cloneChatConfig(state.chatConfig);
		const conv = await agentBridge.createConversation({ folderId, title, modeId: chatConfig.modeId, chatConfig });
		if (conv) {
			// 只取元信息：ctx 由界面按需拉（loadConversationCtx）
			const uiConv: UIConversation = {
				id: conv.id,
				folderId: conv.folderId,
				title: conv.title,
				description: conv.description,
				modeId: conv.modeId,
				createdAt: conv.createdAt,
				updatedAt: conv.updatedAt,
				chatConfig: conv.chatConfig ?? chatConfig,
				// ⚠️ extraInfo / runStatus 都是后端现算的运行态（不落盘），创建接口的返回值里已经带了
				extraInfo: conv.extraInfo,
				runStatus: conv.runStatus,
				rootAgentId: conv.rootAgentId,
				parentConversationId: conv.parentConversationId,
				groupId: conv.groupId,
				groupRole: conv.groupRole,
			};
			setState('conversations', (prev) => [uiConv, ...prev]);
			setState('activeConversationId', conv.id);
			return uiConv;
		}
		return null;
	},
	async deleteConversation(id: string) {
		setState('conversations', (prev) => prev.filter((c) => c.id !== id));
		if (state.activeConversationId === id) {
			setState('activeConversationId', null);
		}
		markConversationRead(id);	// 会话都没了，别把它的未读标记留在 localStorage 里
		await agentBridge.deleteConversation(id);
		// 删的可能是组成员 / 主会话：后端会顺手改组关系，拉一次让侧栏归拢跟上
		void syncConversationList();
	},

	// ---- 讨论组（v4）：写操作都在后端，前端只做「调接口 → 重拉列表与组」 ----

	/** 建组：后端新建主会话 + 可选空白成员会话；成功后重拉列表 + 组，并把主会话设为当前会话 */
	async createGroup(conversationIds: string[], name?: string, blankCount = 0): Promise<{ ok: boolean; mainConversationId?: string; error?: string }> {
		const result = await agentBridge.createGroup({ conversationIds, name, blankCount });
		if (!result.ok) return { ok: false, error: result.error };
		await syncConversationList();
		if (result.mainConversationId) setState('activeConversationId', result.mainConversationId);
		return { ok: true, mainConversationId: result.mainConversationId };
	},
	/** 改组配置：成员会话参数批量下发，或改组自己的最大轮数；成功后重拉列表让 chip 聚合值刷新 */
	async updateGroupConfig(groupId: string, patch: GroupConfigPatch): Promise<{ ok: boolean; error?: string }> {
		const result = await agentBridge.updateGroupConfig(groupId, patch);
		if (result.ok) await syncConversationList();
		return result;
	},
	async joinGroup(groupId: string, conversationIds: string[]): Promise<{ ok: boolean; error?: string }> {
		const result = await agentBridge.joinGroup(groupId, conversationIds);
		if (result.ok) await syncConversationList();
		return result;
	},
	async leaveGroup(conversationId: string): Promise<{ ok: boolean; error?: string }> {
		const result = await agentBridge.leaveGroup(conversationId);
		if (result.ok) await syncConversationList();
		return result;
	},
	/**
	 * ① 移出全部成员：成员各自回到普通会话列表、主会话与组保留（空组）。
	 * 一个会话都不删，所以这里没有需要清掉的未读 / 本地条目。
	 */
	async removeAllMembers(groupId: string): Promise<{ ok: boolean; error?: string }> {
		const result = await agentBridge.removeAllMembers(groupId);
		if (result.ok) await syncConversationList();
		return result;
	},
	/** ② 解散讨论组：成员全部移出 + 删主会话 + 删组；成员会话保留，本地只需摘掉主会话 */
	async dissolveGroup(groupId: string): Promise<{ ok: boolean; error?: string }> {
		const group = state.groups.find((g) => g.id === groupId);
		const result = await agentBridge.dissolveGroup(groupId);
		if (!result.ok) return result;
		forgetConversations(result.removedConversationIds ?? (group ? [group.mainConversationId] : []));
		await syncConversationList();
		return { ok: true };
	},
	/** ③ 完全删除：主会话 + 全部成员会话都被后端删掉（含目录），本地条目与未读一起清 */
	async deleteGroup(groupId: string): Promise<{ ok: boolean; error?: string }> {
		const group = state.groups.find((g) => g.id === groupId);
		const fallback = group ? [group.mainConversationId, ...group.members.map((m) => m.conversationId)] : [];
		const result = await agentBridge.deleteGroup(groupId);
		if (!result.ok) return result;
		forgetConversations(result.removedConversationIds ?? fallback);
		await syncConversationList();
		return { ok: true };
	},
	async renameConversation(id: string, title: string) {
		setState(
			'conversations',
			produce((list) => {
				const conversation = list.find((c) => c.id === id);
				if (conversation) {
					conversation.title = title;
					conversation.updatedAt = Date.now();
				}
			}),
		);
		await agentBridge.updateConversation(id, { title });
	},
	/** 首句 LLM 汇总结果：标题 + 描述一起写回本地 store 与后端（描述只影响侧边栏悬浮卡片） */
	async applyConversationSummary(id: string, title: string, description: string) {
		setState(
			'conversations',
			produce((list) => {
				const conversation = list.find((c) => c.id === id);
				if (conversation) {
					conversation.title = title;
					conversation.description = description;
					conversation.updatedAt = Date.now();
				}
			}),
		);
		await agentBridge.updateConversation(id, { title, description });
	},
	/**
	 * 侧边栏右键「重新生成标题和描述」：**只按用户第一句话**。
	 * 文本 / 模式 / 模型都交给后端从会话 ctx 与设置里补齐，这里只带上当前选中的模型引用。
	 */
	async regenerateConversationSummary(id: string): Promise<boolean> {
		if (state.mock.enabled) return false;	// mock 的假模型吐不出可用的汇总
		const result = await agentBridge.summarizeConversationTitle(id, {
			modelRef: state.chatConfig.standardModel ?? undefined,
		});
		if (!result.ok || !result.title) return false;
		await actions.applyConversationSummary(id, result.title, result.description ?? '');
		return true;
	},
	async setConversationFolder(id: string, folderId: string) {
		const target = state.conversations.find((c) => c.id === id);
		// 组内主会话的工作目录也是成员会话的属性：改它 = 批量改全组成员，主会话自己不留
		if (target?.groupId && target.groupRole === 'main') {
			const result = await agentBridge.updateGroupConfig(target.groupId, { folderId });
			if (result.ok) await syncConversationList();
			return;
		}
		setState(
			'conversations',
			produce((list) => {
				const conversation = list.find((c) => c.id === id);
				if (conversation) {
					conversation.folderId = folderId;
					conversation.updatedAt = Date.now();
				}
			}),
		);
		// ⚠️ 先写后端、再拉 meta：以前两个请求并行发出，`refreshConversationMeta()` 的列表请求很可能先落地，用旧的 folderId 覆盖刚写进 store 的值 —— 表现就是「选完弹回本地，再选一次才生效」。
		await agentBridge.updateConversation(id, { folderId });
		// ⚠️ 换了工作目录后 extraInfo（branch @ commit）要跟着刷新，否则面包屑还停在旧目录的 git 状态
		await refreshConversationMeta(id);
	},
	/**
	 * 写入某会话的 ctx 快照（唯一的 ctx 写入口）。
	 * 界面内容全部由它现算，所以这里删掉了旧的一整套 message 操作
	 * （addMessage / appendMessageBlock / patchMessageBlock / addMessageTokens / …）——
	 * 那些是「前端自己拼一份 UI 转写再回写后端」时代的遗留，见 docs/设计-ctx唯一真相与动态投影.md。
	 */
	/**
	 * 把 ctx 挂到 store 里（界面唯一数据源）。
	 *
	 * ⚠️ **绝不能顺手改 `updatedAt`**：侧边栏按 `updatedAt` 倒序排（`Sidebar.tsx` 的 `sorted`），
	 * 而这个 action 每次「按需加载 ctx」都会被调用 —— 一旦在这里写 `Date.now()`，
	 * 「点开一个会话」就等于把它标成刚更新、立刻跳到列表最前面（2026-09-14 修的 bug）。
	 * 会话的更新时间是**后端字段**，要刷新 meta 请用 `refreshConversationMeta()`。
	 */
	setConversationCtx(conversationId: string, ctx: AgentCtx) {
		setState(
			'conversations',
			produce((list) => {
				const conversation = list.find((c) => c.id === conversationId);
		if (conversation) conversation.agentCtx = ctx;
		}),
	);
	},

	/**
	 * 实时刷新某个会话的运行状态（三态）。
	 *
	 * ⚠️ 唯一调用方是 `runController`：后端只在列表刷新时才下发
	 *   runStatus，在飞期间这份靠 SSE 事件实时刷新。因为订阅跟着**会话**走、不跟着视图走，
	 *   「切走再回来」时回来的已经是新鲜值，不会再出现「还在跑却显示不在运行」。
	 * 后端那份会在下次列表刷新时覆盖回来（`refreshConversationMeta` 里 Object.assign）。
	 */
	setConversationRunStatus(conversationId: string, status: ConversationRunStatus) {
	 setState(
			'conversations',
			produce((list) => {
				const conversation = list.find((c) => c.id === conversationId);
				if (conversation) conversation.runStatus = status;
			}),
		);
	},

	setActiveConversation(id: string | null) {
		setState('activeConversationId', id);
		if (id) {
			// 点开 = 已读：清掉这个会话的未读绿点（未读只是前端标记，不回写后端）
			markConversationRead(id);
			// ⭐ 切会话 = 把这一会话自己的聊天配置从 meta 读回，Composer 的 chip 立刻跟着换。
			//    老会话没有 chatConfig：用全局默认模板兜底，但**模式要认它自己跑过的那个**（meta.modeId 一直在）。
			const conv = state.conversations.find((c) => c.id === id);
			const fallback: ChatConfig = {
				...cloneChatConfig(state.chatDefaults),
				modeId: conv?.modeId ?? state.chatDefaults.modeId,
			};
			setState('chatConfig', cloneChatConfig(conv?.chatConfig ?? fallback));
			// 按需加载 ctx（界面唯一的数据源）
			void loadConversationCtx(id);
		} else {
			// 空白态：新建会话先拿全局默认模板
			setState('chatConfig', cloneChatConfig(state.chatDefaults));
		}
		saveLocalSettings();
	},

	setLeftSidebarWidth(width: number) {
		setState('ui', 'leftSidebarWidth', Math.max(180, Math.min(400, width)));
	},
	/** ⚠️ 未登录时**不允许**打开侧边栏（需求：未登录时两个侧边栏不打开且不允许打开） */
	toggleLeftSidebar() {
		if (!isAuthed()) return;
		setState('ui', 'leftSidebarCollapsed', (v) => !v);
		saveLocalSettings();
	},
	setRightSidebarWidth(width: number) {
	 setState('ui', 'rightSidebarWidth', Math.max(180, Math.min(400, width)));
	},
	toggleRightSidebar() {
	 if (!isAuthed()) return;
	 setState('ui', 'rightSidebarCollapsed', (v) => !v);
	 saveLocalSettings();
	},
	/** 直接写设置面板进度（0~1）：拖拽中逐帧调用，顺带取消进行中的开合动画 */
	setSettingsProgress(progress: number) {
		cancelAnimationFrame(settingsAnimFrame);
		setState('ui', 'settingsProgress', Math.max(0, Math.min(1, progress)));
	},
	openSettings(tab?: AppState['ui']['activeSettingsTab']) {
		// 未登录时设置面板也没有意义（里面的内容全在后端），直接不开
		if (!isAuthed()) return;
		if (tab) setState('ui', 'activeSettingsTab', tab);
		animateSettingsProgress(1);
	},
	closeSettings() {
		animateSettingsProgress(0);
		saveLocalSettings();
	},
	setSettingsTab(tab: AppState['ui']['activeSettingsTab']) {
		setState('ui', 'activeSettingsTab', tab);
	},
	/** 媒体默认清晰度：真相在后端 settings.media，走和 providers 一样的防抖写盘 */
	setMediaImageQuality(quality: ImageQuality) {
		setState('media', 'imageQuality', quality);
		scheduleSaveBackend();
	},
	setMediaVideoQuality(quality: VideoQuality) {
		setState('media', 'videoQuality', quality);
		scheduleSaveBackend();
	},
	/** 运行参数常量：整块替换（设置页编辑完一个子块后写回），走和 providers 一样的防抖写盘 */
	setRuntimeParams(next: RuntimeParams) {
		setState('runtimeParams', cloneRuntimeParams(next));
		scheduleSaveBackend();
	},
	setViewMode(mode: ViewMode) {
		setState('ui', 'viewMode', mode);
		saveLocalSettings();
	},

	addProvider(provider: Omit<ModelProvider, 'id'>) {
		const p: ModelProvider = { ...provider, id: uid() };
		setState('providers', (prev) => [...prev, p]);
		// 自动选择第一个模型为「新会话默认模型」
		if (p.models.length > 0 && !state.chatDefaults.standardModel) {
			const ref: ModelRef = { providerId: p.id, modelId: p.models[0].id };
			setState('chatDefaults', 'standardModel', ref);
			if (!state.activeConversationId) setState('chatConfig', 'standardModel', ref);
		}
		scheduleSaveBackend();
		return p.id;
	},
	/**
	 * 从「从 API 拉取」的结果批量写入某个提供商的模型目录（勾选后的子集）。
	 * 按模型 id 去重：已存在的就原地补齐能力字段，不重复添加、不覆盖用户手改的名字。
	 */
	addDiscoveredModels(providerId: string, models: DiscoveredModel[]): number {
		let added = 0;
		setState(
			'providers',
			produce((list) => {
				const provider = list.find((p) => p.id === providerId);
				if (!provider) return;
				for (const discovered of models) {
					const existing = provider.models.find((m) => m.id === discovered.id);
					if (existing) {
						// 只补空字段，不动用户填过的显示名 / 模式 / 参数
						if (!existing.displayName) existing.displayName = discovered.displayName;
						if (!existing.contextWindow && discovered.contextWindow) existing.contextWindow = { ...discovered.contextWindow };
						if (existing.supportsImage === undefined) existing.supportsImage = discovered.supportsImage;
						if (existing.supportsVideo === undefined) existing.supportsVideo = discovered.supportsVideo;
						if (existing.supportsAudio === undefined) existing.supportsAudio = discovered.supportsAudio;
						if (!existing.thinking && discovered.thinking) existing.thinking = { ...discovered.thinking };
						continue;
					}
					provider.models.push({
						id: discovered.id,
						displayName: discovered.displayName,
						role: 'standard',
						customParams: {},
						...(discovered.contextWindow ? { contextWindow: { ...discovered.contextWindow } } : {}),
						supportsImage: discovered.supportsImage,
						supportsVideo: discovered.supportsVideo,
						supportsAudio: discovered.supportsAudio,
						...(discovered.thinking ? { thinking: { ...discovered.thinking } } : {}),
					});
					added++;
				}
			}),
		);
		scheduleSaveBackend();
		return added;
	},
	/**
	 * 导入提供商：整份追加，id 冲突时重新分配（避免把用户现有配置覆盖掉）。
	 * 返回真正写入的份数。
	 */
	importProviders(providers: ModelProvider[]): number {
		const existingIds = new Set(state.providers.map((p) => p.id));
		const incoming = providers.map((p) => {
			const id = existingIds.has(p.id) ? uid() : p.id;
			existingIds.add(id);
			return { ...p, id };
		});
		setState('providers', (prev) => [...prev, ...incoming]);
		scheduleSaveBackend();
		return incoming.length;
	},
	updateProvider(id: string, patch: Partial<ModelProvider>) {
		setState(
			'providers',
			produce((list) => {
				const p = list.find((p) => p.id === id);
				if (p) Object.assign(p, patch);
			}),
		);
		scheduleSaveBackend();
	},
	/**
	 * 复制一个提供商（含模型目录与全部参数），副本**紧跟**在原条目下方、名称加「副本」后缀。
	 * 用途：同一个站点开不同 Key（渠道 / 额度分开算）。
	 */
	copyProvider(id: string) {
		let newId: string | null = null;
		setState(
			'providers',
			produce((list) => {
				const i = list.findIndex((p) => p.id === id);
				if (i < 0) return;
				const clone = JSON.parse(JSON.stringify(list[i])) as ModelProvider;
				clone.id = uid();
				clone.name = `${list[i].name} 副本`;
				newId = clone.id;
				list.splice(i + 1, 0, clone);
			}),
		);
		scheduleSaveBackend();
		return newId as string | null;
	},
	/**
	 * 改单个模型（就地改，**不替换 models 数组**）。
	 * 换数组会让 `<For>` 认为每一行都是新对象、把整片 DOM 重建一遍 ——
	 * 编辑面板里每改一个字段就闪一次，正在输入的文本框还会丢焦点。
	 */
	updateProviderModel(providerId: string, index: number, patch: Partial<ModelProviderModel>) {
		setState(
			'providers',
			produce((list) => {
				const model = list.find((p) => p.id === providerId)?.models[index];
				if (model) Object.assign(model, patch);
			}),
		);
		scheduleSaveBackend();
	},
	addProviderModel(providerId: string) {
		setState(
			'providers',
			produce((list) => {
				const p = list.find((p) => p.id === providerId);
				if (p) p.models.push({ id: '', displayName: '', role: 'standard', customParams: {} });
			}),
		);
		scheduleSaveBackend();
	},
	removeProviderModel(providerId: string, index: number) {
		setState(
			'providers',
			produce((list) => {
				const p = list.find((p) => p.id === providerId);
				if (p) p.models.splice(index, 1);
			}),
		);
		scheduleSaveBackend();
	},
	removeProvider(id: string) {
		// ⚠️ 不能用 produce(list => list.filter(...))：Solid 的 produce 要求原地改 draft，
		// filter 返回的新数组会被 produce 丢掉 —— 表现为「点了删除确认没反应」。整份替换即可。
		setState('providers', (list) => list.filter((p) => p.id !== id));
		// 默认模板与当前会话里指向这家提供商的引用都清掉，免得 chip 显示一个不存在的模型
		if (state.chatDefaults.standardModel?.providerId === id) setState('chatDefaults', 'standardModel', null);
		if (state.chatDefaults.economyModel?.providerId === id) setState('chatDefaults', 'economyModel', null);
		if (state.chatConfig.standardModel?.providerId === id || state.chatConfig.economyModel?.providerId === id) {
			applyChatConfig({
				standardModel: state.chatConfig.standardModel?.providerId === id ? null : state.chatConfig.standardModel,
				economyModel: state.chatConfig.economyModel?.providerId === id ? null : state.chatConfig.economyModel,
			});
		}
		scheduleSaveBackend();
	},

	/** 改当前会话用的模型（标准 / 节省） */
	setChatModel(role: 'standard' | 'economy', ref: ModelRef | null) {
		applyChatConfig(role === 'standard' ? { standardModel: ref } : { economyModel: ref });
	},
	/** 切换当前会话的模式（第一层 chip） */
	setChatMode(modeId: string) {
		applyChatConfig({ modeId });
	},
	/** 改「新会话默认模板」（设置页 → 服务 Tab）。只改全局模板，不动当前会话 */
	updateChatDefaults(patch: Partial<ChatConfig>) {
		setState('chatDefaults', (prev) => ({ ...prev, ...patch }));
		scheduleSaveBackend();
	},
	/**
	 * 设置某个模式的表单参数（Composer 下方由 `mode.json` 的 `form` 动态生成的控件）。
	 */
	setModeParam(modeId: string, key: string, value: ParamValue) {
		const form = state.modes.find((m) => m.id === modeId)?.form ?? [];
		const option = form.find((c) => c.key === key)?.options.find((o) => sameParamValue(o.value, value));
		const controlKeys = new Set(form.map((c) => c.key));
		const next: Record<string, ParamValue> = { ...(state.chatConfig.modeParams[modeId] ?? {}), [key]: value };
		// 只落「有控件的 key」：没有控件的变量（maxRounds 之类）每次读的时候由选项 vars 现算，存下来只会变成改配置后的陈旧值
		for (const [k, v] of Object.entries(option?.vars ?? {})) {
			if (k !== key && controlKeys.has(k)) next[k] = v;
		}
		applyChatConfig({ modeParams: { ...state.chatConfig.modeParams, [modeId]: next } });
	},
	/**
	 * 设置某模型的思考强度档位（模型下拉框第三级菜单）。
	 * 传 null / 空串 = 回到「默认（不传参数）」。
	 */
	setThinkingLevel(providerId: string, modelId: string, level: string | null) {
		const key = `${providerId}/${modelId}`;
		const active = state.conversations.find((c) => c.id === state.activeConversationId);
		// 组内主会话不存自己的配置：以成员当前那份为基准改一个 key，否则「选默认」删不掉成员已有的档位
		const members = active?.groupId && active.groupRole === 'main'
			? state.conversations.filter((c) => c.groupId === active.groupId && c.groupRole === 'member')
			: [];
		const base = members.length ? (members[0].chatConfig?.thinkingLevels ?? {}) : state.chatConfig.thinkingLevels;
		const thinkingLevels = { ...base };
		if (level) thinkingLevels[key] = level;
		else delete thinkingLevels[key];
		applyChatConfig({ thinkingLevels });
	},
	/**
	 * 基座提示词（设置页「提示词」面板）。
	 * 立刻落盘，不走 500ms 防抖——用户点完保存可能马上关面板；失败时由调用方弹窗提示。
	 */
	async saveBasePrompt(text: string) {
		flashServiceWriting();
		setState('basePrompt', text);
		const ok = await agentBridge.setBasePrompt(text);
		// 立刻同步写盘基线，免得下次防抖 PATCH 因为「basePrompt 看着变了」又重发一次
		if (ok && lastSavedPatch) lastSavedPatch = { ...lastSavedPatch, basePrompt: text };
		if (ok) flashServiceSaved();
		else flashServiceFailed();
		return ok;
	},
	/** 重新加载插件并刷新模式列表 */
	async reloadPlugins() {
		const result = await agentBridge.reloadPlugins();
		const [modes, plugins] = await Promise.all([agentBridge.getModes(), agentBridge.getPlugins()]);
		setState('modes', modes);
		setState('pluginErrors', plugins.errors);
		return result;
	},
	/** 从后端拉一次模式列表（启动 / 插件变更后） */
	async refreshModes() {
		const [modes, plugins] = await Promise.all([agentBridge.getModes(), agentBridge.getPlugins()]);
		setState('modes', modes);
		setState('pluginErrors', plugins.errors);
		return modes;
	},
	/** 从后端拉一次 skill 目录（启动 / skill 变更后），整体替换 */
	async refreshSkills() {
		const catalog = await agentBridge.getSkills();
		setState('skillCatalog', catalog);
		return catalog;
	},
	/** 直接写入 skill 目录（设置页「技能」Tab 用，不触发后端请求） */
	setSkillCatalog(catalog: SkillCatalog) {
		setState('skillCatalog', catalog);
	},
	/** 从后端重新取一次构建 / 运行信息（设置页「通用」面板手动刷新用） */
	async refreshServiceHealth() {
		const info = await agentBridge.health();
		setState('serviceHealth', info);
		return info;
	},
	/** 回答 ask_user 提问卡片 */
	async answerToolCall(conversationId: string, toolCallId: string, result: string) {
		return agentBridge.answerToolCall({ conversationId, toolCallId, result });
	},

	/**
	 * 切换**当前会话**的工具安全性档位。
	 * 只影响这个会话之后开始的 run（后端开跑时从 chatConfig 固化），随会话 ctx.json 持久化。
	 */
	async setSafety(safety: agentBridge.ToolSafety) {
		applyChatConfig({ safety });
		return { ok: true };
	},

	/**
	 * 全局启用 / 禁用一个 skill（与会话无关）。skill 默认全开，这里只增删禁用列表。
	 * 写到 settings.disabledSkills，对所有会话立即生效（runner 开跑时读全局配置）。
	 */
	setSkillDisabled(id: string, disabled: boolean) {
		const next = new Set(state.skillCatalog.disabledSkills);
		if (disabled) next.add(id);
		else next.delete(id);
		setState('skillCatalog', 'disabledSkills', [...next]);
		scheduleSaveBackend();
	},

	/**
	 * 全局允许 / 禁止提示词模板读取工作目录 AGENTS.md（与会话无关）。
	 * 写到 settings.injectAgentsMd，下一次 run 开跑时生效（在飞的 run 不受影响）。
	 */
	setInjectAgentsMd(enabled: boolean) {
		setState('injectAgentsMd', enabled);
		scheduleSaveBackend();
	},

	/**
	 * 切换内置 mock（开发用）。
	 * ⚠️ 运行期间后端会拒绝（409）→ 只有后端接受了才更新本地状态，失败原样返回给调用方提示。
	 */
	async setMock(params: { enabled?: boolean; scenario?: string }) {
		const result = await agentBridge.setMock(params);
		if (result.ok) {
			setState('mock', (prev) => ({
				...prev,
				enabled: params.enabled ?? prev.enabled,
				scenario: params.scenario ?? prev.scenario,
			}));
		}
		return result;
	},

	/* ---------- MCP 服务器 ---------- */

	addMcpServer(server: Omit<McpServerConfig, 'id'>) {
		const s: McpServerConfig = { ...server, id: uid() };
		setState('mcpServers', (prev) => [...prev, s]);
		scheduleSaveBackend();
		return s;
	},
	updateMcpServer(id: string, patch: Partial<McpServerConfig>) {
		setState(
			'mcpServers',
			produce((list) => {
				const s = list.find((s) => s.id === id);
				if (s) Object.assign(s, patch);
			}),
		);
		scheduleSaveBackend();
	},
	removeMcpServer(id: string) {
		setState(
			'mcpServers',
			produce((list) => list.filter((s) => s.id !== id)),
		);
		scheduleSaveBackend();
	},
	/** 单独改 enabled 时立刻保存（后端收到 PUT 就会同步连接） */
	setMcpServerEnabled(id: string, enabled: boolean) {
		setState(
			'mcpServers',
			produce((list) => {
				const s = list.find((s) => s.id === id);
				if (s) s.enabled = enabled;
			}),
		);
		scheduleSaveBackend();
	},
	/** 保存后立即触发一次后端重连（新增服务器时用，否则要等 debounce 500ms） */
	async flushMcpServers() {
		const ok = await agentBridge.setMcpServers(state.mcpServers);
		await actions.refreshMcpStatus();
		return ok;
	},
	/** 重置为默认：后端整份写回内置示例配置，前端跟着换成后端返回的列表 */
	async resetMcpServers() {
		const servers = await agentBridge.resetMcpServers();
		setState('mcpServers', servers);
		await actions.refreshMcpStatus();
		return servers;
	},
	async refreshMcpStatus() {
		// 后端 PUT / connect 都会 await syncAll 完成后才返回，所以这里读到的一定是同步后的状态
		const status = await agentBridge.getMcpStatus();
		setState('mcpStatus', status);
		return status;
	},
	async connectMcpServer(id: string) {
		const result = await agentBridge.connectMcpServer(id);
		await actions.refreshMcpStatus();
		return result;
	},
	async disconnectMcpServer(id: string) {
		await agentBridge.disconnectMcpServer(id);
		await actions.refreshMcpStatus();
	},
};

// #endregion

// #region Selectors

/**
 * 已登录（= 界面闸门打开）。**这是 UI 的唯一判据**：
 * 侧边栏、聊天区、设置面板都挂在它下面；未登录时整块不渲染。
 */
export function isAuthed(): boolean {
	return state.auth.status === 'connected';
}

/** 当前用户是否有某个权限（权限项只有「用户管理」，见 shared/agent.ts §11） */
export function hasPermission(permission: Permission): boolean {
	return state.auth.permissions.includes(permission);
}

/**
 * 连接目标是不是**本机默认端点**（127.0.0.1:18999）。
 *
 * 只有它才谈得上「本应用 spawn 的 / 探活接入的」—— 连到别的机器时，那台机器上的服务
 * 跟本应用的主进程毫无关系。`localhost` 与 `[::1]` 都算本机。
 */
export function isLocalEndpoint( host = state.auth.endpoint.host, port = state.auth.endpoint.port): boolean {
	const h = host.trim().toLowerCase();
	const local = h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
	return local && port === agentBridge.LOCAL_ENDPOINT.port;
}

/**
 * 服务标识（侧边栏 / 连接面板 / 设置页共用）。
 *
 * 展示的是**接入的地址**（IP:端口），因为这才是用户真正需要知道的事；
 * - 本机端点且被本应用 spawn：额外缀「（已托管）」（那个进程会随应用一起退出）
 * - 其他地址：缀「（外部服务）」—— spawn / adopt 那一套在那儿没有意义
 */
export function serviceOriginLabel(origin = state.auth.serviceOrigin, host = state.auth.endpoint.host, port = state.auth.endpoint.port): string {
	const text = `${host}:${port}`;
	if (!isLocalEndpoint(host, port)) return `${text}（外部服务）`;
	if (origin === 'spawned') return `${text}（已托管）`;
	// adopted / unknown 都只给地址：浏览器没有主进程，页面必然是接入现有服务
	return text;
}

/** 服务是不是「本应用托管」的（会随应用一起退出）；连接面板用它决定是否标「已托管」 */
export function serviceManaged(host = state.auth.endpoint.host, port = state.auth.endpoint.port): boolean {
	return isLocalEndpoint(host, port) && state.auth.serviceOrigin === 'spawned';
}

export function getActiveConversation(): UIConversation | null {
	if (!state.activeConversationId) return null;
	return state.conversations.find((c) => c.id === state.activeConversationId) ?? null;
}

/**
 * 一个会话的 run 是否**还活着**（running 或 waiting）。
 *
 * 侧边栏点亮、「停止运行」入口、Esc 快捷键都共用这个判据 ——
 * 不区分「正在产出」和「等待客户端」，因为两种状态下用户都可能想停掉它。
 */
export function isConversationAlive(conv: UIConversation | null): boolean {
	if (!conv) return false;
	const s = conv.runStatus;
	return s === 'running' || s === 'waiting';
}

export function getProviderById(id: string): ModelProvider | undefined {
	return state.providers.find((p) => p.id === id);
}

export function getModeSummary(modeId: string): ModeSummary | undefined {
	return state.modes.find((m) => m.id === modeId);
}

/** 当前模式的展示名 */
export function currentModeName(): string {
	return state.modes.find((m) => m.id === state.chatConfig.modeId)?.name ?? state.chatConfig.modeId;
}

// #endregion

// #region Actions

/**
 * 应用启动：**只加载本地设置**（主题 / 界面 / 上次登录的凭据）。
 * 后端数据（模型、文件夹、会话、MCP）要等 `logic/authController.ts` 登录成功后才拉 ——
 * 现在所有 `/api/*` 都要求带 sessionId，提前拉只会拿到一片 401。
 */
export async function initApp() {
	loadLocalSettings();

	console.log(`[App] 运行环境: ${isElectrobunEnv() ? 'electrobun' : '浏览器'}`);
}

// #endregion