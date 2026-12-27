/**
 * agentBridge — Agent Service HTTP + SSE + 登录态 WebSocket（对齐 FFBox 的 serviceBridge 职责）
 *
 * HTTP + SSE + 一条登录态保活 WS
 * Agent Service 可脱离 electrobun 独立运行。
 * 所有 Agent 相关操作（会话、设置、运行、流式）全部走此 bridge。
 */

import type { AgentRunRequest, AgentCtx, AgentInstance, AgentStreamEvent, Permission, ChatConfig, ConversationMeta, DiscussionGroup, GroupConfigPatch, ServiceConversation, LoginResult, ModelConfig, ModelTestResult, ModelDiscoverRequest, ModelDiscoverResult, ModelImportResult, ModeSummary, McpServerConfig, McpServerStatus, McpToolInfo, LlmRequestRecord, MediaPrepareRequest, MediaPrepareResult, PluginManifest, SettingsPatch, SettingsSnapshot, TitleSummaryRequest, TitleSummaryResult, UsageData, UsageQuery, UserConfig, SkillDefinition, SkillCatalog } from '@shared/agent';
import type { ServiceHealth } from '@shared/buildInfo';
import { sha256Hex } from '@shared/sha256';

// #region 连接目标（可手动指定 IP / 端口）

/**
 * 本机默认端点 = 主进程 spawn / adopt 的那个 Service。
 * 「本应用托管 / 接入现有」这个区别**只对本端点成立**，连到别的机器时它就是个外部服务。
 */
export const LOCAL_ENDPOINT = { host: '127.0.0.1', port: 18999 } as const;

export interface ServiceEndpoint {
	host: string;
	port: number;
}

/**
 * 当前请求目标。默认本机 18999，可在连接面板里手动改成别的 IP / 端口（Service 监听 0.0.0.0，
 * 所以同网段的另一台机器也能连）。由 `logic/authController.ts` 在每次连接前写入。
 */
let endpoint: ServiceEndpoint = { ...LOCAL_ENDPOINT };

export function setEndpoint(host: string, port: number): void {
	endpoint = { host: host.trim(), port };
}

export function getEndpoint(): ServiceEndpoint {
	return { ...endpoint };
}

function baseUrlOf(host: string, port: number): string {
	return `http://${host}:${port}`;
}

/** 展示用的 `host:port` */
export function endpointText(e: ServiceEndpoint = endpoint): string {
	return `${e.host}:${e.port}`;
}

// #endregion

// #region 公用 HTTP 函数

/** 带上 Authorization 的请求头（没登录时原样返回，便于「登录前也要能访问」的接口） */
function authHeaders(extra?: Record<string, string>): Record<string, string> {
	const headers: Record<string, string> = { ...extra };
	if (sessionId) headers['Authorization'] = `Bearer ${sessionId}`;
	return headers;
}

async function httpFetch<T>(path: string, init?: RequestInit): Promise<T> {
	const resp = await fetch(`${baseUrlOf(endpoint.host, endpoint.port)}${path}`, {
		...init,
		headers: authHeaders(init?.headers as Record<string, string> | undefined),
	});
	if (!resp.ok) {
		const text = await resp.text().catch(() => '');
		throw new Error(`HTTP ${resp.status}: ${text}`);
	}
	return resp.json();
}

/** 从 httpFetch 抛出的错误里取出后端的业务 error 字段（`{ ok:false, error }`） */
function businessError(e: unknown): string {
	const raw = String((e as Error)?.message ?? e);
	const json = raw.match(/\{.*\}$/)?.[0];
	if (json) {
		try {
			return (JSON.parse(json) as { error?: string }).error ?? raw;
		} catch {
			// 解析失败就用原文
		}
	}
	return raw;
}

// #endregion

// #region 媒体附件（图片 / 视频 / 音频）

/**
 * 会话附件的展示 URL（直接塞给 `<img src>`）。
 *
 * ⚠️ `<img>` 不能自定义 Authorization 头，所以 sessionId 放 query；
 *    后端只对 `/api/agent/stream` 与 `/api/conversations/:id/attachments/*` 放行 query 凭据。
 */
export function getAttachmentUrl(conversationId: string, file: string): string {
	const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
	return `${baseUrlOf(endpoint.host, endpoint.port)}/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(file)}${query}`;
}

/** prepare / upload 共用的一组参数：内容 hash + 当前档位 + 视频编码（音频忽略后两项） */
export type MediaParams = MediaPrepareRequest;

/**
 * 媒体准备过程中的阶段进度（hash 阶段的进度由 `logic/mediaHash` 自己抛）。
 * `percent` 为 null = 没有可靠百分比（视频转码），前端画不确定进度条。
 */
export interface MediaProgress {
	phase: 'upload' | 'encode';
	percent: number | null;
}

