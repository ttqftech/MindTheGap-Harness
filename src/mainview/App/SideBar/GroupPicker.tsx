/**
 * 讨论组会话选择弹窗 —— 「新建讨论组」与「添加会话」共用。
 *
 * 建组模式：勾选要加入的会话（排除已在组内的）+ 可选组名 + 额外新建的空白会话数，
 * 确认后后端新建主会话与空白成员会话；添加模式：往已有组（含解散后的空组）里勾选新会话。
 * 写操作都在 store 的 actions（调后端 → 重拉列表），这里只负责选择与确认。
 */

import { createSignal, For, Show } from 'solid-js';
import { state, actions, type UIConversation } from '@mainview/stores';
import { alertMsgbox } from '@mainview/bridges/ffboxBridge';
import styles from './GroupPicker.module.css';

export type GroupPickerRequest =
	| { mode: 'create' }
	| { mode: 'join'; groupId: string };

export default function GroupPicker(props: { request: GroupPickerRequest; onClose: () => void }) {
	const [selected, setSelected] = createSignal<Set<string>>(new Set());
	const [name, setName] = createSignal('');
	const [blankCount, setBlankCount] = createSignal(0);
	const [submitting, setSubmitting] = createSignal(false);

	// 已在组里的会话不能再选（会话唯一归属）；当前组自己的成员也不出现在「添加」列表里
	const candidates = (): UIConversation[] => state.conversations.filter((c) => !c.groupId);

	/** 数字输入框：空 / 非法按 0，夹到 0~20（后端同样夹一次） */
	const parseBlankCount = (raw: string) => {
		const value = Math.floor(Number(raw));
		return Number.isFinite(value) ? Math.max(0, Math.min(20, value)) : 0;
	};

	// 建组可以只靠新建空白会话，不必勾选已有会话
	const canSubmit = () => selected().size > 0 || (props.request.mode === 'create' && blankCount() > 0);

	const toggle = (id: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const confirm = async () => {
		const ids = [...selected()];
		const blank = props.request.mode === 'create' ? blankCount() : 0;
		if (!canSubmit() || submitting()) return;
		setSubmitting(true);
		const result = props.request.mode === 'create'
			? await actions.createGroup(ids, name().trim() || undefined, blank)
			: await actions.joinGroup(props.request.groupId, ids);
		setSubmitting(false);
		if (!result.ok) {
			void alertMsgbox(props.request.mode === 'create' ? '建组失败' : '添加失败', result.error ?? '后端拒绝了这次操作');
			return;
		}
		props.onClose();
	};

	return (
		<div class={styles.overlay} onclick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
			<div class={styles.dialog}>
				<div class={styles.title}>{props.request.mode === 'create' ? '新建讨论组' : '添加会话到讨论组'}</div>
				<Show when={props.request.mode === 'create'}>
					<input
						type="text"
						class={styles.nameInput}
						placeholder="讨论组名称（可选，默认「讨论组」）"
						value={name()}
						oninput={(e) => setName(e.currentTarget.value)}
					/>
					<div class={styles.blankRow}>
						<span>额外新建空白会话</span>
						<input
							type="number"
							min="0"
							max="20"
							step="1"
							class={styles.blankInput}
							value={blankCount()}
							oninput={(e) => setBlankCount(parseBlankCount(e.currentTarget.value))}
						/>
						<span class={styles.blankHint}>个（可不勾选已有会话）</span>
					</div>
				</Show>
				<div class={styles.hint}>勾选要加入的会话（已在其他讨论组里的不可选），也可以只新建空白会话：</div>
				<div class={styles.list}>
					<For each={candidates()}>
						{(conv) => (
							<label class={styles.item} classList={{ [styles.checked]: selected().has(conv.id) }}>
								<input type="checkbox" checked={selected().has(conv.id)} onchange={() => toggle(conv.id)} />
								<span class={styles.itemTitle}>{conv.title}</span>
								<Show when={conv.description}>
									<span class={styles.itemDesc}>{conv.description}</span>
								</Show>
							</label>
						)}
					</For>
					<Show when={candidates().length === 0}>
						<div class={styles.empty}>没有可加入的会话（所有会话都已在讨论组中）</div>
					</Show>
				</div>
				<div class={styles.actions}>
					<span class={styles.count}>
						已选 {selected().size} 个
						<Show when={props.request.mode === 'create' && blankCount() > 0}> + 新建 {blankCount()} 个</Show>
					</span>
					<span style="flex: 1" />
					<button class={styles.cancelBtn} onclick={props.onClose}>取消</button>
					<button class={styles.confirmBtn} disabled={!canSubmit() || submitting()} onclick={() => void confirm()}>
						{submitting() ? '提交中…' : props.request.mode === 'create' ? '建组' : '添加'}
					</button>
				</div>
			</div>
		</div>
	);
}
