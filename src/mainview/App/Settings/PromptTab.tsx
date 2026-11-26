/* ==========================================================================
   提示词 Tab — 服务端组。
   基座提示词是后端设置的一部分（settings.basePrompt），所有模式共享。
   它由各 Agent 的 prompt.md 用 {{ basePrompt }} 决定是否内嵌；被内嵌时按当前作用域再渲染一遍，
   所以这里可以写 {{platform}} / {{time}} / {{todoList}} 等任意作用域变量。
   没有默认值：留空就是空串（合法状态），代码不会拿任何内置文案去补。

   改动即生效：停手 400ms 自动写 settings.json，没有保存按钮；变量表收进 tooltip。
   ========================================================================== */

import { createEffect, createSignal, onCleanup } from 'solid-js';
import { useTooltip } from 'ffbox-ui';
import { state, actions } from '@mainview/stores';
import { PageHeader, Section } from './SettingsCommon';
import common from './SettingsCommon.module.css';

const BASE_PROMPT_VARS = [
	{ name: '{{platform}}', desc: '操作系统（Windows / macOS / Linux）' },
	{ name: '{{shell}}', desc: 'shell 名称（cmd.exe / /bin/sh）' },
	{ name: '{{time}}', desc: '当前时间（东八区）' },
	{ name: '{{runningDir}}', desc: '工作目录' },
];

const VARS_TIP = [
	'所有模式共享这段提示词，但不会自动拼进 system prompt：由各 Agent 的 prompt.md 里写不写 {{ basePrompt }} 决定要不要放、放在哪一段。',
	'可用作用域变量（与 prompt.md 共用同一套，其余见各 Agent 的 prompt.md 末尾说明）：',
	...BASE_PROMPT_VARS.map((v) => `${v.name} · ${v.desc}`),
].join('\n');

const AUTOSAVE_MS = 400;

export function PromptTab() {
	const [draft, setDraft] = createSignal(state.basePrompt);
	const [pending, setPending] = createSignal(false);
	/** 只让「别处改的后端值」回灌草稿，自己刚写的不算，免得打字打到一半被截掉 */
	let lastSavedText = state.basePrompt;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	onCleanup(() => clearTimeout(saveTimer));

	createEffect(() => {
		const remote = state.basePrompt;
		if (remote !== lastSavedText) {
			lastSavedText = remote;
			setDraft(remote);
		}
	});

	const save = async () => {
		const text = draft();
		lastSavedText = text;
		setPending(false);
		const ok = await actions.saveBasePrompt(text);
		if (!ok) lastSavedText = state.basePrompt;
	};

	const onInput = (text: string) => {
		setDraft(text);
		setPending(true);
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => void save(), AUTOSAVE_MS);
	};

	return (
		<div class={common.page}>
			<PageHeader title="提示词" />

			<Section
				title="基座提示词"
				tip={VARS_TIP}
				// action={<span class={common.varsLink} {...useTooltip(VARS_TIP, 'tr')}>变量速查</span>}
			>
				<div class={common.sectionPrompt}>
					<textarea
						class={common.textarea}
						value={draft()}
						oninput={(e) => onInput(e.currentTarget.value)}
						placeholder="留空即为不启用"
						rows={16}
					/>
					<div class={common.promptFoot}>
						<span>共 {draft().length} 字 · 留空即为空串</span>
						<span>{pending() ? '等待输入停止…' : `停止输入 ${AUTOSAVE_MS}ms 后自动写入 settings.json`}</span>
					</div>
				</div>
			</Section>
		</div>
	);
}
