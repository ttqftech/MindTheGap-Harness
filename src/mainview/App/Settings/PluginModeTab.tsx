/* ==========================================================================
   插件 / 模式 Tab — 服务端组。

   两层结构：外层表格一行 = 一个插件（打开文件夹 / 删除 / 展开收起都只出现一次），
   展开后是统计卡 + 模式卡片网格组成的小 dashboard（纯只读，没有任何编辑入口）。
   「重新加载」是全局动作，只放页头，不在每行重复。
   模式配置就是插件目录里的 mode.json；删除是把插件目录移到 plugins-trash/，可恢复。
   ========================================================================== */

import { createSignal, For, onMount, Show } from 'solid-js';
import { state, actions } from '@mainview/stores';
import type { PluginManifest } from '@shared/agent';
import { confirmMsgbox, alertMsgbox } from '@mainview/bridges/ffboxBridge';
import { deletePlugin, getPlugins } from '@mainview/bridges/agentBridge';
import { shell } from '@mainview/bridges/localBridge';
import { flashServiceWriting, flashServiceSaved, flashServiceFailed } from '@mainview/logic/settingsSaveFeedback';
import { PageHeader, InfoIcon, TableAction, StatusText, ExpandRow } from './SettingsCommon';
import common from './SettingsCommon.module.css';
import styles from './PluginModeTab.module.css';

interface ModeInfo {
	id: string;
	name: string;
	rootAgent: string;
	agentCount: number;
	overridden: boolean;	// 内置模式被同名用户插件覆盖
	winsOverride: boolean;	// 用户模式覆盖掉内置的同名模式
}

export function PluginModeTab() {
	const [plugins, setPlugins] = createSignal<PluginManifest[]>([]);
	const [overriddenIds, setOverriddenIds] = createSignal<string[]>([]);
	const [userDir, setUserDir] = createSignal('');
	const [openId, setOpenId] = createSignal<string | null>(null);

	const refresh = async () => {
		const info = await getPlugins();
		setPlugins(info.plugins);
		setOverriddenIds(info.overridden);
		setUserDir(info.userDir ?? '');
		await actions.refreshModes();
	};
	onMount(() => void refresh());

	/** 某个插件下的模式清单：摘要取自 state.modes，覆盖关系取自 /api/plugins 的 overridden */
	const modesOf = (plugin: PluginManifest): ModeInfo[] => {
		const summaries = new Map(state.modes.map((m) => [m.id, m]));
		const overridden = new Set(overriddenIds());
		const isUser = plugin.source === 'user';
		return plugin.modes.map((modeId) => {
			const summary = summaries.get(modeId);
			return {
				id: modeId,
				name: summary?.name ?? modeId,
				rootAgent: summary?.rootAgent ?? '—',
				agentCount: summary?.agents.length ?? 0,
				overridden: !isUser && overridden.has(modeId),
				winsOverride: isUser && overridden.has(modeId),
			};
		});
	};

	/** 插件行状态：把该插件下模式的覆盖情况聚合成一句话 */
	const statusOf = (plugin: PluginManifest): { kind: 'ok' | 'warn' | 'info'; text: string } => {
		const modes = modesOf(plugin);
		if (modes.some((m) => m.winsOverride)) return { kind: 'info', text: '覆盖生效' };
		const covered = modes.filter((m) => m.overridden).length;
		if (covered > 0) return { kind: 'warn', text: `${covered} 个模式被覆盖` };
		return { kind: 'ok', text: '正常' };
	};

	/** 打开用户插件根目录：优先用后端返回的路径，老服务端没有这个字段时从任一用户插件目录反推 */
	const openPluginsDir = () => {
		const direct = userDir();
		if (direct) {
			void shell.openPath(direct);
			return;
		}
		const sample = plugins().find((p) => p.source === 'user' && p.dir)?.dir;
		if (sample) void shell.openPath(sample.substring(0, Math.max(sample.lastIndexOf('\\'), sample.lastIndexOf('/'))));
		else void alertMsgbox('没有用户插件', '用户插件目录在 ~/.mindthegap-harness/plugins/，目前还没有放入任何插件。');
	};

	const reload = async () => {
		flashServiceWriting();
		const result = await actions.reloadPlugins();
		await refresh();
		if (result.ok) flashServiceSaved();
		else flashServiceFailed();
	};

	const remove = async (plugin: PluginManifest) => {
		if (plugin.source !== 'user') return;
		const ok = await confirmMsgbox(
			'删除插件',
			`确定要删除插件「${plugin.name}」吗？它提供的 ${plugin.modes.length} 个模式会一起失效。\n插件目录会被移到 ~/.mindthegap-harness/plugins-trash/，需要时可以还原。`,
			'删除',
		);
		if (!ok) return;
		flashServiceWriting();
		const result = await deletePlugin(plugin.id);
		await refresh();
		if (result.ok) {
			flashServiceSaved();
		} else {
			flashServiceFailed();
			void alertMsgbox('删除失败', result.error ?? '插件没能删除（Service 可能还跑着旧版本）。');
		}
	};

	return (
		<div class={common.page}>
			<PageHeader
				title="插件与模式"
				badge={`${plugins().length} 个插件 · ${plugins().reduce((n, p) => n + p.modes.length, 0)} 个模式`}
				actions={
					<>
						<ffbox-button size="small" onclick={openPluginsDir}>打开插件目录</ffbox-button>
						<ffbox-button type="primary" size="small" onclick={() => void reload()}>重新加载全部</ffbox-button>
					</>
				}
				// tip="插件来自应用内置 plugins/ 与用户目录 ~/.mindthegap-harness/plugins/。点「查看模式」展开一个插件，里面的模式只读；同名模式以用户插件为准，内置的那条会标记「被用户插件覆盖」。模式配置就是插件目录里的 mode.json，改动后重新加载生效。"
			/>

			<div class={common.tableWrap}>
				<table class={common.table}>
					<thead>
						<tr>
							<th style={{ width: '30%' }}>插件</th>
							<th style={{ width: '12%' }}>来源</th>
							<th style={{ width: '14%' }}>模式</th>
							<th style={{ width: '18%' }}>状态</th>
							<th style={{ width: '26%', 'text-align': 'right' }}>操作</th>
						</tr>
					</thead>
					<tbody>
						<For each={plugins()}>
							{(plugin) => {
								const isUser = () => plugin.source === 'user';
								const status = () => statusOf(plugin);
								return (
									<>
										<tr classList={{ [common.tableOpen]: openId() === plugin.id }}>
											<td>
												<div class={common.tableStrong} title={plugin.dir}>{plugin.name}</div>
												<div class={`${common.tableSub} ${common.tableMono}`}>{plugin.id}</div>
											</td>
											<td><span class={common.badge}>{isUser() ? '用户' : '内置'}</span></td>
											<td>
												<div class={common.tableStrong}>{plugin.modes.length} 个</div>
												{/* <div class={common.tableSub}>点右侧「查看模式」</div> */}
											</td>
											<td><StatusText kind={status().kind} dot>{status().text}</StatusText></td>
											<td>
												<div class={common.tableActions}>
													<ffbox-button
														type="noBg"
														size="small"
														onclick={() => setOpenId(openId() === plugin.id ? null : plugin.id)}
													>{openId() === plugin.id ? '收起' : '详情'}</ffbox-button>
													<ffbox-button
														type="noBg"
														size="small"
														prop:disabled={!plugin.dir}
														title={plugin.dir ?? '插件目录未知'}
														onclick={() => { if (plugin.dir) void shell.openPath(plugin.dir); }}
													>打开文件夹</ffbox-button>
													<ffbox-button
														type="danger"
														size="small"
														prop:disabled={!isUser()}
														title={isUser() ? '移到回收目录' : '内置插件不能删除'}
														onclick={() => void remove(plugin)}
													>🗑️</ffbox-button>
												</div>
											</td>
										</tr>
									<ExpandRow when={openId() === plugin.id}>
										{() => <ModeDashboard plugin={plugin} modes={modesOf(plugin)} />}
									</ExpandRow>
									</>
								);
							}}
						</For>
					</tbody>
				</table>
				<Show when={plugins().length === 0}>
					<div class={common.tableEmpty}>还没有加载到插件。点右上角「重新加载全部」重新扫描插件目录。</div>
				</Show>
			</div>

			<Show when={state.pluginErrors.length > 0}>
				<div class={`${common.notice} ${common.noticeError}`}>
					<For each={state.pluginErrors}>
						{(err) => <div>[{err.level}] {[err.pluginId, err.modeId, err.agentId].filter(Boolean).join('/')} {err.message}</div>}
					</For>
				</div>
			</Show>
		</div>
	);
}

