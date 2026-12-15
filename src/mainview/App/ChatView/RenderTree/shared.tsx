import { createSignal } from 'solid-js';
import type { ModelConfig } from '@shared/agent';

// #region 图标

/** 上下文标记（运行文件夹）用的小目录图标 */
export function FolderChipIcon() {
	return (
		<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
			<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
		</svg>
	);
}

/** 反思卡片的图标：一个带靶心的圆 */
export function ReflectionIcon() {
	return (
		<svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" stroke-width="1.2">
			<circle cx="6.5" cy="6.5" r="5.1" />
			<circle cx="6.5" cy="6.5" r="1.5" fill="currentColor" stroke="none" />
		</svg>
	);
}

/** MCP 服务图标：两层「服务器」+ 中间一根连线 */
export function McpIcon() {
	return (
		<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.1">
			<rect x="1.6" y="1.8" width="8.8" height="3.2" rx="1" />
			<rect x="1.6" y="7" width="8.8" height="3.2" rx="1" />
			<line x1="3.8" y1="3.4" x2="3.8" y2="8.6" />
		</svg>
	);
}

/** 图片附件按钮：相框 + 山 + 太阳 */
export function ImageChipIcon() {
	return (
		<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
			<rect x="3" y="3" width="18" height="18" rx="2" />
			<circle cx="8.5" cy="8.5" r="1.5" />
			<path d="M21 15l-5-5L5 21" />
		</svg>
	);
}

export function SendIcon() {
	return (
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
			<line x1="22" y1="2" x2="11" y2="13"/>
			<polygon points="22 2 15 22 11 13 2 9 22 2"/>
		</svg>
	);
}

export function StopIcon() {
	return (
		<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
			<rect x="6" y="6" width="12" height="12" rx="2"/>
		</svg>
	);
}

// #endregion

// #region 常量

/* 工具入参 / 输出的展示上限：「透明」不等于「无上限」：一条 web_search 的结果动辄几万字符，
   全量渲染会把界面卡死。截断是**渲染层**的事——投影本身给全文，完整内容始终在 ctx 里。 */
export const TOOL_ARGS_LIMIT = 1500;
export const TOOL_OUTPUT_LIMIT = 8000;

/** LLM 用途 → 中文标签。账本里的 purpose 是内部枚举，直接显示用户看不懂 */
export const PURPOSE_LABEL: Record<string, string> = {
	agent_loop: '主循环',
	reflection: '反思',
	context_compress: '上下文压缩',
	ask_child: '询问子 Agent',
	web_rank: '搜索结果打分',
	safety_review: '工具安全审查',
	other: '其他',
};

/** 谁触发了这次上下文压缩（压缩块头部的小标记） */
export const COMPRESS_TRIGGER_LABEL: Record<string, string> = {
	tool: 'LLM 调用',
	force: '强制压缩',
	manual: '用户主动',
};

/** 触发标记的悬浮说明：短标签说不清「谁下的令」，这里补一句 */
export const COMPRESS_TRIGGER_HINT: Record<string, string> = {
	tool: '模型在系统提示允许时自主调用了 compress_context 工具',
	force: '上下文用量越过 agent.json 的 forceCompressContextAtRemaining，由 agentLoop 强制触发',
	manual: '用户在输入框工具栏点了「压缩上下文」按钮',
};

/** 实例状态 → 中文标签 */
export const STATUS_LABEL: Record<string, string> = {
	running: '进行中',
	pending: '等待中',
	succeeded: '已完成',
	failed: '失败',
	interrupted: '已中断',
};

/**
 * mock 开着时允许没有配置 provider：这份占位配置只是让请求能发出去，
 * 后端会把 baseUrl / apiFormat 覆盖成内置 mock 的（见 `bun/llm/model.ts` 的 mockResolver）。
 */
export const MOCK_PLACEHOLDER_MODEL: ModelConfig = {
	providerId: 'mock',
	modelId: 'mock',
	apiFormat: 'openai-chat',
	baseUrl: '',
	apiKey: 'mock',
	customParams: {},
};

