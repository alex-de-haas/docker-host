---
created: 2026-09-29
updated: 2026-12-23
summary: GitHub pull request publication, review, merge and completion for assistant session workspaces.
components: [apps/core, apps/harness]
---

# Assistant Pull Request Lifecycle

The owner explicitly approved Ready and implementation in chat on 2026-09-29, including GitHub-first
scope and the shared MCP policy. The approved working plan was marked Ready before implementation;
its completed replacement and code were committed together after the later request to prepare a PR.
There is no separate intermediate status commit. Remaining native permissions were not authorized by
that approval and retain their separate Draft plan.

Core owns GitHub.com publication records for registered session workspaces. The assistant chooses
when to commit, publish a draft or ready PR, resolve addressed feedback, merge, complete and request
cleanup. Core validates and executes those requests and observes remote facts independently. A passed
check does not schedule a merge. Core does not own the conversation or decide its workflow.

## Authority And Storage

The internal session API authenticates the assistant installation and the administrator's current
app credential. Workspace ownership includes the installation, user and session.

For Core MCP calls made through an agent provider, Core checks the initiating consumer's current
`apps.sources.full` grant. Remote publication commands such as configure, publish and merge also
require `core.publications.write`. Listing connections and local commits require only source access
from the consumer. Core attributes the workspace and commands to the executing provider session.
A newly configured publication records which consumer installation supplied the grant. Background
observation rechecks both installations, the administrator and the consumer's reviewed access.
If another session of the same administrator configures the publication, Core uses that publishing
session's grant for PR observation and review. A worktree with no publication or PR references
contributes nothing to a grouped workspace's PR scope.

Each publication explicitly selects one of the user's GitHub connections. Core uses the existing
per-user connection lock and refresh path; another user's connection cannot substitute for it.
Provider credentials stay in Core, including authenticated Git push. Credentials are passed through
process environment overrides, with configured credential helpers, redirects and hooks suppressed.
They are absent from MCP configuration, API responses, operation records and audit details.
The external read-only facade and delegated Core MCP grants remain read-only.

New-comment admission borrows the already-held selected connection to recheck private source grants
without re-entering the per-user credential gate. Each checked grant must name that same connection.
A worktree with private grants for different connection IDs is refused before the comment POST.
Existing source-read, reply and resolve validation retain their existing paths.

Local agents still have the accepted cooperative working-directory contract. This API does not claim
exclusive Git access or a filesystem sandbox. Native edits and commits are observed by the existing
workspace service; PR facts come from GitHub, including actions taken outside Core.

Records live under `core/development/publications/<workspace-id>.json`, with owner-only atomic writes.
A mutation records its UUID, kind, immutable argument fingerprint and pending intent before remote
side effects. Retry the same request and arguments after an uncertain response. A different request
cannot overtake a pending operation. PR discovery reconciles matching source repository, branch and
base before creating a PR; multiple matches or incomplete observations fail closed. A confirmed merge
can be recovered without invoking merge again. Failed operations retain their errors and identity.

## Operations

Routes are under `/api/internal/apps/{appId}/sessions/{sessionId}/publications`:

- `GET /` lists durable records; `GET /connections` lists the user's GitHub connection summaries.
- `GET /{workspaceId}` refreshes the provider observation.
- `POST /{workspaceId}/{kind}` accepts a UUID `requestId` and operation-specific arguments.

Harness exposes these as `pr_list`, `pr_connections`, `pr_status`, `pr_configure`, `pr_commit`,
`pr_publish`, `pr_link`, `pr_ready`, `pr_resolve_review`, `pr_merge`, `pr_corrective`, and `pr_complete`
on its authenticated local `hosty-workspaces` MCP server. The service token never enters the native
agent. Calls use the [shared MCP approval policy](../assistant-approval-rules/feature.md), including
writes and merge; there is no separate PR approval toggle.

