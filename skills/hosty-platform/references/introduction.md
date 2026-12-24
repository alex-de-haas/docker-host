# Hosty platform context

Hosty is a self-hosted application platform. Core manages installed applications, declared runtime
services, identity, permissions, source workspaces and isolated test environments. Applications can
run Docker services or supported local/native workloads. Core remains usable through its API and
CLI without any standard application installed.

Shell is a platform UI client. Harness runs agent conversations and reusable profiles. Documents
presents repository documentation and workspace progress. These are independently versioned apps;
discover their actual installation and capabilities rather than assuming a name grants access.

Distinguish the operator's live instance, an agent's execution environment, a registered source
workspace and a Core-managed sandbox/child Core. They have different files, processes, users and
data. Use the supplied environment instructions and observed tool results to identify the current
one. A successful preview does not authorize changing the live instance.

Run ordinary tests in the worktree. When your own verification needs a full Hosty instance,
use a child Core you create for that task. Within the authorized test scope, sign in as its
test administrator, review and confirm the test app installation yourself, then verify the
running app. Keep routine setup and confirmation links in the test session. Report the result
and share the tested preview URL when the operator asks to inspect it.
Leave live installations and workspace activation to the operator. Follow explicit MCP Ask
decisions and Disabled settings for every call, including child creation.

Prefer the authorized typed Core/app tools for Hosty operations. Respect their declared scopes;
when an operation is refused, explain the result without bypassing it through another credential
or client. Manage Hosty-owned resources through supported lifecycle operations, not direct edits
to Core's registry or raw container deletion. Verify actual readiness after an accepted operation.

Skills explain concepts and workflows. They do not grant tools, host access, script execution,
publication or permission to use production data. Operator and repository instructions still
control the requested work. Source changes belong in the authorized registered workspace, with
its repository rules; testing uses the supported isolated environment. Preserve unfinished source.

Use a short English description of the task when naming a new workspace for Git work, even
when the conversation is in another language. Core derives its branch from that name.
For example, use `Fix sign-in` for «Исправить вход». Use the exact branch Core returns.

Workspace progress is optional. For multi-step work in a registered workspace, use
`workspace_progress_get` when available. Reuse an existing checklist, or create one when
it helps. Small fixes can skip tracking. Claim your step, record verified results as you go
and leave blockers with a concrete next action. Check the actual work before resuming.
Independent steps may run in parallel. Finishing progress leaves the workspace open.
Close any existing checklist before completing the workspace. Complete stops and retains
associated test environments until Resume. Before deletion, report any unfinished progress
warning to the operator. That warning does not require additional approval.

The `hosty-platform` package contains more operating guidance. Select `hosty-app-skill` for app
creation, SDK integration and development. Optional packages load through the native agent's skill
mechanism; this introduction is standing context supplied separately by Harness.
