---
created: 2026-10-05
updated: 2026-12-08
summary: Agents run available native commands and edits autonomously while configured MCP Ask rules require an operator decision.
components: [apps/harness, apps/codex-provider, apps/claude-code-provider, apps/ollama-provider, packages/agent-provider-runtime]
---

# Assistant Session Autonomy

New chats, resumed chats, handoffs, feedback conversations and task attempts use the provider’s available native tools without prompting for individual commands or file changes. The composer and launch settings offer a single execution policy. The next turn of a conversation saved with Normal uses the same policy. Task adoption retains its execution checkpoint and proceeds without a mode decision.

Codex sends `approvalPolicy: "never"` on thread creation, resume and turn start. Its sandbox follows the provider’s native execution capabilities. Claude enables `bypassPermissions` on hosts with the full native tool set. Restricted providers enforce their supported tool set. Ollama runs its available command and patch tools directly. Operator questions still wait for an answer.

When Harness resumes a conversation on an older provider that advertises configurable native approvals, it requests autonomous execution within that provider’s capabilities. Current providers also accept a replay of a previously prepared configuration. A fresh ordinary turn uses the updated configuration, while an outstanding answer resumes its original question.

## Core Tool Authority

Tool access comes from the current Core grants, provider capabilities and selected MCP tools. A provider’s operating-system permissions govern native shell and file access. Changing the Harness deployment profile does not select a different execution environment for an independent provider.

An explicitly configured **Ask** tool waits for an operator decision. **Disabled** prevents dispatch. The MCP broker rechecks tool identity, definition and authority before forwarding a call. General tools with no saved invocation preference run without prompting. Task workflow tools retain their separate invocation policy. See [MCP approval rules](../assistant-approval-rules/feature.md).

## Testing Expectations

- Exercise fresh and resumed sessions with provider protocol fixtures and check the options sent on every turn.
- Run a native command or edit without an approval event, answer a real question, and check restricted tools stay unavailable.
- Check explicit MCP Ask, denial, Disabled, inherited policy and revocation immediately before dispatch.
- Exercise a legacy chat, a feedback launch and adoption of a task on the current session.
