/* ==========================================================================
   运行参数 Tab — 服务组。编辑 settings.runtimeParams（原散落在各模块的硬编码常量）。
   真相在后端 settings.runtimeParams；改动走 store 的 setRuntimeParams → 防抖写盘 → 后端推送到各模块。
   数字用原生 number input，退避时间表用逗号分隔的文本框（没有现成数组控件，不另造轮子）。
   ========================================================================== */

import { createMemo } from 'solid-js';
import { state, actions } from '@mainview/stores';
import type { RuntimeParams, RequestLogLevel } from '@shared/agent';
import { DEFAULT_RUNTIME_PARAMS } from '@shared/agent';
import { PageHeader, Section, Row, RadioSwitch } from './SettingsCommon';
import common from './SettingsCommon.module.css';
import styles from './RuntimeParamsTab.module.css';

const REQUEST_LOG_LEVEL_OPTIONS = [
	{ value: 'default', label: '默认' },
	{ value: 'input', label: '仅输入' },
	{ value: 'full', label: '完整' },
] as const;

/** 深拷贝，避免直接改到 store 的活代理 */
function clone(src: RuntimeParams): RuntimeParams {
	return JSON.parse(JSON.stringify(src)) as RuntimeParams;
}

/** 基于当前 runtimeParams 产出一份副本、改一个叶子字段后写回 */
function patchRuntimeParams(mutate: (draft: RuntimeParams) => void): void {
	const draft = clone(state.runtimeParams);
	mutate(draft);
	actions.setRuntimeParams(draft);
}

/** 数字输入行：change 时把字符串解析成数字，非法值不写入 */
function NumberRow(props: {
	label: string;
	tip?: string;
	value: number;
	min?: number;
	max?: number;
	step?: number;
	onChange: (value: number) => void;
}) {
	return (
		<Row label={props.label} tip={props.tip}>
			<input
				class={styles.input}
				type="number"
				min={props.min ?? 1}
				max={props.max}
				step={props.step ?? 1}
				value={props.value}
				onChange={(e) => {
					const n = Number(e.currentTarget.value);
					if (Number.isFinite(n) && n > 0) props.onChange(n);
					else e.currentTarget.value = String(props.value);
				}}
			/>
		</Row>
	);
}

/** 退避时间表：逗号分隔的毫秒数，解析成非空正数数组才写入 */
function BackoffRow(props: { label: string; tip?: string; value: number[]; onChange: (value: number[]) => void }) {
	return (
		<Row label={props.label} tip={props.tip}>
			<input
				class={styles.input}
				type="text"
				value={props.value.join(', ')}
				onChange={(e) => {
					const parts = e.currentTarget.value.split(',').map((s) => Number(s.trim()));
					if (parts.length > 0 && parts.every((n) => Number.isFinite(n) && n > 0)) props.onChange(parts);
					else e.currentTarget.value = props.value.join(', ');
				}}
			/>
		</Row>
	);
}

