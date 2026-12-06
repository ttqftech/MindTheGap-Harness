/*
 * 输入框里点媒体 chip → 弹出的预览 / 清晰度 Msgbox
 *
 * ⚠️ 预览的是**后端真实产物**，不是前端用 canvas 模拟的：
 * 切档时先 prepare 判重，缺原始字节才上传；后端已有 raw 时它自己重编码，
 * 前端连字节都不用再发一次。所以「看到的 = 模型会收到的」。
 * 音频没有档位，Msgbox 只负责播放原样字节并说明 token 估算。
 *
 * ⭐ 进度与输入框 chip **同源**：两者共享同一个 `MediaTask`（见 logic/mediaTask.ts），
 *    上传中点开预览不会重传一份，这里显示的就是 chip 上那段流程的实时阶段。
 *
 * 内容用 lit-html 写在 `content: () => TemplateResult` 里（msgbox 每次重渲染都会
 * 重新调用这个函数），状态变更后调 `box.requestUpdate()` 刷新。
 */

import { html, type TemplateResult } from 'ffbox-ui';
import { getAttachmentUrl } from '@mainview/bridges/agentBridge';
import { showMsgbox } from '@mainview/bridges/ffboxBridge';
import type { MediaTask, MediaStageState } from '@mainview/logic/mediaTask';
import { IMAGE_QUALITY_OPTIONS, VIDEO_CODEC_OPTIONS, VIDEO_QUALITY_OPTIONS, type ImageQuality, type LlmAttachmentRef, type VideoQuality } from '@shared/agent';

export interface MediaPreviewOptions {
	conversationId: string;	// 真会话 id；空白会话传 DRAFT_MEDIA_CONVERSATION_ID（产物落在全局媒体缓存里）
	task: MediaTask;		// 与输入框 chip 共享的同一个 handle（指纹 / 上传 / 转码都在它身上，进度同源）
	locked?: boolean;		// 只读：发送中这批媒体已定稿，藏起档位选择、只留「关闭」（仍可看转码产物与进度）
	onApply: (quality: ImageQuality | VideoQuality) => void;
}

interface PreviewState {
	phase: 'loading' | 'ready' | 'error';
	quality: ImageQuality | VideoQuality;
	url: string;
	info: string;
	message: string;
}

function fmtSize(bytes?: number): string {
	if (!bytes) return '';
	return bytes >= 1000 * 1000 ? `${(bytes / 1000 / 1000).toFixed(1)} MB` : `${Math.round(bytes / 1000)} KB`;
}

/** 压缩效果说明：尺寸 / 体积 / 时长 / 编码 / 预估 token / 是否命中缓存 */
function describeResult(attachment: LlmAttachmentRef | undefined, cached: boolean | undefined): string {
	if (!attachment) return '';
	const parts: string[] = [];
	if (attachment.kind !== 'audio' && attachment.width && attachment.height) parts.push(`${attachment.width} × ${attachment.height}`);
	const size = fmtSize(attachment.size);
	if (size) parts.push(size);
	if (attachment.kind === 'image') {
		const option = IMAGE_QUALITY_OPTIONS.find((o) => o.value === attachment.quality);
		if (option && attachment.quality !== 'original') parts.push(`预估 ${attachment.quality === 'low' ? 300 : 2000} token`);
	} else if (attachment.kind === 'video') {
		parts.push('1fps');
		if (attachment.duration) parts.push(`${attachment.duration.toFixed(1)} 秒`);
		parts.push(VIDEO_CODEC_OPTIONS.find((o) => o.value === attachment.codec)?.label ?? attachment.codec);
	} else {
		parts.push(`${attachment.format.toUpperCase()} · 原样传输`);
		if (attachment.duration) parts.push(`${attachment.duration.toFixed(1)} 秒 · 约 ${Math.round(attachment.duration * 10)} token`);
	}
	parts.push(cached ? '已命中缓存（未重新传输）' : attachment.kind === 'audio' ? '本次已完成接收' : '本次已完成转码');
	return parts.join(' · ');
}