// #endregion

// #region 工具函数

/** 截断到 limit（用于显示） */
export function truncateWithNote(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const head = text.slice(0, Math.floor(limit * 0.8));
	const tail = text.slice(-Math.floor(limit * 0.2));
	return `${head}\n\n…（已省略 ${text.length - head.length - tail.length} 字符）\n\n${tail}`;
}

/** 1234 → "1.2k"：账本里数字位数差别很大，统一压成短形式才不会把一行撑爆 */
export function fmtTokens(n?: number): string {
	if (n === undefined || n === null) return '?';
	if (n < 1000) return String(n);
	if (n < 10000) return `${(n / 1000).toFixed(2)}k`;
	if (n < 100000) return `${(n / 1000).toFixed(1)}k`;
	return `${Math.round(n / 1000)}k`;
}

/** 账本三个数字的符号：⟳ 命中缓存 · ↑ 新增输入 · ↓ 输出（改这里就够，别在各处散写） */
export const USAGE_GLYPH = { cached: '⟳', input: '↑', output: '↓' };

/**
 * 一次调用（或一轮合计）的 token 三数：`⟳命中 ↑新增 ↓输出`。
 *
 * ⚠️ **别退回 `↑总量 ↓输出 · 缓存 X`**：缓存命中是输入的**子集**，两个 ↑ 并排看不出从属关系，
 * 而中文标签夹在数字串里又会打断横向扫读。所以缓存位给一个循环箭头（⟳ = 复用），
 * ↑ 从此只表示「这次真按原价计费的新增输入」，三个数字加起来才是总输入。
 *
 * cached 为 0 / 缺省时整段省略 —— 不支持缓存的模型不该多一个 `⟳0` 占位。
 */
export function fmtUsageTriple(input?: number, cached?: number, output?: number): string {
	const hit = cached ?? 0;
	const fresh = input === undefined ? undefined : Math.max(0, input - hit);
	const parts = hit > 0 ? [`${USAGE_GLYPH.cached}${fmtTokens(hit)}`] : [];
	parts.push(`${USAGE_GLYPH.input}${fmtTokens(fresh)}`);
	parts.push(`${USAGE_GLYPH.output}${fmtTokens(output)}`);
	return parts.join(' ');
}

export function fmtDuration(ms?: number): string {
	if (!ms && ms !== 0) return '';
	return ms < 100 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 秒级心跳：整个 ChatView 共用一份，给「阻塞计时」这类需要自行往前走的显示用 */
export const [clockNow, setClockNow] = createSignal(Date.now());
setInterval(() => setClockNow(Date.now()), 1000);

/** 两位补零 */
export const pad2 = (n: number) => String(n).padStart(2, '0');

/** 时间戳 → HH:MM:SS（每一块都显示它自己的更新时间） */
export function fmtClock(ts: number | undefined): string {
	if (!ts) return '';
	const d = new Date(ts);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 毫秒 → mm:ss（提问卡的阻塞时长） */
export function fmtElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

/** 字节数 → "1.2 KB" / "820 B"（MCP 卡的响应行要显示体量） */
export function fmtSize(bytes: number): string {
	if (bytes < 1000) return `${bytes} B`;
	return `${(bytes / 1000).toFixed(1)} KB`;
}

/**
 * MCP 工具的命名是 `mcp__<server>__<tool>`（见 `tools.ts` 的注册约定）。
 * 拆开是为了让 MCP 调用按设计稿渲染成「服务名 + 方法」两段。
 */
export function parseMcpName(name: string): { server: string; method: string } | null {
	if (!name.startsWith('mcp__')) return null;
	const rest = name.slice(5);
	const sep = rest.indexOf('__');
	if (sep <= 0) return null;
	return { server: rest.slice(0, sep), method: rest.slice(sep + 2) };
}

// #endregion
