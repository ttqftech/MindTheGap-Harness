/**
 * gaprag 管理界面的全部交互逻辑（原生 JS，无框架、无构建）。
 *
 * 背景：预处理是个人工活 —— 选文件、试切分、看命中效果，这些都发生在浏览器里。
 * 它与 MCP 那条链路共用同一套 /api/*，所以界面上测出的命中就是模型会拿到的东西。
 *
 * 做法：把「当前选中的文件」作为唯一编辑态，切分参数一改就重新预览；
 * 入库是逐文件串行请求（后端每次只处理一份文本），前端负责显示进度。
 *
 * 边界：不做任何向量计算，也不解析 PDF/图片 —— 只把纯文本原样交给后端。
 */

const state = {
	config: null,
	files: [], // { name, text, chars, indexed }
	activeFile: -1,
	collections: [],
	scopes: new Set(),
	searchToken: 0,
};

const $ = (id) => document.getElementById(id);

// #region 基础工具

async function api(path, options = {}) {
	const response = await fetch(path, {
		headers: { 'Content-Type': 'application/json' },
		...options,
	});
	const text = await response.text();
	let payload;
	try {
		payload = text ? JSON.parse(text) : {};
	} catch {
		throw new Error(`服务返回了非 JSON 内容（HTTP ${response.status}）`);
	}
	if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
	return payload;
}

let toastTimer = null;
function toast(message, kind = '') {
	const el = $('toast');
	el.textContent = message;
	el.className = `toast ${kind}`;
	el.hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => (el.hidden = true), kind === 'bad' ? 6000 : 2600);
}

function setState(id, message, kind = '') {
	const el = $(id);
	el.textContent = message;
	el.className = `state ${kind}`;
}

/** 把按钮锁住跑异步任务，避免用户连点生成两份一样的库 */
async function withBusy(button, label, task) {
	const original = button.textContent;
	button.disabled = true;
	button.textContent = label;
	try {
		return await task();
	} finally {
		button.disabled = false;
		button.textContent = original;
	}
}

function escapeHtml(text) {
	return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

/** 命中高亮：整串匹配就整串标，太长（>60 字）就不标，免得整段变黄 */
function highlight(text, query) {
	const safe = escapeHtml(text);
	const q = String(query ?? '').trim();
	if (!q || q.length > 60) return safe;
	const pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
	return safe.replace(pattern, (match) => `<mark>${match}</mark>`);
}

// #endregion

// #region 配置

async function loadConfig() {
	const { config, dataDir } = await api('/api/config');
	state.config = config;

	$('format').value = config.format ?? 'ollama';
	$('baseUrl').value = config.baseUrl ?? '';
	$('model').value = config.model ?? '';
	$('apiKey').value = config.apiKey ? '••••••••' : '';

	$('endpoint').textContent = `MCP: ${location.origin}/mcp`;
	$('mcpUrl').textContent = `${location.origin}/mcp`;
	$('dataDir').textContent = `数据目录 ${dataDir}`;
	$('dataDirFoot').textContent = dataDir;
}

async function saveConfig({ silent = false } = {}) {
	const keyInput = $('apiKey');
	// 留空 = 保持原值（界面上显示的是掩码，不能把掩码写回去）
	const apiKey = keyInput.value === '••••••••' ? undefined : keyInput.value;

	const body = {
		format: $('format').value,
		baseUrl: $('baseUrl').value.trim(),
		model: $('model').value.trim(),
	};
	if (apiKey !== undefined) body.apiKey = apiKey;

	const { config } = await api('/api/config', { method: 'POST', body: JSON.stringify(body) });
	state.config = config;
	if (!silent) toast('配置已保存');
	return config;
}

async function testConfig() {
	await withBusy($('btnTestConfig'), '测试中…', async () => {
		try {
			await saveConfig({ silent: true });
			const result = await api('/api/config/test', { method: 'POST', body: '{}' });
			setState('configState', `连通 · ${result.dim} 维 · ${result.elapsedMs} ms`, 'ok');
		} catch (err) {
			setState('configState', err.message, 'bad');
		}
	});
}

async function listModels() {
	await withBusy($('btnListModels'), '读取中…', async () => {
		try {
			const { models, error } = await api('/api/models');
			if (error) throw new Error(error);
			$('modelOptions').innerHTML = models
				.map((item) => `<option value="${escapeHtml(item.name)}">${(item.size / 1024 / 1024 / 1024).toFixed(2)} GB</option>`)
				.join('');
			toast(`读到 ${models.length} 个模型，点模型名输入框可以选`);
		} catch (err) {
			toast(`读取模型列表失败：${err.message}`, 'bad');
		}
	});
}

// #endregion

// #region 文件读取

/** 优先严格 UTF-8；失败退 GBK（Windows 上的老笔记多半是）；再不行宽松 UTF-8 */
function decodeBuffer(buffer) {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
	} catch {
		try {
			return new TextDecoder('gbk').decode(buffer);
		} catch {
			return new TextDecoder('utf-8').decode(buffer);
		}
	}
}

