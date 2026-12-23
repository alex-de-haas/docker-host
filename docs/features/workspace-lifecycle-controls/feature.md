---
created: 2026-10-16
updated: 2026-12-23
summary: Core coordinates pause, verified completion and explicit workspace deletion while protecting source used by Core or ordinary applications.
components: [apps/core, apps/harness, apps/shell]
---

# Workspace Lifecycle Controls

## Status Authority

Core persists a workflow record for each retained logical workspace: `in-progress`, `deferred`,
`completed` or `deleting`. The transitional `deleted` state lasts until final metadata cleanup. The record includes a revision, transition actor, completion time and exact
per-worktree heads, plus operation receipts. It is separate from worktree allocation state and agent
activity. A new empty or fully merged workspace remains in progress until an explicit request.
The `list_workspaces` tool and `/api/workspaces/v1/query` return the logical `workflowState` and
available `completedAt` on each authorized worktree row. An optional `workflowState` filter selects
matching workspaces while preserving their worktree rows and allocation `state`.

When an optional [workspace checklist](../workspace-progress/feature.md) remains open, workflow
observations and deletion previews include a `progressWarning`. Complete requires a readable,
closed checklist when one exists. Even a plan with zero remaining steps requires an explicit
checklist close. Delete keeps the warning advisory. Checklist edits leave the workflow revision unchanged.

An authorized operator or Harness agent requests completion. Core reobserves every owned repository,
refuses dirty/conflicted/unavailable source, active writer leases and unresolved source operations,
and verifies each current head against a freshly fetched target or fresh exact-head provider merge
evidence. It also verifies released historical heads using retained cleanup receipts. One merged
repository, a closed-unmerged PR, CI success or elapsed time cannot establish completion.

All linked PRs require merge evidence, even when Git already contains the current head.
An open, closed-unmerged or unverifiable reference blocks completion. The previous PR in a
corrective publication retains its verified merge evidence. Return any Core or ordinary app
runtime using the source before completing. Core also checks retained provider writer claims.

Complete stops associated child Cores while retaining worktrees, child data and sandbox bindings.
It checks both workspace context and worktree IDs. A preview created with just an attached
session ID retains the workspace selected at creation even if the session detaches. For older
session-only records, Core checks the current association. A busy child or failed stop leaves the workflow
uncompleted. A retry can reuse a child already stopped. Creation, Start and Restart remain blocked
until Resume. Reopening starts no processes. Shell hides stopped previews of completed workspaces
by default. **Show completed workspaces** reveals them with Start disabled. Failures stay visible.

