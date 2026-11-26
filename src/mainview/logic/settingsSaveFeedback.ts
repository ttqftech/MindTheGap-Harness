/* ==========================================================================
   设置面板的「已保存」反馈。

   两条写入链路的真相不同，界面用三种颜色区分：
     本机   → localStorage，同步写完，青蓝色「已保存到本机」
     服务   → settings.json / 插件目录，先经 500ms 防抖再 PATCH：
              写入中琥珀色「正在写入服务…」，成功绿色「已同步到服务」，失败红色
   提示固定在 Tab 栏右侧空白区，成功后约 1.8s 淡出；「写入中」不会自己消失，
   一定等成功 / 失败把它改写，避免防抖期间闪一下就没了。

   放在 logic 层是为了不制造「store → App/Settings」的反向依赖：
   store 负责在真正落盘的时刻调用这里的函数，Settings.tsx 只订阅信号。
   -------------------------------------------------------------------------- */

import { createSignal } from 'solid-js';

export type SaveFeedbackKind = 'local' | 'writing' | 'service' | 'failed';

export interface SaveFeedback {
	kind: SaveFeedbackKind;
	text: string;
	visible: boolean;	// false = 开始淡出（DOM 还留着，等过渡结束再卸载）
}

const [feedback, setFeedback] = createSignal<SaveFeedback | null>(null);
export const settingsSaveFeedback = feedback;

let fadeTimer: ReturnType<typeof setTimeout> | undefined;
let clearTimer: ReturnType<typeof setTimeout> | undefined;

/** duration 为空表示常驻，直到下一次状态改写（给「写入中」用） */
function show(kind: SaveFeedbackKind, text: string, duration?: number) {
	clearTimeout(fadeTimer);
	clearTimeout(clearTimer);
	setFeedback({ kind, text, visible: true });
	if (!duration) return;
	fadeTimer = setTimeout(() => {
		setFeedback((prev) => prev ? { ...prev, visible: false } : null);
		clearTimer = setTimeout(() => setFeedback(null), 260);
	}, duration);
}

/** 本机链路：localStorage 已经写完 */
export function flashLocalSaved() {
	show('local', '已保存到本机', 1800);
}

/** 服务链路：刚接到改动，防抖还没走完 */
export function flashServiceWriting() {
	show('writing', '正在写入服务…');
}

/** 服务链路：PATCH / PUT 成功 */
export function flashServiceSaved() {
	show('service', '已同步到服务', 1800);
}

/** 服务链路：写入失败（保留旧基线，下次会重试） */
export function flashServiceFailed() {
	show('failed', '写入服务失败', 2600);
}
