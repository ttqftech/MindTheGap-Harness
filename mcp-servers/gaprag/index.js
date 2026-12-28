#!/usr/bin/env node
/**
 * gaprag —— 本地知识库 RAG 服务（内置 MCP + 独立管理界面）
 *
 * 背景：agent 需要能查「用户自己的文档」，但向量化、切片、存储这些事不该塞进
 * 主应用 —— 它是个独立进程，有自己的端口、自己的数据目录，浏览器直接打开就能用。
 * 主程序只通过 MCP 这一条协议接进来（配置见 src/service/storage.ts 的 defaultMcpServers）。
 *
 * 做法：一个 http.createServer 同时扮演三个角色
 *   - GET  /            静态管理界面（public/）：导入 → 预览切片 → 生成向量 → 测试检索
 *   - POST /mcp         MCP Streamable HTTP（JSON-RPC 一问一答）
 *   - /api/*            界面用的 REST：配置、预览、入库、列表、删除、检索
 * 向量化走外部 embedding 接口（默认本机 ollama），计算全部集中在 lib/ 下的几个模块。
 *
 * 边界：不做鉴权（默认只听 127.0.0.1）；不实现 MCP 的 resources / prompts；
 * 不支持非纯文本（图片、PDF 解析不在此处，前端只收文本文件）。
 *
 * 手动启动：node mcp-servers/gaprag/index.js   然后浏览器打开 http://127.0.0.1:3930/
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chunkText } from './lib/chunk.js';
import { probeEmbedding, embedTexts } from './lib/embed.js';
import { search } from './lib/search.js';
import { DATA_DIR, deleteCollection, isValidCollectionId, listCollections, loadConfig, readCollection, saveConfig, writeCollection } from './lib/store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');

const PORT = Number(process.env.GAPRAG_PORT ?? 3930);
/** 默认只回环：这是本机自用服务，向量库和文件内容不该暴露到局域网 */
const HOST = process.env.GAPRAG_HOST ?? '127.0.0.1';
const PROTOCOL_VERSION = '2024-11-05';
const SESSION_ID = 'gaprag-session';
/** 单次请求体上限。纯文本知识库用不到更大；超过就直接断开，避免内存被撑爆 */
const MAX_BODY = 64 * 1000 * 1000;

const SERVER_INFO = { name: 'gaprag', version: '1.0.0' };

// #region MCP 工具定义

const TOOLS = [
	{
		name: 'rag_search',
		title: '知识库检索',
		description:
			'在本地知识库中做语义检索，返回最相关的若干原文片段。' +
			'当用户问到某个具体文档、笔记、历史记录里的内容，或需要引用资料原文时使用。' +
			'返回结果包含相似度分数、来源文件名、所在章节标题和原文，可直接据此作答并注明出处。',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: '要检索的问题或关键词，用自然语言描述效果最好' },
				topK: { type: 'number', description: '返回条数，默认 5，最大 50' },
				score: {
					type: 'number',
					description: '相似度下限（0~1，余弦）。默认 0 不过滤；想只看强相关可设 0.5 左右',
				},
				collection: {
					type: 'string',
					description: '只在这些知识库里搜，填知识库名字或 id，多个用逗号分隔；不填则搜全部',
				},
			},
			required: ['query'],
			additionalProperties: false,
		},
	},
	{
		name: 'rag_list_collections',
		title: '列出知识库',
		description: '列出本地知识库里已有哪些文档集合（名字、来源文件、切片数、构建时用的模型）。检索效果不对时可先用它确认库是否存在。',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
	},
];

/** 把检索结果编排成模型好读的文本：分数 + 出处 + 正文 */
function formatHits(result) {
	if (result.hits.length === 0) {
		const reason = result.warnings.length > 0 ? `\n${result.warnings.join('\n')}` : '';
		return `没有命中任何片段（query: ${result.query}，已检索 ${result.searched} 个知识库）。${reason}`;
	}

	const lines = [`检索「${result.query}」命中 ${result.hits.length} 条（共 ${result.searched} 个知识库）：`];
	result.hits.forEach((hit, i) => {
		const where = hit.heading ? `${hit.sourceName} › ${hit.heading}` : hit.sourceName;
		lines.push('');
		lines.push(`[${i + 1}] 相似度 ${hit.score} ｜ ${where} ｜ 片段 ${hit.chunkIndex + 1}/${hit.chunkCount}`);
		lines.push(hit.text);
	});
	if (result.warnings.length > 0) {
		lines.push('');
		lines.push(`注意：${result.warnings.join('；')}`);
	}
	return lines.join('\n');
}