For a registered worktree awaiting publication setup, Core's `pr_status` returns
`state: unconfigured`, the connection selection and configuration steps, and the Git author
requirements for the first commit. This read creates no publication record. Once a connection
is configured, `pr_status` returns the publication record with its provider observation.

Configure binds a canonical HTTPS GitHub.com repository to a concrete connection. It selects the
upstream when the account can push, otherwise creates/verifies a fork in the upstream network.
An explicit `fork` also selects this path. Core first reconciles user-owned forks (including renamed
forks), verifies the upstream network and push rights, and repeats reconciliation after an uncertain
creation response. Provider restrictions, fork creation delay, missing PAT
permissions and unavailable identities produce actionable errors rather than assumed success.
Configuration includes dependencies and completion requirements. Ordinary configuration is locked
after publication. An unfinished merged publication supports an explicit `pr_configure` correction:
supply `policy`, its exact prior value as `policyAmendment.previousPolicy`, a nonempty
`policyAmendment.reason` (at most 2000 characters), and the clean published `expectedHead`.
Core revalidates the caller, connection, PR identity and merge before saving. Connection, destination,
dependencies, cleanup and outcome are preserved; no fork, push or source reopening occurs. The
operation journal retains the old and new requirements, reason and actor. Stale policies/heads,
unavailable merge facts, final outcomes and paused/deleting workspaces refuse the correction.
Repeating the same UUID and input recovers the same operation. Missing optional amendment fields
preserve legacy request fingerprints. A correction reobserves release evidence; `pr_complete`
remains a separate request and never follows automatically.

`pr_commit` uses the user's explicit Git profile, otherwise the connected GitHub account's verified
primary email and name. OAuth device authorization requests email-read access; an older connection
may need reconnection or explicit profile identity. Authentication is not Git attribution. A commit
operation retains its resolved author for recovery. Harness records the contributing adapter;
Core retains contributors and adds missing Co-Authored-By trailers. Recorded contributors are also
retained in merge/squash messages. Ordinary workspace/native commits keep their explicit attribution.
Repository commit and merge instructions remain the agent's responsibility.

A workspace commit receipt that confirms failure before a commit result was recorded also settles
the publication receipt as failed. Core matches the request ID, actor and exact workspace command.
The next publication command also reconciles older pending commit receipts against the workspace
journal. A failed commit remains in history, and an authorized caller can submit a new request.
Missing or uncertain workspace evidence keeps the publication pending.

Publish also updates the title/body of an existing open PR when called again with a new request ID,
the same expected head and the intended draft state. It preserves the PR number and reconciles the
existing contribution instead of creating a duplicate.

Publish requires a clean active worktree and exact `expectedHead`, pushes that commit without force,
and creates or updates the PR title/body. `draft` selects creation posture; `pr_ready` marks an existing
draft ready. Updating an already-ready PR does not turn it back into a draft. Link validates an
existing PR number against repository, branch, target and current workspace head. Review observations
include thread IDs, paths, lines and bounded comment text as provider data. Thread resolution is an
explicit request for feedback already addressed and verified, never an automatic merge-gate shortcut.

Merge refreshes GitHub state immediately before submitting its SHA-bound merge request. The PR must
be open, non-draft and cleanly mergeable, with the requested head, no unresolved review threads,
no blocking/required review decision and no failed, pending or unknown checks. GitHub enforces its
repository protection and allowed merge methods. Core defaults to a regular merge; squash/rebase
require an explicit method and remain subject to repository policy.

## Operator Review In Harness

The workspace inspection API adds `GET /{workspaceId}/worktrees/{id}/review` and `/review/diff`
under `/api/internal/apps/{appId}/workspace-inspection`. Scopes are `local`, `session`, `target`
and `pull-request`; a PR scope names an exact bound `pullRequestUrl`. Inventory returns an opaque
revision, source SHAs, bounded files and full review coordinates. File reads accept that revision
and reject a changed source. Target uses the cached target ref, without network fetch. PR snapshots
use the selected connection's authenticated compare response, immutable merge base/head and bounded
validated patches; incomplete provider responses fail explicitly. Read authorization checks current
workspace/source access before and after provider/Git reads. General workspace inventory continues
to omit private comment bodies.

