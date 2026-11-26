/* ==========================================================================
   MCP Tab — 服务端组。
   列表与「模型」页共用同一张表；点「编辑」就在当前行下方展开详细配置，
   点「+ 添加服务器」在表尾插入一行并展开，不跳页、不整页替换。
   编辑器复用 Section + Row 骨架；说明文字收进 ⓘ tooltip。
   ========================================================================== */

import { createSignal, For, Show } from 'solid-js';
import { createStore } from 'solid-js/store';
import { state, actions } from '@mainview/stores';
import type { McpServerConfig, McpToolInfo } from '@shared/agent';
import { confirmMsgbox, alertMsgbox } from '@mainview/bridges/ffboxBridge';
import { testMcpServer } from '@mainview/bridges/agentBridge';
import { flashServiceWriting, flashServiceSaved, flashServiceFailed } from '@mainview/logic/settingsSaveFeedback';
import { PageHeader, Section, Row, ExpandRow, StatusText, toMenuItems, labelOf } from './SettingsCommon';
import common from './SettingsCommon.module.css';
import styles from './McpTab.module.css';

const MCP_TRANSPORT_OPTIONS = [
	{ value: 'stdio', label: 'stdio（本地子进程）' },
	{ value: 'http', label: 'http（Streamable HTTP）' },
] as const;

/** 某一台 MCP 服务器当前的运行态（可能还没连上，不存在于 mcpStatus 里） */
function statusOf(id: string) {
	return state.mcpStatus.find((s) => s.id === id);
}

export function McpTab() {
	const [editing, setEditing] = createSignal<McpServerConfig | null>(null);
	const [testing, setTesting] = createSignal(false);
	const [testResult, setTestResult] = createSignal<{
		ok: boolean;
		message: string;
		tools: McpToolInfo[];
	} | null>(null);

	const startAdd = () => {
		setEditing({
			id: '',
			name: '新 MCP 服务器',
			enabled: true,
			transport: 'stdio',
			command: 'node',
			args: [],
			env: {},
		});
		setTestResult(null);
	};

	const startEdit = (server: McpServerConfig) => {
		setEditing(JSON.parse(JSON.stringify(server)) as McpServerConfig);
		setTestResult(null);
	};

	const handleSave = async () => {
		const s = editing();
		if (!s) return;
		if (s.transport === 'stdio' && !s.command?.trim()) {
			void alertMsgbox('无法保存', 'stdio 传输必须填写启动命令（如 node / npx / python）。');
			return;
		}
		if (s.transport === 'http' && !s.url?.trim()) {
			void alertMsgbox('无法保存', 'http 传输必须填写服务器地址。');
			return;
		}

		flashServiceWriting();
		if (s.id) actions.updateMcpServer(s.id, s);
		else actions.addMcpServer(s);
		// 新增/修改后立刻让后端重连，不用等 debounce
		const ok = await actions.flushMcpServers();
		if (ok) flashServiceSaved();
		else flashServiceFailed();
		setEditing(null);
	};

	const handleReset = async () => {
		const ok = await confirmMsgbox(
			'重置 MCP 服务器',
			'将恢复为内置的示例配置，你自己添加的服务器会被移除。确定继续吗？',
			'重置',
		);
		if (!ok) return;
		setEditing(null);
		flashServiceWriting();
		await actions.resetMcpServers();
		flashServiceSaved();
	};

	const handleDelete = async (s: McpServerConfig) => {
		const ok = await confirmMsgbox('删除 MCP 服务器', `确定要删除「${s.name}」吗？`, '删除');
		if (!ok) return;
		if (editing()?.id === s.id) setEditing(null);
		flashServiceWriting();
		actions.removeMcpServer(s.id);
		await actions.flushMcpServers();
		flashServiceSaved();
	};

	const handleToggle = async (id: string, enabled: boolean) => {
		flashServiceWriting();
		actions.setMcpServerEnabled(id, enabled);
		await actions.flushMcpServers();
		flashServiceSaved();
	};

	const handleTest = async () => {
		const s = editing();
		if (!s) return;
		setTesting(true);
		setTestResult(null);
		const result = await testMcpServer(s);
		setTestResult({
			ok: result.ok,
			message: result.ok
				? `连接成功${result.serverInfo?.name ? `，服务器：${result.serverInfo.name}` : ''}`
				: `连接失败：${result.error}`,
			tools: result.tools,
		});
		setTesting(false);
	};

	/** 编辑面板（表格里的展开行 / 新增行各挂一份，两者不会同时出现） */
	const editor = () => (
		<McpEditor
			server={editing()!}
			onChange={setEditing}
			onSave={() => void handleSave()}
			onCancel={() => setEditing(null)}
			onTest={() => void handleTest()}
			testing={testing()}
			testResult={testResult()}
		/>
	);
	const isAdding = () => !!editing() && editing()!.id === '';

	return (
		<div class={common.page}>
			<PageHeader
				title="MCP 服务器"
				actions={
					<>
						<ffbox-button size="small" onclick={() => void actions.refreshMcpStatus()}>刷新状态</ffbox-button>
						<ffbox-button size="small" onclick={() => void handleReset()}>重置为默认</ffbox-button>
						<ffbox-button type="primary" size="small" onclick={startAdd}>+ 添加服务器</ffbox-button>
					</>
				}
				tip="接入后，服务器提供的工具会以 mcp__服务器名__工具名 的形式出现在 Agent 的工具列表里；模型能不能看到它们由模式 mode.json 的 mcp 策略（none / all / 工具名数组）决定。"
			/>

			<div class={common.tableWrap}>
				<table class={common.table}>
					<thead>
						<tr>
							<th style={{ width: '18%' }}>状态 · 启用</th>
							<th style={{ width: '18%' }}>名称</th>
							<th style={{ width: '12%' }}>传输</th>
							<th style={{ width: '36%' }}>命令 / 地址 · 工具</th>
							<th style={{ width: '16%', 'text-align': 'right' }}>操作</th>
						</tr>
					</thead>
					<tbody>
						<For each={state.mcpServers}>
							{(s) => {
								const st = () => statusOf(s.id);
								const connected = () => !!st()?.connected;
								return (
									<>
										<tr classList={{ [common.tableOpen]: editing()?.id === s.id }}>
											<td>
												<div class={common.inlineControls}>
													<StatusText kind={!s.enabled ? 'muted' : connected() ? 'ok' : 'error'} dot>
														{connected() ? '已连接' : '未连接'} · {s.enabled ? '已启用' : '已停用'}
													</StatusText>
													<ffbox-switch
														prop:checked={s.enabled}
														onchange={(e) => void handleToggle(s.id, e.detail)}
													/>
												</div>
											</td>
											<td><div class={common.tableStrong}>{s.name}</div></td>
											<td><span class={common.badge}>{s.transport}</span></td>
											<td>
												<div class={`${common.tableUrl} ${common.tableMono}`}>
													{s.transport === 'stdio' ? `${s.command} ${(s.args ?? []).join(' ')}` : s.url}
												</div>
												<div class={common.tableSub}>{st()?.tools.length ?? 0} 个工具</div>
											</td>
											<td>
												<div class={common.tableActions}>
													<ffbox-button
														size="small"
														type="noBg"
														onclick={() => editing()?.id === s.id ? setEditing(null) : startEdit(s)}
													>{editing()?.id === s.id ? '收起' : '编辑'}</ffbox-button>
													<ffbox-button size="small" type="danger" onclick={() => void handleDelete(s)}>🗑️</ffbox-button>
												</div>
											</td>
										</tr>
										<ExpandRow when={editing()?.id === s.id}>{() => editor()}</ExpandRow>
									</>
								);
							}}
						</For>
					{/* 新增：表尾插一行占位，编辑面板就挂在它下面 */}
					<Show when={isAdding()}>
						<tr class={common.tableOpen}>
							<td><div class={common.tableStrong}>新 MCP 服务器</div></td>
							<td colspan={4}><div class={common.tableSub}>填好配置后点「添加」即可接入</div></td>
						</tr>
					</Show>
					<ExpandRow when={isAdding()}>{() => editor()}</ExpandRow>
					</tbody>
				</table>
				<Show when={state.mcpServers.length === 0 && !editing()}>
					<div class={common.tableEmpty}>还没有接入任何 MCP 服务器。点右上角「+ 添加服务器」开始。</div>
				</Show>
			</div>
		</div>
	);
}

