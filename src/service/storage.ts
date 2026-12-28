/* ==========================================================================
   Service Storage — MindTheGap-Harness

   持久化层。访问方式全部是 Proxy，读写像操作普通 js object。

   v2 的存储结构（一个会话一个文件夹）：
     ~/.mindthegap-harness/
       settings.json
       plugins/                                  # 用户插件（由 plugins/loader 扫描）
       conversations/<conversationId>/
         ctx.json                                # 全量：meta + modeId + agentCtx（唯一真相）
         requestLog.jsonl                        # LLM 层账本（诊断日志，可删）
         backups/                                # 内务区：删除兜底（没有回收站时）
         workspace/                              # 模型的临时作业区，子目录由需要时现建

   ⚠️ 内务区（ctx.json / requestLog.jsonl / backups）与作业区（workspace）是两种东西：
   前者是应用自己的数据，后者是模型可以随便写的地方。**不做路径级拦截**（用户取舍），
   但提示词里只把 workspace 指给模型。

   ⚠️ ctx.json 里**没有 UI 消息**（2026-09-14 起）：界面内容由 `mainview/logic/projection.ts`
   从 agentCtx 现算，不再持久化一份投影。

   - settings：进程启动时通过 loadSettings() **异步读盘一次**（在 HTTP 服务监听前完成），
     之后读全走内存缓存；任意层级的写都会自动 700ms 防抖落盘。
   - conversations：按 id 索引的集合代理，读 = 懒加载，写 = 刷新 updatedAt + 防抖落盘。

   前提：后端是单例，「内存即真相」。
   ========================================================================== */

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { execSync } from 'node:child_process';
import type { AgentCtx, ChatConfig, ConversationMeta, DiscussionGroup, ModelRef, ServiceConversation, ServiceSettings, ToolSafety, McpServerConfig } from '../shared/agent';
import { defaultUsers, DEFAULT_MEDIA_SETTINGS, DEFAULT_CHAT_CONFIG, DEFAULT_RUNTIME_PARAMS } from '../shared/agent';

// #region 路径 & 文件读写

const DATA_DIR = join(homedir(), '.mindthegap-harness');
const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
const GROUPS_FILE = join(DATA_DIR, 'groups.json');
const CONVERSATIONS_DIR = join(DATA_DIR, 'conversations');

/** 用量账本：独立于会话目录，删会话 / 清请求日志都不影响它 */
export function usageLogPath(): string {
	return join(DATA_DIR, 'usage.jsonl');
}

/** 落盘防抖时长（ms） */
const SAVE_DEBOUNCE_MS = 700;

/** 全局媒体缓存：空白会话的预览产物 + 首句发出后回填真会话的素材 */
export function mediaCacheDir(): string {
	return join(DATA_DIR, 'media-cache');
}

/** 会话目录（workspace / backups / requestLog 的根） */
export function conversationDir(conversationId: string): string {
	return join(CONVERSATIONS_DIR, conversationId);
}

/** 会话的删除兜底目录（不属于模型作业区） */
export function conversationBackupsDir(conversationId: string): string {
	return join(conversationDir(conversationId), 'backups');
}

/** 会话的 ctx.json 路径 */
export function conversationCtxPath(conversationId: string): string {
	return join(conversationDir(conversationId), 'ctx.json');
}

/**
 * 确保会话目录与内务子目录存在。
 * ⚠️ 只建 `workspace/`（模型作业区）与 `backups/`（删除兜底），**不预建 docs / tmp** ——
 *    模型写文件时父目录会自动创建，目录结构由任务现场决定。
 */
export function ensureConversationDir(conversationId: string): string {
	const dir = conversationDir(conversationId);
	for (const sub of ['', 'workspace', 'backups']) {
		const target = sub ? join(dir, sub) : dir;
		if (!existsSync(target)) mkdirSync(target, { recursive: true });
	}
	return dir;
}

function readJsonFile<T>(filePath: string, fallback: T): T {
	try {
		if (!existsSync(filePath)) return fallback;
		return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
	} catch {
		return fallback;
	}
}