/** 判重：命中就拿现成的 ref；后端已有 raw 时它自己重编码，前端连字节都不用发 */
export async function prepareMedia(conversationId: string, params: MediaParams): Promise<MediaPrepareResult> {
	try {
		const resp = await fetch(
			`${baseUrlOf(endpoint.host, endpoint.port)}/api/conversations/${encodeURIComponent(conversationId)}/media/prepare`,
			{
				method: 'POST',
				headers: authHeaders({ 'Content-Type': 'application/json' }),
				body: JSON.stringify(params),
			},
		);
		return (await resp.json().catch(() => ({}))) as MediaPrepareResult;
	} catch (e) {
		return { ok: false, error: (e as Error)?.message ?? String(e) };
	}
}

/**
 * 同一份原始字节同时有两条路径要传（发送 + 上传中点开预览 / 切档）时只传一遍：后来者等同一个 Promise。
 * 键用 `会话 + hash` —— raw 只由内容和类型决定，跟档位 / 编码无关。
 * ⭐ 进度也是**广播式**的：后来者加入时立刻拿到当前真实百分比，之后与首发者同步走 ——
 *    否则 Msgbox 会显示自己那份假的「0% → 100%」，和 chip 上的真实进度对不上，看起来像在传两份。
 */
interface UploadJob {
	promise: Promise<MediaPrepareResult>;
	listeners: Set<(progress: number) => void>;
	last: number;
}
const uploadsInFlight = new Map<string, UploadJob>();

/**
 * 只上传原始字节：后端收完就回 `{ ok:true, stage:'received' }`，**不等转码**。
 *
 * ⚠️ 用 XHR 而不是 fetch：fetch 规范里没有上传进度事件，`xhr.upload.onprogress` 才有真实百分比
 *    （`send(File)` 会带 Content-Length，所以 lengthComputable 恒为 true）。
 *    顺带拿到 `abort()` 的能力，将来要支持「取消上传」不用再改协议。
 */
export function uploadMedia(conversationId: string, params: MediaParams, file: File, onProgress?: (progress: number) => void): Promise<MediaPrepareResult> {
	const inFlightKey = `${conversationId}/${params.hash}`;
	const running = uploadsInFlight.get(inFlightKey);
	if (running) {
		if (onProgress) {
			running.listeners.add(onProgress);
			onProgress(running.last);
		}
		return running.promise;
	}

	const query = new URLSearchParams({
		kind: params.kind,
		hash: params.hash,
		name: params.name,
		mime: params.mime,
		quality: params.quality,
	});
	if (params.codec) query.set('codec', params.codec);
	const url = `${baseUrlOf(endpoint.host, endpoint.port)}/api/conversations/${encodeURIComponent(conversationId)}/media/upload?${query.toString()}`;

	const job: UploadJob = { promise: Promise.resolve({ ok: false }), listeners: new Set(onProgress ? [onProgress] : []), last: 0 };
	const report = (progress: number) => {
		job.last = progress;
		for (const listener of job.listeners) listener(progress);
	};
	job.promise = new Promise<MediaPrepareResult>((resolve) => {
		const xhr = new XMLHttpRequest();
		xhr.open('POST', url);
		for (const [name, value] of Object.entries(authHeaders({ 'Content-Type': file.type || 'application/octet-stream' }))) {
			xhr.setRequestHeader(name, value);
		}
		xhr.upload.onprogress = (event) => {
			if (event.lengthComputable && event.total > 0) report(event.loaded / event.total);
		};
		xhr.onload = () => {
			let data: MediaPrepareResult;
			try { data = JSON.parse(xhr.responseText) as MediaPrepareResult; } catch { data = { ok: false }; }
			if (xhr.status < 200 || xhr.status >= 300) {
				data.ok = false;
				if (!data.error) data.error = `HTTP ${xhr.status}`;
			}
			if (data.ok) report(1);
			resolve(data);
		};
		xhr.onerror = () => resolve({ ok: false, error: '上传失败：连不上 Service（它可能没在运行）' });
		xhr.onabort = () => resolve({ ok: false, error: '上传已取消' });
		xhr.send(file);
	});
	uploadsInFlight.set(inFlightKey, job);
	void job.promise.finally(() => uploadsInFlight.delete(inFlightKey));
	return job.promise;
}

/**
 * 一步到位：**判重 →（缺字节才）上传 → 转码**。
 *
 * ⭐ 转码是「第二次 prepare」完成的：upload 只落盘 raw，prepare 的「已有 raw → 本地重编码」
 *    分支立刻接管，前端一个字节都不用再发。所以三个阶段各自有独立的状态可报：
 *    `hash`（mediaHash 抛）→ `upload`（XHR 百分比）→ `encode`（无百分比，等 prepare 返回）。
 */
