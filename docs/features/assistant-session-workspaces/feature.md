---
created: 2026-09-27
updated: 2026-12-11
summary: Logical workspaces group repository worktrees with explicit session membership, compatible Git operations and an authorized inspection API.
components: [apps/core, apps/harness]
---

# Assistant Session Workspaces

Workspace preparation does not require an app to be selected as chat context. Empty, unrelated
or full context selections leave Core source and participant admission unchanged. Context tools
manage metadata separately and do not join, detach or expand a shared workspace.

## Ownership And Allocation

Core owns a shared bare Git repository per canonical source under
`core/development/repositories/<repository-id>.git` and real linked worktrees under
`core/development/trees/<worktree-id>`. These are independent of application source/cache folders
and assistant transcript retention. The bare repository is shared infrastructure, not a separate
clone for every session. Preparing a workspace does not change the installed app's runtime or data.

A logical workspace retains its original assistant allocation identity and supports independent
[membership and session bindings](../workspace-sessions/feature.md), or belongs to one typed external
principal/user/task reference. It contains one worktree per
canonical repository under the existing allocation rule. Apps in the same repository share that
worktree; their installation identities and manifest subpaths remain separate bindings. Another
repository adds a child to the same logical workspace. A conflicting target branch is refused.
Question-only sessions have no workspace until source preparation.

The aggregate ID is `SHA256("workspace\n" + OwnerIdentity(owner))`. It is derived from persisted
owner records and excludes external display labels. The legacy `DevelopmentWorkspace` record
represents a worktree; its existing `id` remains the identifier in mutation, publication, document
and external MCP APIs. Its additional `workspaceId` identifies the logical group. This additive
projection preserves paths, branches, original/integration bases, grants, leases and replay IDs;
no Git migration or replacement allocation store is needed. Explicitly attached internal sessions
reuse this identity; unrelated sessions and external grants remain separate. Public labels never grant authority.

A group reports `released` only when every authorized child is released; otherwise an unavailable,
preparing or partially released group reports `attention`. There is no aggregate HEAD or branch. A separate [workflow record](../workspace-lifecycle-controls/feature.md)
tracks explicit verified completion and cleanup across children. Child failures do not hide other
authorized repositories.

## Workspace Names

Logical workspaces have a persisted purpose-based `name`, separate from the owner label, session
conversation title, branch and stable identity. Creating agents supply a short English task name; Harness
preparation and the direct Core MCP `prepare_workspace` catalog require it. Legacy service callers
and records remain readable. Meaningful existing external labels remain usable as a fallback;
generic agent labels fall back to "Workspace" without presenting an opaque ID as a task description.
When the Harness worktree action derives a name from its conversation title, it retains that resolved
name before contacting Core. Retrying the same request after a rename or restart keeps the original
preparation arguments; an explicit changed name remains a conflicting request.

Session agents rename their workspace through `POST .../workspaces/name` with `{ requestId, name }`.
Inspection managers use `POST .../workspace-inspection/{workspaceId}/name`; browser administrators use
`POST /api/development/workspaces/{workspaceId}/name` with normal session and CSRF authority.
Direct external agents use `rename_workspace` with their own worktree or aggregate workspace ID.
The existing workspace management permission, current ownership and source authorization apply.
Names accept at most 120 nonempty plain-text characters without control or surrounding whitespace.
App creation derives a bounded name from the application title and removes trailing whitespace
after truncation, so valid application names also produce valid workspace names.

Core stores one atomic metadata record and replay receipt per logical workspace. Same-ID retries
preserve the original name arguments and never roll back a later rename. Renaming changes no Git
files, branch, source stamp, active consumer, lease, permission or runtime admission. The existing
workspace observation stream invalidates readers after a rename; inventory exposes the latest name
and metadata time across all of its repository bindings.

## Workspace Branch Names

