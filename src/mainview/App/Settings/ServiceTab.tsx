/* ==========================================================================
   服务 Tab — 服务端组。默认模板与调试开关写 settings.json，
   构建信息读 Agent Service 的 /api/health；长说明一律收进 ⓘ tooltip。
   ========================================================================== */

import { createMemo } from 'solid-js';
import { state, actions, serviceOriginLabel } from '@mainview/stores';
import { SAFETY_OPTIONS } from '@mainview/bridges/agentBridge';
import type { ToolSafety } from '@mainview/bridges/agentBridge';
import { PageHeader, Section, Row, toMenuItems } from './SettingsCommon';
import common from './SettingsCommon.module.css';

/** ISO 8601（UTC）→ 本地时间；构建信息里的时间统一存 UTC，只在展示时转换 */
function formatTime(iso: string): string {
	if (!iso) return '—';
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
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
