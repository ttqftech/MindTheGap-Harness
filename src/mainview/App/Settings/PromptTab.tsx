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
import { PageHeader, Section, Row } from './SettingsCommon';
import common from './SettingsCommon.module.css';

/**
 * 作用域变量速查 —— 权威定义是 service/prompt.ts 的 buildPromptScope()，这里只做「有哪些、能放哪」的摘要。
 * 分组对齐后端注释：A 组一次 run 内不变，写进基座不会破坏缓存前缀；B 组每轮都变，写进基座会让 system prompt
 * 每轮都不一样、缓存前缀直接失效；C 组是模式参数与派生量。
 * 成对量合并成一条：`x` 是值，`hasX` 是电平 —— 模板里用 {{#if hasX}} 判断「有没有」。
 */
const VAR_GROUPS: { title: string; vars: { name: string; desc: string }[] }[] = [
	{
		title: 'A · 身份 / 位置 / 环境（一次 run 内不变，可写进基座）',
		vars: [
			{ name: '{{agentId}} {{agentName}} {{agentInstanceId}}', desc: '本实例是谁' },
			{ name: '{{modeId}} {{modeName}} {{depth}} {{maxDepth}}', desc: '所处模式与层级' },
			{ name: '{{isRoot}} {{isSubAgent}} {{parentAgentInstanceId}}', desc: '树上位置（根实例没有父实例）' },
			{ name: '{{platform}} {{shell}}', desc: '操作系统与 shell 名称' },
			{ name: '{{runningDir}} {{workspaceDir}} {{docsDir}} {{tmpDir}}', desc: '工作目录 / 临时工作空间 / 建议的子目录' },
			{ name: '{{conversationDir}} {{backupsDir}} {{mtgBinaryDir}}', desc: '内务区 / 删除兜底目录 / MTG 安装目录（会话目录缺省时为空串）' },
			{ name: '{{safety}} {{safetyShellReview}} {{readOnly}}', desc: '工具安全档位 / 是否逐条审核 shell / 是否只读档' },
			{ name: '{{basePrompt}}', desc: '基座提示词本身（渲染基座时先置空，不会自引用）' },
			{ name: '{{agentsMd}} {{hasAgentsMd}}', desc: '工作目录 AGENTS.md 原文 / 是否取到（受上方开关控制，文件不存在时为空）' },
			{ name: '{{parentPrompt}} {{hasParentPrompt}}', desc: '父 Agent 下发的任务（子实例才有）' },
			{ name: '{{tools}} {{hasTools}} {{hasTool}}', desc: '工具清单 / 有没有工具 / {{hasTool.delegate}} 这类单个工具开关' },
			{ name: '{{delegatableAgents}} {{canDelegate}} {{depthExhausted}}', desc: '可委托给谁 / 是否能委托 / 委托深度是否用尽' },
			{ name: '{{mcpSection}} {{hasMcp}}', desc: 'MCP 外部工具说明' },
			{ name: '{{skills}} {{hasSkills}}', desc: '已启用 skill 清单，每项只有 id / name / label / description（正文由 use_skill 按需读取）' },
		],
	},
	{
		title: 'B · 每轮变化的运行状态（写进基座会让缓存前缀每轮失效）',
		vars: [
			{ name: '{{todoList}} {{hasTodoList}} {{todoListEnabled}}', desc: '待办清单 / 是否为空 / 该模式是否启用待办' },
			{ name: '{{children}} {{hasChildren}} {{unfinished}} {{hasUnfinished}}', desc: '子实例名册 / 尚未完成的子实例' },
			{ name: '{{backgroundTasks}} {{hasBackgroundTasks}}', desc: '后台任务全量（含已结束的）' },
			{ name: '{{runningBackgroundTasks}} {{hasRunningBackgroundTasks}}', desc: '运行中的后台任务' },
			{ name: '{{endedBackgroundTasks}} {{hasEndedBackgroundTasks}}', desc: '已结束的后台任务' },
			{ name: '{{maxRounds}} {{rounds}} {{roundsRemaining}}', desc: '轮数上限 / 已跑轮数 / 剩余轮数' },
			{ name: '{{roundsWarn1}} … {{roundsWarnN}}', desc: '剩余轮数警告电平，互斥，只亮最高一档' },
			{ name: '{{ctxUsage}} {{ctxUsagePercent}} {{ctxRemaining}} {{ctxRemainingPercent}}', desc: '上下文用量与剩余量（0~1 / 0~100）；模型没配上下文窗口时按 0 处理' },
			{ name: '{{ctxWarn1}} … {{ctxWarnN}}', desc: '剩余上下文警告电平，互斥；用量未知时全灭' },
			{ name: '{{time}}', desc: '当前时间（东八区）—— 每次渲染都变，别写进基座' },
		],
	},
	{
		title: 'C · 模式参数与自动派生',
		vars: [
			{ name: '{{params.r}} {{mode.r}} {{r}}', desc: '模式参数三种等价写法（r 是参数名）；平铺时内置变量优先，同名参数要用前两种' },
			{ name: '{{stateChanged.x}}', desc: '边沿量：只在跟上轮不同时为真；判断当前状态请用上面的电平量' },
		],
	},
];

const VARS_TIP = [
	'所有模式共享这段提示词，但不会自动拼进 system prompt：由各 Agent 的 prompt.md 里写不写 {{ basePrompt }} 决定要不要放、放在哪一段。',
	'写法：{{变量}} / {{a.b}} 逐级取值，未定义渲染为空串；{{#if x}} / {{#each x}} 做条件与循环。',
	...VAR_GROUPS.map((g) => [`【${g.title}】`, ...g.vars.map((v) => `${v.name} · ${v.desc}`)].join('\n')),
].join('\n');

const AGENTS_MD_TIP = [
	'允许提示词模板通过 {{ agentsMd }} 读取当前工作目录（runningDir）下的 AGENTS.md 原文。',
	'关掉后模板取不到内容（渲染为空）—— 模板里写没写占位符都会变成空。下一次发起的 run 生效，不影响正在运行的 run（含它后续的 agentLoop 轮次）。',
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

			<Section title="AGENTS.md 注入" tip={AGENTS_MD_TIP}>
				<Row label="允许模板读取工作目录 AGENTS.md" hint="关掉后 {{ agentsMd }} 取不到内容">
					<ffbox-switch
						prop:checked={state.injectAgentsMd}
						onchange={(e) => actions.setInjectAgentsMd(e.detail)}
					/>
				</Row>
			</Section>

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