function callTool(params) {
	const name = params?.name;
	const args = params?.arguments ?? {};

	if (name === 'rag_search') {
		return runTool(async () => {
			const collectionIds = resolveCollectionIds(args.collection);
			const result = await search(loadConfig(), {
				query: args.query,
				topK: args.topK,
				score: args.score,
				collectionIds,
			});
			return {
				text: formatHits(result),
				structured: result,
			};
		});
	}

	if (name === 'rag_list_collections') {
		return runTool(async () => {
			const list = listCollections();
			if (list.length === 0) {
				return { text: '知识库还是空的。用户需要在管理界面（本服务的网页）导入文件并生成向量后才能检索。', structured: { collections: [] } };
			}
			const lines = [`共 ${list.length} 个知识库：`];
			list.forEach((meta) => {
				lines.push(
					`- ${meta.name}（id ${meta.id}）｜ 来源 ${meta.sourceName} ｜ ${meta.chunkCount} 个片段 ｜ ` +
						`${meta.dim} 维 ｜ 模型 ${meta.model} ｜ 切分 ${meta.strategy}`,
				);
			});
			return { text: lines.join('\n'), structured: { collections: list } };
		});
	}

	return { content: [{ type: 'text', text: `未知工具: ${name}` }], isError: true };
}

/** 工具内部统一 try/catch：异常要变成 isError 文本回给模型，而不是让 HTTP 500 */
async function runTool(fn) {
	try {
		const { text, structured } = await fn();
		return { content: [{ type: 'text', text }], structuredContent: structured, isError: false };
	} catch (err) {
		return { content: [{ type: 'text', text: `执行失败：${err.message}` }], isError: true };
	}
}

/** 工具参数里的 collection 既接受名字也接受 id，逗号分隔 */
function resolveCollectionIds(raw) {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	const tokens = raw
		.split(/[,，]/)
		.map((token) => token.trim())
		.filter(Boolean);
	if (tokens.length === 0) return null;

	const all = listCollections();
	const ids = all
		.filter((meta) => tokens.includes(meta.id) || tokens.includes(meta.name))
		.map((meta) => meta.id);
	// 一个都没匹配上时返回空数组（= 搜不到东西），而不是 null（= 搜全部），否则会给出误导性结果
	return ids;
}

// #endregion

// #region JSON-RPC 分发

async function handleRpc(msg) {
	const { id, method, params } = msg;

	switch (method) {
		case 'initialize':
			return {
				jsonrpc: '2.0',
				id,
				result: {
					// 跟着客户端要的版本回，工具能力在几个协议版本间完全兼容
					protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
					capabilities: { tools: { listChanged: false } },
					serverInfo: SERVER_INFO,
				},
			};

		case 'tools/list':
			return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

		case 'tools/call':
			// ⚠️ 必须 await：callTool 是 async（要等 embedding 接口），漏了会把 Promise
			// 直接交给 JSON.stringify —— 结果变成一个空对象 {}，客户端只看到「工具没输出」
			return { jsonrpc: '2.0', id, result: await callTool(params) };

		case 'ping':
			return { jsonrpc: '2.0', id, result: {} };

		case 'resources/list':
			return { jsonrpc: '2.0', id, result: { resources: [] } };
		case 'prompts/list':
			return { jsonrpc: '2.0', id, result: { prompts: [] } };

		default:
			// 通知没有 id，不需要回
			if (id === undefined) return null;
			return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
	}
}

// #endregion

// #region REST：界面用的接口

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.ico': 'image/x-icon',
};

const json = (res, status, payload) => {
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
	res.end(JSON.stringify(payload));
};

async function readJsonBody(req) {
	const raw = await readBody(req);
	if (!raw) return {};
	try {
		return JSON.parse(raw);
	} catch {
		throw new Error('请求体不是合法 JSON');
	}
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const parts = [];
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new Error(`请求体超过 ${Math.round(MAX_BODY / 1000 / 1000)}MB 上限`));
				req.destroy();
				return;
			}
			parts.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
		req.on('error', reject);
	});
}

/** 输入内容归一化：统一换行、去掉 BOM 与零宽字符（剪贴板里常带） */
function normalizeText(text) {
	return String(text ?? '')
		.replace(/^\uFEFF/, '')
		.replace(/\r\n?/g, '\n')
		.replace(/\u200b/g, '')
		.trim();
}