async function addFiles(fileList) {
	const picked = Array.from(fileList);
	if (picked.length === 0) return;

	for (const file of picked) {
		// 同一文件重复选入时替换旧的，避免两份同名不同内容
		const buffer = await file.arrayBuffer();
		const text = decodeBuffer(buffer);
		const existing = state.files.findIndex((item) => item.name === file.name);
		const entry = { name: file.name, text, chars: text.length, indexed: false };
		if (existing >= 0) state.files[existing] = entry;
		else state.files.push(entry);
	}

	// 新导入的自动成为预览目标
	state.activeFile = state.files.length - 1;
	renderFiles();
	clearPreview();
}

function renderFiles() {
	const list = $('fileList');
	if (state.files.length === 0) {
		list.innerHTML = '<li class="empty">还没有选择文件</li>';
		return;
	}

	list.innerHTML = state.files
		.map(
			(file, index) => `
			<li data-index="${index}" class="${index === state.activeFile ? 'active' : ''}">
				<span class="name">${escapeHtml(file.name)}</span>
				<span class="size">${file.chars.toLocaleString()} 字${file.indexed ? ' · 已入库' : ''}</span>
			</li>`,
		)
		.join('');

	for (const item of list.querySelectorAll('li[data-index]')) {
		item.onclick = () => {
			state.activeFile = Number(item.dataset.index);
			renderFiles();
			clearPreview();
		};
	}
}

/** 当前要处理的内容：勾了「粘贴文本」就用文本框，否则用选中的文件 */
function currentText() {
	if ($('usePaste').checked) return { text: $('pasteText').value, name: '直接粘贴的文本' };
	const file = state.files[state.activeFile];
	return file ? { text: file.text, name: file.name } : { text: '', name: '' };
}

// #endregion

// #region 切分预览

function chunkOptions() {
	const strategy = document.querySelector('input[name="strategy"]:checked').value;
	if (strategy === 'markdown') {
		return {
			strategy,
			maxLevel: Number($('maxLevel').value),
			maxSize: Number($('maxSize').value),
		};
	}
	return { strategy, size: Number($('size').value), overlap: Number($('overlap').value) };
}

function clearPreview() {
	$('previewList').innerHTML = '';
	$('previewStats').hidden = true;
}

async function preview() {
	const { text } = currentText();
	if (!text.trim()) return toast('还没有内容可切分', 'bad');

	await withBusy($('btnPreview'), '切分中…', async () => {
		try {
			const result = await api('/api/preview', {
				method: 'POST',
				body: JSON.stringify({ text, ...chunkOptions() }),
			});
			renderPreview(result);
		} catch (err) {
			toast(`预览失败：${err.message}`, 'bad');
		}
	});
}