export async function ensureMedia(conversationId: string, params: MediaParams, file: File, onProgress?: (progress: MediaProgress) => void): Promise<MediaPrepareResult> {
	const prepared = await prepareMedia(conversationId, params);
	if (!prepared.ok) return prepared;
	if (!prepared.needUpload) return prepared;

	onProgress?.({ phase: 'upload', percent: 0 });
	const uploaded = await uploadMedia(conversationId, params, file, (progress) => onProgress?.({ phase: 'upload', percent: Math.round(progress * 100) }));
	if (!uploaded.ok) return uploaded;

	onProgress?.({ phase: 'encode', percent: null });
	return prepareMedia(conversationId, params);
}

// 媒体默认档位走 GET /api/settings/snapshot 读、PATCH /api/settings 写

// #endregion

// #region 登录态（Bearer sessionId）

/**
 * 当前登录会话 id。**真相在 Service 内存里**，这里只是每次请求要带上的凭据。
 * 由 `logic/authController.ts` 在登录成功 / 断开时通过 `setSession()` 写入。
 */
let sessionId: string | null = null;

export function setSession(id: string | null): void {
	sessionId = id;
}

export function getSession(): string | null {
	return sessionId;
}

let sessionWatch: WebSocket | null = null;

/**
 * 登录后挂一条长连接：连接活着 = 会话在线，关闭 = 掉线（照抄 FFBox serviceBridge 的 WS 事件）。
 * ⚠️ 浏览器 WebSocket 不能带 Authorization 头，sessionId 走 query（与现有 SSE 同做法）。
 */
export function openSessionWatch(onClose: () => void): void {
	closeSessionWatch();
	const currentSessionId = sessionId;
	if (!currentSessionId) return;
	const ws = new WebSocket(`ws://${endpoint.host}:${endpoint.port}/api/auth/ws?sessionId=${encodeURIComponent(currentSessionId)}`);
	sessionWatch = ws;
	ws.onclose = () => {
		if (sessionWatch !== ws) return;	// 用户主动关闭时此处被清空，不报掉线
		sessionWatch = null;
		onClose();
	};
	ws.onerror = () => { /* close 一定紧随其后，交给 onclose 统一处理（FFBox 同做法） */ };
}

/** 主动关闭：先摘掉 onclose，别把「用户点断开 / 换目标」误报成掉线 */
export function closeSessionWatch(): void {
	const ws = sessionWatch;
	sessionWatch = null;
	if (!ws) return;
	ws.onclose = null;
	ws.onerror = null;
	ws.close();
}

// #endregion

// #region 认证（照抄 FFBox serviceBridge 的模型）

/**
 * 登录。口令在这里算 SHA-256（明文不出本机），失败时后端只回 `isSuccess:false`，
 * 由调用方翻成「用户名错误 / 密码错误」。
 */
export async function login(username: string, password: string): Promise<{ ok: boolean; error?: string; sessionId?: string; username?: string; permissions?: Permission[] }> {
	try {
		const result = await httpFetch<LoginResult>('/api/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username, passkey: password ? sha256Hex(password) : '' }),
		});
		if (!result.isSuccess) {
			return { ok: false, error: result.isUserExist === false ? '登录失败：用户名错误' : '登录失败：密码错误' };
		}
		return { ok: true, sessionId: result.sessionId, username, permissions: result.permissions ?? [] };
	} catch (e) {
		return { ok: false, error: `登录失败：${businessError(e)}` };
	}
}

/** 登出：让后端丢掉这个 sessionId（服务端的会话表在内存里，不删就一直有效） */
export async function logout(): Promise<void> {
	try {
		await httpFetch('/api/auth/logout', { method: 'POST' });
	} catch {
		// 服务已经没了也算登出成功（本地凭据照样清掉）
	}
}

/** 用户列表（设置页「用户管理」） */
export async function getUsers(): Promise<UserConfig[]> {
	try {
		return await httpFetch<UserConfig[]>('/api/settings/users');
	} catch {
		return [];
	}
}

/** 保存用户列表。后端要求「用户管理」权限，无权限时返回 error */
export async function setUsers(users: UserConfig[]): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/settings/users', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(users),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

// #endregion

// #region 健康检查

/**
 * 探活某个端点并取回服务自报的构建信息。
 * 服务不可达返回 null（而不是吞掉细节的 false），调用方据此区分「后端没起来」与「起来了但版本不对」。
 *
 * 不碰模块里的 `endpoint`：连接面板要在**输入框里那个地址**上做探测，和当前连接目标未必是同一个。
 */
export async function probeHealthAt(host: string, port: number, timeoutMs = 3000): Promise<ServiceHealth | null> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const resp = await fetch(`${baseUrlOf(host, port)}/api/health`, { signal: ctrl.signal });
		if (!resp.ok) return null;
		return (await resp.json()) as ServiceHealth;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** 探活当前连接目标 */