async function handleApi(req, res, url) {
	const route = url.pathname;

	// ---- 配置 ----
	if (route === '/api/config' && req.method === 'GET') {
		return json(res, 200, { config: loadConfig(), dataDir: DATA_DIR });
	}
	if (route === '/api/config' && req.method === 'POST') {
		const body = await readJsonBody(req);
		const patch = {};
		for (const key of ['format', 'baseUrl', 'model', 'apiKey']) {
			if (typeof body[key] === 'string') patch[key] = body[key].trim();
		}
		if (patch.format && patch.format !== 'ollama' && patch.format !== 'openai') {
			return json(res, 400, { error: 'format 只能是 ollama 或 openai' });
		}
		if (patch.model === '') return json(res, 400, { error: '模型名不能为空' });
		return json(res, 200, { config: saveConfig(patch) });
	}
	if (route === '/api/config/test' && req.method === 'POST') {
		const config = { ...loadConfig(), ...(await readJsonBody(req)) };
		return json(res, 200, await probeEmbedding(config));
	}

	// ---- 探测本机 ollama 已有模型，帮用户填模型名 ----
	if (route === '/api/models' && req.method === 'GET') {
		const config = loadConfig();
		const base = String(config.baseUrl ?? '').replace(/\/+$/, '');
		try {
			const response = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(4000) });
			if (!response.ok) return json(res, 200, { models: [], error: `HTTP ${response.status}` });
			const tags = await response.json();
			return json(res, 200, {
				models: (tags?.models ?? []).map((item) => ({ name: item.name, size: item.size })),
			});
		} catch (err) {
			return json(res, 200, { models: [], error: err.message });
		}
	}

	// ---- 切分预览：只切不入库，让用户先看效果 ----
	if (route === '/api/preview' && req.method === 'POST') {
		const body = await readJsonBody(req);
		const text = normalizeText(body.text);
		if (!text) return json(res, 400, { error: '没有可切分的内容' });

		const chunks = chunkText(text, body);
		const preview = chunks.slice(0, 300).map((chunk) => ({
			index: chunk.index,
			heading: chunk.heading ?? null,
			chars: chunk.text.length,
			text: chunk.text,
		}));
		const lengths = chunks.map((chunk) => chunk.text.length);
		return json(res, 200, {
			total: chunks.length,
			shown: preview.length,
			chars: text.length,
			avgChars: chunks.length ? Math.round(lengths.reduce((a, b) => a + b, 0) / chunks.length) : 0,
			minChars: lengths.length ? Math.min(...lengths) : 0,
			maxChars: lengths.length ? Math.max(...lengths) : 0,
			chunks: preview,
		});
	}

	// ---- 入库：切分 + 向量化 + 落盘 ----
	if (route === '/api/index' && req.method === 'POST') {
		const body = await readJsonBody(req);
		const text = normalizeText(body.text);
		if (!text) return json(res, 400, { error: '没有可入库的内容' });

		const config = loadConfig();
		const chunks = chunkText(text, body);
		if (chunks.length === 0) return json(res, 400, { error: '切分后没有内容' });

		const sourceName = String(body.sourceName ?? '').trim() || '（直接粘贴的文本）';

		// 同一个来源文件重复入库视为「重新生成」：先删旧的，否则调切分参数重试几次就会堆出一堆重复库
		let replaced = 0;
		for (const meta of listCollections()) {
			if (meta.sourceName === sourceName) {
				deleteCollection(meta.id);
				replaced++;
			}
		}

		const started = Date.now();
		const { vectors, dim } = await embedTexts(config, chunks.map((chunk) => chunk.text));
		const meta = writeCollection({
			name: String(body.name ?? '').trim() || sourceName || '未命名知识库',
			sourceName,
			strategy: body.strategy === 'markdown' ? 'markdown' : 'size',
			options: {
				size: body.size,
				overlap: body.overlap,
				maxLevel: body.maxLevel,
				maxSize: body.maxSize,
			},
			chunks,
			vectors,
			dim,
			model: config.model,
			format: config.format,
		});

		return json(res, 200, { meta, replaced, elapsedMs: Date.now() - started });
	}

	// ---- 知识库管理 ----
	if (route === '/api/collections' && req.method === 'GET') {
		return json(res, 200, { collections: listCollections() });
	}

	const collectionMatch = /^\/api\/collections\/([^/]+)$/.exec(route);
	if (collectionMatch) {
		const id = decodeURIComponent(collectionMatch[1]);
		if (!isValidCollectionId(id)) return json(res, 400, { error: 'id 不合法' });

		if (req.method === 'DELETE') {
			return json(res, 200, { deleted: deleteCollection(id) });
		}
		// 详情：界面点开某个库时懒加载切片全文
		if (req.method === 'GET') {
			const record = readCollection(id);
			if (!record) return json(res, 404, { error: '知识库不存在' });
			return json(res, 200, {
				meta: record.meta,
				chunks: record.chunks.slice(0, 500).map((chunk) => ({
					index: chunk.index,
					heading: chunk.heading ?? null,
					chars: chunk.text.length,
					text: chunk.text,
				})),
			});
		}
	}

	// ---- 检索测试 ----
	if (route === '/api/search' && req.method === 'POST') {
		const body = await readJsonBody(req);
		const result = await search(loadConfig(), {
			query: body.query,
			topK: body.topK,
			score: body.score,
			collectionIds: Array.isArray(body.collectionIds) ? body.collectionIds : null,
		});
		return json(res, 200, result);
	}

	return json(res, 404, { error: `没有这个接口: ${req.method} ${route}` });
}

