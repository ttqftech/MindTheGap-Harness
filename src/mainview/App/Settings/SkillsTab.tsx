/* ==========================================================================
   技能 Tab — skill 目录与全局开关

   一屏看全 skill（目录 + 启用状态来自同一份 GET /api/skills）：
     - 目录：扫描两处 —— mindTheGap 目录（~/.mindthegap-harness/skills，应用自己的）
       和全局目录（~/.agents/skills，Agent Skills 行业规范、跨工具共享）。
       全局是只读共享资源，删除只针对 mindTheGap 目录。
       两处重名时两份都保留，全局那份 id 加 `g_` 前缀（见 loader）。
     - 开关：**全局**的（与会话无关），默认全开，只记禁用列表。
     - 列表只放摘要；点「详情」就地展开，按需取 SKILL.md 正文 + 脚本 / 参考文件清单。
       名称列在 name === id 时不再重复显示 id；来源列显示该 skill 自己的目录。
   触发器（按关键词自动激活）本轮不做。
   ========================================================================== */

import { createSignal, For, onMount, Show, type JSX } from 'solid-js';
import { createStore } from 'solid-js/store';
import { state, actions } from '@mainview/stores';
import type { SkillDefinition, SkillSummary } from '@shared/agent';
import { confirmMsgbox, alertMsgbox } from '@mainview/bridges/ffboxBridge';
import { getSkill, getSkills, reloadSkills, deleteSkill } from '@mainview/bridges/agentBridge';
import { shell } from '@mainview/bridges/localBridge';
import { flashServiceWriting, flashServiceSaved, flashServiceFailed } from '@mainview/logic/settingsSaveFeedback';
import { PageHeader, Section, ExpandRow } from './SettingsCommon';
import common from './SettingsCommon.module.css';
import styles from './SkillsTab.module.css';

export function SkillsTab() {
	const [refreshing, setRefreshing] = createSignal(false);
	/** 当前展开详情的 skill id（同时只展开一行，与模型页同口径） */
	const [openId, setOpenId] = createSignal<string | null>(null);

	const catalog = () => state.skillCatalog;

	const refresh = async () => {
		setRefreshing(true);
		await actions.refreshSkills();
		setRefreshing(false);
	};

	const reload = async () => {
		flashServiceWriting();
		setRefreshing(true);
		const result = await reloadSkills();
		await refresh();
		if (result.ok) flashServiceSaved();
		else flashServiceFailed();
	};

	const openMindthegapDir = () => {
		const d = catalog().mindthegapDir;
		if (d) void shell.openPath(d);
		else void alertMsgbox('没有 mindTheGap skill 目录', '目录在 ~/.mindthegap-harness/skills/，目前还没有放入任何 skill。');
	};

	const openGlobalDir = () => {
		const d = catalog().globalDir;
		if (d) void shell.openPath(d);
		else void alertMsgbox('没有全局 skill 目录', '全局目录在 ~/.agents/skills/（Agent Skills 行业规范）。');
	};

	/** 全局禁用集合（skill 默认全开，这里只记被关掉的） */
	const disabledSet = () => new Set(catalog().disabledSkills);
	/** 切换全局启用状态：勾选 = 启用（从禁用列表移除），取消 = 禁用（加进列表） */
	const toggleSkill = (id: string, enabled: boolean) => actions.setSkillDisabled(id, !enabled);

	const removeSkill = async (s: SkillSummary) => {
		const ok = await confirmMsgbox('删除 skill', `确定要删除「${s.name}」吗？文件会移到 skills-trash/ 目录，可以找回。`, '删除');
		if (!ok) return;
		flashServiceWriting();
		const result = await deleteSkill(s.id);
		if (result.ok) {
			setOpenId(null);
			await refresh();
			flashServiceSaved();
		} else {
			flashServiceFailed();
		}
	};

	onMount(() => {
		refresh();
	});

	return (
		<div class={common.page}>
			<PageHeader
				title="技能"
				badge={`${catalog().skills.length} 个 skill`}
				actions={
					<>
						<ffbox-button size="small" onclick={openMindthegapDir} prop:disabled={refreshing()} title="打开 mindTheGap skill 目录">
							打开 mindTheGap 目录
						</ffbox-button>
						<ffbox-button size="small" onclick={openGlobalDir} prop:disabled={refreshing()} title="打开全局 skill 目录（行业规范）">
							打开全局目录
						</ffbox-button>
						<ffbox-button type="primary" size="small" onclick={() => void reload()} prop:disabled={refreshing()}>
							{refreshing() ? '重新加载中…' : '重新加载全部'}
						</ffbox-button>
					</>
				}
				tip="Skill 是通用能力包（SKILL.md + 可选脚本/参考文件），与插件无关。默认全部启用，关掉只是全局禁用；点「详情」看正文与附带文件。"
			/>
			<div class={common.tableWrap}>
				<table class={common.table}>
					<thead>
						<tr>
							<th style={{ width: '180px' }}>名称</th>
							<th style={{ width: '110px' }}>启用</th>
							<th style={{ width: '100px' }}>来源</th>
							<th style={{ width: 'auto' }}>说明</th>
							<th style={{ width: '120px', 'text-align': 'right' }}>操作</th>
						</tr>
					</thead>
					<tbody>
						<For each={catalog().skills}>
							{(s) => {
								const enabled = () => !disabledSet().has(s.id);
								const isGlobal = () => s.source === 'global';
								const expanded = () => openId() === s.id;
								return (
									<>
										<tr classList={{ [common.tableOpen]: expanded() }}>
											<td>
												<div class={common.tableStrong}>{s.name}</div>
												<Show when={s.name !== s.id}>
													<div class={`${common.tableSub} ${common.tableMono}`}>{s.id}</div>
												</Show>
											</td>
											<td>
												<ffbox-switch prop:checked={enabled()} onchange={(e) => toggleSkill(s.id, e.detail)} />
											</td>
											<td>
												<span class={`${common.badge} ${isGlobal() ? '' : styles.badgeUser}`} title={s.dir}>
													{isGlobal() ? '全局' : 'mindTheGap'}
												</span>
											</td>
											<td>
												<div class={styles.tableDesc} title={s.description ?? ''}>
													{s.description ?? '（无说明）'}
												</div>
											</td>
											<td>
												<div class={common.tableActions}>
													<ffbox-button size="small" type="noBg" onclick={() => setOpenId(expanded() ? null : s.id)}>
														{expanded() ? '收起' : '详情'}
													</ffbox-button>
													<Show when={!isGlobal()}>
														<ffbox-button size="small" type="danger" onclick={() => void removeSkill(s)}>
															🗑️
														</ffbox-button>
													</Show>
												</div>
											</td>
										</tr>
										<ExpandRow when={expanded()} colSpan={5}>
											{() => <SkillDetail skill={s} />}
										</ExpandRow>
									</>
								);
							}}
						</For>
					</tbody>
				</table>
				<Show when={catalog().skills.length === 0}>
					<div class={common.tableEmpty}>还没有加载到 skill。点右上角「重新加载全部」重新扫描 skill 目录。</div>
				</Show>
			</div>
		</div>
	);
}