export function health(): Promise<ServiceHealth | null> {
	return probeHealthAt(endpoint.host, endpoint.port);
}

// #endregion

// #region Agent 运行、回答问题

export async function runAgent(params: AgentRunRequest): Promise<{ ok: boolean; conversationId?: string; interjection?: boolean; error?: string }> {
	try {
		return await httpFetch('/api/agent/run', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(params),
		});
	} catch (e: any) {
		return { ok: false, error: e?.message };
	}
}

export async function cancelAgent(conversationId: string): Promise<{ ok: boolean }> {
	try {
		return await httpFetch('/api/agent/cancel', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ conversationId }),
		});
	} catch {
		return { ok: false };
	}
}

/** 手动触发上下文压缩：后端起一次独立 LLM 调用，SSE 推压缩块，结束发 done */
export async function compressContext(conversationId: string): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/agent/compress', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ conversationId }),
		});
	} catch (e: any) {
		return { ok: false, error: e?.message };
	}
}

/** 回答一个 client 工具调用（ask_user），续接该实例的 agentLoop */
export async function answerToolCall(params: { conversationId: string; toolCallId: string; result: string }): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/agent/answer', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(params),
		});
	} catch (e: any) {
		return { ok: false, error: e?.message };
	}
}

// #endregion

// #region 流式订阅

export function subscribeStream(conversationId: string, listener: (event: AgentStreamEvent) => void, onOpen?: () => void, onError?: () => void): () => void {
	// ⚠️ EventSource 不能自定义请求头，所以 sessionId 只能走 query（后端照抄 FFBox 的 WS 做法）
	const querySearch = new URLSearchParams({ conversationId });
	if (sessionId) querySearch.set('sessionId', sessionId);
	const es = new EventSource(`${baseUrlOf(endpoint.host, endpoint.port)}/api/agent/stream?${querySearch.toString()}`);
	// ⚠️ 建连是**异步**的（几百 ms）。调用方必须在发 run **之前**等到这里 open ——
	//    后端在连接建立前发出的头几条事件（含 `agent_start`）不会重放，会永久丢失，
	//    后果是在飞期间界面一片空白（详见 ChatView.beginRun 的说明）。
	es.onopen = () => onOpen?.();
	es.onmessage = (e) => {
		try {
			const event = JSON.parse(e.data) as AgentStreamEvent;
			listener(event);
		} catch (err) {
			// ⚠️ 千万别静默：这里一沉默，回调里抛的任何异常都退化成「界面上某块永远不动」的灵异现象 ——
			//    既没有报错也没有堆栈（2026-09-15：工具结果的 SSE 事件就是这么被吞了半个月，
			//    表现为「工具一直在执行中，跑完才出结果」）。宁可日志吵一点。
			console.error('[agentBridge] 处理流式事件失败', e.data, err);
		}
	};
	es.onerror = () => {
		// ⚠️ EventSource 默认自动重连，但重连有上限（浏览器通常 ~5s 间隔无限重试）。如果后端已不再推送（run 已结束 / 服务崩溃），无限重连只会浪费资源。
		//    通知调用方连接出了问题，让它决定是否要关闭订阅并收尾（2026-09-22 加）。
		onError?.();
	};
	return () => es.close();
}

// #endregion

// #region Ctx、会话管理

export async function getCtx(conversationId: string): Promise<AgentCtx | null> {
	try {
		return await httpFetch<AgentCtx>(`/api/agent/ctx?conversationId=${encodeURIComponent(conversationId)}`);
	} catch {
		return null;
	}
}

export async function getConversations(): Promise<ConversationMeta[]> {
	try {
		const result = await httpFetch<{ conversations: ConversationMeta[] }>('/api/conversations');
		return result.conversations;
	} catch {
		return [];
	}
}

export async function getConversation(id: string): Promise<ServiceConversation | null> {
	try {
		return await httpFetch<ServiceConversation>(`/api/conversations/${encodeURIComponent(id)}`);
	} catch {
		return null;
	}
}

export async function createConversation(params: { folderId?: string; title?: string; modeId?: string; chatConfig?: ChatConfig }): Promise<ServiceConversation | null> {
	try {
		return await httpFetch<ServiceConversation>('/api/conversations', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(params),
		});
	} catch {
		return null;
	}
}

export async function deleteConversation(id: string): Promise<boolean> {
	try {
		await httpFetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
		return true;
	} catch {
		return false;
	}
}

