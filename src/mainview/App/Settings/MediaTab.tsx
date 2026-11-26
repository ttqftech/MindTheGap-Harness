/* ==========================================================================
   媒体 Tab — 服务端组。
   默认值真相在后端 settings.media；改动走 store 的防抖写盘（和 providers 同一条通道）。
   三档规格说明收进 ⓘ tooltip，唯一常驻的小字是当前档位的预估 token。
   ========================================================================== */

import { state, actions } from '@mainview/stores';
import { IMAGE_QUALITY_OPTIONS, VIDEO_QUALITY_OPTIONS } from '@shared/agent';
import type { ImageQuality, VideoQuality } from '@shared/agent';
import { PageHeader, Section, Row, RadioSwitch } from './SettingsCommon';
import common from './SettingsCommon.module.css';

const specTip = (options: { label: string; desc: string }[]) => options.map((o) => `${o.label} · ${o.desc}`).join('\n');

export function MediaTab() {
	const imageHint = () => {
		const option = IMAGE_QUALITY_OPTIONS.find((o) => o.value === state.media.imageQuality);
		return option?.desc ?? '';
	};
	const videoHint = () => {
		const option = VIDEO_QUALITY_OPTIONS.find((o) => o.value === state.media.videoQuality);
		return option?.desc ?? '';
	};

	return (
		<div class={common.page}>
			{/* 这里的档位只决定新放进输入框的图片 / 视频；每张图都能点缩略图在弹窗里单独改，视频是否允许输入与编码在「模型」页按模型设置。 */}
			<PageHeader title="媒体压缩" note="媒体压缩用于节省您的 token，压缩操作将在会话框上传时由 Agent 服务进行" />

			<Section
				title="图片"
				tip={`图片将按原格式进行压缩。\n${specTip(IMAGE_QUALITY_OPTIONS)}`}
			>
				<Row label="默认清晰度" hint={imageHint()}>
					<RadioSwitch
						options={IMAGE_QUALITY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
						value={state.media.imageQuality}
						onChange={(value) => actions.setMediaImageQuality(value as ImageQuality)}
					/>
				</Row>
			</Section>

			<Section
				title="视频"
				tip={`视频将被压缩成 1 fps 重编码的 mp4 格式。\n${specTip(VIDEO_QUALITY_OPTIONS)}`}
			>
				<Row label="默认清晰度" hint={videoHint()}>
					<RadioSwitch
						options={VIDEO_QUALITY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
						value={state.media.videoQuality}
						onChange={(value) => actions.setMediaVideoQuality(value as VideoQuality)}
					/>
				</Row>
			</Section>

			<Section
				title="音频"
				tip="音频将原样上传。"
			>
				<Row label="音频不需要压缩" hint="实测了数家厂商的 API，无论调整声道数量、码率、采样率，都不影响 token 消耗。它只跟时长有关。" />
			</Section>
		</div>
	);
}
