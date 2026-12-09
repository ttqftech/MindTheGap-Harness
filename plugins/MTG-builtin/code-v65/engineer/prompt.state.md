{{#if stateChanged.todoList}}
{{#if hasTodoList}}
<todo_list>
{{ todoList }}
</todo_list>
{{/if}}
{{/if}}
{{#if budgetWarn}}
<budget_warning>
{{#if budgetExhausted}}预算已耗尽{{else}}预算即将耗尽{{/if}}，立刻收尾并交还已完成的部分与未完成项。总预算剩 {{ budgetTotalLeft }} 轮，本实例剩 {{ budgetAgentInstanceLeft }} 轮。
</budget_warning>
{{/if}}