New worktree allocations use `hosty/<task-slug>-<suffix>`, for example
`hosty/shared-agent-skills-876c1c82d556`. Core derives the slug from the persisted
logical workspace name at allocation. Unnamed compatible callers use a meaningful
legacy task label or `workspace`. New branches use up to 32 lowercase ASCII letters, digits
and hyphens. If the normalized slug contains non-ASCII text or is empty, Core uses
`workspace` with the usual unique suffix. Localized display names retain their spelling.
Agents translate the task purpose when preparing the workspace. Core performs no translation.
Core decodes Git's standard output as UTF-8, so worktree validation reads the exact
registered ref on Windows regardless of the host console code page.

The suffix normally contains the first 12 hexadecimal characters of the full worktree
ID, giving a maximum ordinary branch length of 51 UTF-8 bytes. Existing refs and pending
reservations in the same managed repository extend the suffix by four characters at a
time, up to the full ID. Ref namespace conflicts are included. Exhaustion refuses
allocation without modifying an occupied ref.

A versioned naming descriptor freezes the slug and suffix length in the worktree
record before Git mutation. Git creates the branch and a private
`refs/hosty/allocations/<worktree-id>` receipt in one ref transaction. That receipt
binds the full allocation ID, branch and original base. Interrupted preparation only
attaches a branch with matching receipt and base; an unrelated matching name or HEAD
is insufficient. Cleanup removes the receipt using its expected object ID after
removing the owned branch.

Workspace and conversation renames leave the registered branch unchanged. A new
repository added later uses the purpose name current at its own allocation; repositories
already in the group keep their branches. Clients, inspection and publication use the
exact registered branch instead of reconstructing it from an ID.

Existing records without a naming descriptor retain
`hosty/session/<64-character-worktree-id>` exactly. Preparation replay, restart,
cleanup, Delete and Discard accept that legacy format without a branch or path migration.
Unknown or inconsistent naming descriptors are refused. Full allocation identity,
repository/path validation, actual Git HEAD checks and existing authority remain in force.
Short branch names do not shorten internal IDs or change directory ownership.

## Authorization And APIs

Core uses the reviewed `apps.sources.full` permission for workspace and publication operations.
Harness requests it; Shell discovers apps with this full-source grant and opens their own source UI.
Core accepts the old `apps.sources` manifest alias and migrates persisted grants without another
review. Install Core before updating Harness to the canonical name. `apps.sources.read` does not
authorize workspace operations. The manifest schema version is unchanged.

Assistant requests use `/api/internal/apps/{assistant}/sessions/{session}/workspaces` with the app
service bearer and `X-Hosty-User-Token`: a browser app identity with continuous authority and a live
authorizing Core sign-in. The conversation ID scopes its authenticated session binding; joining another workspace requires
explicit membership and attachment.
Delegated and read-only MCP credentials do not authorize preparation.
Core checks the persisted permission and the user's current administrator/access state on every
request. The interface or assistant role alone grants nothing. Bindings enforce installation, user, membership
and session association. Existing read-only Core MCP credentials confer no workspace mutation rights.

| Method / suffix | Operation |
| --- | --- |
| GET collection | List this session's bindings, including released records |
| POST collection | Prepare with `requestId`, `sessionId`, `appId`, `sessionPath`, purpose `name`, optional `targetBranch` / `leaseId` |
| GET `/{id}` | Observe current source state |
| GET `/{id}/viewer` | Resolve an authorized session belonging to the current user, or an explicit unavailable reason |
| POST `/{id}/diff` | Preview `{ path, view: "session" or "local" }` |
| POST `/{id}/operations/{kind}` | Run a managed operation with a UUID `requestId` |

Administrators use `/api/development/workspaces` to list active records across assistants and
`/{id}` to inspect one. Browser POST diff and operation routes require the administrator session and
CSRF. Responses use `Cache-Control: no-store`. Managed requests produce Core audit records; observed
external Git activity does not acquire a fabricated managed-operation audit entry.

