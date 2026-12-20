/* ==========================================================================
   用量账本 — MindTheGap-Harness

   ~/.mindthegap-harness/usage.jsonl：append-only，每行一条 UsageRecord。
   与会话目录里的 requestLog 分开存 —— 删会话、清请求日志都不影响用量。

   三条产出路径：
   - 实时：llm/model.ts 每次请求落日志后调 appendUsage()（排除 mock）
   - 重建：rebuildUsage() 扫描各会话的 requestLog（含轮转文件），补历史
   - 查询：queryUsage() 按时间 / 模型 / 模式筛选，出明细 + 汇总 + 趋势

   ⚠️ 去重键 = `${conversationId}/${logId}`：实时写与重建共用，重建不会重复计入
      实时已经记过的请求。内存 Map 即真相，启动读盘一次，写入走串行队列。
   ========================================================================== */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LlmRequestRecord, UsageData, UsageQuery, UsageRecord, UsageSummary, UsageTimeRange, UsageTrendPoint } from '@shared/agent';
import { conversationDir, usageLogPath } from './storage';

// #region 常量 & 内存真相

const MAX_BYTES = 16 * 1000 * 1000;
const ROTATED_SUFFIX = '.1';

/** id → 记录。启动读盘一次构建；重复 id 只留先读到的那条 */
const records = new Map<string, UsageRecord>();
let loaded = false;

function logPath(): string {
	return usageLogPath();
}

function rotatedPath(): string {
	const p = logPath();
	return `${p}${ROTATED_SUFFIX}`;
}

/** 从一行 JSON 还原，坏行跳过 */
function parseLine<T>(line: string): T | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed) as T;
	} catch {
		return null;
	}
}

/** 启动加载：把账本里的行读进内存（进程内单例，HTTP 服务监听前调用） */
export function loadUsage(): void {
	if (loaded) return;
	loaded = true;
	for (const path of [rotatedPath(), logPath()]) {
		try {
			if (!existsSync(path)) continue;
			for (const line of readFileSync(path, 'utf-8').split('\n')) {
				const rec = parseLine<UsageRecord>(line);
				if (rec && rec.id) records.set(rec.id, rec);
			}
		} catch {
			// 读失败按空处理，不阻塞服务启动
		}
	}
}

// #endregion

// #region 写入（串行队列 + 去重）

const pending: string[] = [];
let flushScheduled = false;

function rotateIfNeeded(incomingBytes: number): void {
	const path = logPath();
	if (!existsSync(path)) return;
	try {
		if (statSync(path).size + incomingBytes <= MAX_BYTES) return;
		const rotated = rotatedPath();
		if (existsSync(rotated)) rmSync(rotated, { force: true });
		renameSync(path, rotated);
	} catch {
		// 轮转失败不阻塞写入
	}
}

function flushNow(): void {
	if (pending.length === 0) return;
	const lines = pending.splice(0, pending.length);
	const text = lines.join('\n') + '\n';
	try {
		const dir = dirname(logPath());
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		rotateIfNeeded(text.length);
		appendFileSync(logPath(), text, 'utf-8');
	} catch (e) {
		// 账本是旁路：写失败只 warn，绝不影响 agent 工作
		console.warn(`[usage] 写入失败（已忽略）: ${(e as Error).message}`);
	}
}

/** 追加一条用量（id 已存在则跳过），返回是否真的新增 */
export function appendUsage(rec: UsageRecord): boolean {
	loadUsage();
	if (!rec.id || records.has(rec.id)) return false;
	records.set(rec.id, rec);
	pending.push(JSON.stringify(rec));
	if (!flushScheduled) {
		flushScheduled = true;
		queueMicrotask(() => {
			flushScheduled = false;
			flushNow();
		});
	}
	return true;
}

/** 退出前把待写行落盘 */
export function flushUsage(): void {
	flushNow();
}

// #endregion

// #region 从请求日志派生