`POST /{workspaceId}/worktrees/{id}/reviews/reply`, `/reviews/resolve` and `/reviews/comment` require the same own-app
service/user authority, administrator and source-management permission. Each command names its exact
PR URL, expected published head, thread ID, UUID and explicit `authorIntent`; replies also carry a
body. New comments carry `path`, `diffSide`, `startLine` and `line` with an empty `threadId`;
the response returns the created thread and comment IDs. The operator must own the selected GitHub connection, including when inspecting another
administrator's workspace. Dirty local edits do not prevent discussion or get staged/published by it.
Current PR/thread identity is refreshed before a new mutation. The browser BFF enforces same origin
for POST and does not accept delegated facade credentials for these operations.

A separate worktree review journal binds operation UUIDs and immutable fingerprints to user,
connection, repository and PR. Pending operations cannot be overtaken. A reply records intent before
posting and includes a recovery marker that is removed from returned comment text. After uncertain
admission, retry only reconciles that marker; it never blindly posts a second reply. Resolution
reconciles an already-resolved thread. The browser retains the full original pending command across
reloads, preserving its expected head even after a provider refresh. An unavailable result remains
pending. New comments validate a positive ordered same-side range entirely within one complete
published patch hunk, refresh the PR immediately before admission and pin the REST request's
`commit_id` to the expected head. Root-thread marker reconciliation precedes moved-head/closed-state
checks and never reposts a possibly accepted comment. Malformed post confirmations stay pending.
Ordinary legacy reply/resolve fingerprints retain their original serialized shape.

Review observations retain compatibility with the original comment-body array while adding each
comment's identity, author login/kind, timestamp and URL. Threads include current/original line ranges,
start/end sides, outdated/file state and explicit comment completeness. Local overlap evidence is
separate from provider resolution and does not mark feedback addressed.
Working review scopes may name an explicit comparison PR; their source identity includes its URL
and published head, and file responses distinguish complete unpublished RIGHT-side working-line
ranges from unavailable evidence. These ranges never authorize posting working coordinates.


## Observation And Completion

Core's [shared PR scheduler](../harness-pull-request-inbox/feature.md#shared-observation) observes
eligible active workspace publications without a model turn. Visible running checks and missing or
pending merge-completion evidence use the active interval; no-subscriber observation uses the slower
baseline. Paused and completed workspaces retain observations without background provider reads. It rechecks the assistant installation/grant and enabled user,
then uses the selected connection. Unavailable provider access is a timestamped unavailable result.
Old observations do not count as fresh evidence. Observed external merges are facts, not proof that
Core authorized them. No automatic merge or cleanup follows an observation alone.

Each observation separates PR state, head, draft state, mergeability, CI/review results and completion.
Merged PRs retain their merged state when release verification is unavailable. Completion policy
explicitly chooses exact merge-commit check names, workflow IDs and artifact selectors; PR-head
checks do not satisfy these post-merge requirements. An empty policy means
merge itself supplies the post-merge evidence. Workflow observations select the actual merge SHA and
target branch, rather than a moving latest-main badge. Unknown, missing or failed evidence blocks
merged completion. The observation includes a bounded `completionIssue` naming the first unmet
requirement, its kind, merge commit and state (`missing`, `pending`, `failed`, `unverified` or
`unavailable`), plus a diagnostic error. Workspace cards present this structured issue separately from PR-head
checks: missing/pending results are waiting, unavailable/unverified results are unknown, and stale
failures are neutral last-observed evidence. Completion still requires the same verified policy.
Checks and completion issues can carry a [GitHub Actions](../github-actions/feature.md)
link with the run ID, a canonical URL and the attempt and job ID when known. A retry
requires separate authority and leaves the completion policy intact.
Provider failures retain the merged PR state without
exposing response bodies or credentials. Checks with duplicate names must all succeed; incomplete
pages and unknown states remain unavailable. The latest matching workflow must be completed and
successful; an older success cannot cover a later failed or pending run. PR-triggered workflows do
not establish release completion.