export async function updateConversation(id: string, patch: Partial<ConversationMeta>): Promise<boolean> {
	try {
		await httpFetch(`/api/conversations/${encodeURIComponent(id)}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * 首句发出后（或右键「重新生成」）异步汇总会话标题与描述（后端一次独立 LLM 请求）。
 * ⚠️ 失败不抛错：调用方保留裁剪出来的占位标题即可，标题生不成不该影响已经发出的那一轮 run。
 */
export async function summarizeConversationTitle(conversationId: string, params: TitleSummaryRequest = {}): Promise<TitleSummaryResult> {
	try {
		return await httpFetch<TitleSummaryResult>(`/api/conversations/${encodeURIComponent(conversationId)}/title`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(params),
		});
	} catch (e) {
		return { ok: false, error: (e as Error)?.message ?? String(e) };
	}
}

export async function getTodoList(conversationId: string): Promise<string> {
	try {
		const resp = await httpFetch<{ todoList: string }>(`/api/conversations/${encodeURIComponent(conversationId)}/todolist`);
		return resp.todoList ?? '';
	} catch {
		return '';
	}
}

// #endregion

// #region 讨论组（v4）

export async function getGroups(): Promise<DiscussionGroup[]> {
	try {
		const result = await httpFetch<{ groups: DiscussionGroup[] }>('/api/groups');
		return result.groups ?? [];
	} catch {
		return [];
	}
}

/** 建组：后端新建主会话 + 写组关系 + 各会话补建组 system 消息 */
export async function createGroup(params: { conversationIds: string[]; name?: string; blankCount?: number }): Promise<{ ok: boolean; group?: DiscussionGroup; mainConversationId?: string; error?: string }> {
	try {
		return await httpFetch('/api/groups', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(params),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

export async function joinGroup(groupId: string, conversationIds: string[]): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/groups/join', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ groupId, conversationIds }),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

export async function leaveGroup(conversationId: string): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/groups/leave', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ conversationId }),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

/** 移出全部成员：主会话与组对象保留（空组，之后还能再加会话），成员会话各自回到普通列表 */
export async function removeAllMembers(groupId: string): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/groups/clear', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ groupId }),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

/** 解散讨论组：移出全部成员 + 删主会话 + 删组对象（成员会话保留）。返回值里带真被删掉的会话 id */
export async function dissolveGroup(groupId: string): Promise<{ ok: boolean; error?: string; removedConversationIds?: string[] }> {
	try {
		return await httpFetch('/api/groups/dissolve', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ groupId }),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

/** 完全删除：解散 + 连成员会话一起删（各自的目录一起没） */
export async function deleteGroup(groupId: string): Promise<{ ok: boolean; error?: string; removedConversationIds?: string[] }> {
	try {
		return await httpFetch('/api/groups/delete', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ groupId }),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

/** 组配置：主会话改一项 → 后端批量写进每个成员会话（maxRounds 写进组对象） */
export async function updateGroupConfig(groupId: string, patch: GroupConfigPatch): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/groups/config', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ groupId, patch }),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

// #endregion

// #region 后台任务

export interface BackgroundTaskView {
	id: string;
	command: string;
	description: string;
	status: 'running' | 'completed' | 'failed' | 'stopped';
	pid?: number;
	startedAt: number;
	endedAt?: number;
	exitCode?: number | null;
}

export async function listBackgroundTasks(conversationId: string): Promise<BackgroundTaskView[]> {
	try {
		const resp = await httpFetch<{ tasks: BackgroundTaskView[] }>(
			`/api/conversations/${encodeURIComponent(conversationId)}/tasks`,
		);
		return resp.tasks ?? [];
	} catch {
		return [];
	}
}

export async function getBackgroundOutput(conversationId: string, taskId: string, full = true): Promise<{ ok: boolean; output: string; status?: string; exitCode?: number | null; error?: string }> {
	try {
		const resp = await httpFetch<{ ok: boolean; output: string; status: string; exitCode: number | null }>(
			`/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/output?full=${full ? '1' : '0'}`,
		);
		return { ok: true, output: resp.output ?? '', status: resp.status, exitCode: resp.exitCode };
	} catch (e) {
		return { ok: false, output: '', error: (e as Error).message };
	}
}

export async function stopBackgroundTask(conversationId: string, taskId: string): Promise<boolean> {
	try {
		await httpFetch(`/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/stop`, {
			method: 'POST',
		});
		return true;
	} catch {
		return false;
	}
}

// #endregion

// #region 设置 — 一次快照读 + 按字段 patch 写

/** 登录成功后一次拿齐所有纯数据设置（取代原来 8 个并行的 settings GET） */
export async function getSettingsSnapshot(): Promise<SettingsSnapshot | null> {
	try {
		return await httpFetch<SettingsSnapshot>('/api/settings/snapshot');
	} catch {
		return null;
	}
}

/** 只写请求里出现的 key —— 前端按脏字段提交，不把其它字段的旧值一起盖上去 */
export async function patchSettings(patch: SettingsPatch): Promise<boolean> {
	try {
		await httpFetch('/api/settings', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		});
		return true;
	} catch {
		return false;
	}
}

// #endregion

// #region 设置 — 模型提供商

/** 模型提供商配置走 GET /api/settings/snapshot 读、PATCH /api/settings 写 */

/**
 * 测试某个模型的连通性（设置页每行的按钮）。
 * **必须在服务端发请求**：WebView 里带 Authorization 的跨域请求过不了 CORS 预检。
 */
export async function testProviderModel(config: ModelConfig): Promise<ModelTestResult> {
	try {
		return await httpFetch<ModelTestResult>('/api/settings/test-model', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(config),
		});
	} catch (e) {
		return { ok: false, latencyMs: 0, message: `请求失败：${(e as Error)?.message ?? String(e)}` };
	}
}

/**
 * 拉取提供商的模型列表（设置页「从 API 拉取」按钮）。
 * 与 testProviderModel 同理：必须走 Service，WebView 直连上游过不了 CORS。
 */
export async function discoverProviderModels(request: ModelDiscoverRequest): Promise<ModelDiscoverResult> {
	try {
		return await httpFetch<ModelDiscoverResult>('/api/settings/discover-models', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(request),
		});
	} catch (e) {
		return { ok: false, models: [], latencyMs: 0, message: `请求失败：${(e as Error)?.message ?? String(e)}` };
	}
}

/** 导出模型配置到指定路径（路径来自 dialog.save） */
export async function exportModels(filePath: string, providers: unknown[]): Promise<{ ok: boolean; message?: string; error?: string }> {
	try {
		return await httpFetch('/api/settings/export-models', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ filePath, providers }),
		});
	} catch (e) {
		return { ok: false, error: `请求失败：${(e as Error)?.message ?? String(e)}` };
	}
}

/** 从指定路径导入模型配置（路径来自 dialog.open），结果交前端预览后再合并 */
export async function importModels(filePath: string): Promise<ModelImportResult & { error?: string }> {
	try {
		return await httpFetch<ModelImportResult>('/api/settings/import-models', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ filePath }),
		});
	} catch (e) {
		return { ok: false, providers: [], sourceFormat: '', message: businessError(e) || `请求失败：${(e as Error)?.message ?? String(e)}` };
	}
}

// 新会话默认模型在 chatDefaults 里，由 snapshot / PATCH 读写

// #endregion

// #region 设置 — 模式（取代 v1 的 Agent 配置）

/** 聚合所有插件 → 模式列表（含各自的 mode.json 源码） */
export async function getModes(): Promise<ModeSummary[]> {
	try {
		return await httpFetch<ModeSummary[]>('/api/modes');
	} catch {
		return [];
	}
}

export async function getMode(id: string): Promise<Record<string, unknown> | null> {
	try {
		return await httpFetch(`/api/modes/${encodeURIComponent(id)}`);
	} catch {
		return null;
	}
}

/**
 * 保存某个模式的 mode.json（设置页源码编辑器）。
 * 成功时才写入磁盘；校验不过后端会返回 error（并且不会留下半个坏文件）。
 */
export async function saveModeJson(id: string, json: string): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch(`/api/modes/${encodeURIComponent(id)}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ json }),
		});
	} catch (e: any) {
		return { ok: false, error: e?.message };
	}
}