function renderPreview(result) {
	$('previewStats').hidden = false;
	$('previewStats').innerHTML = `
		<span>总字符 <b>${result.chars.toLocaleString()}</b></span>
		<span>切片数 <b>${result.total}</b></span>
		<span>平均长度 <b>${result.avgChars}</b></span>
		<span>最短 <b>${result.minChars}</b> · 最长 <b>${result.maxChars}</b></span>
		${result.total > result.shown ? `<span>仅展示前 ${result.shown} 条</span>` : ''}`;

	$('previewList').innerHTML = result.chunks
		.map(
			(chunk) => `
			<li>
				<div class="head">
					<span>#${chunk.index + 1}</span>
					<span>${chunk.chars} 字</span>
					${chunk.heading ? `<span>${escapeHtml(chunk.heading)}</span>` : ''}
				</div>
				<div class="body">${escapeHtml(chunk.text)}</div>
			</li>`,
		)
		.join('');

	for (const body of $('previewList').querySelectorAll('.body')) {
		body.onclick = () => body.classList.toggle('open');
	}
}

// #endregion

// #region 入库

async function indexDocuments() {
	const targets = $('usePaste').checked
		? [currentText()]
		: state.files.map((file) => ({ text: file.text, name: file.name }));

	if (targets.length === 0 || targets.every((target) => !target.text.trim())) {
		return toast('还没有可入库的内容', 'bad');
	}

	const options = chunkOptions();
	const busy = $('btnIndex');

	await withBusy(busy, '处理中…', async () => {
		let done = 0;
		let failed = 0;
		let replaced = 0;

		for (const target of targets) {
			if (!target.text.trim()) continue;
			done++;
			setState('indexState', `(${done}/${targets.length}) 正在向量化 ${target.name}…`);

			try {
				const result = await api('/api/index', {
					method: 'POST',
					body: JSON.stringify({
						text: target.text,
						sourceName: target.name,
						// 名字取文件名去掉扩展名，列表里更好认
						name: target.name.replace(/\.[^.]+$/, ''),
						...options,
					}),
				});
				if (result.replaced > 0) replaced++;
				const entry = state.files.find((file) => file.name === target.name);
				if (entry) entry.indexed = true;
			} catch (err) {
				failed++;
				console.error('[gaprag] 入库失败', target.name, err);
				setState('indexState', `${target.name} 失败：${err.message}`, 'bad');
			}
		}

		renderFiles();
		await loadCollections();
		if (failed === 0) {
			const note = replaced > 0 ? `（${replaced} 份替换了同名的旧版本）` : '';
			setState('indexState', `完成，${done} 份已入库${note}`, 'ok');
			toast(`已入库 ${done} 份`);
		} else {
			setState('indexState', `完成，${done - failed} 份成功 / ${failed} 份失败`, 'warn');
		}
	});
}

// #endregion

// #region 知识库管理

async function loadCollections() {
	const { collections } = await api('/api/collections');
	state.collections = collections;
	renderCollections();
	renderScopes();
}

