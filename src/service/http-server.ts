/**
 * Service HTTP Server — MindTheGap-Harness
 *
 * 所有 Agent 相关操作走 HTTP（对齐 FFBox 的 serviceBridge）。
 * Service 可脱离 electrobun 独立运行。
 *
 * v2 的接口见 docs/Agent架构-v2设计.md §12：
 * modes / agent/answer / plugins/reload / requests / todolist
 */

import { createReadStream, existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AgentAnswerRequest, AgentCtx, AgentRunRequest, AgentStreamEvent, AuthInfo, GroupConfigPatch, LlmRequestRecord, McpServerConfig, MediaPrepareRequest, ModeDefinition, ModeSummary, ModelConfig, ModelDiscoverRequest, ModelProvider, SettingsPatch, SettingsSnapshot, TitleSummaryRequest, UsageTimeRange, UserConfig } from '@shared/agent';
import { DEFAULT_CHAT_CONFIG, DEFAULT_MEDIA_SETTINGS, DEFAULT_RUNTIME_PARAMS, DRAFT_MEDIA_CONVERSATION_ID, IMAGE_QUALITY_VALUES, VIDEO_QUALITY_VALUES } from '@shared/agent';
import type { ServiceHealth } from '@shared/buildInfo';
import * as agentRunner from './runner';
import * as runManager from './runManager';
import * as groupManager from './groupManager';
import * as auth from './auth';
import { getBuiltinToolNames } from './tools';
import { normalizeSafety } from './safety';
import { setMockResolver, testModelConnectivity } from './llm/model';
import { discoverModels, exportModelConfig, importModelConfig } from './modelCatalog';
import { summarizeConversationTitle } from './title';
import { ensureMockServer, MOCK_SCENARIOS, setMockScenario } from './llm/mock';
import { clearRequests, readRequest, readRequests } from './llm/requestLog';
import { loadUsage, queryUsage, rebuildUsage, flushUsage } from './usage';
import { deleteUserPlugin, getLoadErrors, listModes, listPlugins, loadAllPlugins, resolveUserPluginsDir, saveModeJson } from './plugins/loader';
import { deleteUserSkill, getSkill, getSkillLoadErrors, isSkillLoaded, listSkills, reloadSkills, resolveGlobalSkillsDir, resolveMindthegapSkillsDir } from './skills/loader';
import { mcpManager } from './mcp/manager';
import * as background from './background';
import { settings, conversations, conversationMetas, getConversationCtxById, createConversation, getFolderExtraInfo, snapshot, defaultMcpServers, flushAll } from './storage';
import { syncAllRuntimeParams, normalizeRuntimeParams } from './runtimeParams';
import { guessMimeByFileName, attachmentPath, prepareMedia, uploadRaw } from './attachments';
import { logMsg } from '../shared/utils';
import { handleSessionUpgrade, closeAllSessionSockets } from './sessionWs';

// 端口可用 MTG_HTTP_PORT 覆盖：调试时想起第二个实例（不杀正在跑的那个）就走它。
// 主进程（src/desktop/service.ts）与前端都固定用 18999，不受影响。
export const HTTP_PORT = Number(process.env.MTG_HTTP_PORT) || 18999;

const SERVICE_STARTED_AT = new Date().toISOString();

const sseClients = new Map<string, Set<ServerResponse>>();

/** 上次插件加载结果里「被用户插件覆盖」的 mode id */
let overriddenModeIds: string[] = [];

/** electrobun 发布通道，由 startHttpServer 的调用方注入（本文件不引 electrobun，便于独立运行） */
let serviceChannel = 'unknown';

/** listen 起来的 server 实例，退场时用它收端口 */
let serverRef: Server | null = null;

/** 组装 /api/health 的返回体：构建信息 + 运行时信息 */
function healthInfo(): ServiceHealth {
	return {
		ok: true,
		service: 'mindthegap-service',
		port: HTTP_PORT,
		pid: process.pid,
		channel: serviceChannel,
		startedAt: SERVICE_STARTED_AT,
		build: buildInfo,
	};
}

function setCors(res: ServerResponse) {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
	// Authorization 必须放行：登录后所有请求都带 `Bearer <sessionId>`
	res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

/** 取请求头里的 sessionId（`Authorization: Bearer xxx`） */
function bearerToken(req: IncomingMessage): string {
	const raw = req.headers['authorization'];
	const value = Array.isArray(raw) ? raw[0] : raw;
	return value?.startsWith('Bearer ') ? value.slice(7) : '';
}

function sendJson(res: ServerResponse, code: number, obj: unknown) {
	res.writeHead(code, { 'Content-Type': 'application/json' });
	res.end(JSON.stringify(obj));
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let data = '';
		req.on('data', (chunk) => (data += chunk));
		req.on('end', () => resolve(data));
		req.on('error', reject);
	});
}

/** 只镜像「内容增量」：控制类事件一律不转发，否则主会话会被成员轮次的 done 提前收尾、被 agent_start 抢走根节点 */
const GROUP_MIRRORED_EVENTS = new Set<string>([
	'text', 'reasoning', 'tool_start', 'tool_end', 'usage', 'reflection_start', 'reflection_chunk',
]);

/**
 * 讨论组成员轮次的在飞内容镜像一份到主会话。
 *
 * 主会话是用户唯一在看的视图，它要看到思考 / 工具调用 / token 条目逐条冒出来，
 * 而不是等轮次跑完只收到一句正文。事件的 agentInstanceId 改写成主会话根实例 id，
 * 前端才会把增量写进主会话自己的 overlay（沿用 applyEvent 那张翻译表、按 messageId 归位）。
 */
function mirrorGroupStream(conversationId: string, event: AgentStreamEvent): void {
	if (!GROUP_MIRRORED_EVENTS.has(event.type)) return;
	const target = groupManager.groupMirrorTarget(conversationId);
	if (!target) return;
	const clients = sseClients.get(target.mainConversationId);
	if (!clients || clients.size === 0) return;
	const mirrored = { ...event, agentInstanceId: target.rootAgentInstanceId, speaker: target.speaker } as AgentStreamEvent;
	const payload = `data: ${JSON.stringify(mirrored)}\n\n`;
	for (const res of clients) {
		try {
			res.write(payload);
		} catch {
			// 客户端已断开
		}
	}
}

export function broadcastAgentStream(conversationId: string, event: AgentStreamEvent) {
	// ⚠️ 必须放在下面「本会话没有订阅者」的提前返回之前：主会话有人看、成员会话没人看是常态
	mirrorGroupStream(conversationId, event);
	const clients = sseClients.get(conversationId);
	if (!clients || clients.size === 0) return;
	const payload = `data: ${JSON.stringify(event)}\n\n`;
	for (const res of clients) {
		try {
			res.write(payload);
		} catch {
			// 客户端已断开
		}
	}
}

