/**
 * 内置工具 —— use_skill：按需读取一个 skill 的完整指令。
 *
 * 为什么需要它：提示词里只放每个 skill 的 name + description（行业做法），
 * 正文不进上下文。模型判断某个 skill 匹配当前任务后，调这个工具把 SKILL.md 正文
 * 和它带的脚本 / 参考文件清单取回来，再按正文的约定执行。这样没用到的 skill 不耗 token。
 *
 * 只从已加载的 skill 里取（即全局启用、没被 disabledSkills 关掉的），不按路径读任意文件。
 */
import type { AgentTool } from './core';
import { registerTool } from './registry';
import { getEnabledSkills } from '../skills/loader';
import { settings } from '../storage';

registerTool({
	name: 'use_skill',
	access: 'read',
	description:
		'读取一个 skill 的完整内容。',
	parameters: {
		type: 'object',
		properties: {
			name: {
				type: 'string',
				description: 'skill 的名称或 id',
			},
		},
		required: ['name'],
	},
	async execute(args: { name?: string }) {
		const wanted = String(args.name ?? '').trim();
		if (!wanted) {
			return { success: false, content: '', error: '缺少 skill 名称' };
		}
		// 从「当前启用的 skill」里找（默认全开，减掉全局禁用列表）
		const skill = getEnabledSkills(settings.disabledSkills).find(
			(s) => s.id === wanted || s.name === wanted,
		);
		if (!skill) {
			return {
				success: false,
				content: '',
				error: `没有名为「${wanted}」的可用 skill。`,
			};
		}

		const lines: string[] = [
			`# Skill: ${skill.name}`,
			'',
			skill.body,
		];
		if (skill.scripts.length > 0) {
			lines.push('', '## 可用脚本（shell 调用）');
			for (const sc of skill.scripts) lines.push(`- ${sc.path}`);
		}
		if (skill.references.length > 0) {
			lines.push('', '## 参考文件（可按需读取）');
			for (const rf of skill.references) lines.push(`- ${rf}`);
		}
		lines.push('', `（skill 目录：${skill.dir}；来源：${skill.source === 'global' ? '全局' : 'mindTheGap'}）`);

		return { success: true, content: lines.join('\n') };
	},
} as AgentTool<{ name?: string }>);
