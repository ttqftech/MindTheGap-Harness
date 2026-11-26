/* ==========================================================================
   服务 Tab — 服务端组。默认模板与调试开关写 settings.json，
   构建信息读 Agent Service 的 /api/health；长说明一律收进 ⓘ tooltip。
   ========================================================================== */

import { createMemo, createSignal, onMount } from 'solid-js';
import { state, actions, serviceOriginLabel } from '@mainview/stores';
import { alertMsgbox } from '@mainview/bridges/ffboxBridge';
import { getRequestLogLevel, setRequestLogLevel, SAFETY_OPTIONS } from '@mainview/bridges/agentBridge';
import type { ToolSafety } from '@mainview/bridges/agentBridge';
import { flashServiceWriting, flashServiceSaved, flashServiceFailed } from '@mainview/logic/settingsSaveFeedback';
import { PageHeader, Section, Row, RadioSwitch, toMenuItems } from './SettingsCommon';
import common from './SettingsCommon.module.css';

/** ISO 8601（UTC）→ 本地时间；构建信息里的时间统一存 UTC，只在展示时转换 */
function formatTime(iso: string): string {
	if (!iso) return '—';
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

const REQUEST_LOG_LEVEL_OPTIONS = [
	{ value: 'default', label: '默认' },
	{ value: 'input', label: '仅输入' },
	{ value: 'full', label: '完整' },
] as const;

/**
 * LLM 请求日志等级。
 * - 「仅输入」= 每次调用把 messages 全文写进 requestLog.jsonl（能看模型看到了什么）
 * - 「完整」  = 再额外把响应的正文 / 思考也写进去（入参 + 输出）
 * 渲染树上右键 LLM 块（或工具卡看安全审核）「导出详细信息」看到的就是它。
 * 只影响**之后**的请求，已有的日志不会补写。
 */
function RequestLogLevelRow() {
	const [level, setLevel] = createSignal<'default' | 'input' | 'full'>(undefined as any);

	onMount(async () => {
		setLevel(await getRequestLogLevel());
	});

	const change = async (next: 'default' | 'input' | 'full') => {
		const prev = level();
		if (next === prev) return;
		setLevel(next);	// 乐观更新：失败再回滚
		flashServiceWriting();
		const ok = await setRequestLogLevel(next);
		if (ok) {
			flashServiceSaved();
			return;
		}
		setLevel(prev);
		flashServiceFailed();
		void alertMsgbox('保存失败', '请求日志等级没能写进后端设置（Service 可能不可达）。');
	};

	return (
		<Row label="LLM 请求日志等级">
			<RadioSwitch options={REQUEST_LOG_LEVEL_OPTIONS} value={level()} onChange={(value) => void change(value)} />
		</Row>
	);
}

export function ServiceTab() {
	const modeOptions = createMemo(() => state.modes.map((m) => ({ value: m.id, label: `${m.ui?.icon ?? ''} ${m.name}`.trim() })));

	const backendInfo = () => {
		const health = state.serviceHealth;
		if (!health) return '未连接（Agent Service 不可达）';
		return `${health.build.gitCommit} · ${health.build.isDev ? '开发' : '生产'} · pid ${health.pid} · 端口 ${health.port} · ${health.channel}`;
	};

	return (
		<div class={common.page}>
			<PageHeader title="服务" />

			{/* 新会话的默认聊天配置（后端 settings.chatDefaults）新建会话时以这份配置为模板；建好后每个会话在 ctx.json 里存自己的一份，改一个不会影响别的会话。模型、思考强度与安全性也可以在空白会话的输入框下方临时选一次。 */}
			<Section title="新会话默认值">
				<Row label="默认模式">
					<ffbox-dropdown-input
						class={common.ffboxDropdown}
						prop:list={toMenuItems(modeOptions())}
						prop:text={modeOptions().find((o) => o.value === state.chatDefaults.modeId)?.label ?? state.chatDefaults.modeId}
						prop:readonly={true}
						onchange={(e) => actions.updateChatDefaults({ modeId: e.detail as string })}
					/>
				</Row>
				<Row label="默认工具安全性">
					<ffbox-dropdown-input
						class={common.ffboxDropdown}
						prop:list={toMenuItems(SAFETY_OPTIONS.map((o) => ({ value: o.value, label: o.label })))}
						prop:text={SAFETY_OPTIONS.find((o) => o.value === state.chatDefaults.safety)?.label ?? state.chatDefaults.safety}
						prop:readonly={true}
						onchange={(e) => actions.updateChatDefaults({ safety: e.detail as ToolSafety })}
					/>
				</Row>
			</Section>

			{/* 调试：真相在后端 settings.debug.requestLog.level，改完立刻同步给 llm 层 */}
			<Section
				title="调试"
				tip={`「仅输入」记 messages 全文，「完整」再记响应正文（体积明显变大，仅调试用）；\n只影响之后的请求，已有日志不补写。`}
			>
				<RequestLogLevelRow />
			</Section>

			{/* 构建信息：前端是打包时注入的常量，后端是 Agent Service 自报的 */}
			<Section
				title="服务与构建信息"
				tip={`提交号带 * 表示构建时工作区有未提交改动；\n前后端提交号不一致 = 没一起重编；\npid 不变而提交号变旧 = 18999 端口上还跑着旧进程。`}
			>
				<Row label="服务地址" value={serviceOriginLabel()} />
				<Row label="登录用户" value={state.auth.username || '（管理员）'} />
				<Row label="前端" value={`${buildInfo.gitCommit} · ${buildInfo.isDev ? '开发' : '生产'} · ${formatTime(buildInfo.buildTime)}`} />
				<Row label="后端 / 通道 / 进程" value={backendInfo()} />
			</Section>
		</div>
	);
}