function writeJsonFile(filePath: string, data: unknown) {
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

// #endregion

// #region 深层 Proxy（读透传 / 写通知）

/** 任一层级发生 set / delete 时的回调 */
type ChangeNotifier = () => void;

/** proxy → 原始对象，用于把别处传进来的代理还原成裸数据再存 */
const rawOfProxy = new WeakMap<object, object>();

/**
 * 只有普通对象和数组需要继续往下代理。
 * 持久化的数据模型全是 JSON 可序列化结构，不含 Date / Map / class 实例。
 */
function isContainer(value: unknown): value is object {
	if (value === null || typeof value !== 'object') return false;
	if (Array.isArray(value)) return true;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** 若传进来的是本模块产出的代理，取回它包裹的原始对象（避免把代理存进数据树造成别名混乱） */
function unwrap<T>(value: T): T {
	if (value !== null && typeof value === 'object') {
		const raw = rawOfProxy.get(value as unknown as object);
		if (raw) return raw as unknown as T;
	}
	return value;
}

/**
 * 递归代理一棵数据树：
 * - get：容器类型继续包代理（同一原始对象复用同一代理，靠 cache 保证引用稳定）
 * - set / deleteProperty：改到原始对象上，然后 notify()
 *
 * 注意 Reflect.set / Reflect.get 都不传 receiver，避免把写操作再转回代理自身。
 */
function deepProxy<T extends object>(target: T, notify: ChangeNotifier, cache: WeakMap<object, object>): T {
	const cached = cache.get(target);	// 递归 deepProxy 时，避免重复创建代理
	if (cached) return cached as T;

	const proxy = new Proxy(target, {
		get(obj, prop) {
			const value = Reflect.get(obj, prop);
			return isContainer(value) ? deepProxy(value, notify, cache) : value;
		},
		set(obj, prop, value) {
			const next = unwrap(value);
			// 值没变就不算修改（数组 push 会顺带写 length，这里能挡掉一部分空写）
			if (Reflect.get(obj, prop) === next && prop in obj) return true;
			const ok = Reflect.set(obj, prop, next);
			if (ok) notify();
			return ok;
		},
		deleteProperty(obj, prop) {
			if (!(prop in obj)) return true;
			const ok = Reflect.deleteProperty(obj, prop);
			if (ok) notify();
			return ok;
		},
	});

	cache.set(target, proxy);
	rawOfProxy.set(proxy, target);
	return proxy as T;
}

/**
 * 深拷贝出一份裸数据。
 * 把设置里的数据交给其它子系统长期持有时必须用它，
 * 否则对方拿到的是活代理，settings 之后的修改会「悄悄」改掉对方手里的旧值
 * （例如 mcpManager 靠新旧 config 比对判断是否需要重连）。
 */
export function snapshot<T>(value: T): T {
	if (value === undefined) return value;
	return JSON.parse(JSON.stringify(value)) as T;
}

// #endregion

// #region 设置（settings.json）

/**
 * 定位内置示例 MCP 服务器的入口文件（mcp-servers/<name>/index.js）。
 * 主进程的 cwd 在 dev（项目根）和打包后（应用目录）下并不一致，
 * 而 MCP 服务器是 spawn 出来的独立子进程，必须拿到绝对路径才可靠。
 */
function resolveBuiltinServerPath(name: string): string | null {
	const rel = join('mcp-servers', name, 'index.js');
	let dir = process.cwd();
	for (let i = 0; i < 6; i++) {
		const candidate = join(dir, rel);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/**
 * 内置示例服务器：求正弦。
 * 名字以英文 sine 开头，是为了让工具前缀（mcp__sine__xxx）不含中文，
 * 因为多数 LLM 供应商限制工具名只能由字母数字和下划线组成。
 */
function builtinSineServer(): McpServerConfig {
	const path = resolveBuiltinServerPath('sine');
	return {
		id: 'builtin-sine',
		name: 'sine 正弦函数（内置示例）',
		enabled: path !== null,
		transport: 'stdio',
		command: 'node',
		args: path ? [path] : [],
		env: {},
	};
}

/**
 * 内置示例服务器：求正切（HTTP）。
 * 与 sine 的差别是传输走 Streamable HTTP，进程由后端按 launch 拉起 —— 顺带把保活链路跑通。
 * 端口见 mcp-servers/tangent/index.js（默认 3927，可用 TANGENT_MCP_PORT 覆盖）。
 */
function builtinTangentServer(): McpServerConfig {
	const path = resolveBuiltinServerPath('tangent');
	return {
		id: 'builtin-tangent',
		name: 'tangent 正切函数（内置示例）',
		enabled: path !== null,
		transport: 'http',
		url: 'http://127.0.0.1:3927/mcp',
		launch: { command: 'node', args: path ? [path] : [] },
	};
}

/**
 * 内置服务器：本地知识库检索（gaprag）。
 * 它是 HTTP 传输，但**不只是**一个 MCP 端点 —— 同一个端口还提供一套管理界面
 * （导入文件、预览切片、生成向量、测试检索），用户要在浏览器里打开
 * http://127.0.0.1:3930/ 完成入库，MCP 才有东西可查。数据落在
 * ~/.mindthegap-harness/rag，不随打包产物走。
 *
 * 默认 enabled 跟随入口文件是否存在；用户没建库时工具会如实回答「知识库是空的」，
 * 不会报错，所以缺省开着不会污染对话。
 */
function builtinGapragServer(): McpServerConfig {
	const path = resolveBuiltinServerPath('gaprag');
	return {
		id: 'builtin-gaprag',
		// ⚠️ 名字决定工具前缀（`sanitizePrefix` 会把空格和中文压成一个下划线）。
		// 写成「gaprag 本地知识库检索（内置）」，前缀才是干净的 `gaprag`；
		// 名字里再嵌一个英文 RAG 会变成 mcp__gaprag_RAG__rag_search，绕口。
		name: 'gaprag 本地知识库检索（内置）',
		enabled: path !== null,
		transport: 'http',
		url: 'http://127.0.0.1:3930/mcp',
		launch: { command: 'node', args: path ? [path] : [] },
	};
}

/**
 * 内置示例配置。「重置为默认」就是把这份整份写回 settings.mcpServers
 */
export function defaultMcpServers(): McpServerConfig[] {
	return [builtinSineServer(), builtinTangentServer(), builtinGapragServer()];
}

const defaultSettings: ServiceSettings = {
	providers: [],
	// 新会话的默认聊天配置（模板）。每个会话自己的那份在 ctx.json 的 chatConfig 里
	chatDefaults: { ...DEFAULT_CHAT_CONFIG },
	// 基座提示词没有默认值：唯一来源是 settings.basePrompt，没填就是空串（空串是合法状态）。
	// 这里列出来只是为了让缺字段的老 settings.json 补上一个空键，免得读侧到处判 undefined。
	basePrompt: '',
	// 是否允许模板 {{ agentsMd }} 读工作目录下的 AGENTS.md；默认允许，老配置缺键由 loadSettings 补上
	injectAgentsMd: true,
	// 图片 / 视频输入默认档位：缺字段的老 settings.json 由 loadSettings 整键补上
	media: { ...DEFAULT_MEDIA_SETTINGS },
	folders: [{ id: 'local', isLocal: true }],
	mcpServers: defaultMcpServers(),
	disabledSkills: [],	// skill 默认全开，这里只记被禁用的 id（与会话无关，全局一份）
	// 默认只有一个「空用户名 = 管理员、无密码、全权限」的账号（见 auth.ts）。
	// 老 settings.json 没有这个键时也会走这里；用户在设置页建了账号之后就以磁盘为准。
	users: defaultUsers(),
	debug: {
		mock: { enabled: false, scenario: 'web' },
	},
	// 运行参数常量：原硬编码常量统一收这里，由 service/runtimeParams.ts 推送到各模块的 config 对象。
	// 老 settings.json 没有这个键时由 loadSettings 的逐项补默认值机制兜底。
	runtimeParams: { ...DEFAULT_RUNTIME_PARAMS },
};

/**
 * 异步从磁盘加载设置进内存镜像。
 * 幂等（重复调用只读一次盘），必须在使用 settings 前完成 ——
 * index.ts 在启动 HTTP 服务与 MCP 同步前会先 await 它。
 */
let settingsLoaded = false;
let settingsLoadPromise: Promise<void> | null = null;

export function loadSettings(): Promise<void> {
	if (settingsLoaded) return Promise.resolve();
	if (!settingsLoadPromise) settingsLoadPromise = doLoadSettings();
	return settingsLoadPromise;
}

async function doLoadSettings(): Promise<void> {
	let raw: Partial<ServiceSettings> = {};
	try {
		raw = JSON.parse(await readFile(SETTINGS_FILE, 'utf-8')) as Partial<ServiceSettings>;
	} catch {
		// 文件不存在或损坏 → 保持默认值
	}
	// settings.json 里没有的字段一律保持默认值。
	// 注意不能直接 {...defaultSettings, ...raw}：raw 里显式存在的 undefined 会覆盖默认值。
	for (const key of Object.keys(defaultSettings) as (keyof ServiceSettings)[]) {
		const value = (raw as Record<string, unknown>)[key];
		if (value !== undefined) (settingsRaw as unknown as Record<string, unknown>)[key] = value;
	}

	// 老 settings.json 把「默认模型 / 安全性」摊在顶层，收进 chatDefaults 这一份模板里。
	// 之后无论新老文件都补齐子字段，读侧不必到处判 undefined。
	const legacy = raw as Record<string, unknown> & {
		currentStandardModel?: ModelRef | null;
		currentEconomyModel?: ModelRef | null;
		safety?: ToolSafety;
	};
	if (legacy.chatDefaults === undefined) {
		settingsRaw.chatDefaults = {
			...settingsRaw.chatDefaults,
			standardModel: legacy.currentStandardModel ?? null,
			economyModel: legacy.currentEconomyModel ?? null,
			safety: legacy.safety ?? DEFAULT_CHAT_CONFIG.safety,
		};
	}
	settingsRaw.chatDefaults = {
		...DEFAULT_CHAT_CONFIG,
		...settingsRaw.chatDefaults,
		thinkingLevels: { ...(settingsRaw.chatDefaults.thinkingLevels ?? {}) },
		modeParams: { ...(settingsRaw.chatDefaults.modeParams ?? {}) },
	};

	// 老 settings.json 把 requestLog 放在 debug.requestLog，现迁到 runtimeParams.requestLog。
	// 只在老字段存在、且新位置还没被显式设置过时搬迁，避免覆盖用户已经调过的新值。
	// const legacyRequestLog = (raw.debug as Record<string, unknown> | undefined)?.requestLog as Record<string, unknown> | undefined;
	// if (legacyRequestLog) {
	// 	const target = settingsRaw.runtimeParams.requestLog;
	// 	settingsRaw.runtimeParams.requestLog = {
	// 		...target,
	// 		...legacyRequestLog,
	// 		level: legacyRequestLog.level === 'full' || legacyRequestLog.level === 'input' ? legacyRequestLog.level : target.level,
	// 	};
	// }

	// 基座提示词没有任何「缺失就补默认值」的逻辑：没填就是空串（用户可以在设置页清空），
	// 空串是合法状态。缺字段时上面那个默认值循环会补一个空串进来。

	settingsLoaded = true;
}

/** 磁盘数据的内存镜像。落盘写它，settings 只是它的代理外壳 */
const settingsRaw: ServiceSettings = { ...defaultSettings };

let settingsTimer: ReturnType<typeof setTimeout> | null = null;
let settingsDirty = false;

function scheduleSettingsSave() {
	settingsDirty = true;
	if (settingsTimer !== null) clearTimeout(settingsTimer);
	settingsTimer = setTimeout(() => {
		settingsTimer = null;
		flushSettings();
	}, SAVE_DEBOUNCE_MS);
}

/** 立刻把待写的设置落盘（无改动则什么都不做） */
export function flushSettings() {
	if (settingsTimer !== null) {
		clearTimeout(settingsTimer);
		settingsTimer = null;
	}
	if (!settingsDirty) return;
	settingsDirty = false;
	try {
		writeJsonFile(SETTINGS_FILE, settingsRaw);
	} catch (e) {
		settingsDirty = true;
		console.error(`[Storage] 写入 settings.json 失败: ${(e as Error).message}`);
	}
}

/**
 * 全局设置。像普通对象一样读写即可（先 await loadSettings() 再用）：
 *   settings.providers                    // 读（内存缓存，无 IO）
 *   settings.providers = [...]            // 写（700ms 防抖落盘）
 *   settings.basePrompt = '...'           // 深层/顶层写都会触发落盘
 */
export const settings: ServiceSettings = deepProxy(settingsRaw, scheduleSettingsSave, new WeakMap());

// #endregion

// #region 讨论组（groups.json）

/**
 * 讨论组关系的唯一真相。与 settings 同款：启动时异步读盘一次，之后读走内存、写 700ms 防抖落盘。
 * 老数据没有 groups.json → 空对象兜底，所有会话按普通会话处理（零迁移）。
 */
const groupsRaw: Record<string, DiscussionGroup> = {};

let groupsLoaded = false;
let groupsLoadPromise: Promise<void> | null = null;

export function loadGroups(): Promise<void> {
	if (groupsLoaded) return Promise.resolve();
	if (!groupsLoadPromise) {
		groupsLoadPromise = (async () => {
			try {
				const raw = JSON.parse(await readFile(GROUPS_FILE, 'utf-8')) as Record<string, DiscussionGroup>;
				if (raw && typeof raw === 'object') Object.assign(groupsRaw, raw);
			} catch {
				// 文件不存在或损坏 → 保持空
			}
			groupsLoaded = true;
		})();
	}
	return groupsLoadPromise;
}

let groupsTimer: ReturnType<typeof setTimeout> | null = null;
let groupsDirty = false;

function scheduleGroupsSave() {
	groupsDirty = true;
	if (groupsTimer !== null) clearTimeout(groupsTimer);
	groupsTimer = setTimeout(() => {
		groupsTimer = null;
		flushGroups();
	}, SAVE_DEBOUNCE_MS);
}

export function flushGroups() {
	if (groupsTimer !== null) {
		clearTimeout(groupsTimer);
		groupsTimer = null;
	}
	if (!groupsDirty) return;
	groupsDirty = false;
	try {
		writeJsonFile(GROUPS_FILE, groupsRaw);
	} catch (e) {
		groupsDirty = true;
		console.error(`[Storage] 写入 groups.json 失败: ${(e as Error).message}`);
	}
}

/** 讨论组集合：discussionGroups[id] 读写，delete 删组（落盘防抖） */
export const discussionGroups: Record<string, DiscussionGroup> = deepProxy(groupsRaw, scheduleGroupsSave, new WeakMap());

/** 会话当前所属的讨论组（不在组里返回 undefined） */
export function groupOfConversation(conversationId: string): DiscussionGroup | undefined {
	const groupId = conversations[conversationId]?.groupId;
	return groupId ? discussionGroups[groupId] : undefined;
}

// #endregion

// #region 会话（conversations/<id>/ctx.json）

interface ConversationSlot {
	raw: ServiceConversation;
	proxy: ServiceConversation;
	timer: ReturnType<typeof setTimeout> | null;
	dirty: boolean;
}

/** id → 已加载的会话（内存缓存） */
const slots = new Map<string, ConversationSlot>();

/** 为原始会话数据创建一个 slot */
function openSlot(raw: ServiceConversation): ConversationSlot {
	const slot: ConversationSlot = { raw, proxy: raw, timer: null, dirty: false };
	slot.proxy = deepProxy(raw, () => touchConversation(slot), new WeakMap());
	slots.set(raw.id, slot);
	return slot;
}

/** 会话被改动：刷新 updatedAt 并安排防抖落盘 */
function touchConversation(slot: ConversationSlot) {
	slot.raw.updatedAt = Date.now();
	slot.dirty = true;
	if (slot.timer !== null) clearTimeout(slot.timer);
	slot.timer = setTimeout(() => {
		slot.timer = null;
		flushConversation(slot.raw.id);
	}, SAVE_DEBOUNCE_MS);
}

/** 立刻把某个会话落盘（无改动则什么都不做）。落盘是全量的，推送是增量的——两条独立路径 */
export function flushConversation(id: string) {
	const slot = slots.get(id);
	if (!slot) return;
	if (slot.timer !== null) {
		clearTimeout(slot.timer);
		slot.timer = null;
	}
	if (!slot.dirty) return;
	slot.dirty = false;
	try {
		ensureConversationDir(id);
		writeJsonFile(conversationCtxPath(id), slot.raw);
	} catch (e) {
		slot.dirty = true;
		console.error(`[Storage] 写入会话 ${id} 失败: ${(e as Error).message}`);
	}
}

/** 从缓存中取一个会话（不存在则从磁盘读取并缓存；仍不存在返回 undefined） */
function loadConversation(id: string): ServiceConversation | undefined {
	const slot = slots.get(id);
	if (slot) return slot.proxy;
	const raw = readJsonFile<ServiceConversation | null>(conversationCtxPath(id), null);
	if (!raw) return undefined;
	// 以目录名为准（会话 id 就是目录名）
	raw.id = id;
	return openSlot(raw).proxy;
}

function removeConversation(id: string) {
	const slot = slots.get(id);
	if (slot?.timer) clearTimeout(slot.timer);
	slots.delete(id);
	const dir = conversationDir(id);
	if (existsSync(dir)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch (e) {
			console.error(`[Storage] 删除会话目录 ${id} 失败: ${(e as Error).message}`);
		}
	}
}

/** 覆盖式写入一整个会话（用于 conversations[id] = conv，立即落盘） */
function putConversation(id: string, conv: ServiceConversation) {
	const slot = slots.get(id);
	if (slot?.timer) clearTimeout(slot.timer);
	slots.delete(id);
	const raw: ServiceConversation = { ...conv, id, updatedAt: Date.now() };
	ensureConversationDir(id);
	writeJsonFile(conversationCtxPath(id), raw);
	openSlot(raw);
}

/**
 * 会话集合。索引读写等价于文件读写：
 *   conversations['abc123']                       // 读（懒加载 + 缓存），不存在返回 undefined
 *   conversations['abc123'].title = '新标题'       // 写（自动刷新 updatedAt，700ms 防抖落盘）
 *   delete conversations['abc123']                // 删除整个会话目录
 */
export interface ConversationStore {
	[id: string]: ServiceConversation | undefined;
}

export const conversations: ConversationStore = new Proxy({} as ConversationStore, {
	get(_target, prop) {
		if (typeof prop !== 'string') return undefined;
		return loadConversation(prop);
	},
	set(_target, prop, value) {
		if (typeof prop !== 'string') return false;
		const conv = unwrap(value) as ServiceConversation | undefined;
		if (!conv) {
			removeConversation(prop);
			return true;
		}
		putConversation(prop, conv);
		return true;
	},
	deleteProperty(_target, prop) {
		if (typeof prop === 'string') removeConversation(prop);
		return true;
	},
	has(_target, prop) {
		if (typeof prop !== 'string') return false;
		return slots.has(prop) || existsSync(conversationCtxPath(prop));
	},
	ownKeys() {
		return conversationMetas().map((m) => m.id);
	},
	getOwnPropertyDescriptor(_target, prop) {
		if (typeof prop !== 'string') return undefined;
		const conv = loadConversation(prop);
		if (!conv) return undefined;
		// 必须 configurable + enumerable，否则 Object.keys / values 会把它过滤掉或直接抛错
		return { value: conv, writable: true, enumerable: true, configurable: true };
	},
});

/**
 * 会话头部面包屑的「额外信息」：当前工作目录的 `branch @ shortCommit`。
 *
 * 不是 git 仓库 / 没装 git / 路径不存在 → 返回 undefined（面包屑那一段直接不显示）。
 * 「本地」分组没有 path，也是 undefined。
 *
 * ⚠️ 有 TTL 缓存（key = 文件夹路径）：切分支 / 新提交后最多 10 秒才会反映到面包屑上，
 * 但每轮渲染也不至于每轮都起一次 git 进程。**不落盘** —— 这是运行时计算，不是会话数据。
 */
const extraInfoCache = new Map<string, { at: number; value: string | null }>();
const EXTRA_INFO_TTL_MS = 10_000;

export function getFolderExtraInfo(folderId: string): string | undefined {
	if (!folderId || folderId === 'local') return undefined;
	const folder = settings.folders.find((f) => f.id === folderId);
	const cwd = folder?.path ?? folderId;
	if (!cwd || !existsSync(cwd)) return undefined;

	const hit = extraInfoCache.get(cwd);
	if (hit && Date.now() - hit.at < EXTRA_INFO_TTL_MS) return hit.value ?? undefined;

	let value: string | null = null;
	try {
		const run = (args: string) =>
			execSync(`git -C "${cwd}" ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
		const branch = run('rev-parse --abbrev-ref HEAD');
		const shortCommit = run('rev-parse --short HEAD');
		if (branch && shortCommit) value = `${branch} @ ${shortCommit}`;
	} catch {
		// 不是 git 仓库 / 没装 git：保持 null，界面上不显示
	}
	extraInfoCache.set(cwd, { at: Date.now(), value });
	return value ?? undefined;
}

/**
 * 全部会话的元信息（不含 messages / agentCtx），按 updatedAt 倒序。
 * 已加载进内存的会话优先用缓存，保证还在防抖窗口里的改动也能立刻反映到列表上。
 *
 * ⚠️ `extraInfo` 是**运行时计算**（走 getFolderExtraInfo，有 TTL 缓存），不从 ctx.json 读，
 * 所以列表接口每次都会现算 —— 缓存命中时几乎零开销。
 */
export function conversationMetas(): ConversationMeta[] {
	if (!existsSync(CONVERSATIONS_DIR)) mkdirSync(CONVERSATIONS_DIR, { recursive: true });
	const metas: ConversationMeta[] = [];
	for (const entry of readdirSync(CONVERSATIONS_DIR, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;	// 一个会话一个目录，目录之外的文件忽略
		const id = entry.name;
		const conv = slots.get(id)?.raw ?? readJsonFile<ServiceConversation | null>(conversationCtxPath(id), null);
		if (!conv) continue;
		metas.push({
			id: conv.id ?? id,
			folderId: conv.folderId,
			title: conv.title,
			description: conv.description,
			modeId: conv.modeId,
			createdAt: conv.createdAt,
			updatedAt: conv.updatedAt,
			extraInfo: getFolderExtraInfo(conv.folderId),
			chatConfig: conv.chatConfig,	// 会话自己的聊天配置随 meta 一起下发：切会话时前端同步读回，不必再发一次请求
			rootAgentId: conv.rootAgentId,	// 子会话标记：根 Agent / 来源父会话（侧边栏平铺时打「子任务」标记用）
			parentConversationId: conv.parentConversationId,
			groupId: conv.groupId,
			groupRole: conv.groupRole,
		});
	}
	return metas.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * 会话 id：`年月日时分秒-6位随机`，例如 `20260911143400-a1b2c3`。
 * 纯随机 id 在文件管理器里完全无法按时间排序，加了时间前缀就能直接按目录名排。
 * 同秒创建多个会话时靠随机后缀 + 下面的重试循环保证唯一。
 */
function newConversationId(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, '0');
	const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
	return `${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 新建会话（需要生成 id 和默认字段），返回可直接改的代理 */
export function createConversation(params: { folderId?: string; title?: string; modeId?: string; chatConfig?: ChatConfig; rootAgentId?: string; parentConversationId?: string; groupId?: string; groupRole?: 'main' | 'member' } = {}): ServiceConversation {
	let id = newConversationId();
	while (slots.has(id) || existsSync(conversationDir(id))) {
		id = newConversationId();
	}
	const now = Date.now();
	// 「新建会话 = 以当前默认模板克隆一份」：之后这个会话怎么改都只改自己这份
	const chatConfig: ChatConfig = {
		...DEFAULT_CHAT_CONFIG,
		...(params.chatConfig ?? {}),
		modeId: params.chatConfig?.modeId ?? params.modeId ?? DEFAULT_CHAT_CONFIG.modeId,
	};
	const raw: ServiceConversation = {
		id,
		folderId: params.folderId ?? 'local',
		title: params.title ?? '新任务',
		modeId: chatConfig.modeId,
		createdAt: now,
		updatedAt: now,
		chatConfig,
	};
	// 子会话才带这两个字段（普通会话不写 undefined 键，保持 ctx.json 干净）
	if (params.rootAgentId) raw.rootAgentId = params.rootAgentId;
	if (params.parentConversationId) raw.parentConversationId = params.parentConversationId;
	if (params.groupId) raw.groupId = params.groupId;
	if (params.groupRole) raw.groupRole = params.groupRole;
	ensureConversationDir(id);
	writeJsonFile(conversationCtxPath(id), raw);
	return openSlot(raw).proxy;
}

/** 会话的 Agent 上下文（等价于 conversations[id]?.agentCtx ?? null，只是调用点更短） */
export function getConversationCtxById(id: string): AgentCtx | null {
	return conversations[id]?.agentCtx ?? null;
}

// #endregion

// #region 退出前落盘

/** 把所有待写数据立即落盘 */
export function flushAll() {
	flushSettings();
	flushGroups();
	for (const id of Array.from(slots.keys())) flushConversation(id);
}

// 防抖窗口内进程退出会丢最后一次改动，尽量在退出钩子里补一次同步写。
// Cottontail(JSC) 对 process 事件的支持不保证，所以整体 try 包裹，失败也不影响主流程。
try {
	if (typeof process !== 'undefined' && typeof process.on === 'function') {
		process.on('exit', () => {
			try {
				flushAll();
			} catch {
				// 退出阶段无法再补救，忽略
			}
		});
	}
} catch {
	// 运行时不支持 process 事件，跳过
}

// #endregion
