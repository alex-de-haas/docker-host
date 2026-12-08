---
status: In Progress
created: 2026-12-08
updated: 2026-12-08
summary: Run agents autonomously and use tool access settings to control which operations they can invoke.
components: [apps/harness, apps/codex-provider, apps/claude-code-provider, apps/ollama-provider, packages/agent-provider-runtime, packages/app-sdk, packages/app-sdk-dotnet, apps/core]
---

# Autonomous agent execution

## Goal

Start and resume agents with one execution policy. Commands and file changes run within the provider's available tools and process permissions. The operator controls which tools the agent can use. Questions that need an operator's input still reach the operator.

## Deliverables

- [x] D1. Remove the Normal/Autonomous selector, browser defaults, feedback launch setting, session mode mutation and task adoption mode decision. Apply the same behavior to existing chats, handoffs, profiles, child chats and task attempts. Recover pending mode transitions and command approvals without dispatching old operations on upgrade.
- [x] D2. Remove Normal-mode native approval code from Codex, Claude Code and Ollama and their shared runtime. Use consistent native configuration at creation, resume and turn start. Respect provider capability limits, including tool-restricted execution. Preserve native questions, cancellation and accurate execution results.
- [x] D3. Preserve explicitly configured per-tool Ask and Disabled settings across chat creation, resume, tasks and policy updates. Retain the broker decision, identity and definition checks, revocation and duplicate-call protection. Keep setup decisions, access review and task result review available.
- [x] D4. Update affected provider contracts, clients, tests, instructions and current feature documentation. Cover version skew and old records at the compatibility boundaries, retire obsolete planned approval functionality and apply component versioning.
- [ ] D5. Verify the provider installation and session lifecycle end to end using the Core-managed agent-providers integration fixture.

## Operator decision

On 2026-12-08 the operator approved removing native command prompts and the Normal selector while preserving explicit Ask preferences for tools. Existing MCP rules keep their meaning.

## Verification

The provider protocol and Harness tests cover fresh and resumed chats, native writes, restricted tools, explicit Ask and Disabled, task adoption and browser settings. On Linux, 566 adapter tests and 464 shared runtime tests passed, with seven platform-specific skips. The four affected Harness backend suites passed all 560 tests in 42 files on Linux, including the seven that encountered filesystem errors on Windows. The TypeScript SDK passed 880 tests, the affected web suites passed 285, and the production web build succeeded. The Core build and six focused Core workflow tests passed. The Python contract suite passed 36 tests.

On Windows, 552 of 559 affected Harness backend tests passed. Five tests encountered filesystem symlink permission errors and two encountered busy temporary files during cleanup. The scripted native protocol checks passed. The managed test used IPv4 for its local hostnames and a short user-owned temporary directory so esbuild could start and read its inputs. All three providers installed. The independent SDK consumer created, streamed and resumed a session. The Docker Harness checks passed for provider discovery, authentication, Claude updates and MCP grants across restart.

The installation-history scenario stopped when the chat preparing a worktree reported `native_execution_failed`. Two other chats reached their native gates. A separate empty Git repository at the same directory depth reproduced a Windows Git failure resolving the linked worktree's administrative directory even with `core.longpaths=true`. Core Finish reported access denied while removing a Git pack index in the temporary fixture. The remaining managed checks are open.
