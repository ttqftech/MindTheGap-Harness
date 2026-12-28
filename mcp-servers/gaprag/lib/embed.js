/**
 * 调外部 embedding 接口，把一批文本变成归一化向量。
 *
 * 背景：本服务自己的 CPU/GPU 里**没有**任何模型，向量一定来自外部接口
 * （默认是本机 ollama，也可以填任意 OpenAI 兼容端点）。所以这个文件是
 * 「文本 → Float32Array」的唯一出口，切分与检索两端都不直接发 HTTP。
 *
 * 做法：按 16 条一批 POST（批太大容易超时、内存峰值也高），
 * 支持两种请求/响应格式，靠 config.format 区分：
 *   - ollama：POST {baseUrl}/api/embed        → { embeddings: number[][] }
 *   - openai：POST {baseUrl}[/v1]/embeddings  → { data: [{ embedding }] }
 * 拿到后一律做 L2 归一化 —— 之后检索只需要点积，省掉每次算模长。
 *
 * 边界：不管切分、不管落盘、不做 token 计数（模型自己截断）。
 */

const BATCH_SIZE = 16;
const REQUEST_TIMEOUT_MS = 120_000;

/** 默认配置：本机 ollama + 已下载的 qwen3-embedding:0.6b（1024 维，中英都行） */
export const DEFAULT_EMBED_CONFIG = {
	format: 'ollama',
	baseUrl: 'http://127.0.0.1:11434',
	model: 'qwen3-embedding:0.6b',
	apiKey: '',
};

/**
 * 把配置里的 baseUrl 解析成真正的请求地址。
 * 用户可能填 `http://x:11434`、`http://x:11434/`、`https://api.x.com/v1`
 * 甚至完整端点，这里都收敛成可用的一个 URL。
 */
export function resolveEndpoint(config) {
	const base = String(config.baseUrl ?? '').trim().replace(/\/+$/, '');
	if (!base) throw new Error('没有填写模型 API 地址');

	if (config.format === 'openai') {
		if (base.endsWith('/embeddings')) return base;
		if (/\/v\d+$/.test(base)) return `${base}/embeddings`;
		return `${base}/v1/embeddings`;
	}

	// ollama：允许用户直接填 /api/embed
	if (base.endsWith('/api/embed')) return base;
	return `${base}/api/embed`;
}

/**
 * 请求一次 embedding 接口，返回 number[][]（未归一化）。
 * @param {object} config
 * @param {string[]} texts
 */
async function requestOnce(config, texts) {
	const url = resolveEndpoint(config);
	const headers = { 'Content-Type': 'application/json' };
	if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

	const body =
		config.format === 'openai'
			? { model: config.model, input: texts }
			: { model: config.model, input: texts, truncate: true };

	let response;
	try {
		response = await fetch(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (err) {
		// 最典型的失败是 ollama 没启动 / 端口填错，把地址带上便于用户自己核对
		throw new Error(`连不上 embedding 接口 ${url}：${err.message}`);
	}

	const raw = await response.text();
	if (!response.ok) {
		throw new Error(`embedding 接口返回 HTTP ${response.status}：${raw.slice(0, 400)}`);
	}

	let json;
	try {
		json = JSON.parse(raw);
	} catch {
		throw new Error(`embedding 接口返回的不是 JSON：${raw.slice(0, 200)}`);
	}

	if (config.format === 'openai') {
		const list = json?.data;
		if (!Array.isArray(list)) throw new Error(`响应里没有 data 数组：${raw.slice(0, 200)}`);
		// 部分服务会乱序返回，按 index 排好；没有 index 就按原顺序
		const ordered = list.every((item) => typeof item?.index === 'number')
			? [...list].sort((a, b) => a.index - b.index)
			: list;
		return ordered.map((item) => item.embedding);
	}

	const list = json?.embeddings;
	if (!Array.isArray(list)) throw new Error(`响应里没有 embeddings 数组：${raw.slice(0, 200)}`);
	return list;
}

/** L2 归一化；零向量原样返回（后续相似度会是 0，不会 NaN） */
function normalize(vector) {
	let sum = 0;
	for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
	if (sum === 0) return new Float32Array(vector);
	const inv = 1 / Math.sqrt(sum);
	const out = new Float32Array(vector.length);
	for (let i = 0; i < vector.length; i++) out[i] = vector[i] * inv;
	return out;
}

/**
 * 批量把文本编码成归一化向量。
 * @param {object} config
 * @param {string[]} texts
 * @param {(done: number, total: number) => void} [onProgress]
 * @returns {Promise<{ vectors: Float32Array[], dim: number }>}
 */
export async function embedTexts(config, texts, onProgress) {
	if (!config?.model) throw new Error('没有填写模型名');
	if (texts.length === 0) return { vectors: [], dim: 0 };

	const vectors = [];
	let dim = 0;

	for (let i = 0; i < texts.length; i += BATCH_SIZE) {
		const batch = texts.slice(i, i + BATCH_SIZE);
		const raw = await requestOnce(config, batch);

		if (raw.length !== batch.length) {
			throw new Error(`返回条数不对：发了 ${batch.length} 条，回了 ${raw.length} 条`);
		}

		for (const item of raw) {
			if (!Array.isArray(item) || item.length === 0) throw new Error('返回了空向量');
			// 同一批内维度必须一致，否则检索时点积会静默错位
			if (dim && item.length !== dim) {
				throw new Error(`维度不一致：前面是 ${dim}，这次是 ${item.length}（是不是换了模型？）`);
			}
			dim = item.length;
			vectors.push(normalize(item));
		}

		onProgress?.(Math.min(i + BATCH_SIZE, texts.length), texts.length);
	}

	return { vectors, dim };
}

/**
 * 界面上的「测试连接」：编码一句话，回报维度与实际耗时。
 * 顺便把模型是否真的在跑验证掉 —— 用户填错模型名时 ollama 会返回 404 而不是空向量。
 */
export async function probeEmbedding(config) {
	const started = Date.now();
	const { vectors, dim } = await embedTexts(config, ['连接测试 connection test']);
	return { dim, elapsedMs: Date.now() - started, sample: Array.from(vectors[0].slice(0, 4)) };
}
