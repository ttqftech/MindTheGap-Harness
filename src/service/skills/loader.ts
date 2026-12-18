/* ==========================================================================
   Skill 加载器 — MindTheGap-Harness

   装载**通用 skill 包**（SKILL.md + scripts/ + references/ + assets/）。
   ⚠️ Skill 与插件系统无关：插件是本项目私有的 mode/agent 格式，
      skill 是世界通用的 Agent Skills 格式，直接吃 SKILL.md，不需要转换。

   扫描两个目录（互不隶属，都是用户 home 下的绝对路径）：
     mindTheGap 目录：~/.mindthegap-harness/skills/<skillId>/SKILL.md（应用自己的数据目录）
     全局目录：      ~/.agents/skills/<skillId>/SKILL.md（行业规范，跨工具共享）
     重名（两处目录同名）：两份都保留 —— mindTheGap 那份沿用目录名，全局那份 id 加 `g_` 前缀。
   ⚠️ 全局目录是行业共享资源，本应用**只读**，删除只针对 mindTheGap 目录。
   ⚠️ skill 目录可以是符号链接 / Windows junction（别的工具把 skill 链过来），按目录对待。

   SKILL.md 结构：
     ---
     name: ...
     description: ...
     trigger:            # 可选，关键词；本轮只作为元数据暴露，不自动触发
       - foo
       - bar
     ---
     # 正文（Markdown）—— 给 Agent 的指令，原样注入提示词作用域。

   ⚠️ 正文是**变量值**注入 `{{instructions}}`，不会被模板引擎二次解析，
   所以正文里写 `{{ }}` 字面量不会被打扰（解析只发生在 prompt.md 模板上）。

   ⚠️ 不依赖任何 yaml 库：skill 的 frontmatter 只有「字符串值 + 字符串列表」两种形态，
   一个逐行解析器就够，也不给 Cottontail 增加打包负担。
   ========================================================================== */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, type Dirent } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import type { SkillDefinition } from '@shared/agent';

// #region 类型

export interface SkillLoadError {
	level: 'error' | 'warn';
	skillId?: string;
	message: string;
}

export interface LoadSkillsResult {
	skills: SkillDefinition[];
	errors: SkillLoadError[];
}

// #endregion

// #region 路径定位

/** mindTheGap 自己的 skill 目录（应用数据目录下，与 settings.json / conversations 同级） */
export function resolveMindthegapSkillsDir(): string {
	return join(homedir(), '.mindthegap-harness', 'skills');
}

/** 全局 skill 目录（Agent Skills 行业规范，跨工具共享；本应用只读） */
export function resolveGlobalSkillsDir(): string {
	return join(homedir(), '.agents', 'skills');
}

// #endregion

// #region SKILL.md 解析

const SKILL_FILE = 'SKILL.md';
const FRONTMATTER_DELIM = '---';

interface ParsedFrontmatter {
	name?: string;
	description?: string;
	trigger?: string[];
}

/**
 * 去掉字符串值最外层的成对引号（`"foo"` / `'foo'` → `foo`）。
 *
 * 行业规范的 SKILL.md 常把 name / description 写成带引号的 YAML 字符串，
 * 但值本身不该带引号 —— 否则列表里会显示成 `"human-gate"`，按名字匹配也会错。
 */
function unquote(v: string): string {
	if (v.length < 2) return v;
	const head = v[0];
	const tail = v[v.length - 1];
	if ((head === '"' || head === '\'') && tail === head) return v.slice(1, -1).trim();
	return v;
}

/**
 * 解析 SKILL.md 的 frontmatter（`---` … `---` 包起来的头块）+ 正文。
 *
 * 只支持 skill 需要的两种形态：
 *   key: value              字符串值（允许带成对引号，解析后剥掉）
 *   key:                    数组，下面每行一个 `- item`
 * 其它写法（嵌套对象、多行字符串）不支持，遇到就当字符串值原样留着 —— 不让整个 skill 加载失败。
 */
function parseSkillMd(content: string): { frontmatter: ParsedFrontmatter; body: string } {
	const lines = content.replace(/\r\n?/g, '\n').split('\n');
	const frontmatter: ParsedFrontmatter = {};
	let i = 0;

	if (lines[0]?.trim() === FRONTMATTER_DELIM) {
		let key: string | null = null;
		let j = 1;
		for (; j < lines.length; j++) {
			const line = lines[j];
			const trimmed = line.trim();
			if (trimmed === FRONTMATTER_DELIM) {
				// frontmatter 闭合
				i = j + 1;
				break;
			}
			if (!trimmed || trimmed.startsWith('#')) continue;

			// 列表项：当前挂在某个 key 下时才认（`- item`）
			if (trimmed.startsWith('-') && key) {
				const item = unquote(trimmed.slice(1).trim());
				if (item) ((frontmatter as Record<string, unknown>)[key] as string[]).push(item);
				continue;
			}
			// 顶层 key: value / key:
			const colon = line.indexOf(':');
			if (colon < 0) continue;
			const k = line.slice(0, colon).trim();
			const v = unquote(line.slice(colon + 1).trim());
			if (v) {
				// key: value
				(frontmatter as Record<string, unknown>)[k] = v;
				key = null;
			} else {
				// key:  → 下面跟列表项
				key = k;
				(frontmatter as Record<string, unknown>)[k] = [];
			}
		}
		// 处理最后一行还没闭合的情况：把已经收集的列表项收尾（不报错，见文件头「写坏了不抛错」的口径）
		const body = lines.slice(i).join('\n');
		const fm = frontmatter as unknown as {
			name?: string;
			description?: string;
			trigger?: string[];
		};
		return { frontmatter: fm, body };
	}

	// 没有 frontmatter：整份当正文，frontmatter 留空
	return { frontmatter: {}, body: content };
}

