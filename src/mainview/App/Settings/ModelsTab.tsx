/* ---------- 模型 Tab — 服务端组 ----------
   设置页表格的样例：提供商 / API 格式 / 请求地址 / 模型 / 操作五列，
   表头浅灰、行高 44、只留横线、操作列统一文字按钮（删除 hover 才变危险色）。
   三条硬规则：
   ① 没有保存按钮：任何改动直接进 store，由 `scheduleSaveBackend` 防抖落盘；
      写入反馈统一显示在设置 Tab 栏右侧，这里不再自带「✓ 已生效」
   ② 「编辑」= 就地拉高当前行（同时只展开一行）；旁边「复制」一键克隆（含模型目录与参数）
   ③ 解释性文字交 ⓘ tooltip：不写英式 overline、不写底部脚注
   -------------------------------------------------------------------------- */

import { html, useTooltip } from 'ffbox-ui';
import { createEffect, createSignal, For, Show, untrack, type JSX } from 'solid-js';
import { state, actions } from '@mainview/stores';
import type { ModelProvider } from '@mainview/stores';
import type { AudioApi, ModelProviderModel, VideoCodec } from '@shared/agent';
import { AUDIO_API_OPTIONS, DEFAULT_THINKING_PARAM, VIDEO_CODEC_OPTIONS } from '@shared/agent';
import { DEFAULT_CONTEXT_WINDOW } from '@shared/contextUsage';
import { confirmMsgbox, alertMsgbox, showMsgbox } from '@mainview/bridges/ffboxBridge';
import { testProviderModel, discoverProviderModels, exportModels, importModels } from '@mainview/bridges/agentBridge';
import { dialog } from '@mainview/bridges/localBridge';
import { XIcon, radioValue, PageHeader, ExpandRow } from './SettingsCommon';
import common from './SettingsCommon.module.css';
import styles from './ModelsTab.module.css';

const API_FORMAT_OPTIONS = [
	{ value: 'openai-chat', label: 'OpenAI Chat Completions', short: 'OpenAI Chat' },
	{ value: 'openai-responses', label: 'OpenAI Responses', short: 'OpenAI Responses' },
	{ value: 'anthropic', label: 'Anthropic Messages', short: 'Anthropic' },
] as const;

const MODEL_ROLE_OPTIONS = [
	{ value: 'standard', label: '标准' },
	{ value: 'economy', label: '节省' },
] as const;

/** 上下文窗口的快捷预设（点一下直接填进输入框）。输出上限对实际使用无影响，不提供预设 */
const CTX_PRESETS_IN = [128_000, 256_000, 512_000, 1_000_000] as const;

const formatShort = (f: string) => API_FORMAT_OPTIONS.find((o) => o.value === f)?.short ?? f;