Managed source mutation and new preparation require an
in-progress workflow with no pause fence. Pause preserves unfinished work and any existing
completion evidence. Legacy `deferred` records remain paused until Resume. Resume fetches the current
target and reobserves every retained worktree before clearing completion, heads/time and the pause
fence; dirty/conflicted work can resume for repair, but unavailable/replaced source cannot. Released
source requires a new workspace. Observation never silently reopens completed work.
While the workspace is in progress, [pr_corrective](../assistant-pr-lifecycle/feature.md#observation-and-completion)
can start another PR after a merge, even when the previous publication has completed. It preserves
PR history and local edits without changing the workflow revision.

## Authorization And API

The inspection surface exposes GET `/{workspaceId}/workflow`, GET `/{workspaceId}/previews` and POST
`/{workspaceId}/workflow/{complete|resume|pause|pause-confirm|delete}` beneath
`/api/internal/apps/{appId}/workspace-inspection`. Requests use the existing service bearer and active
administrator app identity. Reads require reviewed workspace inspection permission. Management uses full source authority and the initiating administrator's current rights across all workspaces. Creator and membership do not add an access check.

Authorized attached sessions have equivalent workflow routes beneath its existing workspace API.
Commands carry a UUID `requestId` and `expectedRevision`. Replaying a completed request returns its
current durable outcome; uncertain requests must retain their original identity and arguments.
The `workflow_complete` and `workflow_resume` MCP tools take the workspace ID and this command.
Only `workflow_pause` advertises `confirm` for the second step of a coordinated pause.
Older clients can still send `confirm: false` on complete and resume. Sending `true` on
either operation returns `workspace_workflow_invalid`.

## Coordinated Pause

Pause is a non-destructive operation-admission state (`closure: closing | closed`), independent of
feature progress. An unfinished workspace remains `in-progress`; closing does not invent completion,
merge evidence or an expiry deadline. It keeps source, previews, conversation and unsent drafts.

Core persists the pause UUID/revision before Harness begins cancellation. Pausing or closed source
cannot acquire a new activity lease, prepare a worktree, mutate through managed source
or publication operations, or allocate an attached preview. Recovery/release of already accepted
source operations remains possible. Existing previews remain available; their independent lifecycle
and source-consumer checks still govern physical cleanup.

The operator's Harness `POST /api/development-workspaces/{id}/workflow/pause` first calls Core's
`pause` admission endpoint. It resolves current participant bindings from Core and cancels each current-installation local
execution through that session's own credential, serialized with new turns.
Providers retain the stop requests for their admitted runs and release their own workspace activity leases. Core checks the remaining worktree leases and pending source operations before acknowledging `closed`. A failed stop or lease release retains the source and the original pause request. The panel can retry using Core's UUID and revision after a browser, Harness or Core restart. Delete can supersede pending workflow intent after recording its own durable request.
New publication commands, including PR metadata, merge, completion and policy changes, require
Resume while closure is Pausing or Paused. Existing request receipts retain replay/recovery instead
of becoming new publication authority. Publication receipt admission and Pause share the source-owner
gate: slow connection or dependency checks cannot admit a new operation after closure starts.
Previously requested publication cleanup cannot start while closure is Pausing or Paused. An
already-admitted cleanup retains its recovery path; pending source cleanup prevents Pause from
being acknowledged until that earlier operation is resolved. Replaying a successful pause after Resume returns its receipt without
cancelling the new run.

Harness reads Core's workspace owner after pause admission. It resolves and stops hosted participants
for both internal and external allocations, then submits the original pause UUID/revision for Core
confirmation. An external creator is not a hosted participant. Active external leases and outstanding
source operations still block confirmation; recovery of a stopped external lease can finish the same
pause even when no hosted sessions are attached.
Unavailable or unrecognized ownership retains the pending request for an explicit retry.

Only the current installation's hosted sessions are stopped through Harness. Outstanding source operations or activity leases from other participants continue to block pause confirmation. Closing the managed workflow fences new managed operations. External commands can retain operating-system access to files. Delete separately coordinates managed consumers and records the outcome of removing the selected source.

Resume explicitly reopens retained source and clears completion, recorded heads/time and closure.
It starts no agent or preview automatically. A closed conversation retains readable history and its
draft; Harness hides the composer while the workspace blocks new turns and restores it after
verified Resume. Sending another agent turn requires Resume rather than silently recreating
development access.
Read-only model conversation while retaining closed source is not a separate execution mode.
Legacy delegated-token chats use the service-authenticated Core snapshot for this admission check;
ordinary chats remain usable without forwarding that token to the app-credential workspace API.
Deleting/deleted source offers no Resume action or retained-source continuation guidance.

Pause retains source. Scheduled retention protects unfinished work and interrupted closure.
Explicit Delete accepts unfinished work independently of completion or pause.

## Inactive Observation

The 20-second Git observer runs only for `in-progress` workspaces without a closure fence.
Completed, legacy deferred, closing, closed and deleting workspaces retain their last observation.
Eligibility is checked under the same owner lock as lifecycle transitions. The publication observer
also skips inactive workspaces, rechecking queued external requests and background cleanup after a
provider response. An already-running provider request can finish; it does not start another Git
scan or cleanup after a pause wins admission.

Explicit inspection, diff and refresh remain available and never clear workflow fences. Complete
obtains fresh source and merge evidence regardless of the background policy. Confirmed Delete
accepts local changes made after completion. Resume refreshes target and local state before
allowing managed source work again.

Harness exposes Complete, Pause, Resume and Delete. A selected inactive workspace loads details on
entry, lifecycle change or manual refresh, not on recurring inventory refresh. New agent turns
require Resume for both paused and completed workspaces. Paused previews keep their own lifecycle.

The persisted `closure: closing | closed` fields remain compatible. Legacy `close` and `defer`
actions use the same pause fence, with their original receipt kinds and revisions preserved.
`close-confirm` remains supported; legacy `defer` confirms in one call only when execution is idle.
Old deferred records display as paused without a destructive migration. Completion stays independent
of pause, so a completed-and-closed record still displays its verified completion.

## Abandoned Activity Leases

Activity leases are durable source protections, not heartbeats or proof of a live agent. They do not
expire by age. An external client that exits without releasing its lease leaves retained activity evidence.
Any current workspace manager can release a known lease; deletion retires it automatically without
claiming that the external process exited.

Harness keeps lease identifiers and worktree paths in collapsed **Activity diagnostics**. The
operator first requests Pause, fencing new managed work. If activity claims block it, **Confirm
work has stopped** asks once whether the identified agents and their commands have exited. Harness
recovers the reviewed leases and automatically retries the original action. Known ordinary app
consumers appear separately with their names and application management links when Shell is
available. The confirmation stays disabled while known application or sandbox source consumers
remain. A stopped sandbox still holds its binding; Delete releases it through Finish/Dispose.
Core independently rechecks known consumers; confirmation does not terminate processes.

A lease still recorded against an admitted provider run remains with that provider for automatic cleanup. The POST `/{workspaceId}/worktrees/{id}/recover-lease` inspection route requires the existing full
source grant and active administrator app identity, plus closing/closed admission. It supports internal shared workspaces and external owners. It rejects stale/unavailable HEAD,
pending or unknown source operations, active known consumers and unverified native service ownership.
It never uses lease age or revoked OAuth as evidence of process exit. Arbitrary native execution is
not exhaustively discoverable, so operator verification remains necessary.

The request carries its UUID, expected HEAD, exact lease UUID and exit confirmation. One atomic
worktree record write removes only that lease and saves its successful operation receipt. Matching
replay survives restart; conflicting arguments fail. Other leases, source files and the original action
request/revision remain intact. Harness persists the reviewed batch and the original action across
partial success, reload or an uncertain response. Retry replays successful release receipts too;
it never adds a newly observed lease to the confirmed batch. An earlier single-lease recovery
journal retains its request identity during migration. A definite stale-head or missing-lease
refusal requires fresh review. Recovery pauses the workspace without completing or deleting it.
Dirty work can be paused and resumed. Complete retains its verification conditions; Delete accepts unfinished source and retained leases directly.

The [2026-10-18 acceptance](../../reviews/2026-10-18-workspace-lease-recovery.md) records isolated
browser recovery, restart, merged cleanup and unfinished-source protection. The separate
[legacy draft audit](../../reviews/2026-10-18-recovered-workspaces-draft.md) preserves the previously
uncommitted Workspaces proposal without adopting its historical deliverables as current scope.

A completed pause receipt or a different pending pause retires the browser's previous recovery
batch. Resume followed by Pause requires a new confirmation and new lease-recovery requests;
transiently missing workflow data retains the original batch for same-cycle retry. Legacy Close
and Defer recovery batches retain their action names and request identities.

## Visible Sandbox Controls

The workspace panel shows its named child Core sandboxes and app sandboxes before repository
changes, with runtime state, applications, service/build status and available preview links.
**Start sandbox** and **Stop sandbox** preserve test data. A stopped sandbox still retains its source
binding. **Delete sandbox** explicitly confirms removal of test data and owned runtime resources;
it delegates to child Core Finish or app sandbox Dispose and preserves workspace files, commits
and ordinary application data.

Workspace-scoped POST `/{workspaceId}/environments/{id}/{start|stop|finish}` and
`/{workspaceId}/sandboxes/{id}/{start|stop|dispose}` routes use the existing inspection identity,
current workspace/source authorization, the acting user's own resource context and the reviewed resource
management permission. Fresh or retryable starts also require the calling app's current
`apps.sources.full` grant; observing a successful receipt and stopping/removing resources remain
available without that grant. They reuse the existing lifecycle engines. Closed workspaces reject fresh
starts while retained-resource Stop/Delete and terminal request replay remain available. New starts
and cleanup serialize with workspace resource admission.

Harness shows an in-flight action as progress, without Retry or Dismiss controls. A definite external
lease refusal offers Pause beside the reason so the operator can review and confirm stopped work.
A browser-only uncertain request does not prevent opening the read-only removal review; Core still
checks all operation, revision, lease and consumer guards before removal. Admitted pending or unknown
actions keep their recovery controls and block a competing removal action.

Harness retains each action's UUID and expected revision through an uncertain response or reload.
A structured client-error response triggers a fresh Core workflow read: a matching successful
receipt clears recovery; an absent receipt with no closing/deleting intent clears the unadmitted
local request and shows the refusal. Pending/unknown receipts, accepted cleanup fences and
unavailable outcome evidence retain the original identity. Timeouts, transport failures, transient
HTTP responses and server errors remain unconfirmed rather than being treated as rejection.
Retry continues the original request; a new action after confirmed refusal uses the current revision
and a fresh UUID. Successful receipt matching includes action kind and expected revision. App-sandbox Start/Stop failures are terminal receipts: after
Core confirms failure, Harness clears that request and offers fresh actions against the current
revision. An uncertain response retains the original identity until its outcome is observed;
Finish/Dispose recovery retains the accepted cleanup request. A definite revision conflict clears that unaccepted action
and requires a new explicit deletion confirmation. Disposed app-sandbox receipts retain their
workspace context so replay remains authorized after the instance directory is gone. Finished and
disposed resources no longer appear as active previews.

The [2026-10-19 acceptance](../../reviews/2026-10-19-workspace-resource-controls.md) records browser
Start/Stop/Delete, retained data, closure across parent restart, revoked-agent-credential recovery,
completion checks, explicit workspace deletion and complete disposable-stand removal.

## Unified Delete And Recovery

Harness shows one red **Delete workspace…** action for every workspace state, including running,
paused, completed and failed work. The dialog describes files, local branches, temporary test data,
unfinished changes and reported activity. Details are advisory: loading or unavailable inspection
does not prevent confirmation. Known runtime dependencies appear with switch-away/Return guidance;
Core rechecks them before admission and removal. Cancel makes no mutation. Confirmation sends only
the target and stable request UUID; no typed name, digest, Commit, Pause, Complete or manual lease release is needed.

Canonical routes beneath `/api/internal/apps/{appId}/workspace-inspection` are:

- `GET /{workspaceId}/delete/details`: optional consequence inspection.
- `POST /{workspaceId}/delete`: execute `{ requestId }`.
- `GET /{workspaceId}/delete/status?requestId=...`: read the durable outcome.
- `POST /delete`: execute `{ requestId, workspaceIds }` or `{ requestId, all: true }`.

The direct and brokered MCP tool is `delete_workspace`. The retired `cleanup_workspace` tool is not
advertised. Old accepted discard/cleanup receipts retain recovery routes and IDs; they do not require
new confirmation. Legacy workflow Delete delegates to the canonical coordinator.

Admission fences new managed source/resource consumers and records exact allocations and per-resource
requests. Attached child Cores and app sandboxes finish through their existing lifecycle services,
including legacy session context and resources created by another user. Core refuses deletion while
the running Core, a retained Core activation or an ordinary application consumes any selected worktree.
The operator can return these runtimes beforehand or explicitly confirm the exact replacements
during deletion. Admission, recovery and final removal recheck dependencies. Core checks all
worktrees together using active source and mount paths from the applied configuration. A source
inside a tree blocks removal. A mount exposing the tree from a parent directory also blocks it.
When a recorded source root contains the tree, Core inspects Docker to distinguish a mount of
that root from a mount of an unrelated subdirectory. Missing or transitional evidence for
Docker services also triggers live inspection scoped to the current
instance. A fresh request reuses admission until a runtime replacement or child cleanup requires
another check. Logs report admission, child cleanup and source and metadata removal durations.
Attached sandbox source bindings are released through Finish before source removal, including
environments associated by registered worktree IDs without workspace context. Unmatched sandbox
bindings and cleanup failures retain source and the original request for retry. Unknown external execution is reported separately;
source removal does not claim those processes were terminated. Removed worktree leases are retired
with attributable delete evidence. No arbitrary process is killed based on a lease.

Dirty, untracked, ignored, conflicted and unmerged files do not veto authorized Delete. Registered path,
repository and allocation checks still prevent removal of unrelated source. Partial preparation with
no Git metadata can be removed. Deletion removes worktrees, their local branches and workspace metadata;
published PRs, shared repository caches and ordinary application data retain their own lifetimes.

Core confirms removal after it verifies the original directory, Git branch and worktree registration have gone. A later allocation for the same logical workspace receives a different worktree ID, path and branch. On POSIX, a detached process can retain an open deleted file until it closes the descriptor. An admitted provider retains its cleanup obligation even if an administrator already removed its workspace activity marker. Busy managed resources, a sharing violation, denied filesystem access or a failed cleanup leave the admitted request pending with its cause.
The pending receipt includes an error code for clients to explain failures without disclosing host
paths. The independent Harness keeps chats and its workspace entry until Core confirms removal.
A retry continues the same request and confirmed selection.

On Windows, physical cleanup removes directory links themselves without following their targets and
handles read-only generated files. Git worktree registration paths use filesystem path comparison,
so a retry after partial file removal can still remove the allocation's registration and local branch.

Deletion retains caller cancellation during authorization, preflight and lock acquisition. Before
persisting the admission journal and fencing the workspace, Core takes ownership of execution:
stopping the calling agent or disconnecting its HTTP/MCP request does not interrupt managed runtime
Return, child cleanup or source removal. Recovery uses the same Core lifetime. An accepted batch
continues its frozen target set after a client disconnect. Core shutdown still interrupts work and
retains the original request for recovery; runtime or filesystem failures remain visible.

A durable journal survives partial removal, lost responses and restart. Accepted child operation UUIDs
and revisions are preserved. Batch deletion freezes original targets and allocation generations;
retry does not include later workspaces or a recreated allocation. Results distinguish removed source,
pending failures and consumer outcomes. Browser recovery retains the original request before dispatch.

Deleting only a chat preserves source and other sessions. Optional chat removal after successful
workspace Delete remains independent. Retention does not acquire authority for new source deletion:
it protects attached chats and only recovers already accepted legacy cleanup. User-requested cleanup
predicates, such as completed and merged, belong to that task and remain conditions on its selection.

Complete, Pause, Resume and abandoned-lease recovery remain separate actions with their existing
conditions. None is a prerequisite for Delete.

Branch ownership validation accepts both exact legacy `hosty/session/<full-id>` records
and versioned task-named branches. It rejects inconsistent descriptors in retained deletion
and discard journals. New allocations retain a private Git receipt until owned branch cleanup;
missing or changed receipts refuse source removal, and interrupted cleanup removes the matching
receipt before final metadata removal. Existing branches are never renamed by lifecycle recovery.
See [workspace branch names](../assistant-session-workspaces/feature.md#workspace-branch-names).

## Testing Expectations

- Retain pause/completion, exact-head merge evidence and private provider credential checks.
- Cover complete and missing path evidence, multiple trees, open checklists and unmerged PRs.
- Verify child stop failure, manual restart after Resume, retained data and the Shell filter.
- Cover direct deletion of dirty source, active/unknown leases, partial preparation and missing paths.
- Refuse deletion before admission and during interrupted cleanup when the factual Core, retained Core activation or an ordinary app uses source; preserve its runtime, worktree and local branch.
- Finish attached child Core environments before removing source, retaining cleanup failures and request identities.
- Verify caller cancellation before admission preserves source, cancellation during managed shutdown
  completes single/batch cleanup, and Core shutdown retains a recoverable original request.
- Cover Windows read-only files, directory links with preserved external targets, and recovery after
  file removal leaves a Git worktree registration.
- Verify immutable allocation identity, symlink refusal, accepted legacy recovery, real managed stop
  failures, restart and retry, resource cleanup, and bulk replay excluding new allocations.
- UI tests cover a single red Delete action across states, advisory loading/failure, cancellation,
  warnings, progress and lost-response recovery. MCP tests cover explicit Ask on autonomous runs,
  Run unprompted, Disabled/stale dispatch, and no secondary Core confirmation.
- Run Core/Harness builds and affected tests plus the managed multi-user sessions integration suite.