function formatTime(timestamp) {
	if (!timestamp) return '';
	const date = new Date(timestamp);
	return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(
		date.getMinutes(),
	).padStart(2, '0')}`;
}

function renderCollections() {
	const list = $('collectionList');
	if (state.collections.length === 0) {
		list.innerHTML = '<li class="empty">还没有知识库，左侧导入文件并生成向量即可</li>';
		return;
	}

	list.innerHTML = state.collections
		.map(
			(meta) => `
			<li>
				<div class="top">
					<span class="name" title="${escapeHtml(meta.sourceName)}">${escapeHtml(meta.name)}</span>
					<span class="actions">
						<button class="tiny" data-view="${meta.id}">查看切片</button>
						<button class="tiny danger" data-del="${meta.id}">删除</button>
					</span>
				</div>
				<div class="meta">
					<span>${meta.chunkCount} 片段</span>
					<span>${meta.chars.toLocaleString()} 字</span>
					<span>${meta.dim} 维</span>
					<span>${escapeHtml(meta.model)}</span>
					<span>${meta.strategy === 'markdown' ? '按标题' : '按长度'}</span>
					<span>${formatTime(meta.createdAt)}</span>
				</div>
			</li>`,
		)
		.join('');

	for (const button of list.querySelectorAll('[data-view]')) {
		button.onclick = () => viewCollection(button.dataset.view);
	}
	for (const button of list.querySelectorAll('[data-del]')) {
		button.onclick = () => removeCollection(button.dataset.del);
	}
}

async function viewCollection(id) {
	const panel = $('collectionDetail');
	if (panel.dataset.open === id) {
		panel.hidden = true;
		panel.dataset.open = '';
		return;
	}

	try {
		const { meta, chunks } = await api(`/api/collections/${encodeURIComponent(id)}`);
		panel.hidden = false;
		panel.dataset.open = id;
		panel.innerHTML = `
			<h3>${escapeHtml(meta.name)} · 前 ${chunks.length} 个切片</h3>
			${chunks
				.map(
					(chunk) => `
				<div class="chunk">
					<div class="chunkHead">#${chunk.index + 1} · ${chunk.chars} 字${chunk.heading ? ` · ${escapeHtml(chunk.heading)}` : ''}</div>
					<div class="chunkBody">${escapeHtml(chunk.text)}</div>
				</div>`,
				)
				.join('')}`;
		for (const body of panel.querySelectorAll('.chunkBody')) {
			body.onclick = () => body.classList.toggle('open');
		}
	} catch (err) {
		toast(`读取失败：${err.message}`, 'bad');
	}
}

async function removeCollection(id) {
	const meta = state.collections.find((item) => item.id === id);
	if (!window.confirm(`确定删除知识库「${meta?.name ?? id}」？切片和向量都会一起删掉。`)) return;

	try {
		await api(`/api/collections/${encodeURIComponent(id)}`, { method: 'DELETE' });
		state.scopes.delete(id);
		$('collectionDetail').hidden = true;
		await loadCollections();
		toast('已删除');
	} catch (err) {
		toast(`删除失败：${err.message}`, 'bad');
	}
}

// #endregion

// #region 检索

function renderScopes() {
	const box = $('searchScopes');
	$('scopeSummary').textContent =
		state.scopes.size === 0 ? '检索范围：全部知识库' : `检索范围：已选 ${state.scopes.size} 个知识库`;

	if (state.collections.length === 0) {
		box.innerHTML = '<span class="dim">还没有知识库</span>';
		return;
	}
	box.innerHTML = state.collections
		.map(
			(meta) => `<label class="check">
				<input type="checkbox" data-scope="${meta.id}" ${state.scopes.has(meta.id) ? 'checked' : ''}>
				<span>${escapeHtml(meta.name)}</span>
			</label>`,
		)
		.join('');

	for (const input of box.querySelectorAll('[data-scope]')) {
		input.onchange = () => {
			if (input.checked) state.scopes.add(input.dataset.scope);
			else state.scopes.delete(input.dataset.scope);
			$('scopeSummary').textContent =
				state.scopes.size === 0 ? '检索范围：全部知识库' : `检索范围：已选 ${state.scopes.size} 个知识库`;
		};
	}
}

async function runSearch() {
	const query = $('query').value.trim();
	if (!query) return toast('先输入要检索的内容', 'bad');

	// 连点两次时只认最后一次的结果，避免慢请求后到把新结果覆盖掉
	const token = ++state.searchToken;
	setState('searchState', '检索中…');
	$('searchResult').innerHTML = '';

	try {
		const result = await api('/api/search', {
			method: 'POST',
			body: JSON.stringify({
				query,
				topK: Number($('topK').value),
				score: Number($('minScore').value),
				collectionIds: state.scopes.size > 0 ? [...state.scopes] : null,
			}),
		});
		if (token !== state.searchToken) return;
		renderSearch(result);
	} catch (err) {
		if (token !== state.searchToken) return;
		setState('searchState', err.message, 'bad');
	}
}

function renderSearch(result) {
	if (result.hits.length === 0) {
		setState('searchState', `0 条命中（已检索 ${result.searched} 个知识库，候选 ${result.totalCandidates} 条被 score 阈值过滤）`, 'warn');
		$('searchResult').innerHTML = result.warnings.map((text) => `<div class="notice warn">${escapeHtml(text)}</div>`).join('');
		return;
	}

	setState('searchState', `命中 ${result.hits.length} 条 · 检索了 ${result.searched} 个知识库`, 'ok');

	$('searchResult').innerHTML =
		result.warnings.map((text) => `<div class="notice warn">${escapeHtml(text)}</div>`).join('') +
		result.hits
			.map(
				(hit) => `
			<div class="hit">
				<div class="hitHead">
					<span class="score">${hit.score.toFixed(3)}</span>
					<span class="source">${escapeHtml(hit.sourceName)}</span>
					${hit.heading ? `<span class="where">› ${escapeHtml(hit.heading)}</span>` : ''}
					<span class="where">片段 ${hit.chunkIndex + 1}/${hit.chunkCount}</span>
					<span class="where">${hit.collectionName}</span>
				</div>
				<div class="hitBody">${highlight(hit.text, result.query)}</div>
			</div>`,
			)
			.join('');

	for (const body of $('searchResult').querySelectorAll('.hitBody')) {
		body.onclick = () => body.classList.toggle('open');
	}
}

// #endregion

// #region 事件绑定与启动

function bindEvents() {
	$('btnSaveConfig').onclick = () => withBusy($('btnSaveConfig'), '保存中…', () => saveConfig()).catch((err) => toast(err.message, 'bad'));
	$('btnTestConfig').onclick = () => testConfig();
	$('btnListModels').onclick = () => listModels();

	// 文件选择与拖拽
	$('btnPick').onclick = () => $('fileInput').click();
	$('fileInput').onchange = async (event) => {
		await addFiles(event.target.files);
		event.target.value = '';
	};

	const dropZone = $('dropZone');
	dropZone.ondragover = (event) => {
		event.preventDefault();
		dropZone.classList.add('over');
	};
	dropZone.ondragleave = () => dropZone.classList.remove('over');
	dropZone.ondrop = async (event) => {
		event.preventDefault();
		dropZone.classList.remove('over');
		if (event.dataTransfer?.files?.length) await addFiles(event.dataTransfer.files);
	};

	$('usePaste').onchange = () => {
		const usingPaste = $('usePaste').checked;
		$('pasteText').hidden = !usingPaste;
		$('dropZone').hidden = usingPaste;
		$('fileList').hidden = usingPaste;
		clearPreview();
	};
	$('pasteText').hidden = true;

	// 切分策略：两种参数面板互斥
	for (const radio of document.querySelectorAll('input[name="strategy"]')) {
		radio.onchange = () => {
			const isMarkdown = document.querySelector('input[name="strategy"]:checked').value === 'markdown';
			$('sizeOptions').hidden = isMarkdown;
			$('markdownOptions').hidden = !isMarkdown;
			clearPreview();
		};
	}

	$('btnPreview').onclick = () => preview();
	$('btnIndex').onclick = () => indexDocuments();
	$('btnRefreshCollections').onclick = () => withBusy($('btnRefreshCollections'), '刷新中…', loadCollections).catch((err) => toast(err.message, 'bad'));

	$('btnSearch').onclick = () => runSearch();
	$('query').onkeydown = (event) => {
		if (event.key === 'Enter') runSearch();
	};
}

async function main() {
	bindEvents();
	try {
		await loadConfig();
		await loadCollections();
	} catch (err) {
		toast(`连接服务失败：${err.message}`, 'bad');
	}
	renderFiles();
}

main();

// #endregion
