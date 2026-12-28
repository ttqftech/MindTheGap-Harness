/**
 * 检索：把一个问题变成命中切片列表。
 *
 * 背景：模型在 agent 里调 MCP 工具时只需要「问一句、拿到几段原文」，
 * 界面上做测试时还想知道每段出自哪个文件、哪一节。两者共用这一条路径。
 *
 * 做法：query 编码一次 → 遍历全部知识集 → 逐条点积（向量入库时已归一化，
 * 点积即余弦相似度）→ 全局排序取前 topK → 按 score 阈值过滤。
 *
 * 边界：不负责编码（交给 embed.embedTexts），不负责展示。维度不一致的知识集
 * 直接跳过并写进 warnings —— 换了模型之后旧库仍然留着，但检索不了，原因要说清。
 */

import { embedTexts } from './embed.js';
import { listCollections, readCollection } from './store.js';

const DEFAULT_TOP_K = 5;
const DEFAULT_MIN_SCORE = 0;

function clampInt(value, min, max, fallback) {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(max, Math.max(min, Math.round(num)));
}

/**
 * @param {object} config embedding 配置
 * @param {{ query: string, topK?: number, score?: number, collectionIds?: string[] }} options
 */
export async function search(config, options) {
	const query = String(options.query ?? '').trim();
	if (!query) throw new Error('query 不能为空');

	const topK = clampInt(options.topK, 1, 50, DEFAULT_TOP_K);
	const minScore = Math.min(1, Math.max(-1, Number(options.score) || DEFAULT_MIN_SCORE));

	const all = listCollections();
	const wanted =
		Array.isArray(options.collectionIds) && options.collectionIds.length > 0
			? all.filter((meta) => options.collectionIds.includes(meta.id))
			: all;

	if (wanted.length === 0) {
		return { query, topK, minScore, hits: [], searched: 0, warnings: ['还没有任何知识集，请先在界面上导入文件'] };
	}

	const { vectors: queryVectors, dim: queryDim } = await embedTexts(config, [query]);
	const queryVector = queryVectors[0];

	const hits = [];
	const warnings = [];
	let searched = 0;

	for (const meta of wanted) {
		const record = readCollection(meta.id);
		if (!record) {
			warnings.push(`知识集「${meta.name}」的数据读不出来，已跳过`);
			continue;
		}
		if (record.dim !== queryDim) {
			warnings.push(
				`知识集「${meta.name}」是用 ${record.meta.model}（${record.dim} 维）建的，` +
					`与当前模型 ${config.model}（${queryDim} 维）不一致，已跳过`,
			);
			continue;
		}

		searched++;
		for (let i = 0; i < record.chunks.length; i++) {
			const base = i * record.dim;
			let dot = 0;
			for (let d = 0; d < record.dim; d++) dot += queryVector[d] * record.vectors[base + d];
			if (dot < minScore) continue;

			const chunk = record.chunks[i];
			hits.push({
				score: Number(dot.toFixed(4)),
				collectionId: meta.id,
				collectionName: meta.name,
				sourceName: meta.sourceName,
				chunkIndex: chunk.index,
				chunkCount: meta.chunkCount,
				heading: chunk.heading ?? null,
				text: chunk.text,
			});
		}
	}

	hits.sort((a, b) => b.score - a.score);
	return {
		query,
		topK,
		minScore,
		hits: hits.slice(0, topK),
		searched,
		totalCandidates: hits.length,
		warnings,
	};
}
