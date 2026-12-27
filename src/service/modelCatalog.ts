/**
 * 模型目录发现与配置迁移。
 *
 * 背景：设置页原本要求手填模型名、上下文、图像 / 视频 / 音频能力。
 * 主流 OpenAI 兼容服务都提供 `GET /v1/models`，一部分把能力字段一并给出，
 * 本模块负责把各家字段归一成项目自己的模型目录，并在「拉不到能力」时留空而不是瞎猜。
 *
 * 做法：发现走一次真实 HTTP 请求（不写 requestLog、不碰会话）；
 * 导入导出走 Service 的 node:fs（WebView 不直接读文件，dialog 只给路径）。
 *
 * 边界：不负责改 settings —— 解析结果交回前端预览后由 store 合并落盘。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import type { DiscoveredModel, ModelConfigBackup, ModelDiscoverRequest, ModelDiscoverResult, ModelImportResult, ModelProvider, ModelProviderModel } from '@shared/agent';
import { DEFAULT_THINKING_PARAM } from '@shared/agent';
import { genStreamUrl } from './llm/model';

// #region 小工具

/** 把 unknown 收成字符串：不是字符串就空串 */
function str(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** 把数字 / 数字字符串收成正整数，拿不到就是 undefined */
function num(value: unknown): number | undefined {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
	if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
		const parsed = Number(value.trim());
		if (parsed > 0) return parsed;
	}
	return undefined;
}

/** 字符串数组：过滤掉非字符串项 */
function strArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** 当作对象用，不是对象就空对象 */
function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** 一组字段里取第一个有值的数字 */
function firstNum(source: Record<string, unknown>, keys: string[]): number | undefined {
	for (const key of keys) {
		const found = num(source[key]);
		if (found !== undefined) return found;
	}
	return undefined;
}