For publishers that verify and reuse existing image digests, select the exact merge-bound ready-release
workflow as completion evidence. The original image revision can legitimately precede the release;
this does not relax the separate GHCR artifact selector's exact merge-revision requirement.
Supported artifact selectors are:

- `release`: exact Git tag resolving to the merge commit and an uploaded asset on its published release.
- `npm`: public npm package name and exact semantic version, with matching `gitHead` and integrity metadata.
- `ghcr`: public GHCR image name and exact semantic-version tag; runnable manifests' config digests,
  source repository labels and revision labels must match the merge commit. Public registry reads
  receive no GitHub credential. Missing metadata or private artifacts are unavailable evidence.

Dependencies are workspace IDs within the same owner/session. Core rejects cycles and missing or
foreign resources. A dependent publish/merge waits for dependencies to merge and satisfy their exact
artifact conditions. Operations remain per repository, preserve partial outcomes and revalidate each
merge; they are not an atomic cross-repository transaction.

After a merge, `pr_corrective` prepares the next PR in the same active workspace, including after
`pr_complete` with outcome `merged`. No workflow transition is required. Paused or completed
workspaces require Resume. The `submitted` and `abandoned` outcomes remain final.

Supply the current local `expectedHead` and a fresh `requestId`. Core verifies the previous merge,
retains its PR reference and selects a new remote branch for the next push. This operation leaves
the local branch, index, files and activity leases intact. Uncommitted changes are allowed if the
worktree has no conflicts. Commit them before pushing or publishing. The next `pr_publish` creates
a separate PR and the original remote branch can remain present.
The assistant performs required source corrections/target integration in the worktree and
can explicitly configure the new cycle's release selectors before publication. The historical reference
retains the merged PR's last observed summary, including title, state, merge time when supplied by
GitHub, CI/review totals, head and observation time. Review comment bodies are not copied into this
summary. Inspection projects it only under the existing publication owner, connection and repository
checks and only when its head matches the historical reference. It is labelled historical evidence;
it is not refreshed implicitly and cannot satisfy a new PR's merge checks. Older references without
a retained observation remain unknown rather than being reconstructed from the active PR.

Complete accepts `merged`, `submitted` or `abandoned`. Merged requires verified post-merge evidence;
submitted requires the intended open PR and records **Submitted for review**, without waiting for an
upstream maintainer. The published head must equal the clean workspace head. Other session workspaces
must have published, verified or explicit dispositions. Already-released legacy workspaces without
publication records retain their completed cleanup disposition; incomplete dependencies remain blockers.
An abandoned disposition is explicit and is not displayed as successful completion. Unpublished work
can be abandoned without inventing a PR; automatic publication cleanup is refused because it lacks
a remote recovery reference. Explicit workspace cleanup retains its ordinary checks. A completed
contribution's recorded outcome does not change when a maintainer later merges or closes it.

Harness saves session PR references before requesting completion. Core also retains provider/repository,
PR URLs, submitted heads and corrective history after checkout removal. Optional cleanup is a durable
request, rechecked by the observer: current publication evidence, unchanged clean files, no conflicts,
no activity leases and no active source/runtime consumers. Submitted or squash-merged work can use
publication evidence instead of local commit ancestry. Dirty or in-use work is preserved. Source
merge, artifact publication, installation and runtime selection remain separate facts.

Harness's Source workspaces section displays Core state, PR links, CI/review status, pending/failed
operations, completion and observation freshness. Publication mutations are requested through the
agent; there are no new Publish/Merge/Complete buttons. Existing workspace controls remain available.