/** 基座提示词（由各 Agent 的 prompt.md 用 {{ basePrompt }} 决定是否内嵌）。读走 snapshot，写用下面的即时 PUT */
export async function setBasePrompt(basePrompt: string): Promise<boolean> {
	try {
		await httpFetch('/api/settings/base-prompt', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ basePrompt }),
		});
		return true;
	} catch {
		return false;
	}
}

// #endregion

// #region 设置 — 工具安全性（会话级档位的类型与档位清单）

/**
 * 工具安全性档位。
 * ⚠️ 每个会话的 `chatConfig.safety` 各存一份；新会话默认档位在 `chatDefaults.safety`，
 * 由 snapshot / PATCH 读写。闸门在后端工具执行层，前端只负责选。
 */
export type ToolSafety = 'readonly-strict' | 'readonly-smart' | 'smart' | 'normal' | 'off';

/** 档位清单（label / description 与后端语义一一对应；前端不擅自增删） */
export const SAFETY_OPTIONS: { value: ToolSafety; label: string; description: string }[] = [
	{ value: 'readonly-strict', label: '严格只读', description: '只有读取类工具，无 shell' },
	{ value: 'readonly-smart', label: '智能只读', description: '只有读取类工具；shell 每次调用先过 LLM 审核，只放行无副作用的命令' },
	{ value: 'smart', label: '智能审批', description: '全部工具可用 + 删除进回收站；shell 调用过 LLM 审核，拦不可逆 / 越界 / 危险脚本' },
	{ value: 'normal', label: '基础删除防护', description: '全部工具可用；删除移入回收站（没有回收站则落到会话 backups/）' },
	{ value: 'off', label: '权限全开', description: '全部工具可用，无防护无审核' },
];

// #endregion

// #region 设置 — 内置 mock（开发用：LLM 走假模型，工具仍真实执行）