/** 展开区：统计卡 + 模式卡片网格。整块只读，没有任何编辑入口 */
function ModeDashboard(props: { plugin: PluginManifest; modes: ModeInfo[] }) {
	const totalAgents = () => props.modes.reduce((n, m) => n + m.agentCount, 0);
	const rootAgentCount = () => new Set(props.modes.map((m) => m.rootAgent)).size;
	const overrideCount = () => props.modes.filter((m) => m.overridden || m.winsOverride).length;
	const statusOfMode = (mode: ModeInfo) => mode.winsOverride
		? { className: styles.cardInfo, text: '覆盖生效' }
		: mode.overridden
			? { className: styles.cardWarn, text: '被用户插件覆盖' }
			: { className: '', text: '正常' };

	return (
		<div class={styles.dashboard}>
			<div class={styles.dashHead}>
				<div class={styles.dashTitle}>
					{props.plugin.name}
					<InfoIcon tip="模式定义在插件目录的 mode.json 里，这里只读。改动文件后点页头「重新加载全部」生效；同名模式以用户插件为准。" />
				</div>
				<span class={styles.dashTag}>只读 · {props.modes.length} 个模式</span>
			</div>

			<div class={styles.dashStats}>
				<div class={styles.stat}>
					<div class={styles.statValue}>{props.modes.length}</div>
					<div class={styles.statLabel}>模式</div>
				</div>
				<div class={styles.stat}>
					<div class={styles.statValue}>{totalAgents()}</div>
					<div class={styles.statLabel}>Agent 总数</div>
				</div>
				<div class={styles.stat}>
					<div class={styles.statValue}>{rootAgentCount()}</div>
					<div class={styles.statLabel}>根 Agent</div>
				</div>
				<div class={styles.stat}>
					<div class={styles.statValue}>{overrideCount()}</div>
					<div class={styles.statLabel}>覆盖关系</div>
				</div>
			</div>

			<div class={styles.dashGrid}>
				<For each={props.modes}>
					{(mode) => {
						const status = statusOfMode(mode);
						return (
							<div
								class={`${styles.card} ${status.className}`}
								title={`${mode.name} · ${mode.id} · ${status.text}`}
							>
								<div class={styles.cardTop}>
									<span class={styles.cardName}>{mode.name}</span>
									<span class={styles.cardDot} />
								</div>
								<div class={styles.cardId}>{mode.id}</div>
								<div class={styles.cardFoot}>
									<span class={styles.cardChip} title={`根 Agent：${mode.rootAgent}`}>{mode.rootAgent}</span>
									<span class={styles.cardCount}>
										<strong>{mode.agentCount}</strong><span>Agent</span>
									</span>
								</div>
							</div>
						);
					}}
				</For>
			</div>
		</div>
	);
}