// #endregion

// #region 静态界面

function serveStatic(req, res, url) {
	const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
	// 只允许 public 目录内的文件：拼完再校验前缀，防止 ../../
	const target = path.resolve(PUBLIC_DIR, rel);
	if (!target.startsWith(PUBLIC_DIR)) {
		res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
		res.end('forbidden\n');
		return;
	}

	fs.readFile(target, (err, data) => {
		if (err) {
			res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			res.end('not found\n');
			return;
		}
		res.writeHead(200, {
			'Content-Type': MIME[path.extname(target)] ?? 'application/octet-stream',
			// 界面会迭代，别让浏览器拿旧脚本
			'Cache-Control': 'no-cache',
		});
		res.end(data);
	});
}

// #endregion

// #region 总入口

const cors = (req) => ({
	'Access-Control-Allow-Origin': req.headers.origin ?? '*',
	'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
	'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
	'Access-Control-Max-Age': '86400',
});

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${HOST}:${PORT}`}`);

	try {
		if (req.method === 'OPTIONS') {
			res.writeHead(204, cors(req));
			res.end();
			return;
		}

		// ---- MCP 端点 ----
		if (url.pathname === '/mcp') {
			if (req.method === 'GET' || req.method === 'HEAD') {
				// 有的客户端会用 GET + Accept: text/event-stream 探活；本服务没有服务端推送，
				// 开一条只发心跳的流即可，否则会被判成「不支持流式」
				const accept = String(req.headers.accept ?? '');
				if (accept.includes('text/event-stream')) {
					res.writeHead(200, {
						...cors(req),
						'Content-Type': 'text/event-stream; charset=utf-8',
						'Cache-Control': 'no-store',
						Connection: 'keep-alive',
					});
					res.write(': gaprag connected\n\n');
					const timer = setInterval(() => res.write(': ping\n\n'), 15000);
					req.on('close', () => clearInterval(timer));
					return;
				}
				res.writeHead(405, { ...cors(req), Allow: 'POST, DELETE, OPTIONS' });
				res.end('gaprag-mcp: JSON-RPC 请用 POST\n');
				return;
			}

			if (req.method === 'DELETE') {
				res.writeHead(204, cors(req));
				res.end();
				return;
			}

			if (req.method !== 'POST') {
				res.writeHead(405, { ...cors(req), Allow: 'POST, DELETE, OPTIONS' });
				res.end();
				return;
			}

			const body = await readBody(req);
			let msg;
			try {
				msg = JSON.parse(body);
			} catch {
				res.writeHead(400, { ...cors(req), 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
				return;
			}

			const response = await handleRpc(msg);
			if (response === null) {
				res.writeHead(202, cors(req));
				res.end();
				return;
			}
			res.writeHead(200, {
				...cors(req),
				'Content-Type': 'application/json',
				'mcp-session-id': SESSION_ID,
			});
			res.end(JSON.stringify(response));
			return;
		}

		// ---- 界面接口 ----
		if (url.pathname.startsWith('/api/')) {
			await handleApi(req, res, url);
			return;
		}

		// ---- 静态界面 ----
		if (req.method === 'GET' || req.method === 'HEAD') {
			serveStatic(req, res, url);
			return;
		}

		res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
		res.end('method not allowed\n');
	} catch (err) {
		// 接口层的异常统一转成 JSON，前端才能把错误显示出来而不是白屏
		if (!res.headersSent) json(res, 500, { error: err.message });
		else res.end();
	}
});

server.on('error', (err) => {
	console.error(`[gaprag] 监听 ${HOST}:${PORT} 失败：${err.message}`);
	process.exit(1);
});

server.listen(PORT, HOST, () => {
	console.error(`[gaprag] 已启动：管理界面 http://${HOST}:${PORT}/ ｜ MCP 端点 http://${HOST}:${PORT}/mcp`);
	console.error(`[gaprag] 数据目录：${DATA_DIR}`);
	const config = loadConfig();
	console.error(`[gaprag] embedding：${config.format} ${config.baseUrl} / ${config.model}`);
});

// 被主程序托管时父进程没了收不到信号，stdin close 是唯一可靠的退出线索
process.stdin.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

// #endregion
