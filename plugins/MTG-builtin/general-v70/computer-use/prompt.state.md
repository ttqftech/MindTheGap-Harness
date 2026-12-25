{{#if roundsWarn1}}
<system_reminder>你正在进行第 {{ rounds }} 轮回复，剩余 {{ roundsRemaining }} 轮。请合理规划任务，避免用尽 {{ maxRounds }} 轮后未完成任务。若预算充裕，可无视此提醒。</system_reminder>
{{/if}}
{{#if roundsWarn2}}
<system_reminder>你还剩余 {{ roundsRemaining }} 轮回复机会。若仍有未收尾工作，请尽快完成（比如停止正在运行的临时后台任务）。</system_reminder>
{{/if}}
{{#if roundsWarn3}}
<system_reminder>⚠️你已达到循环限制，这是你最后的回复机会。工具调用已被禁用，请直接向用户总结结论。</system_reminder>
{{/if}}

{{!--
ctxUsage 是 0~1，ctxUsagePercent 是 0~100，以此类推。
这几档提醒是模型得知「可以调用 compress_context」的唯一渠道：工具描述里不解释功能，
只有系统提示出现时它才知道该调、以及要为后续留下什么。
模型没配上下文窗口时 ctx* 全灭，这些段落不会误触发。
--}}

{{#if ctxWarn1}}
<system_reminder>当前会话上下文使用量：{{ ctxUsagePercent }}%。请合理规划任务。若预算充裕，可无视此提醒。</system_reminder>
{{/if}}
{{#if ctxWarn2}}
<system_reminder>当前会话上下文使用量：{{ ctxUsagePercent }}%，剩余 {{ ctxRemainingPercent }}%。请合理规划任务。若手头任务的子步骤已完成，请调用 compress_context 工具压缩上下文，为后续任务留下操作说明和验收标准。若你已完成所有步骤，则可直接向用户总结，无需调用压缩工具。</system_reminder>
{{/if}}
{{#if ctxWarn3}}
<system_reminder>当前会话上下文使用量：{{ ctxUsagePercent }}%，剩余 {{ ctxRemainingPercent }}%。请立即调用 compress_context 工具压缩上下文，为后续任务留下操作说明和验收标准，告知尚未完成的后台任务等信息。若你已完成所有步骤，则可直接向用户总结，无需调用压缩工具。</system_reminder>
{{/if}}

{{#if readOnly}}
<system_reminder>你当前运行在只读环境，写相关的工具、shell 将不可用。</system_reminder>
{{/if}}