export function showMediaPreviewMsgbox(options: MediaPreviewOptions): void {
	const isAudio = options.task.kind === 'audio';
	const state: PreviewState = {
		phase: 'loading',
		quality: options.task.quality,
		url: '',
		info: '',
		message: '正在准备预览…',
	};
	let box: ReturnType<typeof showMsgbox> | undefined;
	const refresh = () => box?.requestUpdate();

	const qualityOptions = isAudio ? [] : options.task.kind === 'image' ? IMAGE_QUALITY_OPTIONS : VIDEO_QUALITY_OPTIONS;
	const radioItems = qualityOptions.map((option) => ({ value: option.value, caption: option.label }));

	const withCacheBuster = (url: string) => `${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}`;

	/** 阶段 → 文案（与 chip 的标签同一个来源，只是这里给足空间说完整话） */
	const stageText = (stage: MediaStageState): string => {
		if (stage.stage === 'hash') return `正在计算文件指纹… ${stage.percent ?? 0}%`;
		if (stage.stage === 'upload') return `正在上传原始文件… ${stage.percent ?? 0}%`;
		if (stage.stage === 'encode') return isAudio ? '已收到，正在读取音频信息…' : '已收到，正在转码…';
		if (stage.stage === 'waiting') return '这份媒体正在别处上传，等待它完成…';
		return stage.error ?? '正在准备预览…';
	};

	/** 向后端要当前档位的真实产物：prepare 判重 → 需要才上传 → 转码完成才拿到 URL */
	let loadGeneration = 0;
	const load = async (quality: ImageQuality | VideoQuality) => {
		const generation = ++loadGeneration;	// 快速切档时，过气的 load 不许覆盖新档位的状态
		state.quality = quality;
		state.phase = 'loading';
		state.url = '';
		state.info = '';
		const label = qualityOptions.find((option) => option.value === quality)?.label ?? String(quality);
		state.message = isAudio ? '正在接收音频…' : `正在按「${label}」接收并转码…`;
		refresh();

		const result = await options.task.ensure(options.conversationId, quality, (stage) => {
			if (generation !== loadGeneration) return;
			if (stage.stage === 'idle') return;	// 收尾事件马上会被 result 处理，别闪一句「正在准备预览…」
			state.message = stageText(stage);
			refresh();
		});
		if (generation !== loadGeneration) return;
		if (!result.ok) {
			state.phase = 'error';
			state.message = result.error ?? '后端没有返回预览产物';
			refresh();
			return;
		}
		const target = result.attachment;
		if (!target) {
			state.phase = 'error';
			state.message = '后端没有返回预览产物';
			refresh();
			return;
		}
		state.phase = 'ready';
		state.url = withCacheBuster(getAttachmentUrl(options.conversationId, target.file));
		state.info = describeResult(target, result.cached);
		refresh();
	};

	const onQualityChange = (e: CustomEvent<unknown>) => {
		const detail = e.detail as { value?: string } | string | undefined;
		const value = (typeof detail === 'string' ? detail : detail?.value) as ImageQuality | VideoQuality | undefined;
		if (!value || value === state.quality) return;
		void load(value);
	};

	const previewArea = (): TemplateResult => {
		if (state.phase === 'loading') {
			return html`<div style="width: 67vw; height: calc(60vh - 80px); display: flex; align-items: center; justify-content: center; border-radius: 6px; background: rgba(127,127,127,0.12); font-size: 13px;">${state.message}</div>`;
		}
		if (state.phase === 'error') {
			return html`<div style="width: 460px; min-height: 120px; padding: 16px; box-sizing: border-box; border-radius: 6px; background: rgba(127,127,127,0.12); color: #d9534f; font-size: 13px; line-height: 1.6;">${state.message}</div>`;
		}
		if (options.task.kind === 'image') {
			return html`<img src=${state.url} alt=${options.task.name} style="display:block; width: 67vw; height: calc(60vh - 80px); object-fit: contain; border-radius: 6px; background: rgba(127,127,127,0.12);" />`;
		}
		if (isAudio) {
			return html`<div style="width: 67vw; height: 66px; display: flex; align-items: center; justify-content: center; border-radius: 6px; background: rgba(127,127,127,0.12);"><audio src=${state.url} controls style="width: 100%;"></audio></div>`;
		}
		// H.265 / AV1 浏览器未必能解码（不是本功能的重点），这里直接播放转码产物本体
		return html`<video src=${state.url} controls style="display:block; width: 67vw; height: calc(60vh - 80px); object-fit: contain; border-radius: 6px; background: #000;"></video>`;
	};

	const view = () => html`
		<div>
			<div>${previewArea()}</div>
			<div style="width: 100%; display: flex; justify-content: center; margin-top: 12px;">
				${isAudio
					? html`<div style="padding: 12px; font-size: 12px; line-height: 1.8; text-align: left; opacity: 0.8;">对于大多数厂商，音频不区分质量档位，token 消耗只与时长相关（≈10 token/s）</div>`
					: options.locked
						? html`<div style="padding: 12px; font-size: 12px; line-height: 1.8; text-align: left; opacity: 0.8;">正在发送，档位已定稿；等这一轮发完再回来改</div>`
						: html`<ffbox-radio-list data-direction="row" .list=${radioItems} .value=${state.quality} @change=${onQualityChange}></ffbox-radio-list>`}
			</div>
			<div style="margin-top: 10px; font-size: 12px; line-height: 1.6; opacity: 0.85;">
				${state.info || state.message}
			</div>
			<div style="margin-top: 4px; font-size: 12px; line-height: 1.6; opacity: 0.6;">
				${isAudio ? '不做压缩 / 重编码，预览的就是发给模型的字节' : (qualityOptions.find((option) => option.value === state.quality)?.desc ?? '')}
			</div>
		</div>
	`;

	const buttons = isAudio || options.locked
		? [{ text: '关闭', role: 'cancel' as const }]
		: [
			{
				text: '使用此清晰度',
				type: 'primary' as const,
				role: 'confirm' as const,
				callback: () => { options.onApply(state.quality); },
			},
			{ text: '取消', role: 'cancel' as const },
		];

	box = showMsgbox({
		title: `${options.task.kind === 'image' ? '图片' : options.task.kind === 'video' ? '视频' : '音频'}预览 · ${options.task.name}`,
		content: view,
		buttons,
	});

	void load(options.task.quality);
}
