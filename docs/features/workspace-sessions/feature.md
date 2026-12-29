---
created: 2026-10-25
updated: 2026-12-29
summary: Core workspaces support concurrent private sessions, permission-based source access, attributable activity and independent conversation lifetimes.
components: [apps/core]
---

# Multiple Sessions In A Shared Workspace

> Commands for the bundled Harness and providers refer to the [historical checkout](../../root.md#harness-and-provider-history).

A logical workspace retains its source, name and workflow independently of its conversations.
An authorized application and initiating administrator can access every retained workspace on the Core. Each session has at most one active association; a workspace can have any number of
sessions, including none. Sessions from different users run concurrently in the same directories
and branches. Attaching or creating a session sends no message to a provider.

## Identity And Compatibility

Core persists session bindings and historical participation metadata in `core/development/participation`.
The original `WorkspaceOwner` remains immutable allocation evidence, preserving aggregate/worktree IDs,
paths, branches, bases and old request fingerprints. It does not supply another actor's credentials.
Internal and external workspaces use the same operation-permission model. Historical membership records
remain readable for compatibility but do not restrict source access or require a sharing dialog.

Attachment mutations carry a UUID and expected participation revision. Matching retries preserve later
detachments; conflicting arguments fail. Attach and preparation serialize to prevent conflicting
associations. An attached session can prepare another registered repository under the same allocation.
Session association selects working context; it is not a resource permission.

The session API remains `/api/internal/apps/{appId}/sessions/{sessionId}/workspaces`. Companion
`workspace-association` routes read the association and attach/detach a logical workspace.
`workspace-inspection/{workspaceId}/participants` reads activity and association metadata.

## Agent-created workspaces

A consumer can declare its originating conversation ID, title and app-relative viewer path when it
authorizes a native run. Core retains this binding with the admitted run. A provider that supplies
its run generation at admission cannot replace it on a repeated admission. A native MCP
`prepare_workspace` call carries the admission that authorized it, including calls from native
children using that admission. Core records the preparation request, run, known generation and
worktree in workspace participation. The source and lease receipts retain the native actor.
Additional repositories prepared by the same verified conversation share its logical workspace.

For hosted Codex runs, the provider identifies the reviewed Core tool in the agent's instructions.
When the Codex Apps catalog also advertises the Hosty connector's workspace preparation tool, the
provider disables that duplicate for the thread. Native children inherit the thread configuration.
If the catalog is unavailable, the run reports the filtering limitation and retains the Core routing
instruction. Independent external clients can continue preparing their own workspaces.

Harness shows each attached conversation once. Expanding a chat reveals native executions that Core
links to that chat and owner. For the selected chat, the panel also shows native child threads
observed in the loaded transcript, with their parent and current or last-known status. Accessible
Harness child chats in the workspace have links to their own conversations and their parent.
Executions with an unresolved origin appear under Agent activity. Workspace activity counts group
the chat with its identified native execution.

The owner can choose **Recover originating chat** in the workspace attachment dialog to restore an
existing association from matching evidence. Harness derives the provider installation, session and
observed runs from the selected chat's retained records. Core checks the current installation and
source permissions, user, preparation receipt, run admission and participation revision. For a legacy
admission without a conversation binding, recovery needs a matching run and generation retained by
Harness or an original session workflow binding. Where Core retained a generation, both observations
must agree. Missing or conflicting evidence leaves the association unresolved. An explicit detachment
survives recovery. The original chat keeps its transcript, provider context, approvals and worktrees.

## Source Access And Privacy

[Workspace permissions](../external-workspace-access-continuity/feature.md) combine the application's
operation permission with the initiating user's current rights. Collection reads and local source
operations do not filter by creator, session, app installation, credential or historical membership.
A fresh authorized credential can inspect and continue existing source without reallocating it.

Remote fetch/publication still uses the acting user's authorized provider connection. Retained local
source access does not transfer another user's connection, tokens or private provider evidence.
Harness lists, reads, mutates and streams only the current user's conversations. Other users' rows
have no private conversation link. Core omits provider grants and other sessions' command bodies
from source projections. Provider selection, history, drafts, attachments and approvals remain private.
Harness's existing installation-level provider connection settings retain their independent rules.

## Execution And Managed Git

Each execution claims its own worktree leases. Harness reports running/waiting activity through its
own current app authorization; stale active reports become unknown after 45 seconds. Confirmed
terminal failures remain visible until another current outcome replaces them. Monotonic per-session
report sequences reject delayed reports, while separate change timestamps exclude heartbeat-only
updates from activity ordering. Publishing an idle/failed state without exit acknowledgement retains
an unresolved lease and projects unknown activity. A lease by itself is
not evidence of a running process. Stop verifies the owning native/worker execution's exit before
releasing its exact claims. Missing stop acknowledgements retain the lease and recovery evidence.

Permission revocation fences new managed admissions. Pause
fences the workspace, coordinates its current-installation sessions and confirms only after consumers
reconcile. Other installations and arbitrary external processes require their own recovery.

Hosted MCP source operations take their acting session from Core's authenticated invocation claims,
including review, commit, merge and activity leases. They use the same actor as the session HTTP API,
even when the workspace was allocated by a lost external client or an earlier hosted conversation.
The allocation owner remains unchanged. Clients without signed session context retain their existing
opaque task attribution. Another execution's active lease still blocks branch-replacing operations.

Core serializes a bound session's activity and lease release with changes to its own workspace.
Git commits and publications no longer take a host-wide lock for these checks. Operations within
one workspace still serialize, and Git operations on a shared repository can queue behind each
other. Attach and detach coordinate across workspaces to keep each session bound to at most one
workspace. On Windows, Core coordinates the opening of a JSON record with replacement of the
same file so a reader can keep a consistent snapshot while the next update proceeds.

Managed mutations serialize on stable workspace/worktree identity. Branch-replacing operations
refuse other or unknown writers. Shared-workspace commits require an explicit selected-file review
bound to the actor, participation revision, HEAD, exact Git tree and a 15-minute expiry. An isolated
index commits only that snapshot; changed selected content is refused and unrelated files remain
uncommitted. Provider connections are acquired after workspace admission where both are required.

Native writes remain cooperative: simultaneous changes to the same file have no automatic merge
or isolation guarantee. Agent context identifies shared source, exposes bounded participant activity
and requires rereading files after another participant's edits. Permission revocation cannot erase source already read or establish a filesystem boundary inside the shared worker.

## Navigation And Lifetimes

Harness combines conversations and workspace groups on Sessions. Its left-hand list contains authorized
non-deleted workspaces, including external and sessionless ones, and accessible conversations not
represented by those workspace rows. Attached conversations appear in the workspace's right-hand
Sessions section instead of separate list rows. An accessible chat remains individually reachable
when its workspace is absent, deleted or inaccessible. All workspace rows use the same hammer icon,
with no external marker, secondary label or tooltip.
Internal and externally allocated workspaces show only the current user's accessible Harness sessions
as selectable rows in the Sessions sidebar, with a plus that creates one idle conversation. Empty workspaces offer
explicit creation without creating a chat on selection. Other hosted participants' titles and activity
appear in the right-hand details panel without private conversation links. Standalone chats have no
workspace panel. External allocation remains provenance: its original record and source are retained,
but it does not appear as a hosted conversation or contribute inferred session activity. The external
client's transcript and activity are not synchronized. New Harness chats share the existing files,
branches and uncommitted edits. Transcript file links resolve the current accessible association,
including externally allocated workspaces, rather than requiring the chat to be the original creator.

Workspace rows display independent Working, Needs attention and Failed icon/count groups, hiding
zeros. Each attached participant contributes to one current category; approval/question waits do not
also count as working. Unknown and stopping activity has a separate indicator. External leases do
not become fictitious session counts. Search includes disclosed titles and app context; an own-chat
match selects that chat. Filters retain any workspace with matching participant activity. Ordering
uses source/workflow changes, own session changes and bounded participant changes, excluding heartbeats.

While Core reports a workspace as completed, Harness shows failed sessions and executions as idle
in Sessions. The chat header, pinned shortcuts, workspace counts and Failed filter all reflect this
change. The transcript retains the failure. Pausing keeps the indicators visible, and resuming
restores the recorded status until the next session update.

Session links retain the containing workspace and chat. Workspace links represent external or empty
selections; each workspace remembers the user's last accessible chat with a recent-chat fallback.
In-place route updates report to Shell without reopening the page. Drafts and approval state remain
independent; unsent local files survive session switches in the current document, while uploaded references
and text drafts survive reload. Sessions stays reachable through the workspace details button beside
conversation status and execution mode, including on narrow screens. There is no top session tab bar.
The plus in Sessions creates a new session directly. The creation response includes current app
context, provider locking and execution status so Harness opens the chat from that response.
A restored route or a selection from the sidebar reads the current session details.
The adjacent link icon opens **Attach session**.
The attachment dialog uses the same Core participation inventory as the sidebar and the owner's
current Harness session list. A free, inactive chat can be attached. A busy chat remains visible
with its availability reason. The dialog lists already attached chats with links to their workspace.
Participation updates and changes to a chat's status update the choices while the dialog is open.
Successful attachment closes it and opens the selected chat; Cancel
returns focus to the menu trigger. Uncertain requests retain their exact retry inside the modal or
in the Sessions section after dismissal.
The **Sessions** section on the right lists attached chats and their owners/activity, with No sessions
when none are attached. Own chat rows select the conversation and highlight the current selection. It uses the same muted heading and divider as Changes, Pull requests and
Used by, without an enclosing card. Its information tooltip explains shared files,
private conversations and concurrent editing. It does not show the viewer's technical role or offer
user invitations: session association does not manage access. Each accessible own session has a
three-dot menu with Detach session and Delete session. Detach requires an inactive chat. Confirming
Delete closes the dialog, disables selection and replaces the row's actions with a deletion indicator.
A refusal appears in the Sessions section and restores the actions.
Other participants expose metadata only. Source lifecycle/review actions remain on the right.
Source views say Workspace changes because a diff is not attributable to one chat.

Joining requires an idle session with reconciled source/resource operations. Detach preserves source
and history; a subsequent attachment starts a fresh provider execution context. New-session and
association actions retain exact request IDs for retry, scoped to the authenticated viewer/workspace.
Late results preserve a newer workspace or chat selection. Existing observation events
update participation without duplicating source subscriptions per session.

Deleting a chat stops and detaches only that chat and removes its private history and cache. For an
owner-confirmed Delete, a provider that verifies native exit can retire the execution even when
some tool outcomes remain unknown. When Harness has already recorded a terminal run with
confirmed Stop and all tool outcomes accounted for, the owner can delete its history after
reinstalling the provider. Pending commands, continuations and outstanding execution claims
still require reconciliation. Delete waits for the original execution claims to release.
If Stop leaves unresolved tool outcomes and the provider lacks retirement support, the deletion
dialog identifies the original provider to update. The owner can retry Delete after the update.
An unverified execution requires a confirmed Stop. Dirty shared source and other sessions survive,
including deletion of the original creator's chat. The [provider retirement contract](../agent-provider-interface/feature.md)
covers retained evidence and retry behavior.
Session-owned unfinished resources still need explicit Finish when deleting only a chat. Workspace Delete
coordinates removal of its attached resources under workspace management authority, including resources
created by another user. It accepts dirty source and retained leases without requiring Pause or Complete.
Selecting **Also delete all my attached sessions** includes all attached sessions owned by the
viewer in this Harness installation, including unopened chats. Core records the exact selection
when it accepts the request. The owning Harness installation receives the selection and records
local session removals independently of workspace cleanup. Both operations can resume after the
browser disconnects. Other participants keep their histories.

In the Harness page that submits the request, selected chats stay out of the standalone sidebar
rows while workspace and session updates arrive separately. When the checkbox is clear, retained
chats appear as standalone rows once the workspace leaves the list.

Automatic retention protects attached development chats, including completed workspaces. Detached
chats become eligible for ordinary-chat retention only after Core confirms resource reconciliation.
Existing settings retain their values. Previously accepted legacy cleanup requests recover with
their exact IDs; expiry cannot start a new shared-source deletion. Owner recovery of abandoned
internal or external leases requires paused admission, exact HEAD, explicit exit confirmation and
fresh consumer checks.

## Testing Expectations

- Verify native preparation across two repositories and two admitted sessions of one chat. Exercise
  legacy repair using the authenticated owner route, repeated requests, different users, detached
  bindings and independent verification of the provider generation and preparation receipt.
- Check the hosted Codex workspace route on new and resumed threads, with and without a duplicate
  connector tool. Cover a catalog outage, unrelated tools and disabled Core workspace preparation.
- Verify highlighted sidebar selection, retained drafts, no top session tabs, and narrow-screen access.
  Confirm Delete targets the chosen own chat, preserves source, and restores row actions on failure.
  Exercise workspace deletion from both entry points with the option enabled and disabled, including
  multiple own chats, another participant's private chat and partial failure. Verify that selected
  chats stay out of the standalone sidebar when the workspace update arrives before the session
  list refresh.
  Verify that retained terminal runs with unresolved outcomes use the same confirmation and that an
  unverified execution continues to hold its resource claims.
- The `agent-providers` integration suite reinstalls the provider after a successful turn, confirms
  its installation ID changed and checks that the owner can delete the old chat and read a sibling chat.
- Verify attachment choices when local session metadata disagrees with Core, when a busy chat becomes
  idle and when participation is unavailable. Check links to bound chats, exact recovery retries,
  focus return and workspace-switch isolation. Check that creation opens the POST snapshot,
  subsequent events update it and a late creation response preserves a newer chat selection.
- Exercise the activity disclosure with one and multiple native executions, a private conversation,
  an unresolved origin and accessible child chats. Check navigation and workspace activity counts.
- Complete a workspace with failed chats and check the header, sidebar, pins and Failed filter.
  Verify that unrelated failures remain visible and Resume restores the recorded status.

- Continue dirty external and hosted allocations through a replacement session: review through MCP,
  commit through the session API, merge the updated target with the current lease, and recover the same
  request. Preserve allocation/path/branch/base and unrelated changes; refuse another session's merge.
- Core tests cover immutable allocation identity, fresh credentials, cross-user source access,
  current user/app denial, attach/replay, private transcript boundaries and actor-bound remote credentials.
  An in-flight publication must allow activity and lease release in a different workspace.
- Harness tests cover session ownership, provider isolation, exact execution stop acknowledgements,
  selected-file commits, concurrent activity and independent chat/source lifetimes.
- `npm run test:integration -- sessions` uses a parent-managed child Core, normal password login,
  distinct users, disposable repositories and locally built Harness images. It checks shared paths
  without grants, private chat routes, creator-chat deletion, sessionless inventory and deletion replay.
  External allocations also cover multiple hosted chats, exact creation replay, immutable source/lease
  identity, private routes and source preservation after detachment and chat deletion.
- Browser acceptance uses Core app launch URLs and the same isolated fixture. Parent Finish removes
  the child and its services after verification. Test credentials remain in temporary fixture data.
  `HOSTY_ACCEPTANCE_HOLD_UI=1 npm run test:integration -- sessions` builds Shell locally and keeps
  the fixture available for explicit first/second chat creation, keyboard session selection, independent drafts,
  reload and workspace-return restoration, and narrow-screen checks. No provider prompt is required.