/** 逐行收集列表项（key: 之后的 `- item`）—— 由 parseSkillMd 内联处理，这里保留单测可读性 */
function parseListItems(lines: string[]): string[] {
	return lines
		.map((l) => l.trim())
		.filter((l) => l.startsWith('-'))
		.map((l) => l.slice(1).trim())
		.filter((l) => l.length > 0);
}

// #endregion

// #region 单个 skill 的读取

function readText(filePath: string): string | null {
	try {
		return readFileSync(filePath, 'utf-8');
	} catch {
		return null;
	}
}

function listDirEntries(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isFile() || e.isDirectory() || e.isSymbolicLink())
			.map((e) => e.name);
	} catch {
		return [];
	}
}

/**
 * 目录项是不是目录。
 *
 * readdir 的 Dirent 对符号链接 / Windows junction 只报「这是链接」，不报目标类型，
 * 所以链接要再 stat 一次（statSync 会跟随链接）。别的工具把 skill 链进 skills/ 时靠它兜住。
 */
function isDirEntry(parentDir: string, entry: Dirent): boolean {
	if (entry.isDirectory()) return true;
	if (!entry.isSymbolicLink()) return false;
	return statSync(join(parentDir, entry.name)).isDirectory();
}

/**
 * 扫描一个 skill 根目录下的全部 skill（每个子目录含 SKILL.md 的才算）。
 * 子目录名 = skill id；符号链接 / junction 指向的目录同样算数。
 */
function scanSkillDir(rootDir: string, source: 'mindthegap' | 'global', errors: SkillLoadError[]): SkillDefinition[] {
	if (!statSync(rootDir).isDirectory()) return [];
	const out: SkillDefinition[] = [];
	for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
		if (!isDirEntry(rootDir, entry)) continue;
		const skillDir = join(rootDir, entry.name);
		if (!existsSync(join(skillDir, SKILL_FILE))) continue;
		const def = loadSkillDefinition(entry.name, skillDir, source, errors);
		if (def) out.push(def);
	}
	return out;
}

/** 扫描一个 skill 目录，产出 SkillDefinition；读不到 SKILL.md 就返回 null 并记错 */
function loadSkillDefinition(skillId: string, skillDir: string, source: 'mindthegap' | 'global', errors: SkillLoadError[]): SkillDefinition | null {
	const skillMdPath = join(skillDir, SKILL_FILE);
	const raw = readText(skillMdPath);
	if (!raw) {
		errors.push({ level: 'error', message: `skill 缺少 SKILL.md: ${skillDir}` });
		return null;
	}

	const { frontmatter, body } = parseSkillMd(raw);

	// scripts/ 与 references/：只列目录里的条目，不读内容（按需读）
	const scriptsDir = join(skillDir, 'scripts');
	const referencesDir = join(skillDir, 'references');
	const scripts = listDirEntries(scriptsDir).map((name) => ({ name, path: `scripts/${name}` }));
	const references = listDirEntries(referencesDir).map((name) => `references/${name}`);

	const name = frontmatter.name?.trim() || skillId;
	const description = frontmatter.description?.trim();
	// trigger 可能是字符串（单值）或数组
	let trigger: string[] | undefined;
	const rawTrigger = frontmatter.trigger;
	if (typeof rawTrigger === 'string') {
		const parsed = parseListItems([rawTrigger]);
		trigger = parsed.length ? parsed : undefined;
	} else if (Array.isArray(rawTrigger)) {
		trigger = rawTrigger.map((t) => String(t)).map((t) => t.trim()).filter((t) => t.length > 0);
	}

	return {
		id: skillId,
		name,
		description,
		trigger,
		dir: skillDir,
		source,
		body: body.trim(),
		frontmatter: { name, description, trigger },
		scripts,
		references,
	};
}

// #endregion

// #region 扫描

