{{#if stateChanged.todoList}}
{{#if hasTodoList}}
<todo_list>
{{ todoList }}
</todo_list>
{{/if}}
{{/if}}
{{!--
	每轮请求尾部的动态状态：只放「现在跑到哪了」，不重复方法论。
	「工作模式位置 = 尾部」时，同一段 workMode 也在这里渲染（由 form 的 putTail 开关决定）；
	选「头部」时它进 prompt.md，这里就只剩进度块 —— 尾部因此始终是一个带上下文的状态块，
	而不是一句凭空冒出来的命令。
--}}
{{#if putTail}}
<work_mode>
{{ workMode }}
</work_mode>
{{/if}}
{{#if hasBudget}}
<progress>
本实例已用 {{ rounds }} 轮：总预算还剩 {{ budgetTotalLeft }} 轮，本实例还剩 {{ budgetAgentInstanceLeft }} 轮。{{#if budgetHalf}}预算过半，先把手上的事收尾，别再开新战线。{{/if}}{{#if budgetWarn}}接近上限：现在就给结论，不要再开工。{{/if}}
</progress>
{{/if}}