/**
 * 组关系变更广播：给**所有** SSE 连接各发一份，不做用户隔离（Q9：讨论组是 conversation / agent 维度，
 * 每个登录用户看到的都是同一份 groups.json）。同一个客户端可能订阅了多个会话，按 res 去重免得重复刷新。
 */
export function broadcastGroupChange(): void {
	const payload = `data: ${JSON.stringify({ type: 'groups_changed', timestamp: Date.now() } satisfies AgentStreamEvent)}\n\n`;
	const seen = new Set<ServerResponse>();
	for (const clients of sseClients.values()) {
		for (const res of clients) {
			if (seen.has(res)) continue;
			seen.add(res);
			try {
				res.write(payload);
			} catch {
				// 客户端已断开
			}
		}
	}
}

// Runner 注册表住在 runManager（跨会话编排需要它），SSE 广播从这边注入；
// 讨论组钩子同理由这里注入（groupManager import runManager，反向只能靠注入，避免成环）
runManager.initRunManager({ broadcast: broadcastAgentStream, groupHooks: groupManager.groupRunHooks, onGroupChange: broadcastGroupChange });

// #region 插件 / 模式

/** 重新加载插件并把 requestLog 配置同步给 llm 层 */
function reloadPlugins(): { plugins: number; modes: string[]; errors: unknown[]; overridden: string[] } {
	agentRunner.ensurePluginsLoaded();
	const result = loadAllPlugins({ knownToolNames: getBuiltinToolNames });
	overriddenModeIds = result.overridden;
	return {
		plugins: result.plugins.length,
		modes: result.modes.map((m) => m.id),
		errors: [...getLoadErrors()],
		overridden: overriddenModeIds,
	};
}

/** 模式定义 → 对外摘要（含 mode.json 源码，设置页的编辑器直接改它） */
function toModeSummary(mode: ModeDefinition): ModeSummary {
	return {
		id: mode.id,
		name: mode.name,
		description: mode.description,
		pluginId: mode.pluginId,
		pluginName: mode.pluginName,
		rootAgent: mode.rootAgent,
		agents: Object.values(mode.agents).map((a) => ({
			id: a.id,
			name: a.name,
			delegatable: a.delegatable ?? [],
		})),
		maxDepth: mode.maxDepth,
		ui: mode.ui,
		// 模式配置就是 mode.json 顶层的这几个字段，不再有 settings 覆盖层
		limits: mode.limits,
		// 模式参数：默认变量表 + Composer 下方的动态表单（前端据此渲染控件）
		params: mode.params,
		form: mode.form,
		modeJson: mode.modeJsonText,
		modeJsonPath: mode.modeJsonPath,
		overridden: overriddenModeIds.includes(mode.id),
	};
}

/** 聚合所有插件 → ModeSummary[] */
function buildModeSummaries(): ModeSummary[] {
	return listModes().map((mode) => toModeSummary(mode));
}

// #endregion

/**
 * 启动 Service HTTP 服务。
 * @param options.channel electrobun 发布通道（dev / canary / stable），仅用于 health 自报，默认 'unknown'
 */