/**
 * 加载全部 skill：先扫全局目录、再扫 mindTheGap 目录。
 *
 * 重名 id（两个目录里同名）不再互相覆盖，两份都保留：
 *   mindTheGap 那份沿用目录名（用户自己的东西，保持原名）
 *   全局那份改成 `g_<原名>`（只读共享资源，改名不伤它，也不影响本地 skill）
 * 被改过名的 skill 由 `skillLabel()` 在提示词里标出 id，模型据此区分同名条目。
 */
export function loadAllSkills(options: { knownSkillIds?: Set<string> } = {}): LoadSkillsResult {
	const errors: SkillLoadError[] = [];

	const globalDir = resolveGlobalSkillsDir();
	const globalSkills = scanSkillDir(globalDir, 'global', errors);

	const mindthegapDir = resolveMindthegapSkillsDir();
	const mindthegapSkills = scanSkillDir(mindthegapDir, 'mindthegap', errors);

	const skillMap = new Map<string, SkillDefinition>();
	// 本地 id 先占位，保证补前缀的结果不会撞上本地 skill
	const takenIds = new Set(mindthegapSkills.map((s) => s.id));

	/** 给补前缀后的 id 去重（万一本地本来就有 `g_foo`，继续叠前缀直到不撞） */
	function uniqueG_Id(candidate: string, taken: Set<string>): string {
		let id = candidate;
		while (taken.has(id)) id = `g_${id}`;
		return id;
	}
	// 全局先入表；和本地重名的补 g_ 前缀
	for (const skill of globalSkills) {
		const id = takenIds.has(skill.id) ? uniqueG_Id(`g_${skill.id}`, takenIds) : skill.id;
		skillMap.set(id, id === skill.id ? skill : { ...skill, id });
		takenIds.add(id);
	}

	// 本地后入表，同名时覆盖（此时全局那份已经改名，实际不会撞）
	for (const skill of mindthegapSkills) skillMap.set(skill.id, skill);

	return { skills: Array.from(skillMap.values()), errors };
}

/**
 * skill 在提示词 / 日志里的显示名。
 *
 * 大多数 skill 的 name 就等于 id（目录名），直接显示 name 就够，不必再重复一遍 id。
 * 只有重名被补过前缀的（`g_foo`）才会 name 与 id 不一致 —— 此时把 id 一并标出，
 * 否则提示词里会出现两条一模一样的 `- foo：…`，模型无从区分该调哪一个。
 */
export function skillLabel(skill: { id: string; name: string }): string {
	return skill.name === skill.id ? skill.name : `${skill.name} (${skill.id})`;
}

// #endregion

// #region 运行时缓存 + 查询

let loadedSkills: SkillDefinition[] = [];
let lastSkillErrors: SkillLoadError[] = [];

/** 加载器是否已经跑过至少一次 */
export function isSkillLoaded(): boolean {
	return loadedSkills.length > 0 || lastSkillErrors.length > 0;
}

export function reloadSkills(): LoadSkillsResult {
	const result = loadAllSkills();
	loadedSkills = result.skills;
	lastSkillErrors = result.errors;
	return result;
}

export function listSkills(): SkillDefinition[] {
	return loadedSkills;
}

export function getSkill(id: string): SkillDefinition | undefined {
	return loadedSkills.find((s) => s.id === id);
}

/**
 * 求「本次可用的 skill」= 全部已加载 skill 减去全局禁用列表。
 *
 * skill 默认全开，settings.disabledSkills 只记被关掉的 id（与会话无关）。
 * 提示词只注入 name + description，正文由模型用 use_skill 工具按需读取。
 */
export function getEnabledSkills(disabledSkills?: string[]): SkillDefinition[] {
	const disabled = new Set(disabledSkills ?? []);
	return loadedSkills.filter((s) => !disabled.has(s.id));
}

export function getSkillLoadErrors(): SkillLoadError[] {
	return lastSkillErrors;
}

/**
 * 设置页「删除 skill」：不真删文件，挪到
 * `~/.mindthegap-harness/skills-trash/<时间戳>-<id>/`（可恢复）。
 * ⚠️ 全局目录（~/.agents/skills）是行业共享资源，一律拒绝删除；只处理 mindTheGap 目录的。
 */
export function deleteUserSkill(id: string): { ok: boolean; error?: string; trashedTo?: string } {
	const skill = loadedSkills.find((s) => s.id === id);
	if (!skill) return { ok: false, error: 'skill 不在当前列表里，先重新加载一次' };
	if (skill.source !== 'mindthegap' || !skill.dir) return { ok: false, error: '全局 skill 是共享资源，不能在这里删除' };
	const trashRoot = join(dirname(resolveMindthegapSkillsDir()), 'skills-trash');
	try {
		mkdirSync(trashRoot, { recursive: true });
		const target = join(trashRoot, `${Date.now()}-${skill.id}`);
		renameSync(skill.dir, target);
		return { ok: true, trashedTo: target };
	} catch (e) {
		return { ok: false, error: (e as Error).message };
	}
}

// #endregion