/** mock 状态（含剧本清单）由 GET /api/settings/snapshot 一次带回，这里只保留切换接口 */

/**
 * 切换 mock。⚠️ 运行期间后端会拒绝（409，服务正在跑 LLM 时不让换），所以调用方必须处理失败。
 */
export async function setMock(params: { enabled?: boolean; scenario?: string }): Promise<{ ok: boolean; error?: string }> {
	try {
		return await httpFetch('/api/settings/mock', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(params),
		});
	} catch (e: any) {
		// httpFetch 会把整个响应体塞进 message，这里把后端的业务错误（`{ error }`）取出来给用户看
		const raw = String(e?.message ?? e);
		const json = raw.match(/\{.*\}$/)?.[0];
		if (json) {
			try {
				return { ok: false, error: (JSON.parse(json) as { error?: string }).error ?? raw };
			} catch {
				// 解析失败就用原文
			}
		}
		return { ok: false, error: raw };
	}
}

export interface PluginLoadErrorInfo {
	level: 'error' | 'warn';
	pluginId?: string;
	modeId?: string;
	agentId?: string;
	message: string;
}

/** 插件（含加载错误 / 被覆盖标记 / 用户插件目录） */
export async function getPlugins(): Promise<{
	plugins: PluginManifest[];
	errors: PluginLoadErrorInfo[];
	overridden: string[];
	userDir?: string;
}> {
	try {
		return await httpFetch('/api/plugins');
	} catch {
		return { plugins: [], errors: [], overridden: [] };
	}
}

/** 删除一个用户插件：后端把它移到 plugins-trash/ 并重新加载，内置插件会被拒绝 */
export async function deletePlugin(id: string): Promise<{ ok: boolean; error?: string; trashedTo?: string }> {
	try {
		return await httpFetch('/api/plugins/delete', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id }),
		});
	} catch (e) {
		const raw = String((e as { message?: string })?.message ?? e);
		const json = raw.match(/\{.*\}$/)?.[0];
		if (json) {
			try {
				return { ok: false, error: (JSON.parse(json) as { error?: string }).error ?? raw };
			} catch {
				// 解析失败就用原文
			}
		}
		return { ok: false, error: raw };
	}
}

/** 重新扫描并加载插件 */
export async function reloadPlugins(): Promise<{ ok: boolean; modes?: string[]; errors?: PluginLoadErrorInfo[] }> {
	try {
		return await httpFetch('/api/plugins/reload', { method: 'POST' });
	} catch (e: any) {
		return { ok: false, errors: [{ level: 'error', message: e?.message ?? String(e) }] };
	}
}

// #region Skill（通用能力包，与插件无关）

/** skill 目录 + 全局启用状态（一份数据，前端整体存） */
export async function getSkills(): Promise<SkillCatalog> {
	try {
		const res = await httpFetch<SkillCatalog & { errors: unknown[] }>('/api/skills');
		return {
			skills: res.skills ?? [],
			disabledSkills: res.disabledSkills ?? [],
			mindthegapDir: res.mindthegapDir ?? '',
			globalDir: res.globalDir ?? '',
		};
	} catch {
		return { skills: [], disabledSkills: [], mindthegapDir: '', globalDir: '' };
	}
}

/** 单个 skill 的完整定义（含 SKILL.md 正文与脚本路径），前端点开卡片看说明时取 */
export async function getSkill(id: string): Promise<SkillDefinition | null> {
	try {
		return await httpFetch<SkillDefinition>(`/api/skills/${encodeURIComponent(id)}`);
	} catch {
		return null;
	}
}

/** 重载 skill（用户目录新增 / 删改后即时生效） */
export async function reloadSkills(): Promise<{ ok: boolean; skills: string[]; errors: unknown[] }> {
	try {
		return await httpFetch('/api/skills/reload', { method: 'POST' });
	} catch (e: any) {
		return { ok: false, skills: [], errors: [{ level: 'error', message: e?.message ?? String(e) }] };
	}
}

/** 删除一个用户 skill（移到 skills-trash/，可恢复），随后立刻重载 */
export async function deleteSkill(id: string): Promise<{ ok: boolean; error?: string; trashedTo?: string }> {
	try {
		return await httpFetch('/api/skills/delete', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id }),
		});
	} catch (e: any) {
		return { ok: false, error: e?.message ?? String(e) };
	}
}

// #endregion

// #region 设置 — MCP 服务器

/** MCP 服务器配置由 snapshot 读回；写必须走下面的独立 PUT（后端要 await syncAll） */
export async function setMcpServers(servers: McpServerConfig[]): Promise<boolean> {
	try {
		await httpFetch('/api/settings/mcp-servers', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(servers),
		});
		return true;
	} catch {
		return false;
	}
}