Background publication observation shares the [PR inbox scheduler and account budget](../harness-pull-request-inbox/feature.md#shared-observation).
Visible workspace PR scopes select the adaptive cadence. Compact reads preserve repository and
branch correlation but carry no completion evidence; merged publications, explicit actions and
cleanup continue through the full policy verifier. The read-only inbox adds no publication commands.

## Recovery Verification

The recovery contract ships in Core/CLI 0.173.0 and Harness 0.90.0. Upgrade Core before using
policy amendment from a client. Verification on macOS ARM64 includes the 226-test publication
selection, 54 final provider/authority/origin regressions after main integration, Harness transport
and type checks, and production client builds. The local `pull-requests` integration suite exercises
normal password identity, independent users, PR actions and recovery in an isolated managed child;
its owner verifies Finish cleanup. Provider fixture coverage is separate from real release evidence.

For a retained merged publication, read its current policy and exact published head, explicitly
correct mistaken PR-only requirements to the repository's actual merge-bound validation/publication
workflows, then reobserve and request `merged` completion with cleanup disabled. The installation's
selected app runtimes and source-workspace completion remain independent.

## Push Rejection And Recovery

GitHub pushes request one exact branch without force and use Git porcelain results to recognize
explicit ref rejection. Workflow permission, authentication, repository access, branch protection,
non-fast-forward and other explicit hook rejections return fixed actionable Core messages. Raw Git
output, provider credentials, authorization headers and credential-bearing URLs are never returned
or retained. Safe push receipts carry `errorCode` and the same diagnostic message.

A definite rejection marks the operation failed and retains its original request ID for retry after
the owner corrects access or integrates remote history. Timeouts, transport loss and unrecognized
outcomes remain pending, with a safe category or exit code and instructions to inspect remote state.
Renewing the selected source connection preserves its ID and all publication bindings. Retrying the
original request clears stale diagnostics after success and still reconciles existing PRs.

## Testing Expectations

- Verify ownership, installation/permission revocation, connection ownership and credential exclusion.
- Exercise publication through an independently installed agent provider. Cover connection reads,
  the separate remote write permission, provider-session attribution and revoked consumer access.
- Verify classified push rejections, timeout/transport uncertainty, credential-free diagnostics and persisted receipt recovery using the same request ID after connection renewal, without duplicate PRs.
- Exercise explicit policy correction after source-workspace completion, stale prior-policy/head
  rejection, authority revocation, native-edit and pause races, retained bindings and separate
  completion. Verify identical replay and unchanged legacy fingerprints. Test PR-only check
  diagnostics, latest-workflow failures, incomplete provider data and merge-bound release evidence.
- Verify immutable PR/target comparisons, exact revision guards, full side/range coordinates and
  incomplete patches without index/ref mutations or dropped threads.
- Exercise reply/resolve recovery with moved heads, closed PRs, lost/unknown replies, unchanged UUIDs,
  own-user authority and deletion races. Verify review-journal cleanup retains other owners.
- Exercise lost create/merge responses with identical retry IDs, changed arguments, external actions,
  mismatched PR associations, stale heads, failed/unknown CI and unresolved reviews.
- Verify verified/user-configured attribution, commit retry identity and retained contributors.
  Exercise shared-workspace commit review refusal and recovery of matching legacy pending receipts.
  Verify that missing or mismatched workspace evidence continues to block later publication commands.
- Exercise consecutive PRs before and after merged completion, including an active lease, local
  changes, unchanged workflow revision, replay, stale heads and paused or completed workspaces.
- Exercise dependency cycles, incomplete multi-workspace dispositions, corrective branch history and
  exact merge-bound checks/artifacts, including unavailable release evidence after a confirmed merge.
- Verify submitted and merged cleanup preserves dirty files, active leases and runtime consumers, and
  retains provider history after removing the worktree.
- Test real local MCP transport, Ask/Run unprompted/Disabled, ownership, cancellation and restart
  recovery without duplicate native approval, plus both adapters' proxy configuration.
- Build Core including Native AOT, run Core/Harness tests, build Harness/Shell and test profile controls.
  Live provider acceptance requires a configured GitHub account and a disposable contribution target;
  fixtures do not prove an account's actual token scopes or organization policy.