function McpEditor(props: {
	server: McpServerConfig;
	onChange: (s: McpServerConfig) => void;
	onSave: () => void;
	onCancel: () => void;
	onTest: () => void;
	testing: boolean;
	testResult: { ok: boolean; message: string; tools: McpToolInfo[] } | null;
}) {
	const [local, setLocal] = createStore<{ server: McpServerConfig }>({
		server: JSON.parse(JSON.stringify(props.server)),
	});
	// args / env / launch.args 用文本编辑（数组结构在输入框里不方便），失焦时解析回填
	const [argsText, setArgsText] = createSignal((props.server.args ?? []).join('\n'));
	const [launchArgsText, setLaunchArgsText] = createSignal((props.server.launch?.args ?? []).join('\n'));
	const [envText, setEnvText] = createSignal(
		Object.entries(props.server.env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'),
	);

	const applyArgs = () => {
		setLocal('server', 'args', argsText().split('\n').map((l) => l.trim()).filter(Boolean));
	};
	const applyLaunchArgs = () => {
		setLocal('server', 'launch', 'args', launchArgsText().split('\n').map((l) => l.trim()).filter(Boolean));
	};
	const applyEnv = () => {
		const env: Record<string, string> = {};
		for (const line of envText().split('\n')) {
			const idx = line.indexOf('=');
			if (idx <= 0) continue;
			env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
		}
		setLocal('server', 'env', env);
	};
	// 保存/测试前确保文本里的改动已同步进对象
	const flush = () => { applyArgs(); applyEnv(); applyLaunchArgs(); };
	const commit = (run: () => void) => {
		flush();
		props.onChange(JSON.parse(JSON.stringify(local.server)) as McpServerConfig);
		run();
	};

	return (
		<div class={styles.inlineEditor}>
			<div class={styles.inlineEditorHead}>
				<div class={styles.inlineEditorTitle}>
					{local.server.id ? `编辑「${local.server.name}」` : '添加 MCP 服务器'}
				</div>
				<span class={styles.inlineEditorNote}>修改后点「{local.server.id ? '保存' : '添加'}」生效</span>
			</div>

			<Section title="基本信息" tip="名称会作为工具名前缀，建议以英文字母开头（如 sine），多数模型要求工具名只能含字母数字和下划线。">
				<Row label="名称">
					<ffbox-normal-input
						class={common.ffboxInput}
						prop:value={local.server.name}
						placeholder="我的 MCP 服务器"
						onchange={(e) => setLocal('server', 'name', e.detail)}
					/>
				</Row>
				<Row label="传输方式">
					<ffbox-dropdown-input
						class={common.ffboxDropdown}
						prop:list={toMenuItems(MCP_TRANSPORT_OPTIONS)}
						prop:text={labelOf(MCP_TRANSPORT_OPTIONS, local.server.transport)}
						prop:readonly={true}
						onchange={(e) => setLocal('server', 'transport', e.detail as McpServerConfig['transport'])}
					/>
				</Row>
			</Section>

			<Show when={local.server.transport === 'stdio'}>
				<Section title="stdio 启动" tip="例如 node / npx / python。Windows 上 npx、npm 等会自动补 .cmd 后缀。">
					<Row label="启动命令">
						<ffbox-normal-input
							class={common.ffboxInput}
							prop:value={local.server.command ?? ''}
							placeholder="node"
							onchange={(e) => setLocal('server', 'command', e.detail)}
						/>
					</Row>
					<Row label="参数（每行一个）">
						<textarea
							class={common.textarea}
							rows={3}
							value={argsText()}
							oninput={(e) => setArgsText(e.currentTarget.value)}
							onblur={applyArgs}
							placeholder={'D:\\mcp-servers\\sine\\index.js'}
						/>
					</Row>
					<Row label="环境变量（KEY=VALUE）">
						<textarea
							class={common.textarea}
							rows={2}
							value={envText()}
							oninput={(e) => setEnvText(e.currentTarget.value)}
							onblur={applyEnv}
							placeholder={'API_KEY=xxx'}
						/>
					</Row>
				</Section>
			</Show>

			<Show when={local.server.transport === 'http'}>
				<Section title="http 连接" tip="开启「由本应用启动进程」后，后端在启动时和每次调用前都会探测地址；探测不到就按下面的命令拉起进程，仍无响应则标记为未连通。">
					<Row label="服务器地址">
						<ffbox-normal-input
							class={common.ffboxInput}
							prop:value={local.server.url ?? ''}
							placeholder="http://localhost:3000/mcp"
							onchange={(e) => setLocal('server', 'url', e.detail)}
						/>
					</Row>
					<Row label="由本应用启动进程">
						<ffbox-switch
							prop:checked={!!local.server.launch}
							onchange={(e) => setLocal('server', 'launch', e.detail ? { command: 'node', args: [] } : undefined)}
						/>
					</Row>
					<Show when={local.server.launch}>
						<Row label="启动命令">
							<ffbox-normal-input
								class={common.ffboxInput}
								prop:value={local.server.launch?.command ?? ''}
								placeholder="node"
								onchange={(e) => setLocal('server', 'launch', 'command', e.detail)}
							/>
						</Row>
						<Row label="参数（每行一个）">
							<textarea
								class={common.textarea}
								rows={2}
								value={launchArgsText()}
								oninput={(e) => setLaunchArgsText(e.currentTarget.value)}
								onblur={applyLaunchArgs}
								placeholder={'D:\\mcp-servers\\tangent\\index.js'}
							/>
						</Row>
					</Show>
				</Section>
			</Show>

			<Section
				title="连接测试"
				action={<ffbox-button size="small" onclick={() => commit(props.onTest)}>{props.testing ? '测试中…' : '测试连接'}</ffbox-button>}
			>
				<Show when={props.testResult} fallback={<div class={common.tableEmpty}>还没测试过连接。</div>}>
					<div class={props.testResult?.ok ? styles.mcpHint : styles.mcpError}>
						{props.testResult?.ok ? '✓ ' : '✗ '}{props.testResult?.message}
					</div>
					<Show when={(props.testResult?.tools.length ?? 0) > 0}>
						<div class={styles.toolList}>
							<For each={props.testResult?.tools}>
								{(tool) => (
									<div class={styles.tool}>
										<div class={styles.name}>{tool.name}</div>
										<div class={styles.desc}>{tool.description}</div>
									</div>
								)}
							</For>
						</div>
					</Show>
				</Show>
			</Section>

			<div class={common.editorActions}>
				<ffbox-button type="primary" onclick={() => commit(props.onSave)}>
					{local.server.id ? '保存' : '添加'}
				</ffbox-button>
				<ffbox-button onclick={props.onCancel}>取消</ffbox-button>
			</div>
		</div>
	);
}