/**
 * 实时埋点：一条请求日志落盘后同步追加用量（llm/model.ts 调用）。
 * mock 请求不算真实用量，直接跳过。
 */
export function appendUsageFromRequest(rec: LlmRequestRecord): boolean {
	const usageRec = fromRequest(rec);
	return usageRec ? appendUsage(usageRec) : false;
}

/** LlmRequestRecord → UsageRecord；mock 记录返回 null（不算真实用量） */
function fromRequest(rec: LlmRequestRecord): UsageRecord | null {
	if (rec.mock) return null;
	return {
		id: `${rec.conversationId}/${rec.logId}`,
		conversationId: rec.conversationId,
		logId: rec.logId,
		seq: rec.seq,
		agentInstanceId: rec.agentInstanceId,
		agentId: rec.agentId,
		agentName: rec.agentName,
		modeId: rec.modeId,
		providerId: rec.providerId,
		model: rec.model,
		purpose: rec.purpose,
		trigger: rec.trigger,
		isUserRound: rec.trigger === 'user_message',
		startedAt: rec.startedAt,
		endedAt: rec.endedAt,
		status: rec.status,
		input: rec.usage?.input ?? 0,
		inputCached: rec.usage?.inputCached ?? 0,
		output: rec.usage?.output ?? 0,
		toolCalls: rec.producedToolCallIds?.length ?? 0,
	};
}

/** 读一个会话目录下所有请求日志文件（当前 + 轮转）的行 */
function readRequestLines(conversationId: string): string[] {
	const dir = conversationDir(conversationId);
	const out: string[] = [];
	for (const name of ['requestLog.jsonl', 'requestLog.1.jsonl']) {
		try {
			const path = `${dir}/${name}`;
			if (existsSync(path)) out.push(...readFileSync(path, 'utf-8').split('\n'));
		} catch {
			// 单个会话读失败跳过
		}
	}
	return out;
}

export interface RebuildResult {
	added: number;				// 本次新增条数
	total: number;				// 重建后全库条数
	conversations: number;		// 扫过的会话数
}

/**
 * 从各会话的请求日志补历史。
 *
 * 只 add 不覆盖：已有的 id（实时已经记过的）跳过，所以重建多少次都不会重复。
 * 会话目录 / 请求日志被删掉的记录无法重建 —— 但账本里已有的不受影响。
 */
export function rebuildUsage(conversationIds: string[]): RebuildResult {
	loadUsage();
	let added = 0;
	for (const id of conversationIds) {
		for (const line of readRequestLines(id)) {
			const raw = parseLine<LlmRequestRecord>(line);
			if (!raw || !raw.logId || !raw.conversationId) continue;
			const rec = fromRequest(raw);
			if (rec && appendUsage(rec)) added += 1;
		}
	}
	return { added, total: records.size, conversations: conversationIds.length };
}

// #endregion

// #region 查询 / 过滤 / 汇总

/** timeRange → [起点, 终点)。终点统一为现在，起点按档位算 */
function rangeBounds(range: UsageTimeRange, now: number): [number, number] {
	const d = new Date(now);
	switch (range) {
		case '4h': return [now - 4 * 3600_000, now + 1];
		case '1d': return [now - 24 * 3600_000, now + 1];
		case 'today': {
			const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
			return [start, now + 1];
		}
		case '7d': return [now - 7 * 24 * 3600_000, now + 1];
		case '30d': return [now - 30 * 24 * 3600_000, now + 1];
		case 'all': return [0, now + 1];
	}
}

/** 趋势分桶参数：档位 → 桶数 + 桶宽（毫秒） */
function bucketSpec(range: UsageTimeRange, from: number, to: number): { count: number; width: number } {
	const HOUR = 3600_000;
	const DAY = 24 * HOUR;
	switch (range) {
		case '4h': return { count: 16, width: 15 * 60_000 };
		case '1d': return { count: 24, width: HOUR };
		case 'today': return { count: 24, width: HOUR };
		case '7d': return { count: 7, width: DAY };
		case '30d': return { count: 30, width: DAY };
		case 'all': {
			const span = Math.max(to - from, DAY);
			const count = Math.min(30, Math.max(1, Math.ceil(span / DAY)));
			return { count, width: Math.ceil(span / count) };
		}
	}
}