export function RuntimeParamsTab() {
	const t = createMemo(() => state.runtimeParams);
	const reset = () => actions.setRuntimeParams(clone(DEFAULT_RUNTIME_PARAMS));

	return (
		<div class={common.page}>
			<PageHeader
				title="运行参数"
				actions={
					<ffbox-button type="danger" onclick={reset}>恢复默认</ffbox-button>
				}
			/>

			<Section title="LLM 重试与超时" tip="上游瞬时故障（超时 / 502 / 429）与空壳响应的重试预算。空壳响应没有计费，所以给它更多次数；退避按毫秒逐次取值，超出数组长度时用最后一次。">
				<NumberRow label="瞬时错误重试次数" value={t().llm.transientRetries} onChange={(v) => patchRuntimeParams((d) => { d.llm.transientRetries = v; })} />
				<BackoffRow label="瞬时错误退避表 (ms)" value={t().llm.transientBackoffMs} onChange={(v) => patchRuntimeParams((d) => { d.llm.transientBackoffMs = v; })} />
				<NumberRow label="空壳响应重试次数" value={t().llm.emptyRetries} onChange={(v) => patchRuntimeParams((d) => { d.llm.emptyRetries = v; })} />
				<BackoffRow label="空壳响应退避表 (ms)" value={t().llm.emptyBackoffMs} onChange={(v) => patchRuntimeParams((d) => { d.llm.emptyBackoffMs = v; })} />
				<NumberRow label="空闲超时 (ms)" tip="两次数据之间允许的最长静默。默认 3 分钟，留得宽是为了不误判大上下文请求。" value={t().llm.idleMs} onChange={(v) => patchRuntimeParams((d) => { d.llm.idleMs = v; })} />
				<NumberRow label="总超时 (ms)" tip="整次请求的总上限，兜底「每段都不超 idle 但总时长失控」。必须 ≥ 空闲超时。" value={t().llm.totalMs} onChange={(v) => patchRuntimeParams((d) => { d.llm.totalMs = v; })} />
			</Section>

			<Section title="文件工具" tip="file_read / file_search 的读取上限。调大可以读更长文件，但会吃掉更多 token。">
				<NumberRow label="文本单次读取字节上限" value={t().tools.file.maxFileBytes} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.maxFileBytes = v; })} />
				<NumberRow label="默认读取行数" value={t().tools.file.defaultLimit} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.defaultLimit = v; })} />
				<NumberRow label="最大读取行数" value={t().tools.file.maxLimit} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.maxLimit = v; })} />
				<NumberRow label="单行字符上限" value={t().tools.file.maxLineChars} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.maxLineChars = v; })} />
				<NumberRow label="单次返回字符上限" value={t().tools.file.maxReturnChars} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.maxReturnChars = v; })} />
				<NumberRow label="默认返回字符上限" value={t().tools.file.defaultReturnChars} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.defaultReturnChars = v; })} />
				<NumberRow label="二进制默认字节数" value={t().tools.file.binDefaultLimit} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.binDefaultLimit = v; })} />
				<NumberRow label="二进制最大字节数" value={t().tools.file.binMaxLimit} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.binMaxLimit = v; })} />
				<NumberRow label="搜索单文件字节上限" value={t().tools.file.searchMaxFileBytes} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.searchMaxFileBytes = v; })} />
				<NumberRow label="搜索最大结果数" value={t().tools.file.searchMaxResults} onChange={(v) => patchRuntimeParams((d) => { d.tools.file.searchMaxResults = v; })} />
			</Section>

			<Section title="网络工具" tip="web_fetch / web_search 的字符与超时上限。">
				<NumberRow label="抓取字符上限" value={t().tools.web.maxChars} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.maxChars = v; })} />
				<NumberRow label="搜索默认展开条数" value={t().tools.web.searchDefaultPages} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.searchDefaultPages = v; })} />
				<NumberRow label="搜索最大展开条数" value={t().tools.web.searchMaxPages} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.searchMaxPages = v; })} />
				<NumberRow label="每页字符上限" value={t().tools.web.searchPageChars} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.searchPageChars = v; })} />
				<NumberRow label="搜索总字符上限" value={t().tools.web.searchTotalChars} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.searchTotalChars = v; })} />
				<NumberRow label="HTTP 超时 (ms)" value={t().tools.web.httpTimeoutMs} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.httpTimeoutMs = v; })} />
				<NumberRow label="浏览器渲染超时 (ms)" value={t().tools.web.renderTimeoutMs} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.renderTimeoutMs = v; })} />
				<NumberRow label="搜索引擎超时 (ms)" value={t().tools.web.engineTimeoutMs} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.engineTimeoutMs = v; })} />
				<NumberRow label="摘要截断字符" value={t().tools.web.maxDescChars} onChange={(v) => patchRuntimeParams((d) => { d.tools.web.maxDescChars = v; })} />
			</Section>

			<Section title="后台任务" tip="常驻 shell 任务的输出缓冲与启动判定窗口。">
				<NumberRow label="最大输出字符" value={t().tools.background.maxOutput} onChange={(v) => patchRuntimeParams((d) => { d.tools.background.maxOutput = v; })} />
				<NumberRow label="启动宽限窗口 (ms)" value={t().tools.background.startGraceMs} onChange={(v) => patchRuntimeParams((d) => { d.tools.background.startGraceMs = v; })} />
			</Section>

			<Section title="媒体与压缩" tip="媒体单文件字节上限用于服务端收字节时的二次校验（前端有独立的抢先拦截）；压缩阈值只裁大于它的字段。">
				<NumberRow label="图片字节上限" value={t().media.maxBytes.image} onChange={(v) => patchRuntimeParams((d) => { d.media.maxBytes.image = v; })} />
				<NumberRow label="视频字节上限" value={t().media.maxBytes.video} onChange={(v) => patchRuntimeParams((d) => { d.media.maxBytes.video = v; })} />
				<NumberRow label="音频字节上限" value={t().media.maxBytes.audio} onChange={(v) => patchRuntimeParams((d) => { d.media.maxBytes.audio = v; })} />
				<NumberRow label="压缩字段字符上限" value={t().compress.maxFieldChars} onChange={(v) => patchRuntimeParams((d) => { d.compress.maxFieldChars = v; })} />
			</Section>

			<Section title="讨论组" tip="讨论组轮转的兜底圈数与硬上限。每个组自己的 maxRounds 优先；这里的兜底值只在老组没存时用。">
				<NumberRow label="默认最大圈数" value={t().group.maxRounds} onChange={(v) => patchRuntimeParams((d) => { d.group.maxRounds = v; })} />
				<NumberRow label="圈数硬上限" value={t().group.maxMaxRounds} onChange={(v) => patchRuntimeParams((d) => { d.group.maxMaxRounds = v; })} />
			</Section>

			<Section
				title="LLM 请求日志"
				tip="记录每次发往 LLM 的请求形状与用量，写到会话目录的 requestLog.jsonl。等级只影响之后的请求，已有日志不补写。"
			>
				<Row label="启用请求日志" hint="关掉后不再记录任何请求（原有日志保留）">
					<ffbox-switch
						prop:checked={t().requestLog.enabled}
						onchange={(e) => patchRuntimeParams((d) => { d.requestLog.enabled = e.detail; })}
					/>
				</Row>
				<Row label="记录等级" hint="默认只记形状；仅输入加记 messages 全文；完整再加记响应正文">
					<RadioSwitch
						options={REQUEST_LOG_LEVEL_OPTIONS}
						value={t().requestLog.level}
						onChange={(value) => patchRuntimeParams((d) => { d.requestLog.level = value as RequestLogLevel; })}
					/>
				</Row>
				<Row label="落盘完整 payload" hint="把完整请求 / 响应额外写到 workspace/tmp/llm，仅排查协议问题时开，体积大">
					<ffbox-switch
						prop:checked={t().requestLog.dumpPayload}
						onchange={(e) => patchRuntimeParams((d) => { d.requestLog.dumpPayload = e.detail; })}
					/>
				</Row>
				<NumberRow label="单文件轮转阈值 (字节)" value={t().requestLog.maxBytes} onChange={(v) => patchRuntimeParams((d) => { d.requestLog.maxBytes = v; })} />
			</Section>
		</div>
	);
}