/** 1000000 → 1M、128000 → 128k（预设按钮上的短标签） */
function shortTokens(n: number): string {
	return n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}k`;
}

const modelLabel = (m: ModelProviderModel) => m.displayName || m.id || '(未命名)';

/** 竖排的「小标签 + 控件」（设计稿里的 `label.f`） */
function Field(props: { label: string; hint?: string; children: JSX.Element }) {
	return (
		<div class={styles.field}>
			<span class={styles.label}>{props.label}</span>
			{props.children}
			<Show when={props.hint}>
				<span class={styles.hint}>{props.hint}</span>
			</Show>
		</div>
	);
}

/** 表格「模型」列的小胶囊：圆点区分标准 / 节省，超过 2 个折成 +N */
function ModelChips(props: { models: ModelProviderModel[] }) {
	const shown = () => props.models.slice(0, 2);
	const rest = () => props.models.length - shown().length;
	return (
		<div class={common.chipList}>
			<For each={shown()}>
				{(m) => (
					<span class={common.chip} title={m.id ? `${modelLabel(m)} · ${m.id}` : '未填写模型名称'}>
						<span class={`${common.chipDot}${m.role === 'economy' ? ` ${common.chipDotEco}` : ''}`} />
						{modelLabel(m)}
					</span>
				)}
			</For>
			<Show when={rest() > 0}>
				<span class={`${common.chip} ${common.chipMore}`}>+{rest()}</span>
			</Show>
		</div>
	);
}

/**
 * 模型目录里的一行：模型名称 / 显示名称 / 模式 + 连通性，参数挂在下面一条虚线之后。
 *
 * ⚠️ 每次改动都走 `actions.updateProviderModel`（**就地**改对象，不换数组）：
 * 换数组会让 `<For>` 认为整片行都是新对象、把 DOM 重建一遍 —— 正在输入的框会丢焦点。
 */
function ModelRow(props: {
	provider: ModelProvider;
	model: ModelProviderModel;
	index: () => number;
	onRemove: () => void;
}) {
	const [jsonText, setJsonText] = createSignal(JSON.stringify(props.model.customParams ?? {}, null, 2));
	const [jsonError, setJsonError] = createSignal('');
	const [tagDraft, setTagDraft] = createSignal('');
	const [test, setTest] = createSignal<{ kind: 'idle' | 'busy' | 'ok' | 'err'; text: string }>({
		kind: 'idle',
		text: '未测试',
	});

	// 换到另一个提供商时组件实例会被复用：草稿与测试态都重置。
	// ⚠️ 只跟踪 provider.id，**不能跟踪 customParams** —— 否则在 JSON 框里每敲一个字都会
	//    把草稿按 JSON.stringify 重排一遍（光标乱跳、缩进被抹掉）。所以读取用 untrack。
	createEffect(() => {
		props.provider.id;
		setJsonText(untrack(() => JSON.stringify(props.model.customParams ?? {}, null, 2)));
		setJsonError('');
		setTest({ kind: 'idle', text: '未测试' });
	});

	const patch = (p: Partial<ModelProviderModel>) => {
		actions.updateProviderModel(props.provider.id, props.index(), p);
	};

	/** 上下文窗口：只收数字，清空 = 用默认值 */
	const patchCtx = (key: 'input' | 'output', raw: string) => {
		const digits = raw.replace(/[^\d]/g, '');
		patch({ contextWindow: { ...props.model.contextWindow, [key]: digits ? Number(digits) : undefined } });
	};

	/** JSON 只有「能解析成对象」才写进配置；解析失败只标红，不落盘 */
	const onJsonInput = (text: string) => {
		setJsonText(text);
		if (!text.trim()) {
			setJsonError('');
			patch({ customParams: {} });
			return;
		}
		try {
			const parsed = JSON.parse(text);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				setJsonError('必须是一个 JSON 对象');
				return;
			}
			setJsonError('');
			patch({ customParams: parsed as Record<string, unknown> });
		} catch {
			setJsonError('JSON 格式错误，修改未生效');
		}
	};

	const thinkValues = () => props.model.thinking?.values ?? [];
	const setThinkValues = (values: string[], param = props.model.thinking?.param || DEFAULT_THINKING_PARAM) => patch({ thinking: { param, values } });

	const addTag = () => {
		const v = tagDraft().trim();
		if (!v) return;
		if (!thinkValues().includes(v)) setThinkValues([...thinkValues(), v]);
		setTagDraft('');
	};

	/** 连通性按「提供商 + 这个模型」测：地址与 Key 来自提供商，模型名来自这一行 */
	const runTest = async () => {
		const id = (props.model.id ?? '').trim();
		if (!id) {
			setTest({ kind: 'err', text: '先填「模型名称」' });
			return;
		}
		setTest({ kind: 'busy', text: '测试中…' });
		const p = props.provider;
		const result = await testProviderModel({
			providerId: p.id,
			modelId: id,
			apiFormat: p.apiFormat,
			baseUrl: p.baseUrl,
			fullUrl: p.fullUrl,
			apiKey: p.apiKey,
			customParams: { ...p.customParams, ...(props.model.customParams ?? {}) },
		});
		setTest({ kind: result.ok ? 'ok' : 'err', text: result.ok ? `✓ ${result.message}` : `✗ ${result.message}` });
	};

	return (
		<div class={styles.mrow}>
			<div class={styles.top}>
				<Field label="模型名称">
					<input
						class={`${styles.input} ${common.mono}`}
						value={props.model.id}
						placeholder="deepseek-v4-pro"
						oninput={(e) => patch({ id: e.currentTarget.value })}
					/>
				</Field>
				<Field label="显示名称">
					<input
						class={styles.input}
						value={props.model.displayName}
						placeholder="留空则显示模型名称"
						oninput={(e) => patch({ displayName: e.currentTarget.value })}
					/>
				</Field>
				<Field label="模式">
					<select
						disabled
						class={styles.input}
						value={props.model.role}
						onchange={(e) => patch({ role: e.currentTarget.value as ModelProviderModel['role'] })}
					>
						<For each={MODEL_ROLE_OPTIONS}>{(o) => <option value={o.value}>{o.label}</option>}</For>
					</select>
				</Field>
				<Field label="连通性">
					<div class={styles.connLine}>
						<ffbox-button size="small" prop:disabled={test().kind === 'busy'} onclick={() => void runTest()}>
							测试连通性
						</ffbox-button>
						<span class={styles.connStatus} data-kind={test().kind} title={test().text}>{test().text}</span>
					</div>
				</Field>
				<div class={styles.del}>
					<ffbox-button size="small" type="danger" title="删除此模型" onclick={() => props.onRemove()}>
						<XIcon />
					</ffbox-button>
				</div>
			</div>

			<div class={styles.mparams}>
				<div class={styles.ctxRow}>
					<Field label="输入窗口">
						<div class={styles.inputWindow}>
							<input
								class={`${styles.input} ${common.mono}`}
								value={props.model.contextWindow?.input ?? ''}
								placeholder={`请输入数值，留空则使用 ${DEFAULT_CONTEXT_WINDOW}`}
								inputmode="numeric"
								onchange={(e) => patchCtx('input', e.currentTarget.value)}
							/>
							<div class={styles.presets}>
								<For each={CTX_PRESETS_IN}>
									{(v) => (
										<button type="button" class={styles.chipBtn} onclick={() => patch({ contextWindow: { ...props.model.contextWindow, input: v } })}>
											{shortTokens(v)}
										</button>
									)}
								</For>
							</div>
						</div>
					</Field>
					<Field label="输出窗口">
						<input
							class={`${styles.input} ${common.mono}`}
							value={props.model.contextWindow?.output ?? ''}
							placeholder="可不填，对实际使用没有影响"
							inputmode="numeric"
							onchange={(e) => patchCtx('output', e.currentTarget.value)}
						/>
					</Field>
				</div>

				<div class={styles.capRow}>
					<Field label="静画能力">
						<label class={styles.checkLine} onclick={() => patch({ supportsImage: !props.model.supportsImage })}>
							<ffbox-checkbox prop:checked={!!props.model.supportsImage} />
							<span>该模型支持接收静态图画</span>
						</label>
					</Field>

					<Field label="动画能力">
						<label class={styles.checkLine} onclick={() => patch({ supportsVideo: !props.model.supportsVideo })}>
							<ffbox-checkbox prop:checked={!!props.model.supportsVideo} />
							<span>该模型支持接收动态图画</span>
						</label>
						<Show when={props.model.supportsVideo}>
							<div class={styles.codecRadio}>
								<ffbox-radio-list
									data-direction="row"
									prop:list={VIDEO_CODEC_OPTIONS.map((option) => ({ value: option.value, caption: option.label }))}
									prop:value={props.model.videoCodec ?? 'h264'}
									onchange={(e) => {
										const value = radioValue(e) as VideoCodec;
										if (value === 'h266') {
											// 组件内部已经把 value 改成 h266，先弹回去再提示，别让它停在选中态
											(e.currentTarget as unknown as { value: string }).value = props.model.videoCodec ?? 'h264';
											showMsgbox({ title: '相信我，选这项会浪费你的时间，不可以选', content: '哥哥不会拿大家的时间开玩笑的～', buttons: [{ text: '喔喔好哒，谢谢哥哥', type: 'primary', role: 'confirm' }] });
											return;
										}
										if (value) patch({ videoCodec: value });
									}}
								/>
							</div>
							<span class={styles.codecDesc}>{VIDEO_CODEC_OPTIONS.find((option) => option.value === props.model.videoCodec)?.desc}<br />更改此项不会对画质有影响</span>
						</Show>
					</Field>

					<Field label="声音能力">
						<label class={styles.checkLine} onclick={() => patch({ supportsAudio: !props.model.supportsAudio })}>
							<ffbox-checkbox prop:checked={!!props.model.supportsAudio} />
							<span>该模型支持接收声音</span>
						</label>
						<Show when={props.model.supportsAudio}>
							<div class={styles.codecRadio}>
								<ffbox-radio-list
									data-direction="row"
									prop:list={AUDIO_API_OPTIONS.map((option) => ({ value: option.value, caption: option.label }))}
									prop:value={props.model.audioApi ?? 'input_audio'}
									onchange={(e) => {
										const value = radioValue(e) as AudioApi;
										if (value) patch({ audioApi: value });
									}}
								/>
							</div>
							<span class={styles.codecDesc}>
								{AUDIO_API_OPTIONS.find((option) => option.value === props.model.audioApi)?.desc}
								<br />
								{props.provider.apiFormat === 'anthropic' ? 'Anthropic Messages 官方不支持音频输入，这里固定发对称的 audio base64 block（非官方规格，取决于网关）' : '各家音频内容块写法不一致，只能按上游选；选错会由上游直接报错'}
							</span>
						</Show>
					</Field>
				</div>

				<Field label="思考模式">
					<div class={styles.thinkLine}>
						<div class={styles.ctxLine}>
							<span class={styles.tagLab}>参数名</span>
							<input
								class={`${styles.input} ${common.mono}`}
								value={props.model.thinking?.param || DEFAULT_THINKING_PARAM}
								placeholder="reasoning_effort 或 reasoning.effort"
								oninput={(e) => patch({ thinking: { param: e.currentTarget.value, values: thinkValues() } })}
							/>
						</div>
						{/* 可选值直接长在输入框里：标签是框内的 chip，回车添加、点 × 删除 */}
						<div class={styles.tagsBox}>
							<For each={thinkValues()}>
								{(v) => (
									<span class={styles.tag}>
										{v}
										<button type="button" class={styles.tagX} title="移除" onclick={() => setThinkValues(thinkValues().filter((x) => x !== v))}>
											×
										</button>
									</span>
								)}
							</For>
							<input
								class={styles.tagsInput}
								value={tagDraft()}
								placeholder="输入思考强度，如 low / high，回车添加"
								oninput={(e) => setTagDraft(e.currentTarget.value)}
								onkeydown={(e) => {
									if (e.key === 'Enter') {
										e.preventDefault();
										addTag();
									} else if (e.key === 'Backspace' && !tagDraft() && thinkValues().length > 0) {
										setThinkValues(thinkValues().slice(0, -1));
									}
								}}
							/>
						</div>
					</div>
				</Field>

				<Field label="自定义参数（JSON，合并到该模型的每次请求）">
					<textarea
						class={`${styles.textarea}${jsonError() ? ` ${styles.textareaError}` : ''}`}
						value={jsonText()}
						oninput={(e) => onJsonInput(e.currentTarget.value)}
						placeholder='{"temperature": 0.7}'
						rows={2}
					/>
					<Show when={jsonError()}>
						<span class={styles.err}>⚠️ {jsonError()}</span>
					</Show>
				</Field>
			</div>
		</div>
	);
}

/**
 * 提供商的行内编辑面板（不跳页）：基本信息 + 模型目录 + 提供商级自定义参数。
 * 保存反馈统一走设置 Tab 栏右侧的全局提示，这里不再自带「✓ 已生效」。
 */
function ProviderEditor(props: {
	provider: ModelProvider;
	onCollapse: () => void;
}) {
	const [jsonText, setJsonText] = createSignal(JSON.stringify(props.provider.customParams ?? {}, null, 2));
	const [jsonError, setJsonError] = createSignal('');
	const [discovering, setDiscovering] = createSignal(false);

	createEffect(() => {
		props.provider.id;
		// 同上：customParams 是用户正在编辑的草稿，不能当依赖
		setJsonText(untrack(() => JSON.stringify(props.provider.customParams ?? {}, null, 2)));
		setJsonError('');
	});

	const patch = (p: Partial<ModelProvider>) => {
		actions.updateProvider(props.provider.id, p);
	};

	/**
	 * 从 API 拉取模型列表：按 OpenAI /v1/models 兼容协议，拉到后用 msgbox 列出候选，
	 * 勾选后导入（已存在 id 只补空能力字段）。与连通性测试同源，走 Service 避免 CORS。
	 */
	const runDiscover = async () => {
		setDiscovering(true);
		const result = await discoverProviderModels({
			baseUrl: props.provider.baseUrl,
			apiKey: props.provider.apiKey,
			apiFormat: props.provider.apiFormat,
			fullUrl: props.provider.fullUrl,
		});
		setDiscovering(false);
		if (!result.ok || result.models.length === 0) {
			void alertMsgbox('拉取模型失败', result.message);
			return;
		}
		// 富内容弹窗直接走 showMsgbox（confirmMsgbox 只做简单文本询问）；content 用 ffbox-ui 的 html，
		// msgbox 内容在 shadow DOM 里，CSS module 不生效 —— 用内联 style + 主题变量复刻原候选面板观感
		const shown = result.models;
		// 默认全选；整行点击切换（对齐项目里 label 包 checkbox 的写法）。picked 是权威态，
		// lit 静态模板不重渲染，勾选态靠同步设置组件 checked 保留。
		const picked = new Set(shown.map((m) => m.id));
		const chip = (text: string, title: string) => html`<span title=${title} style="padding:1px 6px;border-radius:4px;background:var(--accent-soft);color:var(--accent);font-family:var(--font-mono);font-size:11px;">${text}</span>`;
		const existsTip = useTooltip('该 id 已在当前提供商，导入只补空的能力字段');	// useTooltip 返回 { onmouseenter, onmouseleave } —— lit 模板里不能展开属性，手动绑这两个 handler
		const rows = shown.map((m) => {
			const inputK = m.contextWindow?.input ? `${Math.round(m.contextWindow.input / 1000)}k` : '';
			// 与 addDiscoveredModels 同一口径：按 id 判断是否已存在（存在则导入只补空能力字段）
			const existing = props.provider.models.find((x) => x.id === m.id);
			const nameDiffers = existing && existing.displayName && existing.displayName !== m.displayName;
			return html`<div
				class="discover-row"
				@click=${(e: Event) => {
					const cb = (e.currentTarget as HTMLElement).querySelector('ffbox-checkbox') as (HTMLElement & { checked: boolean }) | null;
					const next = !picked.has(m.id);
					if (next) picked.add(m.id); else picked.delete(m.id);
					if (cb) cb.checked = next;
				}}
				style="display:flex;align-items:center;gap:8px;padding:5px 10px;border-radius:6px;background:var(--bg-sub1);cursor:pointer;"
			>
				<ffbox-checkbox
					.checked=${picked.has(m.id)}
					style="flex:0 0 auto;pointer-events:none;"
				></ffbox-checkbox>
				<span style="flex:1;min-width:0;color:var(--text-primary);font-size:13px;">
					<span style="display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom;" title=${m.displayName}>${m.displayName}</span>
					${nameDiffers ? html`<span style="margin-left:6px;color:var(--text-tertiary);font-size:11px;">(显示名：${existing.displayName})</span>` : ''}
				</span>
				${existing ? html`<span
					@mouseenter=${existsTip.onmouseenter}
					@mouseleave=${existsTip.onmouseleave}
					style="padding:1px 6px;border-radius:4px;background:var(--accent-soft);color:var(--accent);font-family:var(--font-mono);font-size:11px;"
				>已存在</span>` : ''}
				<span style="display:flex;gap:4px;flex-shrink:0;">
					${inputK ? chip(inputK, '上下文窗口') : ''}
					${m.supportsImage ? chip('图', '图像输入') : ''}
					${m.supportsVideo ? chip('视', '视频输入') : ''}
					${m.supportsAudio ? chip('音', '音频输入') : ''}
					${m.thinking && m.thinking.values.length > 0 ? chip('思考', '思考强度') : ''}
				</span>
			</div>`;
		});
		const content = html`<style>
			.discover-row:hover { background: var(--bg-hover) !important; }
		</style><div style="display:flex;flex-direction:column;gap:8px;min-width:520px;max-width:720px;">
			<div style="color:var(--text-secondary);font-size:12px;">${result.message}</div>
			<div style="display:flex;flex-direction:column;gap:1px;max-height:320px;overflow-y:auto;border:1px solid var(--border);border-radius:8px;">${rows}</div>
		</div>`;
		showMsgbox({
			title: '从 API 拉取到模型',
			content,
			buttons: [
				{
					text: '导入所选', type: 'primary', role: 'confirm',
					callback: () => {
						const chosen = result.models.filter((m) => picked.has(m.id));
						if (chosen.length === 0) {
							void alertMsgbox('未选择模型', '请至少勾选一个模型。');
							return false; // 保留弹窗让用户重选
						}
						const added = actions.addDiscoveredModels(props.provider.id, chosen);
						void alertMsgbox('导入完成', `新增 ${added} 个模型；已存在的模型只补齐了空的能力字段。`);
					},
				},
				{ text: '取消', role: 'cancel' },
			],
		});
	};

	const onJsonInput = (text: string) => {
		setJsonText(text);
		if (!text.trim()) {
			setJsonError('');
			patch({ customParams: {} });
			return;
		}
		try {
			const parsed = JSON.parse(text);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				setJsonError('必须是一个 JSON 对象');
				return;
			}
			setJsonError('');
			patch({ customParams: parsed as Record<string, unknown> });
		} catch {
			setJsonError('JSON 格式错误，修改未生效');
		}
	};

	return (
		<div class={styles.editor}>
			<div class={styles.editorHead}>
				<div class={styles.editorTitle}>编辑提供商「{props.provider.name || '未命名'}」</div>
				<ffbox-button size="small" onclick={props.onCollapse}>收起 ▴</ffbox-button>
			</div>

			<div class={styles.eform}>
				<div class={styles.erow}>
					<Field label="显示名称">
						<input
							class={styles.input}
							value={props.provider.name}
							placeholder="我的提供商"
							oninput={(e) => patch({ name: e.currentTarget.value })}
						/>
					</Field>
					<Field label="API 格式">
						<select
							class={styles.input}
							value={props.provider.apiFormat}
							onchange={(e) => patch({ apiFormat: e.currentTarget.value as ModelProvider['apiFormat'] })}
						>
							<For each={API_FORMAT_OPTIONS}>{(o) => <option value={o.value}>{o.label}</option>}</For>
						</select>
					</Field>
				</div>
				<Field label="请求地址">
					<div class={styles.urlLine}>
						<input
							class={`${styles.input} ${common.mono}`}
							value={props.provider.baseUrl}
							placeholder="https://api.openai.com/v1"
							oninput={(e) => patch({ baseUrl: e.currentTarget.value })}
						/>
						<label class={styles.checkLine} title="勾选后按原样请求这个地址，不拼接 /v1/chat/completions 等后缀" onclick={() => patch({ fullUrl: !props.provider.fullUrl })}>
							<ffbox-checkbox
								prop:checked={!!props.provider.fullUrl}
							/>
							<span>完整 URL</span>
						</label>
					</div>
				</Field>
				<Field label="API Key">
					<input
						class={`${styles.input} ${common.mono}`}
						value={props.provider.apiKey}
						placeholder="sk-..."
						oninput={(e) => patch({ apiKey: e.currentTarget.value })}
					/>
				</Field>
			</div>

			<div class={styles.esec}>
				<h4>模型目录</h4>
				<span class={styles.num}>{props.provider.models.length} 个模型</span>
				<span class={styles.line} />
				<ffbox-button size="small" type="noBg" prop:disabled={discovering()} onclick={() => void runDiscover()}>
					{discovering() ? '拉取中…' : '从 API 拉取'}
				</ffbox-button>
				<ffbox-button size="small" onclick={() => actions.addProviderModel(props.provider.id)}>
					＋ 添加模型
				</ffbox-button>
			</div>

			<div class={styles.models}>
				<For each={props.provider.models}>
					{(m, i) => (
						<ModelRow
							provider={props.provider}
							model={m}
							index={i}
							onRemove={() => actions.removeProviderModel(props.provider.id, i())}
						/>
					)}
				</For>
				<Show when={props.provider.models.length === 0}>
					<div class={styles.modelsEmpty}>这个提供商下还没有模型，点上面的「＋ 添加模型」。</div>
				</Show>
			</div>

			<div class={styles.esec}>
				<h4>自定义参数（提供商级）</h4>
				<span class={styles.line} />
			</div>
			<textarea
				class={`${styles.textarea}${jsonError() ? ` ${styles.textareaError}` : ''}`}
				value={jsonText()}
				oninput={(e) => onJsonInput(e.currentTarget.value)}
				placeholder='{"temperature": 0.7}'
				rows={2}
			/>
			<Show when={jsonError()}>
				<span class={styles.err}>⚠️ {jsonError()}</span>
			</Show>
			<div class={styles.hint}>JSON 对象，会合并到该提供商下所有模型的每次请求（模型级参数优先）。</div>
		</div>
	);
}

export function ModelsTab() {
	const [openId, setOpenId] = createSignal<string | null>(null);
	const [ioStatus, setIoStatus] = createSignal('');

	const modelCount = () => state.providers.reduce((n, p) => n + p.models.length, 0);

	/** 导出：dialog.save 拿路径 → Service 写文件（路径带在文件名里，含 API Key 的提示要讲清楚） */
	const handleExport = async () => {
		if (state.providers.length === 0) {
			void alertMsgbox('没有可导出的模型配置', '请先添加一个模型提供商。');
			return;
		}
		const ok = await confirmMsgbox(
			'导出模型配置',
			'导出文件包含所有提供商的请求地址与 API Key，请妥善保管、不要发给他人。继续吗？',
			'继续导出',
		);
		if (!ok) return;
		const filePath = await dialog.save({ defaultPath: `mindthegap-models-${new Date().toISOString().slice(0, 10)}.json` });
		if (!filePath) return;
		const result = await exportModels(filePath, state.providers);
		setIoStatus(result.ok ? `✓ ${result.message}` : `✗ ${result.error ?? '导出失败'}`);
	};

	/** 导入：dialog.open 拿路径 → Service 解析 → 前端预览确认后追加（同 id 自动改名，不覆盖现有配置） */
	const handleImport = async () => {
		const paths = await dialog.open({ filters: [{ name: 'JSON 配置', extensions: ['json'] }], multiple: false });
		if (paths.length === 0) return;
		const result = await importModels(paths[0]);
		if (!result.ok) {
			setIoStatus(`✗ ${result.message || result.error || '导入失败'}`);
			return;
		}
		const detail = result.providers
			.map((p) => `· ${p.name}（${p.models.length} 个模型）`)
			.join('\n');
		const ok = await confirmMsgbox(
			'导入模型配置',
			`${result.message}\n\n${detail}\n\n将以「新增提供商」的方式追加，不会覆盖你现有的配置。继续吗？`,
			'确认导入',
		);
		if (!ok) return;
		const count = actions.importProviders(result.providers);
		setIoStatus(`✓ 已导入 ${count} 个提供商`);
	};

	const startAdd = () => {
		const id = actions.addProvider({
			name: '新提供商',
			apiFormat: 'openai-chat',
			baseUrl: 'https://api.deepseek.com/v1',
			apiKey: '',
			models: [{ id: '', displayName: '', role: 'standard', customParams: {} }],
			customParams: {},
		});
		setOpenId(id);
	};

	const handleCopy = (p: ModelProvider) => {
		const id = actions.copyProvider(p.id);
		// 副本直接展开：复制出来的多半是「同站不同 Key」，下一步就是改 Key
		if (id) setOpenId(id);
	};

	const handleDelete = async (p: ModelProvider) => {
		const ok = await confirmMsgbox(
			'删除模型提供商',
			`确定要删除「${p.name}」吗？其下的 ${p.models.length} 个模型将一并移除。`,
			'删除',
		);
		if (!ok) return;
		if (openId() === p.id) setOpenId(null);
		actions.removeProvider(p.id);
	};

	return (
		<div class={common.page}>
			<PageHeader
				title="模型提供商"
				badge={`${state.providers.length} 个提供商 · ${modelCount()} 个模型`}
				actions={
					<div class={styles.ioActions}>
						<Show when={ioStatus()}>
							<span class={styles.ioStatus}>{ioStatus()}</span>
						</Show>
						<ffbox-button size="small" type="noBg" onclick={() => void handleImport()}>导入配置</ffbox-button>
						<ffbox-button size="small" type="noBg" onclick={() => void handleExport()}>导出配置</ffbox-button>
						<ffbox-button type="primary" onclick={startAdd}>＋ 添加提供商</ffbox-button>
					</div>
				}
				tip="推理请求按「提供商 → 模型」两级配置发出；改动经防抖写入 settings.json，无需保存。可「从 API 拉取」自动填模型与能力（OpenAI /v1/models 兼容协议），也可整体导入 / 导出配置。"
			/>

			<div class={common.tableWrap}>
				<table class={common.table}>
					<thead>
						<tr>
							<th style={{ width: '21%' }}>提供商</th>
							<th style={{ width: '120px' }}>API 格式</th>
							<th style={{ width: '27%' }}>请求地址</th>
							<th style={{ width: '25%' }}>模型</th>
							<th style={{ width: '140px', 'text-align': 'right' }}>操作</th>
						</tr>
					</thead>
					<tbody>
						<For each={state.providers}>
							{(p) => (
								<>
									<tr classList={{ [common.tableOpen]: openId() === p.id }}>
										<td>
											<div class={common.tableStrong}>{p.name || '(未命名)'}</div>
											<div class={common.tableSub}>{p.models.length} 个模型</div>
										</td>
										<td><span class={common.badge}>{formatShort(p.apiFormat)}</span></td>
										<td><span class={`${common.tableUrl} ${common.mono}`} title={p.baseUrl}>{p.baseUrl}</span></td>
										<td><ModelChips models={p.models} /></td>
										<td>
											<div class={common.tableActions}>
												<ffbox-button size="small" type="noBg" onclick={() => setOpenId(openId() === p.id ? null : p.id)}>
													{openId() === p.id ? '收起' : '编辑'}
												</ffbox-button>
												<ffbox-button size="small" type="noBg" onclick={() => handleCopy(p)}>复制</ffbox-button>
												<ffbox-button size="small" type="danger" onclick={() => void handleDelete(p)}>🗑️</ffbox-button>
											</div>
										</td>
									</tr>
								<ExpandRow when={openId() === p.id}>
									{() => <ProviderEditor provider={p} onCollapse={() => setOpenId(null)} />}
								</ExpandRow>
								</>
							)}
						</For>
					</tbody>
				</table>
				<Show when={state.providers.length === 0}>
					<div class={common.tableEmpty}>还没有配置任何模型提供商。点右上角「＋ 添加提供商」开始。</div>
				</Show>
			</div>
		</div>
	);
}
