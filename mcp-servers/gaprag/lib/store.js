/**
 * 磁盘存储层：一份配置 + 若干「知识集」(collection)。
 *
 * 背景：这是一个可以随时被托管进程拉起的服务，进程随时可能重启，
 * 所以所有状态必须落盘，内存里不留唯一副本。用户导入一个文件 = 建一个知识集。
 *
 * 目录结构（默认 ~/.mindthegap-harness/rag，可用 GAPRAG_DATA 改）：
 *   config.json                     embedding 接口配置
 *   collections/<id>/meta.json      名字、来源文件名、切分策略、条数、维度、模型
 *   collections/<id>/chunks.json    切片正文与标题（人可读，可单独打开看）
 *   collections/<id>/vectors.bin    Float32 连续存放，第 i 条占 [i*dim, (i+1)*dim)
 *
 * 做法：向量单独存二进制 —— 几百条 × 1024 维写成 JSON 会膨胀十几倍，
 * 而且每次检索都要全量 JSON.parse 一遍。二进制 + 一次 readFile 即可。
 *
 * 边界：不做相似度计算（search.js），不切分文本（chunk.js），不调模型（embed.js）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_EMBED_CONFIG } from './embed.js';

export const DATA_DIR = process.env.GAPRAG_DATA
	? path.resolve(process.env.GAPRAG_DATA)
	: path.join(os.homedir(), '.mindthegap-harness', 'rag');

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const COLLECTIONS_DIR = path.join(DATA_DIR, 'collections');

const ensureDirs = () => {
	fs.mkdirSync(COLLECTIONS_DIR, { recursive: true });
};

/* ---------- 配置 ---------- */

export function loadConfig() {
	try {
		const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
		// 老配置缺字段时用默认值补齐，避免界面上出现空输入框
		return { ...DEFAULT_EMBED_CONFIG, ...raw };
	} catch {
		return { ...DEFAULT_EMBED_CONFIG };
	}
}

export function saveConfig(patch) {
	const next = { ...loadConfig(), ...patch };
	ensureDirs();
	fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, '\t'), 'utf8');
	return next;
}

/* ---------- 知识集 ---------- */

const collectionDir = (id) => path.join(COLLECTIONS_DIR, id);

/** id 只允许字母数字下划线连字符，避免路径穿越（id 会参与拼路径） */
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export function isValidCollectionId(id) {
	return typeof id === 'string' && SAFE_ID.test(id);
}

function newId() {
	return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 列全部知识集（不含向量，供界面与 MCP 列表用） */
export function listCollections() {
	ensureDirs();
	const out = [];
	for (const entry of fs.readdirSync(COLLECTIONS_DIR, { withFileTypes: true })) {
		if (!entry.isDirectory() || !isValidCollectionId(entry.name)) continue;
		const meta = readMeta(entry.name);
		if (meta) out.push(meta);
	}
	// 新建的排在前面：用户刚导入的通常就是他马上要测的那个
	return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

export function readMeta(id) {
	if (!isValidCollectionId(id)) return null;
	try {
		return JSON.parse(fs.readFileSync(path.join(collectionDir(id), 'meta.json'), 'utf8'));
	} catch {
		return null;
	}
}

/**
 * 写入一个知识集。整目录重写，保证 meta / chunks / vectors 三者一致。
 * @param {{ name: string, sourceName: string, strategy: string, options: object, chunks: object[], vectors: Float32Array[], dim: number, model: string, format: string }} payload
 */
export function writeCollection(payload) {
	ensureDirs();
	const id = newId();
	const dir = collectionDir(id);
	fs.mkdirSync(dir, { recursive: true });

	const { chunks, vectors, dim } = payload;
	if (vectors.length !== chunks.length) throw new Error('切片数量与向量数量不一致');

	// 拼一个连续的 Float32 大缓冲：一次写盘，读取时一次读出、按 stride 切片
	const flat = new Float32Array(chunks.length * dim);
	vectors.forEach((vector, i) => flat.set(vector, i * dim));
	fs.writeFileSync(path.join(dir, 'vectors.bin'), Buffer.from(flat.buffer));

	fs.writeFileSync(path.join(dir, 'chunks.json'), JSON.stringify(chunks, null, '\t'), 'utf8');

	const meta = {
		id,
		name: payload.name,
		sourceName: payload.sourceName,
		strategy: payload.strategy,
		options: payload.options,
		chunkCount: chunks.length,
		chars: chunks.reduce((sum, chunk) => sum + chunk.text.length, 0),
		dim,
		model: payload.model,
		format: payload.format,
		createdAt: Date.now(),
	};
	fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, '\t'), 'utf8');
	return meta;
}

export function deleteCollection(id) {
	if (!isValidCollectionId(id)) return false;
	const dir = collectionDir(id);
	if (!fs.existsSync(dir)) return false;
	fs.rmSync(dir, { recursive: true, force: true });
	return true;
}

/**
 * 读一个知识集的切片与向量，供检索使用。
 * @returns {{ meta: object, chunks: object[], vectors: Float32Array, dim: number } | null}
 */
export function readCollection(id) {
	if (!isValidCollectionId(id)) return null;
	const meta = readMeta(id);
	if (!meta) return null;

	const dir = collectionDir(id);
	let chunks;
	try {
		chunks = JSON.parse(fs.readFileSync(path.join(dir, 'chunks.json'), 'utf8'));
	} catch {
		return null;
	}

	const buffer = fs.readFileSync(path.join(dir, 'vectors.bin'));
	// ⚠️ Buffer 的内存偏移不保证 4 字节对齐，直接 new Float32Array(buffer.buffer) 会抛
	// "start offset of Float32Array should be a multiple of 4"，所以必须复制一份
	const vectors = new Float32Array(buffer.byteLength / 4);
	new Uint8Array(vectors.buffer).set(buffer);

	return { meta, chunks, vectors, dim: meta.dim };
}