The [Harness development page](../harness-development-ui/feature.md) reads the Core inspection
projection. The [standalone Workspaces app is retired](../workspaces-app/feature.md).
Harness resolves viewer destinations through the current user's authorized session association.
The destination opens that attached assistant session, with Harness sessions using its
Development page. Another participant's conversation is never a fallback destination. Missing/replaced assistant installations and external owners return explicit
unavailability instead of a fabricated conversation link.

## Read-Only Inspection Contract

The routes below live under `/api/internal/apps/{appId}/workspace-inspection`:

| Method / suffix | Result |
| --- | --- |
| GET collection | Authorized logical groups, typed owners and all child records, including clean and released worktrees |
| GET `/{workspaceId}/worktrees/{id}` | Local Git observation, original-base file statuses, up to 100 commits, recorded PR evidence and known consumers |
| GET `/{workspaceId}/worktrees/{id}/diff?path=...&view=session\|local` | Existing bounded, contained regular-file diff; local means uncommitted, session means original base to current files |

All routes require the matching app service bearer, the explicitly reviewed `apps.workspaces.read`
permission and that app's active `hostyg_` user credential. The acting user must currently be an
enabled administrator. Core cookies, delegated credentials and MCP-only credentials do not satisfy
this ordinary app contract. Neither `apps.sources.full` nor `apps.sources.read` implicitly grants
inspection; inspection grants no source, Git or lifecycle mutation authority. The retired
`apps.workspaces.manage` name remains unsupported. Existing assistant and external mutation
credentials retain their original checks; task IDs are not execution authorization boundaries.

Every inventory, detail and diff revalidates current membership, effective private-source grants,
current app bindings and the repository-scoped sharing grant. An inaccessible child is omitted entirely from inventory, including counts;
direct reads refuse access. Diff access is checked again before returning bytes. Historical source
records do not revive a revoked or cleared connection. An administrator role alone does not grant access to another internal workspace, even when its
repository is public. An explicitly invited contributor can inspect the shared local private
checkout without borrowing the source owner's provider credential.

Responses use `Cache-Control: no-store`. The projection excludes source credentials, publication
connection IDs, operation command bodies and transcript content. Local observations do not fetch,
merge, commit, publish or change runtime source. Ahead/behind compares HEAD with the last fetched
target ref. Source previews reuse the regular-file, traversal, binary and output limits of the
existing worktree diff service.

PR URLs remain references when no verified observation exists. Provider facts require a matching
worktree owner, repository, current user-owned unexpired connection and published HEAD. The view
shows the observation timestamp, check states and review summary, without review comment bodies.
It does not call the provider to refresh facts. Older PR cycles retain their URLs and known heads,
not an inferred live state. One merged PR does not close the group.

Known consumers include Core-registered running local services and installed source overrides.
Leases are retained activity claims, not proof of a live agent. This read projection does not
inventory all native processes or Docker mounts and introduces no filesystem isolation.

## Git Operations And Recovery

Core serializes its managed operations. It stores intent, argument fingerprints and results in
owner-only atomic JSON records before advancing Git refs. Retries reuse the exact request ID and
arguments. A reused ID with changed arguments is refused. Pending operations block new mutations
until reconciled; the operation API exposes their durable commands for explicit recovery after reload.

- `commit` takes selected repository-relative `paths`, `expectedHead`, `message`, `authorName` and
  `authorEmail`. Shared internal workspaces additionally require an actor-bound, expiring
  selected-content review; stale reviewed bytes or HEAD are refused. An isolated index creates one commit with the supplied attribution, preserving
  unrelated staged paths. HEAD advances with compare-and-swap. No automatic message, squash or amend
  is applied. Interrupted commits with a recorded object at HEAD are recognized without replay;
  their index can require inspection. Unproven outcomes are marked `unknown` for explicit recovery.
