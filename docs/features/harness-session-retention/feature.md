---
created: 2026-10-16
updated: 2026-12-29
summary: Harness expires reconciled chats, protects attached development sessions and recovers previously accepted cleanup without deleting shared source implicitly.
components: [apps/core]
---

# Harness Session Retention

> Commands for the bundled Harness and providers refer to the [historical checkout](../../root.md#harness-and-provider-history).

## Settings And Eligibility

Harness Settings → Instructions and retention exposes independent ordinary-chat and
completed-workspace durations. Each accepts whole days from 1 to 3650 or Off. On first initialization, ordinary chats read
`HOSTY_HARNESS_RETENTION_DAYS` (30 days by default) and persist the result in Harness settings.
Later starts use app storage; the legacy environment value is not a competing editor. Completed-workspace
expiry defaults to Off. Upgrading does not enable it. Invalid persisted retention settings disable
expiry; unknown legacy sessions remain until Core can reconcile their resource ownership.

The manager checks retention at startup and daily, and serializes each check with that session's
mutations. Conversations have no retention banner or per-session cleanup controls. The policy is
configured in Settings; an attached session is retained even when its workspace is completed.
Automatic expiry does not delete workspaces. The diagnostic API retains eligibility and blocker
information for operational recovery, without displaying internal cleanup states during chat.

Ordinary inactive chats use their last activity time. Active turns, pending answers/approvals,
queued completion, unresolved handoffs and resource operations prevent expiry. Any
[message queue](../harness-message-queue/feature.md) entry also protects its conversation, including
paused, editing, failed and uncertain sends. Queue mutations and retention share the session lock,
so expiry cannot race an accepted enqueue or dispatch claim. Sandbox-only chats
with live resources remain protected until explicit Finish; terminal resource ownership is reconciled
before ordinary-chat expiry. A lack of currently displayed worktrees is not proof of an ordinary chat.

Attached development sessions are protected from automatic expiry, including sessions in completed
workspaces. Manual detach/delete preserves their workspace source. A detached chat uses ordinary-chat
retention only after Core positively reconciles its session-specific resources. This conservative
migration preserves configured durations without enabling more destructive cleanup.

The completed-workspace duration remains readable for histories whose workspace was explicitly
removed and for recovery of previously accepted legacy cleanup. An inactivity deadline never starts
a new shared-source deletion. Workspace completion/deletion remains an independent explicit action
under the [workspace lifecycle contract](../workspace-lifecycle-controls/feature.md).

## Authorization, Cleanup And Recovery

Core exposes POST `/api/internal/apps/{appId}/sessions/{sessionId}/retention` for an installed,
confirmed assistant's service identity. The original session owner must still be an enabled
administrator. Core resolves the current association or detached history and session resources from the installation, user and session;
the caller cannot submit an arbitrary workspace ID. Retained source owned by an earlier installation
blocks classification until reconciled. A pending deletion journal from any installation also blocks
workspace-absence confirmation, even after all worktree records are gone; unrelated app/user/session
journals do not block it. Unreadable ownership evidence never authorizes conversation removal.
No browser credential is saved for scheduled execution.

Recovery of an already accepted legacy background source cleanup additionally requires the explicitly reviewed optional
`apps.workspaces.cleanup` permission and existing full source authority. Existing sandbox/environment
management permissions still apply. Turning on a duration does not silently grant these permissions.
A missing grant produces a visible blocked outcome with source and conversation retained.

Harness retains the cleanup UUID and expected workflow revision for an already accepted legacy deletion. The
existing Core coordinator journals owned sandbox Finish, checks source consumers and releases eligible
worktrees. Harness removes the conversation and session cache only after confirmed resource cleanup.
Errors preserve a retryable record, including the original operation identity. A restart or lost
response does not authorize a replacement request. Native execution must stop successfully before
local removal. Published PRs and other assistants' conversations are not deleted.

Manual conversation removal stops its execution, detaches that session and removes its history/cache.
It also removes durable queue state, upload UUID receipts, queue snapshots and restored-draft pins.
When no queue entries remain, ordinary eligibility applies to the conversation; retained upload
receipts and restored-draft attachments follow its eventual removal rather than keeping it active.
Dirty workspace source and other conversations remain. Live session resources and pending operations
still require reconciliation. Retention never invokes unfinished-work discard or cancels unknown
external processes. Harness keeps no hidden archive of a deleted conversation.

The child Core lifecycle journal records a fresh `environment_consent_required` refusal as rejected,
so it no longer protects the conversation; an exact retry journals it as pending again. Other errors
remain pending: a readable 4xx response can follow durable allocation. A refusal after an uncertain
response cannot disprove that earlier request and
leaves it pending. Harness sends only one journaled lifecycle attempt per session and request UUID
at a time; a concurrent exact replay is refused before dispatch and can be retried after that attempt
settles. Core persists the session context Harness stamps on each creation before allocating
anything, so manual removal and canonical `environment_list` retire pending creations when Core's
user-wide inventory lists no child for the session. The legacy HTTP inventory is scoped to the
calling app and cannot establish absence of a child created through canonical MCP. Deletion uses
the canonical inventory and preserves pending receipts if that access is unavailable or refused.
Core may capture an inventory before an overlapping creation persists,
so an inventory counts only when no creation this Harness process sent for the session was in flight
or settled after it was requested.

Core returns an explicit `workspaceAbsent` confirmation after checking stored worktree evidence and
any unfinished deletion journal. Harness combines this with its local workspace history to reconcile
a deleted workspace, including a lost Delete response followed by restart. It still requires finished
resources and applies the completed-workspace policy, including Off. It uses the saved completion
time when available, otherwise conversation activity. Older Core responses without this confirmation
keep ambiguous history blocked; an empty displayed list alone never authorizes deletion.

## Acceptance (2026-10-16)

This historical acceptance predates shared workspaces. The current attached-session protection and
manual-detach behavior above supersede its automatic completed-workspace deletion scenario; current
coverage is recorded in [workspace sessions acceptance](../workspace-sessions/feature.md#testing-expectations).

The D5 acceptance uses the working tree based on `9964fa1814c2cbe2b8a7f3fd495303ef37620e07`,
Core 0.137.0 and Harness 0.55.0. A disposable Core uses normal setup/password authentication and a
Core-managed source Harness. Browser checks save custom workflow instructions, select two-day
ordinary and seven-day completed-workspace policies, and confirm persistence after reload.
These are test settings, not changes to the operator's main installation.

Three disposable conversations exercise the real startup sweep. Only their activity/completion
timestamps are aged to make the policy immediately due; source verification still uses actual Git
worktrees and a successful Core completion transition. The ordinary chat disappears. The dirty,
in-progress worktree and its conversation remain; the browser reports protected retention and the
one-file diff, and the original file content is unchanged. The completed worktree first remains
blocked because the installation lacks the optional cleanup permission. After the owner explicitly
approves that grant in the test Core, retry uses the saved UUID/revision and removes both source and
conversation. The original cleanup journal confirms that identity. Only the unfinished conversation
remains in the Harness inventory.

The test Harness and Core are stopped, the owned stopped Marketplace container is removed, and the
disposable data/build roots are deleted, including temporary account credentials and the test-only
grant. Owned container/network/volume inventories are empty. Existing operator Core, containers,
media and caches are untouched. Screenshots and raw probe output remain outside the repository.

Verification:

- `npm test --workspace @haas/hosty-harness`: 652 tests across 79 files pass.
- `npm run lint --workspace @haas/hosty-harness` and
  `npm run lint --workspace @haas/hosty-harness-web`: pass.
- `npm run build:web --workspace @haas/hosty-harness`: production static build passes.
- `dotnet test apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj` with the affected
  retention/workflow/authorization selection: 15 tests pass, none skipped. Tests use isolated stores
  and actual disposable Git repositories; endpoint tests exercise service identity and permissions.
- The exact Core project builds with isolated artifacts; four existing compiler/platform warnings
  remain. This is affected-test coverage, not a repeat of the full Core suite.
- Prompt delivery is checked at the adapter boundary. This D5 probe makes no paid provider call and
  does not repeat D4's real-agent sandbox/browser acceptance. UI continuity and recovery acceptance is recorded in
  [Harness UI D6](../harness-development-ui/feature.md#d6-responsive-navigation-and-recovery-acceptance-2026-10-16).

An interrupted workspace pause is protected from expiry, including an older completed iteration.
Pause alone never establishes completion or starts a completed-workspace retention deadline.

## Testing Expectations

- Cover exact timer boundaries, independent Off settings, later conversation activity, default and
  legacy migration, corrupt configuration and unavailable Core classification.
- Preserve unfinished/deferred work regardless of age, including hidden resource history, a
  closed-unmerged PR, partial multi-repository integration, new edits and explicit resume.
- Exclude active execution, pending questions/approvals, every pending queue state, editing
  reservations, handoffs and resource operations; reconcile
  sandbox-only sessions before deleting their conversation.
- Release fresh consent refusals and pending creations absent from Core's session inventory;
  keep in-flight creations, creations overlapping the inventory request and refusals after an
  uncertain response pending. Refuse concurrent exact lifecycle replays before dispatch, release
  the in-flight guard after success or failure, and preserve uncertain outcomes on later retries.
- Keep a post-allocation 409 pending, including across restart, and block deletion when the
  canonical inventory still contains the accepted child.
- Cover response loss for canonical MCP creation across Harness restart: app-scoped empty lists
  cannot retire its receipt, and deletion requires the user-wide inventory without a legacy fallback.
- Exercise service identity, current installation/session ownership, still-enabled administrator
  ownership, explicit cleanup permission and source/resource grants without saved browser tokens.
- Recheck Core heads/leases/consumers before deletion. Recover lost responses and partial cleanup
  after restart with the original UUID/revision; preserve source/history on unknown outcomes.
- Verify settings persistence and the absence of per-chat retention banners through normal Core-managed browser
  authentication, and confirm physical worktree/cache removal separately from conversation deletion.