function emptySummary(): UsageSummary {
	return { requests: 0, rounds: 0, toolCalls: 0, input: 0, inputCached: 0, output: 0 };
}

function accumulate(sum: UsageSummary, rec: UsageRecord): void {
	sum.requests += 1;
	if (rec.isUserRound) sum.rounds += 1;
	sum.toolCalls += rec.toolCalls;
	sum.input += rec.input;
	sum.inputCached += rec.inputCached;
	sum.output += rec.output;
}

/** 桶标签：细粒度用 HH:mm，天级用 MM-DD */
function bucketLabel(start: number, range: UsageTimeRange): string {
	const d = new Date(start);
	const p = (n: number) => String(n).padStart(2, '0');
	if (range === '7d' || range === '30d' || range === 'all') return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
	return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 用量查询：出明细 + 汇总 + 趋势 + 筛选项可选值 */
export function queryUsage(query: UsageQuery): UsageData {
	loadUsage();
	const all = Array.from(records.values());
	const now = Date.now();
	const [from, to] = rangeBounds(query.range, now);

	// facets 从全库提取，不随当前筛选变化（下拉框稳定）
	const providerSet = new Set<string>();
	const modelSet = new Set<string>();
	const modeSet = new Set<string>();
	const modelsByProvider: Record<string, string[]> = {};
	for (const r of all) {
		if (r.providerId) providerSet.add(r.providerId);
		if (r.model) modelSet.add(r.model);
		if (r.modeId) modeSet.add(r.modeId);
		if (r.providerId && r.model) {
			const list = (modelsByProvider[r.providerId] ??= []);
			if (!list.includes(r.model)) list.push(r.model);
		}
	}
	for (const list of Object.values(modelsByProvider)) list.sort();

	// 筛选
	const filtered = all.filter((r) => {
		if (r.startedAt < from || r.startedAt >= to) return false;
		if (query.providerId && r.providerId !== query.providerId) return false;
		if (query.model && r.model !== query.model) return false;
		if (query.modeId && r.modeId !== query.modeId) return false;
		return true;
	});
	filtered.sort((a, b) => query.order === 'asc' ? a.startedAt - b.startedAt : b.startedAt - a.startedAt);

	// 汇总
	const summary = emptySummary();
	for (const r of filtered) accumulate(summary, r);

	// 趋势分桶
	const { count, width } = bucketSpec(query.range, from, to);
	const trend: UsageTrendPoint[] = [];
	const index = new Map<number, UsageTrendPoint>();
	for (let i = 0; i < count; i++) {
		const bucket = from + i * width;
		const point: UsageTrendPoint = {
			bucket,
			label: bucketLabel(bucket, query.range),
			requests: 0, rounds: 0, toolCalls: 0, input: 0, inputCached: 0, output: 0,
		};
		trend.push(point);
		index.set(bucket, point);
	}
	// 用桶宽反算归属桶（比逐桶比较更快）；超出桶范围的记到两端
	for (const r of filtered) {
		const i = Math.floor((r.startedAt - from) / width);
		const point = trend[Math.max(0, Math.min(count - 1, i))];
		if (point) {
			point.requests += 1;
			if (r.isUserRound) point.rounds += 1;
			point.toolCalls += r.toolCalls;
			point.input += r.input;
			point.inputCached += r.inputCached;
			point.output += r.output;
		}
	}

	return {
		records: filtered,
		summary,
		trend,
		facets: {
			providers: Array.from(providerSet).sort(),
			models: Array.from(modelSet).sort(),
			modelsByProvider,
			modes: Array.from(modeSet).sort(),
		},
		totalRecords: all.length,
	};
}

// #endregion