- `refresh` fetches the target without modifying the session branch.
- `merge` explicitly integrates the latest target into a clean worktree using the supplied author,
  message and expected HEAD. Conflicts remain visible. `abort-merge` aborts a pending integration
  with an expected HEAD check. Original base and integration base remain distinct.
- `lease` / `release-lease` manage durable activity identifiers. They do not expire merely with time.
- `references` retains bounded HTTPS pull request links. Caller-provided links do not prove merge.
- `cleanup` releases eligible source and its owned branch; its expected HEAD is mandatory.

Git runs non-interactively with hooks, fsmonitor, inherited Git overrides and global credential
helpers disabled. Output and execution time are bounded. These controls cover managed operations;
source content and native agents still belong to the trusted local workflow.

## Observation And Interfaces

Core observes active source and Git metadata through [filesystem and mutation events](../workspace-event-observation/feature.md), independently of assistant lifetime. Quiet healthy worktrees have no periodic Git scan.
It reports timestamped local file state, HEAD, ahead/behind counts against the last fetched target,
conflicts and observation errors. Missing or unreadable source is unavailable, never clean.
Direct edits and commits are visible without an assistant notification. One corrupt record is logged
and does not block observation of other workspaces.

Both UIs separate uncommitted changes from original-base-to-current changes. A commit does not empty
the session diff. Repository-wide previews include untracked and committed changes; Shell also filters
by known app subpath and uses its existing text/image diff components. Preview paths, file types and
output sizes are checked. A temporary index preserves the before side when a committed deletion is
recreated as an untracked file, without staging the user's files.

Harness offers `hosty-workspaces` through a loopback, session-key-authenticated MCP endpoint. Core
credentials stay inside Harness. Its own app grant is held only in memory, separately from any
cross-app MCP delegation seed, and supplies source operations and activity leases. Core checks the
current app grant, `apps.sources.full` and administrator on each operation. The grant is not exchanged
for other applications' tokens or persisted with the session. Tools bind to the session and its user; workspace preparation requires
an attached app. The normal provider approval policy remains in effect. Every initial/resumed message
instructs the agent to prepare before editing, work only in registered worktrees, avoid original source
checkouts and use Core Git operations. These are cooperation instructions, not filesystem isolation.

Harness persists workspace associations and checks Core before resuming development after a lost
response or restart. It acquires activity leases before execution, adds a lease when an active agent
prepares source, and releases on an idle result. Lease failures prevent resumption. Cancellation,
process failure or shutdown can leave a conservative lease because provider stop does not prove all
native work has ended. Shell administrators can release it after checking that the consumer stopped.
Deleting an assistant session does not delete Core source.

The Harness session panel offers preparation, target fetch, diff views and explicit cleanup. Shell's
administrator Dashboard lists development across assistants, observations, active leases and recovery
controls. It supports inspection even if the assistant is unavailable.

## Cleanup And Boundaries

Cleanup requires clean, available source without a pending merge, no activity lease, no selected
installed-app source override and no known live local process or Docker mount consuming the tree.
Ordinary workspace cleanup freshly fetches the target and requires the session HEAD to be an ancestor.
A reported PR merge or submitted URL is insufficient. The publication service has a separate internal
cleanup path after a durable authorized completion request and provider verification of the exact
published head. It supports submitted contributions and squash merges without bypassing clean-file,
lease or runtime-consumer checks. Unknown consumer state refuses removal.

Cleanup validates the owned path, repository, registered branch and expected HEAD. It uses ordinary
Git worktree removal without force and preserves retryable `releasing` state after partial failure.
Branch deletion is compare-and-swap and repeats target validation; a changed branch is preserved.
Released records retain ownership, bases, operations and PR references, while active lists exclude
them. Shared repository objects are retained; historical worktree directories are not kept for diffs.
Arbitrary external processes and direct Git changes remain outside managed coordination.