export function startHttpServer(options: { channel?: string } = {}) {
	serviceChannel = options.channel ?? 'unknown';

	const server = createServer(async (req, res) => {
		setCors(res);

		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			res.end();
			return;
		}

		const url = new URL(req.url ?? '/', `http://localhost:${HTTP_PORT}`);
		const path = url.pathname;

		try {
			// 健康检查 —— 返回构建信息 + 运行时信息，而不是干巴巴一个 ok：
			// 端口被旧进程占着时，旧进程同样会回 ok，只有 gitCommit / buildTime / pid 能拆穿它
			if (req.method === 'GET' && path === '/api/health') {
				sendJson(res, 200, healthInfo());
				return;
			}

			// 优雅停机（仅 loopback）：主进程退场 / 父进程死亡时调。
			// 先回响应再收尾，别让调用方干等一个不会到的响应。
			if (req.method === 'POST' && path === '/api/shutdown') {
				const remote = req.socket.remoteAddress ?? '';
				const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
				if (!isLoopback) {
					sendJson(res, 403, { ok: false, error: '仅允许本机调用' });
					return;
				}
				sendJson(res, 200, { ok: true });
				gracefulShutdown('api');
				return;
			}

			// #region 认证（未登录也要能访问：登录本身、登出）

			// 登录。请求体的 passkey 是**前端算好的 SHA-256 十六进制**（明文口令不上线）
			if (req.method === 'POST' && path === '/api/auth/login') {
				const body = await readBody(req);
				const { username, passkey } = JSON.parse(body || '{}') as { username?: string; passkey?: string };
				sendJson(res, 200, auth.login(username ?? '', passkey ?? ''));
				return;
			}

			// 登出：删掉这个 sessionId 对应的会话。不要求 session 仍然有效（过期了也得能登出）
			if (req.method === 'POST' && path === '/api/auth/logout') {
				const token = bearerToken(req);
				if (token) auth.deleteSession(token);
				sendJson(res, 200, { ok: true });
				return;
			}

			// #endregion

			// ⚠️ 鉴权闸门：以下**所有**接口都要求登录态（或管理员无密码时的匿名放行）。
			//    位置很关键 —— 必须排在 /api/health（主进程探活）、/api/shutdown（仅 loopback）、
			//    /api/auth/*（登录 / 登出本身）之后，否则「登不进去」和「停不下来」。
			// ⚠️ SSE 例外：EventSource 不能自定义请求头，前端把 sessionId 放 query 里（与 FFBox 的 WS 同一做法）。
			//    `<img>` 同理不能带 Authorization 头，所以附件读取也认 query；别的接口一律只认 Authorization 头。
			const isStreamPath = path === '/api/agent/stream';
			const isAttachmentPath = /^\/api\/conversations\/[^/]+\/attachments\//.test(path);
			const querySession = isStreamPath || isAttachmentPath ? url.searchParams.get('sessionId') : null;
			const authInfo: AuthInfo | null = auth.resolveAuth(
				req.headers['authorization'] ?? (querySession ? `Bearer ${querySession}` : undefined),
			);
			if (!authInfo) {
				sendJson(res, 401, { ok: false, error: '需要登录（未携带有效的 sessionId）' });
				return;
			}

			// #region 插件 / 模式

			if (req.method === 'GET' && path === '/api/modes') {
				sendJson(res, 200, buildModeSummaries());
				return;
			}

			if (req.method === 'GET' && path === '/api/plugins') {
				sendJson(res, 200, { plugins: listPlugins(), errors: getLoadErrors(), overridden: overriddenModeIds, userDir: resolveUserPluginsDir() });
				return;
			}

			if (req.method === 'POST' && path === '/api/plugins/reload') {
				const result = reloadPlugins();
				logMsg(`[HttpServer] 插件已重新加载：${result.modes.join(', ')}`);
				sendJson(res, 200, { ok: true, ...result });
				return;
			}

			// 删除一个用户插件（移到 plugins-trash/，可恢复），随后立刻重载让列表与模式表一致
			if (req.method === 'POST' && path === '/api/plugins/delete') {
				const body = await readBody(req);
				const { id } = JSON.parse(body || '{}') as { id?: string };
				const result = id ? deleteUserPlugin(id) : { ok: false, error: '缺少插件 id' };
				if (!result.ok) {
					sendJson(res, 400, result);
					return;
				}
				sendJson(res, 200, { ok: true, ...reloadPlugins(), trashedTo: result.trashedTo });
				return;
			}

			if (req.method === 'GET' && path.startsWith('/api/modes/')) {
				const id = decodeURIComponent(path.slice('/api/modes/'.length));
				const mode = listModes().find((m) => m.id === id);
				if (!mode) {
					sendJson(res, 404, { ok: false, error: `模式不存在: ${id}` });
					return;
				}
				// 整份返回（含 mode.json 源码），设置页据此渲染源码编辑器
				sendJson(res, 200, {
					...mode,
					...toModeSummary(mode),
				});
				return;
			}

			// 保存 mode.json（设置页源码编辑器）—— 只有校验通过才落盘
			if (req.method === 'PUT' && path.startsWith('/api/modes/')) {
				const id = decodeURIComponent(path.slice('/api/modes/'.length));
				const body = await readBody(req);
				const { json } = JSON.parse(body || '{}') as { json?: string };
				if (typeof json !== 'string') {
					sendJson(res, 400, { ok: false, error: '请求体需要 { json: "<mode.json 的文本内容>" }' });
					return;
				}
				const result = saveModeJson(id, json);
				if (!result.ok) {
					sendJson(res, 400, { ok: false, error: result.error });
					return;
				}
				logMsg(`[HttpServer] 已保存 mode.json：${id}`);
				sendJson(res, 200, { ok: true, mode: result.mode ? toModeSummary(result.mode) : null });
				return;
			}

			// #endregion

			// #region Skill（通用能力包，与插件平行）

			/**
			 * 已加载的 skill 列表（摘要：不含正文，正文在 /api/skills/:id 里）。
			 * 前端据此渲染「已安装 skill」卡片与激活开关。
			 */
			if (req.method === 'GET' && path === '/api/skills') {
				agentRunner.ensureSkillsLoaded();
				sendJson(res, 200, {
					skills: listSkills().map((s) => ({
						id: s.id,
						name: s.name,
						description: s.description,
						trigger: s.trigger,
						source: s.source,
						dir: s.dir,
						scripts: s.scripts.map((x) => x.name),
						references: s.references,
					})),
					errors: getSkillLoadErrors(),
					disabledSkills: snapshot(settings.disabledSkills ?? []),
					mindthegapDir: resolveMindthegapSkillsDir(),
					globalDir: resolveGlobalSkillsDir(),
			});
				return;
			}

			/** 单个 skill 全文（含正文与脚本路径），供前端渲染说明 / 让用户确认激活 */
			if (req.method === 'GET' && path.startsWith('/api/skills/')) {
				const id = decodeURIComponent(path.slice('/api/skills/'.length));
				const skill = getSkill(id);
				if (!skill) {
					sendJson(res, 404, { ok: false, error: `skill 不存在: ${id}` });
					return;
				}
				sendJson(res, 200, skill);
				return;
			}

			// 重载 skill（用户目录新增/删改 skill 后让列表与模式表即时生效）
			if (req.method === 'POST' && path === '/api/skills/reload') {
				const result = reloadSkills();
				logMsg(`[HttpServer] skill 已重新加载：${result.skills.map((s) => s.id).join(', ')}`);
				sendJson(res, 200, { ok: true, skills: result.skills.map((s) => s.id), errors: result.errors });
				return;
			}

			// 删除一个用户 skill（移到 skills-trash/，可恢复），随后立刻重载
			if (req.method === 'POST' && path === '/api/skills/delete') {
				const body = await readBody(req);
				const { id } = JSON.parse(body || '{}') as { id?: string };
				const result = id ? deleteUserSkill(id) : { ok: false, error: '缺少 skill id' };
				if (!result.ok) {
					sendJson(res, 400, result);
					return;
				}
				sendJson(res, 200, { ok: true, ...reloadSkills(), trashedTo: result.trashedTo });
				return;
			}

			// #endregion

			// #region 用量统计（独立账本 usage.jsonl）

			/**
			 * 用量查询：明细 + 汇总 + 趋势 + 筛选项可选值。
			 * 全部由后端算，前端只管渲染 —— 数据真相在 usage.jsonl，不在任何客户端。
			 */
			if (req.method === 'GET' && path === '/api/usage') {
				const rangeRaw = url.searchParams.get('range') ?? '7d';
				const range: UsageTimeRange = (['4h', '1d', 'today', '7d', '30d', 'all'] as string[]).includes(rangeRaw) ? rangeRaw as UsageTimeRange : '7d';
				const order = url.searchParams.get('order') === 'asc' ? 'asc' : 'desc';
				const providerId = url.searchParams.get('providerId') || undefined;
				const model = url.searchParams.get('model') || undefined;
				const modeId = url.searchParams.get('modeId') || undefined;
				sendJson(res, 200, queryUsage({ range, order, providerId, model, modeId }));
				return;
			}

			/**
			 * 重建：扫描各会话的请求日志补历史。已存在的 id 跳过，重复重建不会重复计入。
			 * 传入 ids = 明确要扫的会话；不传 = 扫全部会话。
			 */
			if (req.method === 'POST' && path === '/api/usage/rebuild') {
				const body = await readBody(req);
				const { ids } = JSON.parse(body || '{}') as { ids?: string[] };
				const targets = Array.isArray(ids) && ids.length > 0
					? ids
					: conversationMetas().map((m) => m.id);
				const result = rebuildUsage(targets);
				logMsg(`[HttpServer] 用量重建：扫 ${result.conversations} 个会话，新增 ${result.added} 条，全库 ${result.total} 条`);
				sendJson(res, 200, { ok: true, ...result });
				return;
			}

			// #endregion

			// #region 讨论组（v4）

			if (req.method === 'GET' && path === '/api/groups') {
				sendJson(res, 200, { groups: groupManager.listGroups() });
				return;
			}

			if (req.method === 'POST' && path === '/api/groups') {
				const body = await readBody(req);
				const params = JSON.parse(body || '{}') as { conversationIds?: string[]; name?: string; blankCount?: number };
				const result = groupManager.createGroup({ conversationIds: params.conversationIds ?? [], name: params.name, blankCount: params.blankCount });
				sendJson(res, result.ok ? 200 : 400, result);
				return;
			}

			// 组配置：主会话的 Composer 改一项 → 批量写进每个成员会话；maxRounds 写进组对象本身
			if (req.method === 'POST' && path === '/api/groups/config') {
				const body = await readBody(req);
				const params = JSON.parse(body || '{}') as { groupId?: string; patch?: GroupConfigPatch };
				const result = groupManager.updateGroupConfig(params.groupId ?? '', params.patch ?? {});
				sendJson(res, result.ok ? 200 : 400, result);
				return;
			}

			// 三档生命周期操作，都是 POST + JSON body（leave 按会话 id，其余按组 id）：
			//   clear    = 移出全部成员（主会话 + 组保留，空组还能再加人）
			//   dissolve = 解散讨论组（再删主会话与组）
			//   delete   = 完全删除（再连成员会话一起删）
			if (req.method === 'POST' && /^\/api\/groups\/(join|leave|clear|dissolve|delete)$/.test(path)) {
				const action = path.slice('/api/groups/'.length);
				const body = await readBody(req);
				const params = JSON.parse(body || '{}') as { groupId?: string; conversationId?: string; conversationIds?: string[] };
				let result: { ok: boolean; error?: string; removedConversationIds?: string[] };
				if (action === 'join') result = groupManager.joinToGroup(params.groupId ?? '', params.conversationIds ?? []);
				else if (action === 'leave') result = groupManager.leaveGroup(params.conversationId ?? '');
				else if (action === 'clear') result = groupManager.removeAllMembers(params.groupId ?? '');
				else if (action === 'dissolve') result = groupManager.dissolveGroup(params.groupId ?? '');
				else result = groupManager.deleteGroup(params.groupId ?? '');
				sendJson(res, result.ok ? 200 : 400, result);
				return;
			}

			// #endregion

			// #region Agent 运行

			if (req.method === 'POST' && path === '/api/agent/run') {
				const body = await readBody(req);
				const params = JSON.parse(body || '{}') as AgentRunRequest;
				// 组内会话：发言走讨论组入口（扇出 + 轮转 / 插话），不走普通 startRun
				if (conversations[params.conversationId]?.groupId) {
					const result = groupManager.handleGroupRun(params);
					sendJson(res, result.ok ? 200 : 400, result);
					return;
				}
				const result = runManager.startRun(params);
				sendJson(res, 200, result);
				return;
			}

			if (req.method === 'POST' && path === '/api/agent/cancel') {
				const body = await readBody(req);
				const { conversationId } = JSON.parse(body || '{}');
				sendJson(res, 200, runManager.cancelRun(conversationId));
				return;
			}

			// 回答 client 工具（ask_user）
			if (req.method === 'POST' && path === '/api/agent/answer') {
				const body = await readBody(req);
				const params = JSON.parse(body || '{}') as AgentAnswerRequest;
				const runner = runManager.getRunner(params.conversationId);
				if (!runner) {
					sendJson(res, 200, { ok: false, error: `会话 ${params.conversationId} 当前没有正在运行的 Agent` });
					return;
				}
				const result = runner.answerToolCall(params.toolCallId, params.result);
				sendJson(res, 200, result);
				return;
			}

			// 用户手动触发上下文压缩：会话空闲时的一次独立 LLM 调用，走与普通 run 相同的 SSE 生命周期
			if (req.method === 'POST' && path === '/api/agent/compress') {
				const body = await readBody(req);
				const { conversationId } = JSON.parse(body || '{}') as { conversationId?: string };
				if (!conversationId) {
					sendJson(res, 400, { ok: false, error: '缺少 conversationId' });
					return;
				}
				const result = runManager.compressConversation(conversationId);
				sendJson(res, result.ok ? 200 : 400, result);
				return;
			}

			// SSE 流式订阅
			if (req.method === 'GET' && path === '/api/agent/stream') {
				const conversationId = url.searchParams.get('conversationId') ?? '';
				res.writeHead(200, {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					'Connection': 'keep-alive',
					'Access-Control-Allow-Origin': '*',
				});
				res.write('retry: 1000\n\n');

				if (!sseClients.has(conversationId)) sseClients.set(conversationId, new Set());
				sseClients.get(conversationId)!.add(res);

				req.on('close', () => {
					const set = sseClients.get(conversationId);
					if (set) {
						set.delete(res);
						if (set.size === 0) sseClients.delete(conversationId);
					}
				});
				return;
			}

			// Ctx
			if (req.method === 'GET' && path === '/api/agent/ctx') {
				const conversationId = url.searchParams.get('conversationId') ?? '';
				sendJson(res, 200, getConversationCtxById(conversationId));
				return;
			}

			// #endregion

			// #region 会话内的子资源

			// /api/conversations/:id/{todolist|tasks|requests}

			const convSub = /^\/api\/conversations\/([^/]+)\/(.+)$/.exec(path);
			if (convSub) {
				const conversationId = decodeURIComponent(convSub[1]);
				const rest = convSub[2];

				// 会话标题 / 描述汇总：首句发出后的一次独立 LLM 调用。只返回结果、不写盘，
				// 写盘与 UI 更新统一交给前端的 applyConversationSummary（避免后端写了、前端没收到）。
				if (rest === 'title' && req.method === 'POST') {
					if (!conversations[conversationId]) {
						sendJson(res, 404, { ok: false, error: '会话不存在' });
						return;
					}
					const body = await readBody(req);
					let params: TitleSummaryRequest = {};
					try { params = JSON.parse(body || '{}') as TitleSummaryRequest; } catch {
						sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
						return;
					}
					// 三个入参都可省：title.ts 会从会话 ctx / 设置里补齐（右键菜单「重新生成」只发 {}）
					const result = await summarizeConversationTitle(conversationId, params);
					sendJson(res, 200, result);
					return;
				}

				// 待办清单
				if (rest === 'todolist') {
					if (req.method === 'GET') {
						sendJson(res, 200, { todoList: getConversationCtxById(conversationId)?.todoList ?? '' });
						return;
					}
				}

				// 后台任务：列表 / 输出 / 停止
				if (rest === 'tasks' && req.method === 'GET') {
					sendJson(res, 200, { tasks: background.listTasks(conversationId) });
					return;
				}
				if (rest.startsWith('tasks/')) {
					const [taskId, action] = rest.slice('tasks/'.length).split('/');
					const id = decodeURIComponent(taskId ?? '');
					if (!action && req.method === 'GET') {
						const task = background.getTask(conversationId, id);
						if (!task) {
							sendJson(res, 404, { ok: false, error: '后台任务不存在' });
							return;
						}
						sendJson(res, 200, { ok: true, task });
						return;
					}
					if (action === 'output' && req.method === 'GET') {
						const full = url.searchParams.get('full') === '1' || url.searchParams.get('full') === 'true';
						const result = background.readTask(conversationId, id, { full });
						if (!result.ok) {
							sendJson(res, 404, { ok: false, error: result.error });
							return;
						}
						sendJson(res, 200, {
							ok: true,
							output: result.content,
							status: result.status,
							exitCode: result.exitCode ?? null,
							truncated: result.truncated,
						});
						return;
					}
					if (action === 'stop' && req.method === 'POST') {
						const result = background.stopTask(conversationId, id);
						if (!result.ok) {
							sendJson(res, 404, { ok: false, error: result.error });
							return;
						}
						sendJson(res, 200, { ok: true, task: result.task });
						return;
					}
				}

			// 媒体附件（图片 / 视频 / 音频）：prepare 判重 → 缺原始字节才 upload（只收字节）→ 再 prepare 转码
			if (rest === 'media/prepare' && req.method === 'POST') {
				if (conversationId !== DRAFT_MEDIA_CONVERSATION_ID && !conversations[conversationId]) {
					sendJson(res, 404, { ok: false, error: '会话不存在' });
					return;
				}
				const body = await readBody(req);
				let params: MediaPrepareRequest;
				try { params = JSON.parse(body || '{}') as MediaPrepareRequest; } catch {
					sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
					return;
				}
				const result = await prepareMedia(conversationId, params);
				sendJson(res, result.ok ? 200 : 400, result);
				return;
			}

			if (rest === 'media/upload' && req.method === 'POST') {
				if (conversationId !== DRAFT_MEDIA_CONVERSATION_ID && !conversations[conversationId]) {
					sendJson(res, 404, { ok: false, error: '会话不存在' });
					return;
				}
				// 参数走 query：body 是原始字节，不能混 JSON（文件名 / MIME 都是 ASCII，编码无忧）
			const rawKind = url.searchParams.get('kind');
			const params: MediaPrepareRequest = {
				kind: rawKind === 'video' || rawKind === 'audio' ? rawKind : 'image',
					hash: url.searchParams.get('hash') ?? '',
					name: url.searchParams.get('name') ?? '',
					mime: url.searchParams.get('mime') ?? String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(),
					quality: (url.searchParams.get('quality') ?? 'normal') as MediaPrepareRequest['quality'],
					codec: (url.searchParams.get('codec') ?? undefined) as MediaPrepareRequest['codec'],
				};
				// 只收字节，返回 { ok:true, stage:'received' }；转码交给紧随其后的 prepare
				const result = await uploadRaw(conversationId, params, req);
				sendJson(res, result.ok ? 200 : 400, result);
				return;
			}

			// 会话附件（图片 / 视频 / 音频）：`<img>` `<video>` `<audio>` 直接读，鉴权走 query sessionId（见上面的闸门例外）
			if (rest.startsWith('attachments/')) {
					if (req.method === 'GET') {
						const file = decodeURIComponent(rest.slice('attachments/'.length));
						const filePath = attachmentPath(conversationId, file);
						if (!existsSync(filePath)) {
							sendJson(res, 404, { ok: false, error: '附件不存在' });
							return;
						}
						// 文件名带随机串、内容不会变，可以放心长缓存
						res.writeHead(200, {
							'Content-Type': guessMimeByFileName(file),
							'Cache-Control': 'private, max-age=31536000, immutable',
						});
						createReadStream(filePath).pipe(res);
						return;
					}
				}

				// 读、删请求日志
				if (rest === 'requests') {
					if (req.method === 'GET') {
						const limit = Number(url.searchParams.get('limit') ?? 50);
						const records = readRequests(conversationId, {
							limit,
							agentInstanceId: url.searchParams.get('agentInstanceId') ?? undefined,
							purpose: url.searchParams.get('purpose') ?? undefined,
							since: url.searchParams.get('since') ? Number(url.searchParams.get('since')) : undefined,
						}).map(stripRequestMessages);
						sendJson(res, 200, { requests: records });
						return;
					}
					if (req.method === 'DELETE') {
						clearRequests(conversationId);
						sendJson(res, 200, { ok: true });
						return;
					}
				}

				// 单条请求日志：渲染树里右键某个 LLM 块「导出详细信息」时，前端拿 logId 来取全文
				if (rest.startsWith('requests/')) {
					if (req.method === 'GET') {
						const logId = decodeURIComponent(rest.slice('requests/'.length));
						const record = readRequest(conversationId, logId);
						if (!record) {
							sendJson(res, 404, { ok: false, error: '没找到这条请求日志（可能已被清空或轮转覆盖）' });
							return;
						}
						sendJson(res, 200, { ok: true, record });
						return;
					}
				}
			}

			// #endregion

			// #region 会话管理

			if (req.method === 'GET' && path === '/api/conversations') {
			// ⚠️ `runStatus` 是**运行态**（runManager 注册表里有没有这个会话 + 根实例 status），
			//   不落盘、不进 ctx，所以每次列表请求都现算一次 —— 成本就是遍历活着的 runner（通常 0~1 个）。
			// ⚠️ 三态：running / waiting 都算「活着」（侧边栏要点亮），stopped / undefined 不亮。
			const alive = new Map(runManager.aliveRunners().map(({ id, runner }) => [id, runner.runStatus()]));
				sendJson(res, 200, {
					conversations: conversationMetas().map((meta) => ({
						...meta,
						runStatus: alive.get(meta.id),
					})),
				});
				return;
			}

			if (req.method === 'POST' && path === '/api/conversations') {
				const body = await readBody(req);
				const params = JSON.parse(body || '{}');
				const conversation = createConversation(params);
				// ⚠️ extraInfo 是运行时计算（不落盘），创建接口的返回值里也现算一次，
				//   否则「刚建好的会话」要等到下次列表刷新才能在面包屑里看到 branch @ commit。
				sendJson(res, 200, { ...conversation, extraInfo: getFolderExtraInfo(conversation.folderId) });
				return;
			}

			if (req.method === 'GET' && path.startsWith('/api/conversations/')) {
				const id = decodeURIComponent(path.slice('/api/conversations/'.length));
				sendJson(res, 200, conversations[id] ?? { ok: false, error: 'Not found' });
				return;
			}

			if (req.method === 'DELETE' && path.startsWith('/api/conversations/')) {
				const id = decodeURIComponent(path.slice('/api/conversations/'.length));
				// 组侧清理赶在删除之前：删成员 → 组里摘掉 + 主会话补移除 system；删主会话 → 视同删组
				groupManager.handleConversationDeletion(id);
				// 级联停掉子会话的 run；子会话本身是独立会话，记录保留（侧边栏仍可见）
				runManager.cancelRun(id);
				// 若本会话是某父会话委托出去的子会话，赶在删除前把终态回填给父实例，
				// 否则 cancel 的微任务通知落在删除之后读不到本会话，父实例会永远等下去。
				runManager.notifyParentOfTerminal(id);
				// 会话没了，它的后台进程也不能留
				background.forgetConversation(id);
				delete conversations[id];
				sendJson(res, 200, { ok: true });
				return;
			}

			if (req.method === 'PUT' && path.startsWith('/api/conversations/')) {
				const id = decodeURIComponent(path.slice('/api/conversations/'.length));
				const body = await readBody(req);
				const patch = JSON.parse(body || '{}');
				const conv = conversations[id];
				// 赋值即持久化（updatedAt 由 storage 自动刷新）
				if (conv) Object.assign(conv, patch);
				sendJson(res, 200, conv ?? { ok: false, error: 'Not found' });
				return;
			}

			// #endregion

			// #region 设置 — 一次快照读 + 按字段 patch 写

			/**
			 * 纯数据设置的快照。前端登录成功后只读这一次，取代原来 8 个并行的 settings GET。
			 * ⚠️ 不含 users（写要权限）、不含 MCP 运行态、不含插件目录里的 mode.json。
			 */
			if (req.method === 'GET' && path === '/api/settings/snapshot') {
				const mock = settings.debug?.mock;
				const result: SettingsSnapshot = {
					providers: snapshot(settings.providers),
					chatDefaults: snapshot(settings.chatDefaults),
					basePrompt: settings.basePrompt ?? '',
					injectAgentsMd: settings.injectAgentsMd !== false,
					media: snapshot(settings.media) ?? DEFAULT_MEDIA_SETTINGS,
					folders: snapshot(settings.folders),
					mcpServers: snapshot(settings.mcpServers),
					mock: {
						enabled: mock?.enabled ?? false,
						scenario: mock?.scenario ?? 'web',
						scenarios: MOCK_SCENARIOS,
					},
					runtimeParams: snapshot(settings.runtimeParams) ?? DEFAULT_RUNTIME_PARAMS,
				};
				sendJson(res, 200, result);
				return;
			}

			/**
			 * 只写请求里出现的 key。前端按脏字段提交，避免整份旧快照把别的窗口刚改过的字段盖回去。
			 * mcp-servers（要 syncAll）/ users（权限）/ safety / mock / request-log 仍走各自的独立接口。
			 */
			if (req.method === 'PATCH' && path === '/api/settings') {
				const body = await readBody(req);
				const patch = JSON.parse(body || '{}') as SettingsPatch;
				const keys: string[] = [];
				if (patch.providers !== undefined) {
					if (!Array.isArray(patch.providers)) {
						sendJson(res, 400, { ok: false, error: 'providers 必须是数组' });
						return;
					}
					settings.providers = patch.providers;
					keys.push('providers');
				}
				if (patch.chatDefaults !== undefined) {
					const next = patch.chatDefaults;
					if (!next || typeof next !== 'object') {
						sendJson(res, 400, { ok: false, error: 'chatDefaults 必须是对象' });
						return;
					}
					settings.chatDefaults = {
						...DEFAULT_CHAT_CONFIG,
						...next,
						modeId: typeof next.modeId === 'string' && next.modeId ? next.modeId : DEFAULT_CHAT_CONFIG.modeId,
						safety: normalizeSafety(next.safety),
						thinkingLevels: next.thinkingLevels ?? {},
						modeParams: next.modeParams ?? {},
					};
					keys.push('chatDefaults');
				}
				if (patch.basePrompt !== undefined) {
					if (typeof patch.basePrompt !== 'string') {
						sendJson(res, 400, { ok: false, error: 'basePrompt 必须是字符串' });
						return;
					}
					settings.basePrompt = patch.basePrompt;
					keys.push('basePrompt');
				}
				if (patch.injectAgentsMd !== undefined) {
					if (typeof patch.injectAgentsMd !== 'boolean') {
						sendJson(res, 400, { ok: false, error: 'injectAgentsMd 必须是布尔值' });
						return;
					}
					settings.injectAgentsMd = patch.injectAgentsMd;
					keys.push('injectAgentsMd');
				}
				if (patch.media !== undefined) {
					const imageQuality = patch.media?.imageQuality;
					const videoQuality = patch.media?.videoQuality;
					if (!IMAGE_QUALITY_VALUES.includes(imageQuality) || !VIDEO_QUALITY_VALUES.includes(videoQuality)) {
						sendJson(res, 400, { ok: false, error: 'media 清晰度档位不合法' });
						return;
					}
					settings.media = { imageQuality, videoQuality };
					keys.push('media');
				}
				if (patch.folders !== undefined) {
					if (!Array.isArray(patch.folders)) {
						sendJson(res, 400, { ok: false, error: 'folders 必须是数组' });
						return;
					}
					settings.folders = patch.folders;
					keys.push('folders');
				}
				if (patch.disabledSkills !== undefined) {
					if (!Array.isArray(patch.disabledSkills) || !patch.disabledSkills.every((v) => typeof v === 'string')) {
						sendJson(res, 400, { ok: false, error: 'disabledSkills 必须是字符串数组' });
						return;
					}
					settings.disabledSkills = patch.disabledSkills;
					keys.push('disabledSkills');
				}
				if (patch.runtimeParams !== undefined) {
					const invalid = normalizeRuntimeParams(patch.runtimeParams);
					if (invalid) {
						sendJson(res, 400, { ok: false, error: `runtimeParams 不合法：${invalid}` });
						return;
					}
					settings.runtimeParams = patch.runtimeParams;
					syncAllRuntimeParams();
					keys.push('runtimeParams');
				}
				sendJson(res, 200, { ok: true, keys });
				return;
			}

			// #endregion

			// #region 设置 — 模型连通性测试（配置本身走 snapshot / PATCH）

			// 测试连通性：设置页每个模型行上的按钮。
			// 不写 requestLog、不碰会话 —— 只是拿「地址 + Key + 模型名」换一个 2xx。
			if (req.method === 'POST' && path === '/api/settings/test-model') {
				const body = await readBody(req);
				const config = JSON.parse(body || '{}') as ModelConfig;
				if (!config.baseUrl || !config.modelId || !config.apiFormat) {
					sendJson(res, 400, { ok: false, error: '需要 { apiFormat, baseUrl, modelId, apiKey }' });
					return;
				}
				sendJson(res, 200, await testModelConnectivity(config));
				return;
			}

			// 拉取某个提供商的模型列表：设置页「从 API 拉取」按钮，按 OpenAI /v1/models 兼容协议
			if (req.method === 'POST' && path === '/api/settings/discover-models') {
				const body = await readBody(req);
				const request = JSON.parse(body || '{}') as ModelDiscoverRequest;
				if (!request.baseUrl || !request.apiFormat) {
					sendJson(res, 400, { ok: false, models: [], latencyMs: 0, message: '需要 { apiFormat, baseUrl, apiKey }' });
					return;
				}
				sendJson(res, 200, await discoverModels(request));
				return;
			}

			// 导出模型配置：dialog.save 拿到绝对路径后交给 Service 写文件（WebView 不直接碰 fs）
			if (req.method === 'POST' && path === '/api/settings/export-models') {
				const body = await readBody(req);
				const { filePath, providers } = JSON.parse(body || '{}') as { filePath?: string; providers?: unknown };
				if (!filePath || !Array.isArray(providers)) {
					sendJson(res, 400, { ok: false, error: '需要 { filePath, providers }' });
					return;
				}
				try {
					exportModelConfig(filePath, providers as ModelProvider[]);
					sendJson(res, 200, { ok: true, message: `已导出 ${(providers as unknown[]).length} 个提供商` });
				} catch (e) {
					sendJson(res, 200, { ok: false, error: `写文件失败：${(e as Error)?.message ?? String(e)}` });
				}
				return;
			}

			// 导入模型配置：dialog.open 拿到路径，Service 读文件 + 多格式解析，结果交前端预览
			if (req.method === 'POST' && path === '/api/settings/import-models') {
				const body = await readBody(req);
				const { filePath } = JSON.parse(body || '{}') as { filePath?: string };
				if (!filePath) {
					sendJson(res, 400, { ok: false, error: '需要 { filePath }' });
					return;
				}
				sendJson(res, 200, importModelConfig(filePath));
				return;
			}

			// #endregion

			// #region 设置 — 基座提示词（读走 snapshot；这里只留设置页点「保存」时的即时 PUT）

			if (req.method === 'PUT' && path === '/api/settings/base-prompt') {
				const body = await readBody(req);
				const { basePrompt } = JSON.parse(body || '{}') as { basePrompt?: string };
				if (typeof basePrompt !== 'string') {
					sendJson(res, 400, { ok: false, error: '请求体需要 { basePrompt: "<markdown 文本>" }' });
					return;
				}
				settings.basePrompt = basePrompt;
				sendJson(res, 200, { ok: true });
				return;
			}

			// #endregion

			// 工具安全性 / 媒体默认清晰度都是纯数据，统一走 snapshot / PATCH（会话级 safety 在 chatConfig 里）

			// #region 设置 — 内置 mock

			// mock 状态（含剧本清单）由 snapshot 带回；这里只留带 409 守卫的切换接口
			if (req.method === 'PUT' && path === '/api/settings/mock') {
				// 运行期间禁止切换：它改的是「下一次 LLM 请求走谁」，中途改会让同一个 run 混入两种响应。
				// 前端也会把开关禁用，这里是兜底（headless 调用同样受保护）。
				// running 或 waiting 都算「有 run 在飞」：ask_user 挂起时也禁止切换，否则同一个 run 会混入两种响应。
				if (runManager.hasAliveRuns()) {
					sendJson(res, 409, { ok: false, error: 'Agent 正在运行，等它结束再切换 mock' });
					return;
				}
				const body = await readBody(req);
				const params = JSON.parse(body || '{}') as { enabled?: boolean; scenario?: string };
				const current = settings.debug?.mock ?? { enabled: false, scenario: 'web' };
				settings.debug.mock = {
					enabled: typeof params.enabled === 'boolean' ? params.enabled : current.enabled,
					scenario: typeof params.scenario === 'string' && params.scenario ? params.scenario : current.scenario,
				};
				logMsg(`[HttpServer] 内置 mock：${settings.debug.mock.enabled ? `开（${settings.debug.mock.scenario}）` : '关'}`);
				sendJson(res, 200, { ok: true, ...settings.debug.mock, scenarios: MOCK_SCENARIOS });
				return;
			}

			// #endregion

			// #region 设置 — MCP 服务器（配置由 snapshot 读回；写必须走独立 PUT 以 await syncAll）

			if (req.method === 'PUT' && path === '/api/settings/mcp-servers') {
				const body = await readBody(req);
				const servers = JSON.parse(body || '[]') as McpServerConfig[];
				settings.mcpServers = servers;
				// 配置变了立即同步连接（内部串行化，UI 连续保存也安全）
				// 传裸数据而不是 settings.mcpServers 代理：manager 会长期持有 config 做新旧比对
				// ⚠️ 必须 await：PUT 返回即代表连接已同步完，前端紧跟着读 /api/mcp/status 才是新状态。
				//    （带 launch 的 http 服务器要拉进程 + 探活，可能要几秒，这正是以前状态点不更新的原因）
				await mcpManager.syncAll(servers);
				sendJson(res, 200, { ok: true });
				return;
			}

			// 重置为默认：整份写回内置示例配置（用户自己加的服务器不保留）
			if (req.method === 'POST' && path === '/api/settings/mcp-servers/reset') {
				const defaults = snapshot(defaultMcpServers());
				settings.mcpServers = defaults;
				await mcpManager.syncAll(snapshot(settings.mcpServers));
				sendJson(res, 200, { ok: true, servers: defaults });
				return;
			}

			// #endregion

			// #region MCP — 运行态

			if (req.method === 'GET' && path === '/api/mcp/status') {
				sendJson(res, 200, mcpManager.getStatus());
				return;
			}

			if (req.method === 'GET' && path === '/api/mcp/tools') {
				sendJson(res, 200, mcpManager.getTools());
				return;
			}

			if (req.method === 'POST' && path === '/api/mcp/connect') {
				const body = await readBody(req);
				const { id } = JSON.parse(body || '{}');
				const servers = snapshot(settings.mcpServers);
				const cfg = servers.find((s) => s.id === id);
				if (!cfg) {
					sendJson(res, 404, { ok: false, error: `未找到 MCP 服务器 ${id}` });
					return;
				}
				await mcpManager.syncAll(servers);
				const status = mcpManager.getStatus().find((s) => s.id === id);
				sendJson(res, 200, { ok: mcpManager.isConnected(id), status });
				return;
			}

			if (req.method === 'POST' && path === '/api/mcp/disconnect') {
				const body = await readBody(req);
				const { id } = JSON.parse(body || '{}');
				mcpManager.disconnect(id);
				sendJson(res, 200, { ok: true });
				return;
			}

			// #endregion

			// #region MCP — 用一份临时配置试连

			if (req.method === 'POST' && path === '/api/mcp/test') {
				const body = await readBody(req);
				const config = JSON.parse(body || '{}') as McpServerConfig;
				const result = await mcpManager.test(config);
				sendJson(res, 200, result);
				return;
			}

			// #endregion

			// #region MCP — 直接调用某个工具

			if (req.method === 'POST' && path === '/api/mcp/call') {
				const body = await readBody(req);
				const { name, arguments: args } = JSON.parse(body || '{}');
				const result = await mcpManager.callTool(name, args ?? {});
				sendJson(res, 200, result);
				return;
			}

			// #endregion

			// #region 设置 — 用户（读：任意登录用户；写：需要「用户管理」权限）

			if (req.method === 'GET' && path === '/api/settings/users') {
				sendJson(res, 200, auth.getUsers());
				return;
			}

			if (req.method === 'PUT' && path === '/api/settings/users') {
				if (!auth.hasPermission(authInfo, 'userManagement')) {
					sendJson(res, 403, { ok: false, error: '没有「用户管理」权限' });
					return;
				}
				const body = await readBody(req);
				const users = JSON.parse(body || '[]') as UserConfig[];
				if (!Array.isArray(users)) {
					sendJson(res, 400, { ok: false, error: '请求体需要是用户数组' });
					return;
				}
				auth.setUsers(users);
				logMsg(`[HttpServer] 用户配置已更新（${users.length} 个账号）`);
				sendJson(res, 200, { ok: true });
				return;
			}

			// #endregion

			// 文件夹列表走 snapshot / PATCH

			sendJson(res, 404, { ok: false, error: `Not found: ${path}` });
		} catch (e: any) {
			sendJson(res, 500, { ok: false, error: e?.message ?? String(e) });
		}
	});

	// 登录态保活 WebSocket：只认 /api/auth/ws，别的 upgrade 一律拒掉（照抄 FFBox 的 noServer 按路径分发）
	server.on('upgrade', (req, socket, head) => {
		if (!handleSessionUpgrade(req, socket, head)) socket.destroy();
	});

	serverRef = server;
	// 端口被占要说人话：独立进程化后最常见的启动失败就是「已经有一个 Service 在跑」
	// （旧进程 / 开发者手动起的调试服务），裸崩一个 EADDRINUSE 没法定位。
	server.on('error', (err: NodeJS.ErrnoException) => {
		if (err.code === 'EADDRINUSE') {
			logMsg.error(`[HttpServer] 端口 ${HTTP_PORT} 已被占用 —— 已有一个 Service 在跑（旧进程或调试服务）。若要独占，请先结束它；若只是想复用，什么都不用做。`);
		} else {
			logMsg.error(`[HttpServer] 监听 ${HTTP_PORT} 失败: ${err.message}`);
		}
		process.exit(1);
	});
	server.listen(HTTP_PORT, () => {
		logMsg(`[HttpServer] Agent HTTP API 开始监听 http://localhost:${HTTP_PORT}`);
		const loaded = reloadPlugins();
		// 内置 mock：**每次请求现读**设置（开关/剧本改了下一轮立即生效；运行期间由路由守卫禁止切换）
		setMockResolver(() => {
			const mock = settings.debug?.mock;
			if (!mock?.enabled) return null;
			setMockScenario(mock.scenario);
			return { baseUrl: ensureMockServer(), scenario: mock.scenario };
		});
		for (const plugin of listPlugins()) {
			logMsg(`[HttpServer] 插件 ${plugin.id} (${plugin.source}) → 模式 ${plugin.modes.join(', ')}`);
		}
		logMsg(`[HttpServer] 模式就绪：${loaded.modes.join(', ')}`);
	});
	return server;
}