/** 生成导入用的 provider id（不复用前端的 uid，避免前后端接线） */
function newProviderId(): string {
	return `import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// #endregion

// #region 发现：GET /v1/models

/**
 * 把上游一条模型记录归一成项目模型目录的一行。
 * 各家字段名不统一（OpenAI 只有 id，DeepSeek / OpenRouter / Vercel / ZenMux 各有扩展），
 * 这里按同一含义列多套别名，取第一个有值的；没有的能力一律留空，交给用户在设置页补。
 */
function normalizeDiscovered(raw: Record<string, unknown>): DiscoveredModel | null {
	const id = str(raw.id);
	if (!id) return null;

	const arch = record(raw.architecture);
	const modalities = record(raw.modalities);
	const providerLimit = record(raw.top_provider);
	const effort = record(raw.effort);
	const capabilities = record(raw.capabilities);

	// 输入模态：直接字段 → modalities.input → architecture.input_modalities
	const inputModalities = strArray(raw.input_modalities ?? modalities.input ?? arch.input_modalities);
	const contextInput = firstNum(raw, ['context_window', 'context_length', 'input_length'])
		?? firstNum(providerLimit, ['context_length'])
		?? firstNum(record(raw.limit), ['context', 'input']);
	const contextOutput = firstNum(raw, ['max_output_tokens', 'max_completion_tokens', 'output_length'])
		?? firstNum(providerLimit, ['max_completion_tokens'])
		?? firstNum(record(raw.limit), ['output']);

	// 思考强度：effort.supported_levels（DeepSeek）/ supported_reasoning_efforts（各家网关）
	const effortValues = strArray(effort.supported_levels ?? raw.supported_reasoning_efforts ?? raw.reasoning_efforts);

	const displayName = str(raw.name ?? raw.display_name) || id;

	return {
		id,
		displayName,
		...(contextInput !== undefined || contextOutput !== undefined
			? { contextWindow: { input: contextInput, output: contextOutput } }
			: {}),
		supportsImage: inputModalities.includes('image') || capabilities.vision === true,
		supportsVideo: inputModalities.includes('video'),
		supportsAudio: inputModalities.includes('audio'),
		...(effortValues.length > 0
			? { thinking: { param: DEFAULT_THINKING_PARAM, values: effortValues } }
			: {}),
	};
}

/**
 * 拉取一次上游模型列表，返回归一后的候选。
 * ⚠️ 不复用 callLlm：那会开流、写 requestLog、挂会话；这里只是配置页的一次探测。
 */
export async function discoverModels(request: ModelDiscoverRequest): Promise<ModelDiscoverResult> {
	const startedAt = Date.now();
	const base = request.baseUrl?.trim();
	if (!base) {
		return { ok: false, models: [], latencyMs: 0, message: '先填请求地址' };
	}

	/**
	 * fullUrl 模式下把 baseUrl 末尾的接口路径换成 `models`。
	 * 用户勾了「完整 URL」时填的是 `/chat/completions` 这类完整端点，直接请求它会得到 405 —— 这里只替换最后一段，保留前面的网关前缀。
	 */
	function modelsUrlFromFullUrl(baseUrl: string): string {
		const trimmed = baseUrl.replace(/\/+$/, '');
		return trimmed.replace(/\/(chat\/completions|responses|messages|completions)$/i, '/models');
	}

	const url = request.fullUrl
		? modelsUrlFromFullUrl(base)
		: genStreamUrl({ ...request, modelId: '', providerId: '' }, 'models');

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 20_000);
	try {
		const resp = await fetch(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${request.apiKey}`,
				'Accept-Encoding': 'gzip, deflate',
			},
			signal: controller.signal,
		});
		const latencyMs = Date.now() - startedAt;
		const text = await resp.text().catch(() => '');
		if (!resp.ok) {
			return { ok: false, models: [], latencyMs, status: resp.status, message: `${resp.status} ${text.slice(0, 160) || resp.statusText}` };
		}

		let payload: unknown;
		try {
			payload = JSON.parse(text);
		} catch {
			return { ok: false, models: [], latencyMs, status: resp.status, message: '上游返回的不是 JSON（可能被网关拦到了登录页）' };
		}

		const root = record(payload);
		// OpenAI 标准是 data；少数网关（含 models.dev 风格的本地镜像）用 models
		const list = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : null;
		if (!list) {
			return { ok: false, models: [], latencyMs, status: resp.status, message: '响应里没有 data / models 数组' };
		}

		const seen = new Set<string>();
		const models: DiscoveredModel[] = [];
		for (const item of list) {
			const normalized = normalizeDiscovered(record(item));
			if (normalized && !seen.has(normalized.id)) {
				seen.add(normalized.id);
				models.push(normalized);
			}
		}
		return {
			ok: true,
			models,
			latencyMs,
			status: resp.status,
			message: `拉到 ${models.length} 个模型 · ${latencyMs} ms（带能力的字段会自动填好，其余留空可手填）`,
		};
	} catch (e) {
		const err = e as Error & { cause?: { code?: string; message?: string } };
		const aborted = err?.name === 'AbortError';
		const cause = err?.cause ? (err.cause.code ?? err.cause.message) : '';
		return {
			ok: false,
			models: [],
			latencyMs: Date.now() - startedAt,
			message: aborted ? '超时 20s：上游没有响应' : `请求失败：${err?.message ?? String(e)}${cause ? `（${cause}）` : ''}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

// #endregion

// #region 导出

/** 把当前 providers 写成备份文件（格式是本项目自带的，导入时另做多格式兼容） */
export function exportModelConfig(filePath: string, providers: ModelProvider[]): void {
	const backup: ModelConfigBackup = {
		format: 'mindthegap-model-config',
		version: 1,
		exportedAt: new Date().toISOString(),
		providers,
	};
	writeFileSync(filePath, JSON.stringify(backup, null, 2), 'utf8');
}

// #endregion

// #region 导入：多格式归一化

/** api 字段 → 本项目的 apiFormat */
function apiFormatOf(value: unknown): ModelProvider['apiFormat'] {
	const raw = str(value).toLowerCase();
	if (raw.includes('anthropic') || raw.includes('messages')) return 'anthropic';
	if (raw.includes('response')) return 'openai-responses';
	return 'openai-chat';
}

/** 一条 models 记录 → 项目模型目录的一行（覆盖本项目 / pi / OpenCode 三种写法） */
function normalizeImportedModel(id: string, raw: Record<string, unknown>): ModelProviderModel {
	const limit = record(raw.limit);
	const ownContext = record(raw.contextWindow);	// 本项目备份：contextWindow 是 { input, output } 对象
	const inputModalities = strArray(raw.input ?? raw.input_modalities ?? record(raw.modalities).input);
	// contextWindow：本项目备份是 { input, output } 对象，外部工具是平铺字段 / limit 对象
	const ownInput = num(ownContext.input);
	const ownOutput = num(ownContext.output);
	let contextWindow: ModelProviderModel['contextWindow'];
	if (ownInput !== undefined || ownOutput !== undefined) {
		contextWindow = { input: ownInput, output: ownOutput };
	} else {
		const input = firstNum(raw, ['context_window', 'context_length', 'contextWindow']) ?? firstNum(limit, ['context', 'input']);
		const output = firstNum(raw, ['maxTokens', 'max_output_tokens', 'max_completion_tokens']) ?? firstNum(limit, ['output']);
		if (input !== undefined || output !== undefined) contextWindow = { input, output };
	}
	const effortValues = strArray(raw.effort ?? raw.supported_reasoning_efforts ?? raw.reasoning_efforts);
	// thinking：外部工具是平铺数组，本项目备份是完整对象 { param, values }
	const ownThinking = record(raw.thinking);
	const ownThinkingValues = strArray(ownThinking.values);
	let thinking: ModelProviderModel['thinking'];
	if (effortValues.length > 0) {
		thinking = { param: DEFAULT_THINKING_PARAM, values: effortValues };
	} else if (ownThinkingValues.length > 0) {
		thinking = { param: str(ownThinking.param) || DEFAULT_THINKING_PARAM, values: ownThinkingValues };
	}

	// 能力位：本项目备份是布尔字段，外部工具靠 input 数组推断 —— 两者都要认，自家备份不能丢
	const supportsImage = typeof raw.supportsImage === 'boolean' ? raw.supportsImage : inputModalities.includes('image');
	const supportsVideo = typeof raw.supportsVideo === 'boolean' ? raw.supportsVideo : inputModalities.includes('video');
	const supportsAudio = typeof raw.supportsAudio === 'boolean' ? raw.supportsAudio : inputModalities.includes('audio');

	return {
		id,
		displayName: str(raw.name ?? raw.displayName ?? raw.display_name) || id,
		role: raw.role === 'economy' ? 'economy' : 'standard',
		customParams: record(raw.customParams),
		...(contextWindow ? { contextWindow } : {}),
		supportsImage,
		supportsVideo,
		supportsAudio,
		...(str(raw.videoCodec) ? { videoCodec: raw.videoCodec as ModelProviderModel['videoCodec'] } : {}),
		...(str(raw.audioApi) ? { audioApi: raw.audioApi as ModelProviderModel['audioApi'] } : {}),
		...(thinking ? { thinking } : {}),
	};
}

/** providers 是「对象字典」的写法（pi / OpenCode）：{ providers: { <id>: { name, baseUrl, api, apiKey, models } } } */
function fromProviderDictionary(root: Record<string, unknown>): ModelProvider[] | null {
	const providers = record(root.providers);
	const entries = Object.entries(providers);
	// 空对象 / 数组（本项目的 providers 是数组，走另一分支）都不认
	if (entries.length === 0) return null;

	return entries.map(([key, value]) => {
		const raw = record(value);
		const options = record(raw.options);
		const baseUrl = str(raw.baseUrl ?? raw.baseURL ?? options.baseURL ?? options.baseUrl);
		const apiKey = str(raw.apiKey ?? options.apiKey ?? '');
		const rawModels = raw.models;

		// OpenCode 的 models 是 { <modelId>: { name, limit } }；pi 的是数组
		const models: ModelProviderModel[] = Array.isArray(rawModels)
			? rawModels.map((item) => {
				const model = record(item);
				const id = str(model.id);
				return id ? normalizeImportedModel(id, model) : null;
			}).filter((m): m is ModelProviderModel => m !== null)
			: Object.entries(record(rawModels)).map(([id, item]) => normalizeImportedModel(id, record(item)));

		return {
			id: newProviderId(),
			name: str(raw.name) || key,
			apiFormat: apiFormatOf(raw.api ?? raw.npm ?? options.api),
			baseUrl,
			apiKey,
			models,
			customParams: {},
		} satisfies ModelProvider;
	});
}

/** LobeChat 的 keyVaults：只有地址和 Key，没有模型目录，导进来后用户再拉模型 */
function fromKeyVaults(root: Record<string, unknown>): ModelProvider[] | null {
	const vaults = record(root.keyVaults);
	const entries = Object.entries(vaults);
	if (entries.length === 0) return null;

	return entries.map(([key, value]) => {
		const raw = record(value);
		return {
			id: newProviderId(),
			name: key,
			apiFormat: apiFormatOf(key),
			baseUrl: str(raw.baseURL ?? raw.baseUrl),
			apiKey: str(raw.apiKey),
			models: [],
			customParams: {},
		} satisfies ModelProvider;
	});
}

/** 本项目备份 / providers 裸数组 */
function fromProvidersArray(root: Record<string, unknown>, payload: unknown): ModelProvider[] | null {
	const list = Array.isArray(payload) ? payload : root.providers;
	if (!Array.isArray(list)) return null;

	return list.map((item) => {
		const raw = record(item);
		return {
			...raw,
			id: str(raw.id) || newProviderId(),
			name: str(raw.name) || '导入的提供商',
			apiFormat: apiFormatOf(raw.apiFormat) as ModelProvider['apiFormat'],
			baseUrl: str(raw.baseUrl),
			apiKey: str(raw.apiKey),
			models: (Array.isArray(raw.models) ? raw.models : []).map((model) => {
				const m = record(model);
				const id = str(m.id);
				return id ? normalizeImportedModel(id, m) : null;
			}).filter((m): m is ModelProviderModel => m !== null),
			customParams: record(raw.customParams),
		} satisfies ModelProvider;
	});
}

/**
 * 读取备份文件并归一化成项目 providers。
 * 支持：本项目备份、providers 裸数组、pi / OpenCode 的 providers 字典、LobeChat keyVaults。
 * ⚠️ 业内没有统一的模型配置导入标准，所以多认几种常见写法；认不出来的直接报错，不静默丢数据。
 */
export function importModelConfig(filePath: string): ModelImportResult {
	let text: string;
	try {
		text = readFileSync(filePath, 'utf8');
	} catch (e) {
		return { ok: false, providers: [], sourceFormat: '', message: `读文件失败：${(e as Error)?.message ?? String(e)}` };
	}

	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch {
		return { ok: false, providers: [], sourceFormat: '', message: '不是合法的 JSON 文件' };
	}

	const root = record(payload);
	let providers: ModelProvider[] | null = null;
	let sourceFormat = '';

	if (str(root.format) === 'mindthegap-model-config') {
		providers = fromProvidersArray(root, payload);
		sourceFormat = 'MindTheGap 备份';
	} else if (root.keyVaults) {
		providers = fromKeyVaults(root);
		sourceFormat = 'LobeChat keyVaults';
	} else if (root.providers && !Array.isArray(root.providers)) {
		providers = fromProviderDictionary(root);
		sourceFormat = 'pi / OpenCode providers';
	} else {
		providers = fromProvidersArray(root, payload);
		sourceFormat = 'providers 数组';
	}

	if (!providers || providers.length === 0) {
		return { ok: false, providers: [], sourceFormat, message: '没识别到可导入的提供商配置' };
	}

	const modelCount = providers.reduce((total, p) => total + p.models.length, 0);
	return {
		ok: true,
		providers,
		sourceFormat,
		message: `识别为 ${sourceFormat}：${providers.length} 个提供商 · ${modelCount} 个模型`,
	};
}

// #endregion
