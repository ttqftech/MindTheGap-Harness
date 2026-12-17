/* ==========================================================================
   用户管理 Tab — 服务端组。

   表格与「模型」页同款；改动即生效：用户名失焦 / 密码失焦 / 权限切换 /
   新增 / 删除都会立刻整份 PUT，校验不通过就不写入并在表格下方提示。
   规则照抄 FFBox：空用户名 = 管理员账号（不可改名 / 不可删除）；
   密码只存 SHA-256，输入框留空 = 不动；新用户默认无权限。
   ========================================================================== */

import { createSignal, For, onMount, Show } from 'solid-js';
import { createStore } from 'solid-js/store';
import { hasPermission } from '@mainview/stores';
import { PERMISSION_LABELS } from '@shared/agent';
import type { UserConfig } from '@shared/agent';
import { sha256Hex } from '@shared/sha256';
import { getUsers, setUsers as saveUsers } from '@mainview/bridges/agentBridge';
import { flashServiceWriting, flashServiceSaved, flashServiceFailed } from '@mainview/logic/settingsSaveFeedback';
import { PageHeader, StatusText } from './SettingsCommon';
import common from './SettingsCommon.module.css';

export function UsersTab() {
	const [users, setUserList] = createStore<UserConfig[]>([]);
	const [loading, setLoading] = createSignal(true);
	const [notice, setNotice] = createSignal<{ level: 'ok' | 'error'; text: string } | null>(null);

	const canEdit = () => hasPermission('userManagement');

	onMount(async () => {
		const list = await getUsers();
		setUserList(list.map((u) => ({ ...u, permissions: [...u.permissions] })));
		setLoading(false);
	});

	/** 密码输入框失焦：非空才算「改密码」，空则保持原样 */
	const applyPassword = (index: number, plain: string) => {
		if (!plain) return false;
		setUserList(index, 'passkey', sha256Hex(plain));
		return true;
	};

	const addUser = () => {
		let n = 1;
		while (users.some((u) => u.username === `user${n}`)) n++;
		setUserList(users.length, { username: `user${n}`, passkey: '', permissions: [] });
		void autoSave();
	};

	const removeUser = (index: number) => {
		setUserList((list) => list.filter((_, i) => i !== index));
		void autoSave();
	};

	const togglePermission = (index: number) => {
		const has = users[index].permissions.includes('userManagement');
		setUserList(index, 'permissions', has ? [] : ['userManagement']);
		void autoSave();
	};

	/** 改动即生效的整份 PUT；校验不过就只提示、不写入 */
	async function autoSave() {
		// 先做本地校验：空用户名只允许一个（= 管理员），重名会让登录找到第一个而「另一个永远登不上」
		const names = users.map((u) => u.username);
		if (names.filter((n) => n === '').length > 1) {
			setNotice({ level: 'error', text: '只允许一个空用户名的管理员账号 · 本次修改未写入' });
			return;
		}
		if (new Set(names).size !== names.length) {
			setNotice({ level: 'error', text: '用户名不能重复 · 本次修改未写入' });
			return;
		}
		if (names.some((n) => n !== n.trim())) {
			setNotice({ level: 'error', text: '用户名首尾不能有空格 · 本次修改未写入' });
			return;
		}

		setNotice(null);
		flashServiceWriting();
		const result = await saveUsers(JSON.parse(JSON.stringify(users)) as UserConfig[]);
		if (!result.ok) {
			flashServiceFailed();
			setNotice({ level: 'error', text: `保存失败：${result.error ?? '权限不足或网络错误'}` });
			return;
		}
		flashServiceSaved();
	}

	return (
		<div class={common.page}>
			<PageHeader
				title="用户"
				actions={
					<Show when={canEdit()}>
						<ffbox-button type="primary" size="small" onclick={addUser}>+ 添加用户</ffbox-button>
					</Show>
				}
				tip="空用户名 = 管理员（无密码时可空账号登录），不可改名也不可删除。密码只保存 SHA-256 摘要，界面不显示明文；改了自己的权限要重新登录才生效。"
			/>

			<Show when={loading()} fallback={
				<div class={common.tableWrap}>
					<table class={common.table}>
						<thead>
							<tr>
								<th style={{ width: '22%' }}>用户名</th>
								<th style={{ width: '25%' }}>密码</th>
								<th style={{ width: '21%' }}>权限</th>
								<th style={{ width: '16%' }}>状态</th>
								<th style={{ width: '16%', 'text-align': 'right' }}>操作</th>
							</tr>
						</thead>
						<tbody>
							<For each={users}>
								{(user, index) => {
									const isAdmin = () => user.username === '';
									return (
										<tr>
											<td>
												<Show
													when={!isAdmin()}
													fallback={<span class={common.tableMuted}>（管理员）</span>}
												>
													<input
														class={common.input}
														value={user.username}
														disabled={!canEdit()}
														oninput={(e) => setUserList(index(), 'username', e.currentTarget.value)}
														onchange={() => void autoSave()}
													/>
												</Show>
											</td>
											<td>
												<div class={common.inlineControls}>
													<input
														class={common.input}
														type="password"
														placeholder={user.passkey ? '已设置 · 留空不改' : '未设置'}
														disabled={!canEdit()}
														onblur={(e) => {
															const changed = applyPassword(index(), e.currentTarget.value);
															e.currentTarget.value = '';
															if (changed) void autoSave();
														}}
													/>
													<Show when={canEdit() && user.passkey}>
														<ffbox-button size="small" type="noBg" onclick={() => {
															setUserList(index(), 'passkey', '');
															void autoSave();
														}}>
															×
														</ffbox-button>
													</Show>
												</div>
											</td>
											<td>
												<label class={common.inlineControls}>
													<input
														type="checkbox"
														checked={user.permissions.includes('userManagement')}
														disabled={!canEdit()}
														onchange={() => togglePermission(index())}
													/>
													<span class={common.tableMuted}>
														{user.permissions.includes('userManagement') ? PERMISSION_LABELS.userManagement : '无权限'}
													</span>
												</label>
											</td>
											<td>
												<Show
													when={isAdmin()}
													fallback={<StatusText kind="muted" dot>可编辑</StatusText>}
												>
													<StatusText kind="ok" dot>内置账号</StatusText>
												</Show>
											</td>
											<td>
												<div class={common.tableActions}>
													<Show when={canEdit() && !isAdmin()}>
														<ffbox-button size="small" type="danger" onclick={() => removeUser(index())}>
															🗑️
														</ffbox-button>
													</Show>
												</div>
											</td>
										</tr>
									);
								}}
							</For>
						</tbody>
					</table>
					<Show when={users.length === 0}>
						<div class={common.tableEmpty}>还没有用户。点右上角「+ 添加用户」开始。</div>
					</Show>
				</div>
			}>
				<div class={common.tableEmpty}>正在读取用户列表…</div>
			</Show>

			<Show when={notice()}>
				<div class={`${common.notice}${notice()!.level === 'error' ? ` ${common.noticeError}` : ''}`}>
					{notice()!.text}
				</div>
			</Show>
			<Show when={!canEdit()}>
				<div class={common.notice}>当前账号没有「用户管理」权限，只能查看。</div>
			</Show>
		</div>
	);
}
