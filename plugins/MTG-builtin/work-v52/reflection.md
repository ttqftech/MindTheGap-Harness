{{!-- 只在 rMain > 0 的档位注入：低 / 中档 reflectionsRemaining = 0，这份一个 token 都不花。 --}}
{{#if justFinished}}
交付前只核一条：用户要的东西真的在盘上或回答里吗？缺就补，齐了就直接给结论。
{{/if}}
{{#if stateChanged.budgetHalf}}
预算过半：先收尾，别再开新战线。
{{/if}}
