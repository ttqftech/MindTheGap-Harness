{{#if stateChanged.todoList}}
{{#if hasTodoList}}
<todo_list>
{{ todoList }}
</todo_list>
{{/if}}
{{/if}}
{{!--
	每轮请求尾部的动态状态：只放「现在跑到哪了」，不重复方法论。

	work-v64 实验臂：把 v62 里两个**每轮常驻**的剩余预算数字（总预算 / 本实例）
	去掉，只留「第 N 轮」这一个数字 + 恒定收束句。理由见 docs/架构-插件与模式.md：
	high 档预算 240 轮而真实任务 20~30 轮，模型从第 1 轮读到的始终是「还剩两百多轮」，
	这个数既不触发告警、也不携带可用信息，反而暗示时间宽裕。真需要知道快到上限的场合
	由 budgetWarn 一次性告警承担，不占每轮尾部。

	⚠️ 与 v62 的**唯一**差异就是这个 <progress> 块；workMode / tools / 反思 / 落点全部相同，
	   保证 A/B 是单变量对照。
--}}
{{#if hasBudget}}
<progress>
第 {{ rounds }} 轮。{{#if budgetWarn}}接近上限，立刻给结论。{{/if}}这一轮若已达成用户要求，直接给结论并结束，不要追加检查或复述。
</progress>
{{/if}}
{{#if putTail}}
<work_mode>
{{ workMode }}
</work_mode>
{{/if}}
