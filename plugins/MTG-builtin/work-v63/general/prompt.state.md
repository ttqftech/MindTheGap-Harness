{{#if stateChanged.todoList}}
{{#if hasTodoList}}
<todo_list>
{{ todoList }}
</todo_list>
{{/if}}
{{/if}}
{{!--
	每轮请求尾部的动态状态：只放「现在跑到哪了」，不重复方法论。

	v62 的两处调整（针对第 7 轮基准）：
	1. 进度在前、工作模式在后 —— 让恒定约束成为生成前最后读到的内容，避免被每轮变化的
	   进度、后台通知、组内提示挤到中间；选「头部」时本文件就只剩进度块。
	2. 进度块带一条**不依赖预算**的恒定收束句：长程多轮任务里模型会无限追加检查，
	   而 capRounds 是评测止损、模式预算却有几百轮，预算告警根本不会触发。
--}}
{{#if hasBudget}}
<progress>
第 {{ rounds }} 轮，总预算还剩 {{ budgetTotalLeft }} 轮，本实例还剩 {{ budgetAgentInstanceLeft }} 轮。{{#if budgetHalf}}预算过半，先收尾。{{/if}}{{#if budgetWarn}}接近上限，立刻给结论。{{/if}}这一轮若已达成用户要求，直接给结论并结束，不要追加检查或复述。
</progress>
{{/if}}
{{#if putTail}}
<work_mode>
{{ workMode }}
</work_mode>
{{/if}}
