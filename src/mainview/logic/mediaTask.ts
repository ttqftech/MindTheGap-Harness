/*
 * MediaTask — 一份待发送媒体的全部后台动作的**唯一入口**
 *
 * 输入框 chip 与预览 Msgbox 曾经各自调一遍 ensureMedia：同一段「prepare → 上传 → 转码」
 * 会被跑两次、进度也各自一份，于是「上传中点开预览」看起来像又传了一份。
 * 现在两者共享同一个 MediaTask 实例（chip 建它、Msgbox 拿它）：
 * - 阶段状态只有一份：chip 的进度条与 Msgbox 的文案都订阅它；
 * - 同一会话 + 同一档位的整段流程在飞时，后来者等**同一个 Promise**（并立刻拿到当前阶段）；
 *   换了档位则另起一段（upload 层仍按 hash 去重，原始字节只传一遍）；
 * - ⭐ 不同会话的流程串行**排队**：空白态预览走 DRAFT、发送时才建真会话，两者同时进行会导致重复传输（见 `ensure()`）。
 */

import type { ImageQuality, MediaPrepareResult, VideoCodec, VideoQuality } from '@shared/agent';
import { ensureMedia } from '@mainview/bridges/agentBridge';
import { hashMediaFile } from './mediaHash';

export interface MediaStageState {
	stage: 'hash' | 'upload' | 'encode' | 'waiting' | 'idle' | 'error';
	percent: number | null;	// hash / upload 有真实百分比；encode 没有可靠进度 → null（不确定动画）
	error?: string;
}

export type MediaStageListener = (state: MediaStageState) => void;

/** 一段在飞的整流程（prepare → 上传 → 转码） */
interface Run {
	conversationId: string;
	promise: Promise<MediaPrepareResult>;
	listeners: Set<MediaStageListener>;
	last: MediaStageState;
}

export interface MediaTaskInit {
	file: File;
	name: string;
	kind: 'image' | 'video' | 'audio';
	quality: ImageQuality | VideoQuality;	// 音频固定 'original'（不区分档位）
	videoCodec: VideoCodec;
}

export class MediaTask {
	readonly file: File;
	readonly name: string;
	readonly kind: 'image' | 'video' | 'audio';
	quality: ImageQuality | VideoQuality;	// 档位可被预览 Msgbox 的「使用此清晰度」就地改掉；下一次 ensure 生效
	videoCodec: VideoCodec;

	readonly hashPromise: Promise<string>;	// 内容指纹（后台从选入那一刻就开始算；带进度，见 emit 的 hash 段）

	private state: MediaStageState = { stage: 'hash', percent: 0 };
	private listeners = new Set<MediaStageListener>();
	private runs = new Map<string, Run>();	// key = `会话\u0000档位`；不同会话目录不同必须各自落盘，不合并

	constructor(init: MediaTaskInit) {
		this.file = init.file;
		this.name = init.name;
		this.kind = init.kind;
		this.quality = init.quality;
		this.videoCodec = init.videoCodec;
		this.hashPromise = hashMediaFile(init.file, (progress) => {
			if (progress.total <= 0) return;
			this.emit({ stage: 'hash', percent: Math.round((progress.loaded / progress.total) * 100) });
		}).catch(() => '');
		// ⭐ 指纹算完就归位：让 chip 回到显示文件名。
		//    如果此刻已有 run 在飞（发送 / 预览正等着这份指纹），交给 run 自己的阶段事件接管。
		void this.hashPromise.then(() => {
			if (this.runs.size === 0) this.emit({ stage: 'idle', percent: null });
		});
	}

	get snapshot(): MediaStageState {
		return this.state;
	}

	/** 订阅阶段变化（订阅时立刻推一次当前值）；返回退订函数 */
	subscribe(listener: MediaStageListener): () => void {
		this.listeners.add(listener);
		listener(this.state);
		return () => this.listeners.delete(listener);
	}

	private emit(state: MediaStageState): void {
		this.state = state;
		for (const listener of this.listeners) listener(state);
	}

	/**
	 * 拿到可发给模型的附件引用：判重 →（缺字节才）上传 → 转码。
	 * 同一会话 + 同一档位已在飞 → 等同一个 Promise，`onStage` 挂到**那一段**上并立刻收到当前值；
	 * 不同档位另起一段（原始字节的上传在 agentBridge 里仍按 hash 去重）。
	 *
	 * ⚠️ **跨会话排队**：空白态点预览走 DRAFT（`media-cache/`），点发送才创建真会话 —— 这两个 conversationId 是不同的，agentBridge 的「会话+hash」去重管不到，会各传一份。
	 *    这里让新会话的 run 先等别的会话那段跑完再开始自己的 prepare：届时 media-cache 里已有产物 / raw，真会话由 hydrateFromCache 回填，一次上传都不用重发。
	 *    `waiting` 只发给这一段 run 的订阅者（Msgbox 显示「等待上传完成…」），不广播到 task，所以 chip 仍显示正在跑的那条真实上传进度。
	 */
	ensure(conversationId: string, quality: ImageQuality | VideoQuality = this.quality, onStage?: MediaStageListener): Promise<MediaPrepareResult> {
		const key = `${conversationId}\u0000${quality}`;
		const running = this.runs.get(key);
		if (running) {
			if (onStage) {
				running.listeners.add(onStage);
				onStage(running.last);
			}
			return running.promise;
		}

		const others = [...this.runs.values()].filter((item) => item.conversationId !== conversationId).map((item) => item.promise);
		const waiting = others.length > 0;
		const run: Run = {
			conversationId,
			promise: Promise.resolve({ ok: false }),
			listeners: new Set(onStage ? [onStage] : []),
			last: waiting ? { stage: 'waiting', percent: null } : { stage: 'hash', percent: 0 },
		};
		run.promise = (async () => {
			if (waiting) {
				const state: MediaStageState = { stage: 'waiting', percent: null };
				run.last = state;
				for (const listener of run.listeners) listener(state);
				await Promise.all(others);
			}
			return this.runPipeline(conversationId, quality, (state) => {
				run.last = state;
				for (const listener of run.listeners) listener(state);
			});
		})().finally(() => this.runs.delete(key));
		this.runs.set(key, run);
		return run.promise;
	}

	private async runPipeline(conversationId: string, quality: ImageQuality | VideoQuality, emit: MediaStageListener): Promise<MediaPrepareResult> {
		const hash = await this.hashPromise;
		if (!hash) {
			const failed: MediaStageState = { stage: 'error', percent: null, error: '文件指纹计算失败：无法读取文件内容' };
			this.emit(failed);
			emit(failed);
			return { ok: false, error: failed.error };
		}

		const result = await ensureMedia(conversationId, {
			kind: this.kind,
			hash,
			name: this.name,
			mime: this.file.type || 'application/octet-stream',
			quality: this.kind === 'audio' ? 'original' : quality,
			codec: this.kind === 'video' ? this.videoCodec : undefined,
		}, this.file, (progress) => {
			const state: MediaStageState = progress.phase === 'upload'
				? { stage: 'upload', percent: progress.percent }
				: { stage: 'encode', percent: null };
			this.emit(state);
			emit(state);
		});

		const end: MediaStageState = result.ok
			? { stage: 'idle', percent: null }
			: { stage: 'error', percent: null, error: result.error };
		this.emit(end);
		emit(end);
		return result;
	}
}
