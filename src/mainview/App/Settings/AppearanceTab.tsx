/* ==========================================================================
   外观 Tab — 本机组。每一项都只写 localStorage（themeMode / ui.*），
   不惊动 Agent Service，换一台设备或连到别的服务都不会带过去。
   ⚠️ 聊天用的模式 / 模型 / 强度 / 安全性是会话级数据，默认模板在「服务」Tab。
   ========================================================================== */

import { state, actions } from '@mainview/stores';
import { setAppTheme } from '@mainview/logic/appCommands';
import { EXIT_THEME_OPTIONS, previewExitTheme, themeById } from '@mainview/App/ExitOverlay';
import { PageHeader, Section, Row, RadioSwitch } from './SettingsCommon';
import common from './SettingsCommon.module.css';

const THEME_OPTIONS = [
	{ value: 'dark', label: '深色' },
	{ value: 'light', label: '浅色' },
	{ value: 'system', label: '跟随系统' },
] as const;

export function AppearanceTab() {
	return (
		<div class={common.page}>
			{/* 主题、退场动画与界面语言都只写当前设备的 localStorage，不会同步到 Agent Service */}
			<PageHeader title="外观" note="此页设置将保存在 localStorage" />
			{/* 外观设置改动即生效，不需要保存；主题跟随系统时会随 Windows 的深浅色切换。 */}
			<Section title="显示">
				{/* 深色 / 浅色 / 跟随系统，选择本身存在 localStorage.colorTheme。 */}
				<Row label="主题">
					<RadioSwitch
						options={THEME_OPTIONS}
						value={state.themeMode}
						onChange={(mode) => setAppTheme(mode)}
					/>
				</Row>
				<Row label="语言" value="简体中文" />
			</Section>

			<Section title="退场动画" tip={`关闭窗口时播放的一段动画。当前主题：${themeById(state.ui.exitTheme).desc}`}>
				<Row label="退出主题">
					<RadioSwitch
						options={EXIT_THEME_OPTIONS}
						value={state.ui.exitTheme}
						onChange={(value) => actions.setExitTheme(value)}
					/>
				</Row>
				<Row label="预览退场效果">
					<ffbox-button size="small" onclick={() => previewExitTheme(state.ui.exitTheme)}>
						播放预览
					</ffbox-button>
				</Row>
			</Section>
		</div>
	);
}