Existing source overrides remain available. Selecting a worktree for isolated execution and separate
test data belongs to [sandbox runtimes](../app-sandbox-runtimes/plan.md). Remote publication, provider
merge verification, CI and PR history belong to [PR lifecycle](../assistant-pr-lifecycle/feature.md).

## Selecting A Workspace For Runtime Development

Selecting a worktree as a runtime app's source requires Core confirmation when requested by an app,
including Shell. Registered worktrees have no exception to this rule. Direct CLI/Core operators can
still select them subject to the common source-path restrictions. Harness's workspace API and source
editing keep their existing `apps.sources.full` authorization; Shell does not acquire that permission.

## Declared Worker Source Access

Harness's [Worker service](../assistant-shared-docker-runtime/feature.md) sees the Core-owned tree
collection through a persistent generic mount. Workspaces remain Core records with their existing
paths, owners, branches and leases; resetting Harness does not import or migrate them. External
agents keep their existing bindings. Creating/removing an eligible tree does not restart either
Harness service, while specific consumers still prevent cleanup. The shared administrator runtime
does not isolate one exposed worktree from another.

## Testing Expectations

- Verify normalized, byte-bounded readable branches, non-Latin names and fallback labels;
  exercise occupied refs, namespace conflicts and concurrent owners with the same purpose.
- Recover preparation before and after the atomic ref transaction and worktree materialization.
  Verify that the original request completes a pre-upgrade allocation with a Cyrillic branch on Windows.
  Refuse missing, changed or symbolic allocation evidence without adopting or removing foreign refs.
- Preserve legacy branch names through replay, rename, restart and partial Delete/Discard recovery;
  validate both naming formats and remove new allocation receipts during authorized cleanup.
- Verify exact registered branch values through Harness, external/Core-source preparation,
  observation, publication and provider PR reads.

- Harness preparation freezes a derived name before Core admission, then preserves it across lost
  responses, conversation renames and process restart without accepting changed explicit arguments.
- App creation accepts trailing title whitespace and a space at the generated-name truncation
  boundary; exact-request retries recover the same valid creation workspace.

- Aggregate identity survives serialization, restart and external label changes; two repositories
  join one owner while legacy worktree IDs, paths and operations remain unchanged.
- Inspection requires its distinct grant and current app/admin identity, rejects mixed/Core or
  delegated credentials, and does not authorize legacy mutation routes.
- Test private-source removal, reassignment and credential revocation; unrelated authorized groups
  remain visible while inaccessible metadata and bytes are withheld.
- Exercise clean, unavailable, preparing and released children, path traversal, staged/untracked
  changes, commits and a substituted worktree/group pair without mutating Git state.
- Verify current-origin session links and missing installations, multiple PR cycles, expired or
  removed provider connections, repository/head mismatch and absence of private review bodies.

- Exercise duplicate/concurrent preparation, monorepo bindings, distinct owners, reinstall ownership,
  latest target versus existing base, fetch failure and registry restart without baseline mutation.
- Verify service permission, app audience, current administrator role, browser session/CSRF and
  rejection of invalid service bearers across the real HTTP pipeline.
- Preserve an upgraded Harness full-source grant and its discovery in Shell; documentation-reader
  apps are not source tools and cannot invoke workspace operations.
- Test commit attribution/replay, stale HEAD, direct Git observation, full/local diffs, untracked
  recreation, conflict/abort and recovery without repeating unknown mutations.
- Refuse dirty, unmerged, leased, missing and consumed workspaces; exercise partial cleanup recovery.
  Run the ordinary-app scenario through Core lifecycle and verify the actual local process identity.
- Test MCP authentication/notifications, initial and resumed instructions, no allocation for chat,
  failed activity coordination and UI retry identities/diff views. Build Core, Shell and Harness;
  check Native AOT serialization, versions and the documentation index.

- Verify source/mount approval, protected paths and symlinks, stale snapshots and caller revocation;
  require confirmation for app-selected workspaces and preserve operator authority and intentional Docker source mounts.