// #region 停止和退出

/**
 * 优雅停机。两条调用路：`POST /api/shutdown`（主进程退场，主路径）与
 * 独立入口 `src/service/index.ts` 的 SIGINT/SIGTERM/父进程死亡（兜底）。
 *
 * 顺序有讲究：
 *   ① runManager.cancelAllRunners —— 先停会话，runner 收尾会写 ctx
 *   ② stopHttpServer  —— 再关监听：让「重启后的新主进程」探活时立刻失败而不是 adopt 到将死服务
 *   ③ flushAll        —— 补落 storage 700ms 防抖窗内的待写（硬杀会丢）
 *   ④ mcpManager.stopAll —— 收托管进程（HTTP 传输的 MCP 不会随 stdin 关闭自杀，会成孤儿占端口）
 */
export function gracefulShutdown(reason: string) {
	logMsg(`[HttpServer] 优雅停机（${reason}）`);
	runManager.cancelAllRunners();
	stopHttpServer();
	flushAll();
	flushUsage();
	try {
		mcpManager.stopAll();
	} catch (e) {
		logMsg.error(`[HttpServer] 停止 MCP 托管进程失败: ${(e as Error).message}`);
	}
	// ⑤ 后台任务同样是子进程：留着就变孤儿（dev server 还会占着端口）
	try {
		background.stopAll();
	} catch (e) {
		logMsg.error(`[HttpServer] 停止后台任务失败: ${(e as Error).message}`);
	}
	// 给 close 回调（日志）一点时间，之后无论如何强制退
	setTimeout(() => process.exit(0), 150).unref();
}

/** 关掉 HTTP 端口监听（SSE 长连接随之断开） */
export function stopHttpServer(): void {
	// upgrade 之后的裸 socket 不在 node:http 的连接表里，closeAllConnections 收不到它们
	closeAllSessionSockets();
	if (!serverRef) return;
	serverRef.closeAllConnections?.();
	serverRef.close(() => logMsg('[HttpServer] Agent HTTP API 已停止监听'));
	serverRef = null;
}

// #endregion

/**
 * 列表接口只给元信息：`request.messages` / `response`（等级 ≥「仅输入」时才有）只在单条查询里返回。
 * 否则一次拉 50 条会把几十 MB 正文拖到设置面板里。
 */
function stripRequestMessages(rec: LlmRequestRecord): LlmRequestRecord {
	if (!rec.request?.messages && !rec.response) return rec;
	if (!rec.request?.messages) return { ...rec, response: undefined };
	const { messages: _messages, ...rest } = rec.request;
	return { ...rec, request: rest, response: undefined };
}