/** 重置为默认：整份写回内置示例配置，返回重置后的列表 */
export async function resetMcpServers(): Promise<McpServerConfig[]> {
	try {
		const res = await httpFetch<{ ok: boolean; servers: McpServerConfig[] }>('/api/settings/mcp-servers/reset', {
			method: 'POST',
		});
		return res.servers ?? [];
	} catch {
		return [];
	}
}

/** 运行态：哪些服务器已连上、各自有哪些工具 */
export async function getMcpStatus(): Promise<McpServerStatus[]> {
	try {
		return await httpFetch<McpServerStatus[]>('/api/mcp/status');
	} catch {
		return [];
	}
}

export async function getMcpTools(): Promise<McpToolInfo[]> {
	try {
		return await httpFetch<McpToolInfo[]>('/api/mcp/tools');
	} catch {
		return [];
	}
}

export async function connectMcpServer(id: string): Promise<{ ok: boolean; error?: string; status?: McpServerStatus }> {
	try {
		return await httpFetch('/api/mcp/connect', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id }),
		});
	} catch (e: any) {
		return { ok: false, error: e?.message };
	}
}

export async function disconnectMcpServer(id: string): Promise<{ ok: boolean }> {
	try {
		return await httpFetch('/api/mcp/disconnect', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id }),
		});
	} catch {
		return { ok: false };
	}
}

/** 用一份还没保存的配置试连，返回服务器信息和工具清单 */
export async function testMcpServer(config: McpServerConfig): Promise<{
	ok: boolean;
	tools: McpToolInfo[];
	error?: string;
	serverInfo?: { name?: string; version?: string };
}> {
	try {
		return await httpFetch('/api/mcp/test', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(config),
		});
	} catch (e: any) {
		return { ok: false, tools: [], error: e?.message };
	}
}

/** 手动调用一个 MCP 工具（设置面板里用来验证效果）（TODO 前端待实现） */
export async function callMcpTool(name: string, args: Record<string, unknown>): Promise<{ success: boolean; content: string; error?: string }> {
	try {
		return await httpFetch('/api/mcp/call', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name, arguments: args }),
		});
	} catch (e: any) {
		return { success: false, content: '', error: e?.message };
	}
}

// #endregion

// 文件夹列表走 GET /api/settings/snapshot 读、PATCH /api/settings 写

// #region LLM 请求日志

export async function getRequests(
	conversationId: string,
	opts: { limit?: number; agentInstanceId?: string; purpose?: string; since?: number } = {},
): Promise<LlmRequestRecord[]> {
	try {
		const qs = new URLSearchParams();
		if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
		if (opts.agentInstanceId) qs.set('agentInstanceId', opts.agentInstanceId);
		if (opts.purpose) qs.set('purpose', opts.purpose);
		if (opts.since !== undefined) qs.set('since', String(opts.since));
		const resp = await httpFetch<{ requests: LlmRequestRecord[] }>(
			`/api/conversations/${encodeURIComponent(conversationId)}/requests?${qs.toString()}`,
		);
		return resp.requests ?? [];
	} catch {
		return [];
	}
}

export async function clearRequests(conversationId: string): Promise<boolean> {
	try {
		await httpFetch(`/api/conversations/${encodeURIComponent(conversationId)}/requests`, { method: 'DELETE' });
		return true;
	} catch {
		return false;
	}
}

/**
 * 取**一条**请求日志（渲染树右键「导出详细信息」）。
 * `level: 'full'` 时 `record.request.messages` 才是完整的那份 messages。
 */
export async function getRequestDetail(conversationId: string, logId: string): Promise<{ ok: boolean; record?: LlmRequestRecord; error?: string }> {
	try {
		return await httpFetch(`/api/conversations/${encodeURIComponent(conversationId)}/requests/${encodeURIComponent(logId)}`);
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

// #endregion

// #region 用量统计（独立账本）

/** 查询用量：明细 + 汇总 + 趋势 + 筛选项，全部由后端算 */
export async function getUsage(query: UsageQuery): Promise<UsageData | null> {
	try {
		const qs = new URLSearchParams();
		qs.set('range', query.range);
		qs.set('order', query.order);
		if (query.providerId) qs.set('providerId', query.providerId);
		if (query.model) qs.set('model', query.model);
		if (query.modeId) qs.set('modeId', query.modeId);
		return await httpFetch<UsageData>(`/api/usage?${qs.toString()}`);
	} catch {
		return null;
	}
}

/** 重建用量：从各会话请求日志补历史（幂等，重复调用不会重复计入） */
export async function rebuildUsage(ids?: string[]): Promise<{ ok: boolean; added?: number; total?: number; conversations?: number; error?: string }> {
	try {
		return await httpFetch('/api/usage/rebuild', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ids }),
		});
	} catch (e) {
		return { ok: false, error: businessError(e) };
	}
}

// #endregion

// #endregion
