{{!-- 边沿语义：待办清单只在内容变化时注入，避免每轮重复整份清单。 --}}
{{#if stateChanged.todoList}}
{{#if hasTodoList}}
<todo_list>
{{ todoList }}
</todo_list>
{{/if}}
{{/if}}
{{#if budgetWarn}}
<budget_warning>
{{#if budgetExhausted}}预算已耗尽，立刻交还当前结论{{else}}预算即将耗尽，停止扩展探索并尽快收敛{{/if}}。总预算剩 {{ budgetTotalLeft }} 轮，本实例剩 {{ budgetAgentInstanceLeft }} 轮。
</budget_warning>
{{/if}}