/** 展开行：按需取 SKILL.md 全文，显示正文 + 脚本 / 参考文件清单 */
function SkillDetail(props: { skill: SkillSummary }): JSX.Element {
	const [detail, setDetail] = createStore<{ loading: boolean; full: SkillDefinition | null; error: string }>({
		loading: true, full: null, error: '',
	});
	onMount(async () => {
		const full = await getSkill(props.skill.id);
		setDetail({ loading: false, full, error: full ? '' : '读取 SKILL.md 失败' });
	});

	return (
		<div class={styles.detail}>
			<Show when={detail.loading}>
				<div class={common.tableEmpty}>正在读取 SKILL.md…</div>
			</Show>
			<Show when={!detail.loading && detail.error}>
				<div class={common.tableEmpty}>{detail.error}</div>
			</Show>
			<Show when={detail.full}>
			{(full) => (
				<>
					<Section title="SKILL.md 正文" tip="这是模型通过 use_skill 工具按需读取的指令全文">
						<pre class={styles.detailBody}>{full().body || '（正文为空）'}</pre>
					</Section>
					<Show when={full().scripts.length > 0}>
						<Section title="可用脚本" tip="随 skill 附带的脚本，Agent 通过 shell 调用">
							<div class={styles.fileList}>
								<For each={full().scripts}>
									{(sc) => (
										<span class={styles.fileChip} title={sc.path}>
											<span class={styles.fileDot} />
											<span class={styles.fileName}>{sc.name}</span>
										</span>
									)}
								</For>
							</div>
						</Section>
					</Show>
					<Show when={full().references.length > 0}>
						<Section title="参考文件" tip="Agent 可按需读取的参考资料">
							<div class={styles.fileList}>
								<For each={full().references}>
									{(rf) => (
										<span class={`${styles.fileChip} ${styles.fileChipRef}`} title={rf}>
											<span class={styles.fileDot} />
											<span class={styles.fileName}>{rf}</span>
										</span>
									)}
								</For>
							</div>
						</Section>
					</Show>
				</>
			)}
			</Show>
		</div>
	);
}

/** 兼容老版本：保留导出名，避免其他地方按默认导入引用 */
export default SkillsTab;