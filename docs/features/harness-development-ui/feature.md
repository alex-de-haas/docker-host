---
created: 2026-10-16
updated: 2026-12-10
summary: Harness combines conversations and workspace groups in Sessions, with shared navigation, multi-repository details, environment previews and verified lifecycle actions.
components: [apps/harness, apps/core, apps/shell, packages/app-sdk]
---

# Harness Development UI

Standalone Harness uses the SDK page navigation from its manifest, exposing Sessions, Tasks and the other declared pages.
Wide windows show the page sidebar; narrow windows use the Page navigation drawer. Embedded
and native hosts control navigation visibility through the SDK chrome contract. The conversation
and workspace list remains available independently of page navigation.

The conversation workspace fills the available SDK content height below the standalone top bar,
or the host-provided height when embedded. The workspace/chat list, conversation transcript and
Workspace Details scroll independently; reaching a panel edge does not scroll the outer workspace.

Workspace inventory and source details use [Core observation events](../workspace-event-observation/feature.md).
The Source workspaces panel shares one authenticated event subscription per document. Harness
relays Core SSE frames through its browser WebSocket transport. Reconnect and visibility restoration
resynchronize; idle views issue no periodic Git reads. Sustained hints retain one trailing snapshot
read, with five seconds between a completed background read and the next one. Stream readiness,
visibility restoration and explicit refresh bypass that delay. Failed reads retain their retry
backoff even when more hints arrive. Active workspace details reload only when their own source,
lease, consumer, PR or workflow facts change, not when an unrelated inventory row changes.
Explicit refresh and lifecycle actions retain fresh checks.

The web UI uses the [shared Hosty visual foundations](../design-system/feature.md): local IBM Plex
Sans/JetBrains Mono fonts, ink surfaces, lime interaction states and its app chart accent. Its local
utility scale follows the design's size/line-height pairs: small 13/20, body 14/22, body-large 16/26,
then headings 17/24, 22/30 and 30/38 px. Body text uses weight 400, headings 600 and buttons/badges
500; technical text uses JetBrains Mono at 13/20. Phone inputs retain 16 px text. These app-owned
styles remain effective inside the SDK workspace because its font reset targets only SDK chrome.

Navigation uses distinct Lucide assets: Tasks uses `clipboard-check` and Decisions uses `list-todo`.
The manifest supplies the same icons to standalone navigation and Shell.

## Browser Event Delivery

Conversation and workspace event readers use same-origin WebSockets, keeping long-lived HTTP/1
responses out of the browser's shared connection pool. Each reader obtains a short-lived,
single-use ticket through its own authenticated app request. The server binds the ticket to that
request's credential and event path, checks the browser origin and revalidates authority before
accepting the socket. Tickets and app grants do not appear in socket URLs; documents do not share
credentials or transcripts. Task-history readers use the same ticketed transport for the task event
endpoint. Task streams acknowledge readiness and deliver content-free change hints after current
authority checks; reconnect and visibility recovery refresh their authorized snapshots. The existing
SSE endpoints remain available to direct clients.

The wire payload retains the existing event frames and durable session sequence. Reconnect resumes
from the retained cursor and waits for the authoritative current session status. Hidden documents
release their session and workspace transports; restoring visibility resynchronizes the mounted
conversation without clearing drafts. Socket cancellation, failed replay and a client disappearing
during asynchronous subscription admission release the associated subscription and upstream reader.
Connections retain authority deadlines and bounded buffering. Transport failure uses the existing
recovery state without falling back to persistent browser SSE responses. An older Core that explicitly lacks
workspace events produces `stream.unsupported`; authorized snapshots remain available with the
existing infrequent capability probe, without periodic full snapshot reloads.

## Connection And Send Recovery

A transient disconnect preserves the mounted conversation, composer, uploaded references and
review drafts. Conversation reads resume from their durable cursor. An expired app authorization
pauses those reads until the SDK verifies the same actor again; it does not terminate the reader
or create another chat. Denied/deleted sessions remain terminal instead of retrying indefinitely.

The browser saves one pending-send journal before dispatching a message, including a UUID, exact
serialized text, attachment names and observed context/selection revisions. An unconfirmed send
retains its draft and exposes **Retry send**; the normal Send action stays blocked. Retry first
reads that original receipt. Accepted requests settle locally without another POST; unknown
outcomes remain unresolved. Only the explicit not-admitted result permits a POST of the original
UUID and frozen payload. Definitive pre-admission refusals retain an editable draft for a separate
intentional send. A concrete Core writer-admission refusal (`workspace_in_use`, HTTP 409) also
settles the attempted send before provider dispatch. The composer keeps its editable draft instead
of leaving an uncertain-send journal. After the runtime transition is recovered or returned, the
same conversation can send again without restarting Harness. A failed receipt lookup still proves
nothing about an earlier send. Restoring access never invokes Retry or dispatches a mutation automatically.

Harness atomically persists a receipt before provider admission and serializes receipt reads and
sends per session. Reusing an admitted UUID cannot start another turn, including after coordinator
restart; changed content and another actor are refused. A crash or lost dispatch acknowledgement
retains an unknown outcome rather than guessing that nothing happened. Receipts belong to the
session transcript lifetime. Browser storage refusal blocks a new send before dispatch; successful
uploads retain their references across recovery/reload. Confirmed deletion removes local journals.

Provider choices distinguish an unreadable catalog from a confirmed empty result. Focus, verified
authorization restoration and **Retry providers** refresh choices without selecting an account or
replaying a failed save. Successful reads clear stale read errors, retain separate save errors and
ignore superseded responses. Initial default-provider adoption retains its existing contract.

Mounted views synchronize pending journals. Web Locks serialize claims and accepted cleanup where
available; other browsers retain guarded storage checks rather than an absolute simultaneous
cross-document intent-creation guarantee. The server's one-dispatch guarantee applies to each
retained UUID in either case. Late results cannot clear another request's draft or recovery action.

## Shared Workspace Sessions

[Workspace participation](../workspace-sessions/feature.md) provides the Sessions navigator in
workspace details, with plus and attachment icons for new or unattached idle chats. The section
always appears, showing No sessions when empty. Own chats are selectable, with the current chat
highlighted. Each row shows its title, owner and activity, with Detach session and Delete session in
its three-dot menu. Deletion requires confirmation and uses the existing conversation deletion path,
which detaches the chat while retaining shared source. An information tooltip explains shared files
and private conversations. There is no user invitation control or viewer-role label.
Workspace access follows Core's application and user permissions. Other users' conversations have no private links. Creating or attaching a session sends no provider message.
Source details open their diff through View Changes. Existing drafts and approvals remain scoped to
the selected conversation. Participation updates use the shared workspace observation transport.

## Navigation And Conversation

Harness opens Sessions at `/chats` through one Shell, Desktop and standalone navigation entry.
`/development` renders the same unified page, so existing session and workspace links remain valid. `/assistant` remains
the compact assistant panel. Both render the same conversation component and use the same session,
streaming, provider, question, approval, app-context and attachment APIs. Plans is not an installation dependency and remains a separate app. The standalone
[Workspaces app is retired](../workspaces-app/feature.md). Child Core creation and test-account setup
remain available through Harness's development tools; its former operator creation form is removed.

Sessions places one mixed list on the left: authorized non-deleted workspaces and accessible conversations
not represented by those workspace rows. Each workspace occupies one row, including external and
sessionless workspaces. Its attached accessible conversations appear in Sessions in the right-hand
workspace details. The center shows the selected conversation;
workspaces without an accessible chat leave the center empty. Conversations whose workspace is
absent, deleted or inaccessible remain individually reachable. Workspace membership is resolved
before search/activity filtering, so filtering a workspace does not ungroup its chats.
The list shows a loading indicator during its initial read. The empty message appears only after
a successful read finds no entries. Existing rows stay visible during background refreshes.
Other users' disclosed activity contributes to independent Working, Needs
attention and Failed counts without exposing private conversation links. Unknown/stopping metadata
has a separate indication.

The pin button moves a conversation or workspace to **Pinned** at the top of the list.
When a pinned conversation creates a workspace, the workspace takes its place in **Pinned**.
Opening that row opens the workspace with its chat and details. The transfer also applies
when the browser first sees the workspace after a reload.
An attached chat has a **Pin session** action in its workspace menu. Its pinned row opens that
chat within the workspace. The compact history picker also shows pinned chats first.
Each group keeps its usual order and follows the active search and filters. Pins persist for
the signed-in user in this browser, including across renames and reloads. Pinned rows offer
the usual delete action.

Create app and New session are available together in Sessions. Create app is available before selecting
a workspace or conversation; it creates an empty conversation and opens the existing form without
sending a provider message. New session creates an unattached chat. The plus in the workspace
controls creates a chat in that workspace. New session actions show progress immediately and
prevent repeated submissions while creation is pending. One search and the All, Needs attention, Working and
Failed filters apply to the mixed rows. Workspace search also matches disclosed session titles and
app context; a matching accessible chat title selects that chat. Both full-page paths share saved
conversation/workspace selection, with explicit URL selection taking precedence and legacy path
selection imported when no shared selection exists. The assistant panel retains its existing history.
Sessionless workspaces offer explicit creation; selecting a row never
creates a conversation automatically. Rename remains in the conversation header. Automatic titles
from the first message update the active header and sidebar without a reload. Metadata recovery
preserves newer manual renames and cannot update a different selected conversation. Desktop navigation
and workspace columns default to 264/344 px. Their boundaries support pointer dragging, arrow keys,
Home/End for minimum/maximum width and double-click to reset. Preferred widths persist in local
browser storage. Navigation ranges from 220 to 480 px and details from 280 to 560 px, constrained by
the actual application content width to leave at least 320 px for the chat. Temporarily narrow
surfaces fit the columns without overwriting saved preferences; details use the retained dialog when
both columns and the chat cannot fit. Transcript and composer are capped at 760 px. Session
rows support keyboard focus and activation. Workspace details use the existing mobile dialog. Its
icon sits in the conversation header beside status and execution mode, or in the empty-center
header when no chat is selected. On wide surfaces the same
control toggles the retained details column; on narrow surfaces it opens the dialog. The narrow
chat/workspace list controls live in their existing headers, without an additional page-wide
title row when an embedded page becomes narrower. The manifest declares distinct navigation
image assets for Sessions, Tasks, Feedback and Pull requests so Shell and Desktop use
the same page icons. Transcripts retain earlier native approval records and their recorded outcomes.
New native file changes run within the provider's available tools without an approval card.

Pending approvals appear in the transcript. Pending questions have a pinned Review action that
scrolls to and focuses their card. During active work, the live activity row appears at the end of
the transcript and Stop appears in the composer. When the composer is blocked, Stop is available
in the header. Repository summaries use bordered cards. Search and activity chips change navigation without
changing conversation identity. Chats are ordered by the time the operator last submitted a prompt.
A workspace uses the newest prompt among its visible chats, including when the list is filtered.
Rows without a saved prompt follow dated rows, with stable ID ordering for ties. Existing chats use
their retained prompt history. Queued prompts count when Harness saves them to the queue.
Agent replies, execution status, settings, and workspace changes update the displayed details while
keeping the order based on prompts. Reordering keeps the selected conversation or workspace.
Opening a chat shows a loading state until its existing event stream finishes the initial historical
replay and reports the current session status. The message scroller then mounts with the complete
history and positions at the end before showing it, without animating through earlier messages.
Subsequent stream reconnects retain the mounted transcript and reading position. New messages follow
the bottom while the reader remains there; scrolling up suspends following until Jump to latest.
An initial terminal disconnection exposes the stream error and any received history instead of
keeping the loading state indefinitely. The composer and its draft remain mounted while history loads.

The selected chat uses its existing event stream. While another chat is running or waiting, the
visible full-page navigation reconciles session inventory every five seconds, or every thirty
seconds when other sessions are idle so activity started in another window is discovered. Hidden pages pause
requests; focus and visibility recovery refresh even an idle list. Requests do not overlap within
a subscription. Responses preserve rows changed locally while updating unaffected background rows;
removed local rows are not restored, and new discoveries wait for a read without concurrent edits. Failed
refreshes retain the list and drafts for retry. Older full-record replies cannot replace newer
session settings. The existing persisted event sequence also rejects older full records and settings
events whose millisecond timestamps tie. Status transitions persist their own event sequence, including automatic MCP recovery without
an approval decision. Historical statuses in replay retain cancellation-card semantics but cannot
change current controls or signal stream readiness before the authoritative snapshot. Create app
persists its context-change time before emitting the corresponding event. Provider changes update the displayed settings immediately. If a newer event arrives before the
settings fetch completes, its values take precedence.
Ordinary conversation rows use the same two-line layout, spacing, selection and hover states as
workspace rows, with a chat icon, one activity indicator and a muted status/activity-time line.
Workspace rows retain their activity counts, source and pull request facts.
Each standalone conversation row offers Delete session with confirmation. It reuses the existing session deletion API,
including verified execution stop, independent workspace detachment and resource protection, and keeps failures visible for retry without navigating
away from the current conversation. Deleting the selected session clears its draft and route selection;
deleting another session preserves the selected conversation. A terminal deletion event detaches
the session immediately, whether another window deleted it or a local DELETE lost its HTTP response.
The full page displays the standard empty selection with a **New session** button. If a surviving
workspace remains selected, it displays that workspace's empty chat view.
Confirmation closes immediately. During deletion, the session row shows a progress indicator
and disallows selection and further actions. Harness emits the terminal event after deleting
the stored conversation. It waits up to 45 seconds for the DELETE response and, after a lost
response, up to eight seconds to check the session through its authenticated API. A confirmed
missing session clears its row and draft. A refusal or unconfirmed outcome restores row actions
and displays a dismissible toast so the user can retry.

Manageable workspace rows offer a trailing trash shortcut with the same hover, keyboard-focus and
touch reachability as conversation deletion. It opens the existing workspace deletion dialog for
that row without selecting it or switching conversations. The dialog retains source/unmerged-commit
details, temporary resources and activity warnings. Confirmation closes the dialog and shows
deletion progress in the workspace row, which cannot be selected or deleted again while the request
runs. Cancel restores focus to the shortcut. Confirmation moves focus to a surviving list control.
A failed or unconfirmed workspace deletion keeps the same request ID available for retry. The error
and any retry control appear in the visible page or workspace details sheet. Both the shortcut and
the workspace details action offer an unchecked option to also delete all of the
viewer's attached Harness sessions after Core confirms source removal.
Removing a session removes its single navigation row; search and activity-chip selection remain
unchanged. Delete controls and confirmations use the displayed label while deleting only the
selected session by ID. History belongs only to the compact assistant.
The full page creates sessions through the icon beside its Sessions heading, including on narrow screens.
A conversation without a Core workspace has no right panel. Narrow screens expose session and
details controls while retaining the conversation draft.

Open in Harness promotes the selected session to Shell's main content area through explicit SDK
main navigation, leaving the compact panel at its own route. Full-page session selection updates
Shell's destination, so refreshing restores that session rather than the originally opened chat.
Standalone selection updates its document URL. The selected session and text draft are preserved. Pending local attachments are
uploaded through the existing authenticated session API before navigation and their references
are retained with the draft. This does not send a message or start an agent. A storage/upload error
leaves the operator in the compact surface. Removing a retained attachment also updates the draft. Uploaded draft references synchronize between
already mounted panel/page surfaces; switching presentation does not leave an attachment visible only
in the transcript but missing from the receiving composer.

MCP confirmations survive browser credential renewal and changes to unrelated app MCP routes.
Revoking an app route invalidates only that provider's pending calls and dispatch guards; development
workspace/sandbox approvals remain independent. Native MCP configuration replacement waits until the
turn is idle, while proxy route removals take effect immediately. Session cancellation still revokes
all providers, and a replacement idle client receives a fresh JSON-RPC request namespace.

Approval cards have an amber header and retain the exact command in an ink code block. Allow once
uses the existing one-time decision. Deny… reveals the supported optional reason; providers without
reason support keep their existing immediate denial. Cancel and denied/cancelled replay states
retain their original semantics. No session grant or repository/branch metadata is inferred.
When the provider names the paused call (Claude's tool-use ID, a started Codex command), a decided
approval folds into that call's row instead of remaining a second card. The row shows Allowed or a
red Denied/Cancelled badge; a refusal replaces any reported outcome, omits the missing-output note
and shows its recorded reason when expanded. The collapsed section header counts denied and
cancelled calls. Only a unique call and approval with the same identity in one recorded turn are
paired. Other decided approvals collapse to a one-line disclosure that keeps a deny reason visible.
The composer retains attachment, mention and dictation controls. Its
[compact action row](../harness-composer-controls/feature.md) groups profile, provider, model and
reasoning in one Agent settings panel and collapses its label according to composer width.
A Core workspace closure or completed, deferred, deleting or deleted workflow hides the composer
and blocks local send/Ask handoff. Both full-page and embedded conversations observe the existing
workspace inventory. Initial inventory loading keeps the composer hidden; successful background
reads do not toggle it. A failed read or disconnect cannot reopen known fenced source. A verified
Resume restores the composer and its retained draft and attachments. Ordinary chats remain writable
regardless of an idle or completed agent-turn status. History and change inspection remain available.
The right side of the conversation header hides idle status and places other session activity
badges before the read-only Local or Docker execution icon. Its accessible label and tooltip name
the execution mode; the tooltip explains native Harness process
access for Local and the worker's container limits for
Docker, without claiming OS administrator privileges or container confinement for enabled MCP tools.
The compact [Context indicator](../harness-context-usage/feature.md) shares the action row with
Agent settings and provider limits in full-page and embedded chat. Its circular meter has a keyboard-accessible
shared tooltip with used/maximum tokens, percentage and observation details. Empty sessions use
the Harness cell mark; loading uses the shared motion-aware Hosty grid mark. Working presence
remains Info blue.

## Workspace Context

On phones the sessions list fills the page, while a conversation keeps its composer and any pinned
question alert in view. Workspace opens a bottom sheet with no tabs. The conversation behind the
sheet is inert. Focus enters the sheet, Tab stays within it, and Escape or Back returns to the conversation.
Its workspace tree remains mounted across desktop/sheet transitions. CI checks expand in place
on phones and retain their click-open popover on larger screens.

Consecutive transcript tool calls share one collapsed **1 tool call** or **N tool calls** section.
Its header appends a destructive-colored known-failure count only when nonzero, for example
**15 tool calls · 6 failed**, and retains it when expanded. Each visible call counts at most once.
Bash/Command failures use only the authoritative `commandResults[seq]`; MCP/other tool failures use
`toolResults[seq]`. The selected result must be failed and non-conflicting. Command output status
does not replace missing, unknown or conflicting command metadata. Cancelled, unknown, missing and
conflicting outcomes do not count as failures.
Commands, MCP tools, reads, searches and edits remain in their original order as flat individual
rows on expansion, without nested groups by tool type. The section keeps its first-call identity
as more calls arrive, preserving disclosure state and focus. Prose, unfolded approvals, questions
and turn boundaries separate activity sections; a folded decision and its status changes do not.
Pending approval cards remain immediately visible outside a collapsed section. Each call retains its input/output disclosure and each command its own recorded outcome.
MCP calls keep their app/tool identity rather than being assumed read-only.

Transcript notices, including MCP startup failures, appear as single-line disclosures collapsed
by default. A bounded, whitespace-normalized preview truncates to the available width; expanding
the row shows the complete recorded message as plain text with its original line breaks.
Notices expand independently and retain their disclosure state as later events arrive.

Each activity block with recorded edits has a separate collapsible **Changes** section beside
Tool calls. Its header stays visible while Tool calls is collapsed, with the source-bound file
count and confirmed aggregate additions/deletions. When only some edit operations provide counts,
the header retains their known subtotals as explicit lower bounds. A later edit without counts does
not erase earlier counts for the same file. Entirely unknown or overflowing totals are unavailable.
The two sections expand independently. Changes contains the file summary and existing Review
links rather than nesting that summary inside Tool calls. Its scope is the activity block bounded
by prose, approvals, questions and turns.

Changes groups files by the exact recorded session/workspace/worktree/repository tuple. Each group
shows the short repository name once, with the full repository in its title; individual file rows
have no repeated branch line or recorded-changes caption. File edits aggregate only when the path
also matches. Counts describe recorded edit operations, not the current workspace or net diff.
Unbound legacy entries remain separate. Unknown counts and disabled Review explanations remain
visible, and every file retains its existing verified Review binding and context.

Command rows have no outer border or frame. Their single-line header places recorded outcome,
exit code and duration on the right, followed by the disclosure chevron at the far right, as in MCP
tool rows, both collapsed and expanded. Input/output code blocks retain their borders. Command text
truncates when space is limited. Completion, failure, cancellation and unavailable outcomes remain explicit. Generated
numeric test summaries and older calls' missing-identity explanations appear only in expanded
details. Provider IDs are scoped to the adapter run and turn; results join only one preceding
command in that user turn. Late results can update that command without moving approval cards or prose. Ambiguous,
conflicting and unmatched results remain explicit, and a successful turn never implies a successful
command. Restored calls without result metadata remain readable. Exit codes and execution duration
appear only when supplied by the provider. Claude's confirmed foreground Bash result can report
completion, failure or interruption, but its current structured output has no final exit code or
duration; background or uncorrelated results remain unavailable.

Adapters project command summaries into bounded metadata before persistence. The worker journal,
replay client and session coordinator validate that projection again. The summary contains no
stdout, stderr or raw result envelope. At most one summary line contains recognized numeric test
totals generated from known test-summary formats; arbitrary output text is omitted from that summary.
Live SSE, reconnect and restored sessions use the same recorded result. A coordinator restart after
append but before its worker cursor save does not duplicate the result. Late results from stopped
runs cannot change a new turn, and a command finishing while another approval is pending does not
resolve that approval.

Separately, expanded call details retain **Tool input** and display **Tool output** when the provider
reports it. Claude captures results matched to the current call, run and turn, with parent identity
checks. Codex captures MCP, dynamic-tool and command completions with thread and turn checks. A
Codex file-change diff remains input evidence and is not invented as a tool result. The separate
`tool_result` event contains `toolUseId`, `status`, `output` and optional `truncated`. It retains at
most 32,768 characters of text or serialized JSON; it excludes image, audio and binary payloads,
recursively removes `_meta`, and does not copy provider transport envelopes. ToolSearch,
AskUserQuestion and environment-setup outputs are omitted. Worker, coordinator and browser replay
boundaries revalidate the display contract.

Output attaches only to one uniquely identified preceding call in the same user turn. Identical
repeated results do not duplicate it; conflicting results are explicitly unavailable, and unmatched
payloads are not rendered. A command's outcome appears once in its header, including unknown or
conflicting outcomes; expanded output has no additional outcome-status line. Non-command and MCP
results retain their output outcome indicator. Empty, truncated, conflicting and unrecorded results
remain explicit. Older histories without output remain readable without reconstructing a result. Output
is visible only in expanded details and uses the existing `ChatCodeBlock` copy and wrapping controls.
The existing authenticated event stream delivers and replays it without an additional Core endpoint
or polling connection.

Sessions, Used by, Changes and Pull requests share muted section headings and horizontal dividers.
Used by follows Sessions and displays applications directly, without an enclosing card or background.
Sessions remains visible when empty; other empty sections are hidden. Optional Feedback and
Previews sections stay absent during their first read, then appear only when data or a read error
needs to be shown. Existing content remains mounted while background reads are pending.
Feedback uses the same muted heading and compact two-line list density as neighboring sections;
report versions and dates remain available in its tooltip and full details.
Workspace-keyed sections reject late results from the previous selection. Dividers appear only between visible sections, never before the first or
after the last. Changes groups the repository cards. Used by has one heading with the same information
icon and tooltip styling as Sessions; its application list does not repeat a heading. Each accessible
own session exposes Detach session and Delete session in a three-dot menu beside that row.
Each repository starts collapsed. Its stable two-line header shows the repository name and
original-base additions/deletions with a file count, including committed changes. Expanding retains
that header and reveals the source and target branches, observation details, local repository actions
and View Changes without repeating the counts. Long branch names are truncated with full names in
their tooltips. Ahead/behind metadata and app icons are omitted from repository cards; bound
applications appear in Used by.
Workspace-bound app icon metadata for Used by is resolved independently of chat context, including
external workspaces without sessions. Missing or failed icon assets retain the
named-icon or generic fallback. Named localhost assets retain Core's canonical hostname and its
host-only login cookie rather than being rewritten to the app hostname. View Changes and each PR's Review changes open a keyboard-dismissable
review page. Its source picker distinguishes original-base workspace changes, uncommitted changes,
the configured target branch and each bound open/draft PR. A selected closed PR remains labelled.
The target comparison uses the observed local target ref and merge base; it does not fetch implicitly.
Published PR comparisons use authenticated provider snapshots and immutable merge-base/head SHAs,
with revision checks between inventory and file reads. Neither comparison stages files or changes
source refs. The source, observation time and abbreviated revisions remain visible. Unavailable
provider data and incomplete comparisons are explicit rather than replaced with local contents.
Older Core versions retain original-base/uncommitted review and report unavailable PR/target scopes.

Review fills the available application width with its file list and diff. The conversation,
session navigation and workspace details stay hidden; the conversation remains mounted to retain
its draft and scroll. Back restores the originating session or external-workspace view and focus.
Ask Harness is available when the owning workspace admits new turns; it returns to the owning
conversation at every width, appends the reference and focuses the composer without sending a message. File/scope selection persists per repository while
the panel remains mounted. Viewed belongs to the source revision; changed revisions invalidate it.
The mounted review retains successfully loaded file diffs in memory, so returning to a loaded file
renders it immediately without another request. The cache is bounded to 24 diffs and 12 MiB of
serialized UTF-16 data. Viewer, workspace, worktree, source observation, review scope and published
comparison boundaries isolate entries. Refresh files, retries and a changed source observation
invalidate retained results. Errors and superseded requests are not cached; oversized diffs remain
viewable but are loaded again when revisited. Closing the review releases its cache.
An already loaded syntax highlighter is reused across file changes without another loading frame;
line selections remain scoped to the selected file and revision.
Read errors offer explicit retry. Phones start with the file list and open one file at a time.
Selected lines and Ask Harness on a thread add structured source/revision/side or thread references
to the conversation draft without sending a message.

Transcript file-edit rows open the exact session/workspace/worktree/repository/path recorded with the
edit event. Claude and Codex provide their execution directory; the session manager resolves paths
only against that session's Core-owned worktrees and persists bounded metadata with the transcript.
Restored records retain that binding. Unknown legacy paths, ambiguous repositories and unavailable
workspaces remain readable with a disabled transition and explanation. A transcript entry opens its
file on phones; a removed/reverted path is explicit rather than opening another file. Its temporary
session-scope choice preserves the operator's previous PR selection. Session changes close review,
and late comment confirmations cannot append references into another conversation.

For working scopes, Published-line comparison explicitly selects a bound PR. Core binds that PR URL
and authenticated published head to the source revision and compares its file with current working
contents, including unpublished commits and staged/untracked changes. Only current RIGHT-side lines
absent from that head carry a muted stripe in Unified/Split. Missing commits, binary files, bounded
or stale evidence show an unavailable reason and no invented markers. The real index and refs are
untouched. A line selected in working contents offers Ask Harness and directs GitHub commenting to
the published PR diff; it is never submitted using working-tree coordinates.

In a published PR diff, a same-side selection inside one rendered hunk opens Comment on #N. The
operator explicitly posts an individual comment; Core validates current authority, head and complete
patch coordinates and pins the provider request to that commit. The PR-scoped composer retains its
body, original head/range, request ID and optional Ask intent across reloads and uncertain responses.
Recovery uses that original command even after the head moves or the PR closes. The optional Ask
adds the confirmed thread reference to the same conversation's draft; it does not send a message or
run an agent. New-comment forms use the existing UI primitives and focus their textarea only after
an explicit open action. Async confirmations clear their own stored intent but cannot close another
PR's form or move focus after navigation. Explicit Close returns keyboard focus to the review
header's New comment trigger; a confirmed post keeps the optional Ask handoff's own focus behavior.


Scope and compact publication labels prefer a confirmed closed or merged observation over GitHub's
retained draft flag. Explicit publication outcomes and merged release-evidence wording retain their
existing precedence.

PR review threads retain author login, user/bot kind, timestamps, GitHub links and resolved state.
Current line threads attach only to matching path, side and rendered hunk; multiline threads attach
under their last line. File comments, outdated coordinates, missing patches and unplaceable threads
remain in labelled groups. Files with comments but no current patch remain selectable. Missing reply
pages are explicit. Local overlap is a separate Changed locally indicator and never resolves feedback.
Reply and Resolve require an explicit operator action through Core using the operator's own selected
GitHub connection. Pending replies retain their body and full original request, including expected
head, for recovery after an uncertain response or reload. New actions require an open, complete PR
observation; pending actions retain recovery after the remote state changes. A definitive rejected
reply or resolution returns its persisted failed receipt: the composer keeps the body and clears
the rejected pending intent so a refreshed head can use a new explicit request. Unknown remote
outcomes retain the original UUID and arguments and block competing commands.

Core repeats local owner, saved role, source binding and exact selected-account admission immediately
before comment, reply and resolution writes, after delayed provider reads. Cancellation before that
boundary prevents mutation admission. A recovery refusal does not turn a previously uncertain remote
outcome into a definitive failure; its original UUID remains pending.

Harness uses the same `@pierre/diffs` renderer as Shell: syntax and inline change highlighting,
line numbers, Unified/Split layout, optional wrapping and Hosty light/dark themes. Untracked local
files are literal additions; staged/committed additions are patches. Core identifies content format,
so staging after inventory cannot reinterpret literal source as a patch. Older responses, binary,
truncated, malformed and metadata-only patches retain readable fallbacks and their review threads.
Missing statistics are unavailable rather than zero. Source reads retain Core's source authorization.

The renderer's existing verification covers real Git changes in a disposable Core-managed Harness with a
normal password login: Unified and Split, syntax/inline highlighting, wrapped long lines, local
untracked patch-like contents, binary messaging and file/scope persistence after reopening. Its
focused tests also cover theme updates, failed highlighter loading, malformed and truncated patches,
and staged additions/deletions. The test worktree passes Core cleanup after removing its synthetic
changes; the test Core, Harness process and credentials are removed.

Viewed progress survives Back and reopening the same review in the browser tab. Stored marks are
isolated by authenticated viewer, workspace, worktree, scope/comparison and file, and match only
the exact Core source revision. A changed revision is unviewed. Explicit unmarking persists;
unavailable browser storage leaves the mounted control usable without cross-viewer persistence.

Each PR has a collapsible card. Its two-line header shows the title and number, repository, state,
CI summary and known unresolved-thread count. Expanded cards retain state/review chips, discussion
count, observation time, unpushed-change warning, GitHub link and the existing scoped review action.
Open/draft cards say Review changes; closed/merged cards retain Inspect published changes. Source
or provider binding failures stay explicit. A historical reference displays its retained last
observation and factual merge time when available, with cached CI clearly labelled; legacy missing
observations remain unknown. These summaries do not authorize publication or certify a current head.
CI availability follows the observed check list independently of publication completion. An open
or draft PR with successful checks and skipped checks reports passed CI; skipped counts remain
distinct. An all-skipped or unknown list does not become successful CI.

The PR icon's shape describes lifecycle. Current open PR icons use green for passed checks, Info
blue while checks run and red for failed, cancelled or blocked checks. Failure takes precedence
over pending checks. Drafts, closed, unknown and stale states are neutral; merged is violet.
Accessible labels and the summary repeat the state in words. Review decisions remain separate.

A segmented CI button opens all observed checks by click in a bounded popover to the left of the
workspace column, with an explicit close button. Phones expand the same list inline. Counts include
terminal failures/cancellations as completed, distinguish skipped and unknown, and never turn an
empty list into successful CI. Details refresh with the observation; stale and cached evidence stays
visible. Every check and its link remains reachable without filling the collapsed workspace panel.

The workspace header uses a neutral workflow state and an observation summary. Sessions and Used by
come before repository/PR cards and Previews. Repository cards retain branch/base, original-base changes and Git actions in their expanded
details; ahead/behind counts remain hidden. The sidebar branch line stays on one line with a shrinkable, visually
ellipsized source branch; the arrow is separate and the target uses at most half the line. Its title
retains the full source and target. Used by shows compact Bound applications rows for explicitly
bound, currently installed apps. A 40 px app icon aligns with the two-line text block.
Each row puts the observed lifecycle state immediately after the app name, with
health qualifying a running state. Its second line describes the current execution target:
`Package · <version> · <runtime key>`, a hammer with the workspace display name, or a Git branch
icon with the source branch. Workspace/source labels remain accessible to screen readers, with
source-path name fallback and the full path retained in the title. Selection and installation/update
provenance do not establish process state; missing observations remain Unknown or Target unavailable.
The accessible per-app Use this workspace icon targets the exact bound worktree in multi-app
workspaces and is omitted for a single app, which already has the group action. Unavailable rights,
targets and other app transitions disable that app's switch. A missing binding or an invalid
inventory row leaves independently observed applications selectable from their own rows.

Used by has one primary transition. Fresh observations show Use workspace when any bound app is
outside the exact target, including an observed legacy development runtime, and Return to packages
when all targets match. A mixed selection exposes
Return to packages in a compact alternative-actions menu, only when at least one app is observed
using this workspace. Missing or disconnected observations offer refresh rather than guessing a
target. Background reads preserve the last verified rows and focus. An operation receipt never
establishes the current target or process readiness.

Selecting a new workspace or package action opens a short confirmation with the workspace name
and observed applications. A row selects one worktree and runtime. The group action covers the
apps bound when Core accepts the request. The dialog explains that these versions use the app's current data and that a
migration can make the data incompatible with the installed package. Cancel leaves the selection
untouched. Confirm submits the existing execution request. Reconnecting or retrying an already
submitted request keeps its original identity.

Submitting a switch replaces actions with one progress line. Harness shows the first failure
with its app name and keeps full multi-app diagnostics in Details. A settled workspace startup
failure leaves the selected source visible and restores normal selection controls. When Core
reports a failed start, the app row shows its error and authorized operators can open recent
logs. The operator can fix the worktree and use ordinary app Start or Restart. Retry remains
available for an uncertain request or a group with another retryable participant. Paused
workspaces retain an observed package return.

Core access confirmation is prepared and opened automatically only when the exact candidate needs
additional authority. For ordinary code or metadata changes, the workspace dialog is the only confirmation. Explicit
approval stays in Core; matching branches, user permissions and selecting a workspace do not grant
app access. Approval automatically resumes the original execution request. Group selections handle
each required app review before resuming; Core skips completed children. A direct confirmation link
remains available to reopen an isolated or blocked popup. Core isolates its confirmation window with
COOP, so a window handle cannot prove approval, denial or closure. Standalone Harness opens the final
URL without an opener. Embedded Harness asks the SDK frame host to present the receipt on its own
Core origin; iframe sandbox permissions remain unchanged. Harness observes Core's receipt.
Denying or explicitly cancelling confirmation stops automatic continuation and leaves one retry,
including after reload. Cancel stops this client's wait, without claiming to cancel a Core operation
or revoke a permission already confirmed there.

Workspace-scoped Harness routes revalidate installed bindings and project only bound-app status,
execution choices and the permitted operation/review result from existing generic Core APIs. They
are not an arbitrary Core management proxy and add no Core permissions or manifest authority.
Visible rows share the workspace SSE subscription and refresh after actions. Failed reads or
disconnect clear stale data; they do not poll the app fleet. Only an active execution or confirmation
request is polled. Reload automatically resumes observation. Retries resolve uncertain results by
reading the original request before replay, retaining the application, workspace, worktree, runtime
and UUID. A Core-confirmed missing request is resubmitted with that same identity. Stale/superseded
selections clear the local intent; a new user action creates a new request. Access review identity
is retained before submission and reused across reload until its candidate changes, it expires or
Core denies/fails it. Neither completed execution nor completed access approval is resubmitted.

Registered agent/tool activity appears as a shield icon beside the workspace origin/status in the
header. Its tooltip explains that other sessions can still use the workspace, that registration is
not proof of a running agent, and that Pause recovers abandoned activity. It exposes no lease IDs.
Used by's information tooltip groups actual source-use records by application, explaining selected
source versus running services. Multiple services of one app appear once. Worktree paths, internal
consumer kinds and references are omitted; lease-only workspaces do not gain an empty Used by section.
There is no separate Activity diagnostics block. Core source use remains visible in the explanation;
dirty files or a Core project path do not create a consumer or add Core to the bound-app switch. The existing
separately authorized [Core/workspace activation flow](../workspace-live-activation/feature.md) and
[Core development controls](../core-dev-target/feature.md) retain Core selection and Return.

Preview cards keep Open preview visible and place an accessible Open test Core icon at the end of
the Core URL field while the child is running. The sandbox menu sits at the top right beside its
name; its runtime badge shares the Separate Core and test data row. Operation progress, recovery
and informational messages remain below the URL. Their compact ReUI action menus retain
sandbox lifecycle, reviewed checks, restart and service logs, including original-request recovery
and confirmations. Current launch stage/time and service state come from Core. Missing full launch
history, time-to-ready, Not pushed counts or child-Core test-user totals are not invented.

The sandbox section is omitted during its first child-environment inventory read and after a successful empty result. Unavailable/error states and explicit retry progress remain visible; later observations reveal newly created previews. Owned child Core environments show their label, runtime
state and authorized Core/application preview links. Ordinary child login remains required. Missing resource permission or unavailable
application status is reported. Merely completing a workspace does not finish a retained sandbox.

Each child app also shows Core-owned launch progress (preparation, environment build/reuse,
service start, readiness, failure/interruption), its observation time and the affected service.
Individual service rows show the child's observed runtime and health states, so a healthy frontend
does not hide a stopped backend. A new topology replaces the previous service rows; missing
observations display `Service status unobserved`.
A fixed read-only inventory request remains available during a long child app build; it retains
caller, consent, ownership and process checks without waiting behind the mutation gate. Failed
inventory refreshes clear old results. Older children without observations display unknown values.
Live-source apps report a changed source manifest/location and the resulting restart requirement.
Restarting with an accepted manifest clears that requirement. Protected Docker contract changes
still require the existing reviewed update flow; the panel displays that manifest error.
Application dev-server compilation/hot reload is explicitly application-managed: a running process
or a successful environment build does not attest to the current source compiling successfully.

Each child application has independent Check preview, Restart app and Show service logs actions.
Optional checks show the exact per-service command, working directory and timeout before execution,
separate readiness from test results, and display stale/unknown/failed states and real exit output.
No recipe leaves tests not checked and does not disable restart. Logs are an explicit bounded
snapshot, not a live stream. Build/start failures retain repair guidance for the same worktree and
sandbox. The [creation feature](../app-prototype-workspaces/feature.md#optional-preview-checks-and-repair)
owns the runtime recipe, serialization and recovery contract.


External workspaces appear in Sessions, using Core's typed external ownership
and the same summary/diff components. The 264 px navigation column uses compact 36 px rows:
the same hammer for every workspace, one truncated display name with its full title, and the accent
selection fill. External workspaces have no distinct icon, secondary label or tooltip in the list. Rows omit the external task reference; selection remains bound to
workspace IDs. There is no
fabricated Harness conversation or imported transcript. Its selection is independent of the
conversation and draft. External agent execution is not inferred
from a workspace or lease. A small Cast icon beside the workflow status identifies a workspace created
from an external session. Its hover/focus tooltip names the external client, explains that its
conversation and agent activity are not synchronized, and clarifies that Harness sessions can also
use the workspace. The panel body has no external-work notice. Missing and stale observations are
labelled. Core authorization still determines management authority.

## Lifecycle Actions

Complete, Pause, Resume and Delete use the [Core workflow contract](../workspace-lifecycle-controls/feature.md).
An action's definite refusal is reconciled against a fresh Core workflow receipt before its local
recovery journal is retired. Commands still in flight show progress instead of recovery controls.
External lease refusals offer Pause beside the error. A local-only unconfirmed request permits opening
the removal review; accepted pending or unknown actions still block competing removal.
Dirty/unmerged completion refusals leave the reason visible without
a false Pending/Retry action. Accepted pending cleanup and unavailable/uncertain outcomes retain
the original UUID and expected revision; local uncertainty is labelled Action outcome unconfirmed.
A successful receipt must match the action kind and revision as well as the request ID.
Core checks all repositories; chat inactivity, CI success or an agent's message cannot complete work.
Completion leaves source and previews available. Pause fences new work, coordinates stopping the
owned execution and retains source. Legacy Close/Defer records and pending actions remain recoverable.
Resume refreshes source before reopening work without starting an agent. Inactive workspace details
load on entry, lifecycle change and manual refresh; recurring inventory updates do not rescan Git. Delete explains its scope and optionally removes the Harness conversation after resource and
source cleanup succeeds. Published PRs are preserved. Pending operations retain their UUID and
revision, including recovery from Core after browser storage loss.

Workspace actions separately offer **Discard and remove workspace…**, including inspected external
work without its original agent. The dialog reviews every physical repository/path/branch, dirty,
untracked and ignored file list, unmerged commit count and owned temporary resource/data scope.
Unavailable inspection and live/unknown consumers remain explicit blockers. Existing Pause and
external stopped-process recovery are reachable without destructive confirmation. The destructive
button explicitly confirms the displayed review without a name-entry field; its command carries the
reviewed workspace name. Keep/Refresh actions are grouped on the left, separated from Discard on
the right. Expired or changed source/resource evidence requires a new review. **Keep workspace**
cancels without deleting files. Loading and removal use an animated status indicator; the destructive
button also shows a spinner and an in-progress label during apply. Status-only recovery reads are
labelled as checking. Animations respect reduced-motion preferences, and controls prevent duplicate
removal or closing during an active apply.

The confirmed removal command is journaled before dispatch. Pending cleanup offers its own
**Recover removal**, preserving Core's original UUID, revision and digest after reload or browser
storage loss. **Check removal status** can confirm completion without resubmitting. Remaining
source changed during cleanup requires a new explicit review; the old consent is never widened.
Optional conversation deletion follows Core-verified physical removal, including status recovery.
Normal lifecycle Retry and retention do not invoke destructive discard.

Harness's agent completion tool records intent and submits it after the turn succeeds and source
leases are released. Failure, cancellation or interrupted execution does not complete work. A
failed verification becomes a visible blocked completion request. Existing prompt customization
remains available; Plans and specification-driven development are not mandatory.

## Instructions And Retention

Settings exposes an editable Development workflow beside additional operator instructions. The
shipped default covers clarification, registered worktrees, tests, reusable operator previews,
authorized publication and verified completion. Plans and a Markdown plan are optional. Saving an
empty workflow disables that process text; restoring the default edits the draft until Save. Existing
repository instructions, Core permissions and worktree/resource checks remain independent of this
text. A newly started provider client receives the current instructions; an already running client
is not silently reconfigured in the middle of its session.

The default workflow uses `pr_status` to check a published head and its reviews. It directs agents
to individual jobs and comments when the summary warrants investigation. For PowerShell, the host
guidance shows ripgrep file filters and recommends running independent checks in separate commands.

The same settings page provides separate ordinary-chat and completed-workspace expiry, each with
Off. The completed-workspace value is a legacy compatibility policy and defaults to Off; it never
starts deletion of an attached session or shared workspace. Conversations do not display retention
eligibility, technical blockers or cleanup controls. In-progress, deferred and unknown work is never
deleted because of age. The
[retention feature](../harness-session-retention/feature.md) documents authorization, coordinated
resource cleanup, migration and D5 browser/startup acceptance.

## Validation Baseline (2026-10-16)

The separate local Core used normal setup/password login and Core-managed Shell/Harness runtimes.
Browser checks cover two repository groups, diff inspection, retained drafts/attachments across
compact/full-page navigation, a no-workspace chat, the External tab's empty state, and lifecycle
controls at 480 px and 1280 px. The narrow page has no horizontal overflow. The deletion dialog
removed both merged worktree directories, finished the associated child Core, deleted its temporary
data directory and removed the selected conversation (subsequent read returned 404).
Authenticated Harness API checks cover dirty and committed-unmerged rejection, completion,
defer/resume, and invalidation by a later source edit. No Workspaces or Plans app was installed.

A subsequent isolated fixture uses an explicitly approved temporary `hosty:core` credential with
`mcp:read` and `mcp:workspaces`. Two external repositories appear in the dedicated tab with separate
counts/diffs and no fabricated conversation. Completion rejects active leases, dirty files and
unmerged commits. After merging the disposable fixtures, completion and deletion work from the UI.
Revoking Harness child-environment permissions interrupts cleanup and preserves both worktrees.
After a Core restart and permission restoration, Retry continues the original UUID/revision, removes
both directories and the child data root, and reports deleted. The external MCP credential is then
revoked; another MCP request returns 401. The existing conversation draft survives tab changes and
restart. PR presentation is covered by component tests using distinct current/stale observations.

The real-agent acceptance uses Codex in native mode, authorized with a temporary copy of the selected
host account, against a disposable Demo-only Git repository. The agent prepares a workspace, creates
a child Core, uses normal setup for its independent test user, installs Demo App with two Docker
services, and stores an explicit app role. The operator opens the preview from Harness and observes
`Harness preview iteration 1`. A second turn updates it to `Harness preview iteration 2`, confirms
hot reload and restarts the same child Core. Browser acceptance verifies the second marker and the
same stored Admin role. The child process identity changes; the app role file's SHA-256 does not.
Defer and Resume from the UI retain the same source and preview without starting another agent.

Observed snapshots (not peak-memory measurements):

| Observation | Demo App containers combined | Child Core process | Owned disk |
| --- | --- | --- | --- |
| After iteration 1 | 798 MiB | 108 MiB | 1.08 GiB |
| After iteration 2 and restart | 484 MiB | 96 MiB | 1.15 GiB |

The agent's Finish succeeds at revision 7 and removes the child data directory, app containers,
network and owned volumes. The panel no longer offers that preview. Source edits stay uncommitted
and the workspace is not falsely marked completed. The disposable parent stand is then stopped and
removed, including the two test sessions, their worktrees, provider storage and approved auth copy.
The provider connection is removed before stand disposal. Only the two parent test containers and
the newly built Demo dependency image are removed explicitly; existing operator containers/caches
are preserved. No credentials, event JSON, raw logs or experimental source patches are checked in.

### D4 Build And Restart Acceptance (2026-10-16)

A second isolated stand runs the current built Core and Core-managed Harness with no Workspaces or
Plans app. Native Codex prepares a Demo-only linked worktree and performs two source iterations;
the operator uses Harness's ordinary environment actions and Core consent/installation review to
start its child. Installation from `apps/demo-app/manifest.json` correctly records that subpath even
when `source.repository` names the absolute original repository. The repo-root source override
has no live-manifest warning.

The child builds two Docker development services. While the start request is active, the Harness
preview API reports `building`; the browser panel shows environment build/readiness and then
`Started`. Normal child password login opens the authorized Demo preview. The browser displays
`D4 iteration one`, then `D4 iteration two` without replacing the sandbox. The second agent edit
also changes the manifest description: the panel reports `Restart required` while the app remains
healthy. Restart reports the existing image as `Reused`, clears the requirement and preserves the
preview URL. The browser still displays the second marker and the explicit Admin role from the app
store. Both `app-roles.json` and a synthetic retained-data file keep their SHA-256 across restarts.

An attempted unreviewed Docker build-revision edit retains the accepted runtime and reports the
existing protected-contract review requirement. Restoring the reviewed recipe clears that warning.
Actual build-failure/interruption and unknown/missing observations are covered by focused Core and
component tests; this probe is not evidence of a failed Docker compilation.

Observed post-restart snapshots are 626.4 MiB frontend and 226.8 MiB backend (not peak measurements).
The earlier environment observation reports 81.6 MiB child Core and 1.12 GiB owned disk; these
samples have different timestamps and are not a simultaneous total.

The D4 native session remains in normal approval mode. Several environment MCP confirmations are
cancelled before dispatch, including the attempted agent Finish; the operator's Harness action
performs cleanup. The normal-mode follow-up below resolves this limitation; the original D4 run itself is not an end-to-end agent lifecycle pass.
The two code edits and their browser verification complete D4's retained-data iteration contract.
Finish reaches revision 5 and removes the child root, both app containers and owned network/volumes.
Fixture cleanup also removes its generated build images. Harness no longer lists its preview; uncommitted source is not marked completed.
The disposable parent is then stopped and removed, including its worktrees, test sessions, provider
storage and temporary Codex authorization. No raw evidence JSON, logs or fixture patches enter the
repository.


D4 verification:

- `npm run harness:test`: 622 tests in 78 files; `npm run harness:lint`: passed.
- Core-managed Harness setup runs `npm run build:web`: static production build passed.
- Core test filter `CoreLifecycleServiceTests|CoreEnvironment|DockerSourceRuntimeTests`: 781 passed,
  four existing opt-in integration tests skipped. Real Docker/browser acceptance is described above.
- After the final inventory-gate change, filter
  `CoreEnvironment|LinkedWorktreeManifest|LaunchProgress_|DockerSourceRuntimeTests`: 113 passed.
  It also rebuilds the exact Core project used by the stand. Counts overlap, not a unique total.
- Regression cases cover absolute/file-URI repositories, linked worktree subpaths, same-size and
  same-mtime manifest edits, missing manifests, build reuse/failure, concurrent inventory and legacy
  children without progress fields.

Earlier UI/lifecycle verification commands passed:

- `npm run harness:test`: 619 tests across 77 files.
- `npm run harness:lint`: ESLint and TypeScript checks.
- `npm run build -w apps/harness/web`: static production build.
- `dotnet test apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj --filter
  'FullyQualifiedName~Workspace|FullyQualifiedName~CoreEnvironment|FullyQualifiedName~Sandbox'
  --artifacts-path /private/tmp/hosty-harness-ui-build --no-restore`: 254 tests.
- The later `Publication|WorkspaceWorkflow` filtered Core run after the corrective-publication fix:
  105 tests. These suites overlap; their counts are not a unique combined total.
- `node scripts/docs-index.mjs --check`, `node scripts/check-versions.mjs`, `git diff --check`.

### Normal-Mode MCP Lifecycle Acceptance (2026-10-16)

A fresh isolated parent runs the built Core and Core-managed Harness with a temporary, explicitly
authorized copy of the selected Codex host login. Codex remains in normal approval mode throughout.
The real agent prepares a disposable Demo worktree, changes its visible heading, requests launch
consent, creates and starts a child Core, performs normal account setup, submits the child app
installation review, sets the repo-root source override and starts both `sandbox-dev` services.
The operator confirms individual operations and the two ordinary Core reviews; no operator BFF
create/start/Finish action substitutes for the agent's environment tools.

The prepare approval survives 30 seconds, two credential refreshes and a browser reload. The Finish
approval likewise survives two refreshes and approximately 30 seconds before explicit acceptance.
Nineteen authorized development MCP confirmations succeed without unexpected cancellation. An
additional `workflow_complete` request after Finish is explicitly denied because completing the
workspace is outside this probe's scope; the agent reports the denial and does not retry it.

Harness shows the one-file diff, running/healthy Demo services and `Environment build: Built`.
Opening its app preview prompts for normal child password login. The browser displays
`MCP normal-mode sandbox verified`, an active app session and the child QA user; People navigation
shows the same assigned user. One in-app browser tab crashes during the probe; a fresh tab restores
the same conversation and preview without stopping the agent. The probe does not attribute that
browser-process failure to an application or claim coverage of arbitrary browser crashes.
Observed Docker memory is 470.8 MiB frontend and 289.3 MiB backend, a sample rather than a peak.

After browser verification, the agent reads the current revision and executes `environment_finish`.
Its subsequent status/list reads report `finished`, revision 5, without a process or data root.
Independent inventory checks confirm removal of two containers, six cache volumes and the child
network; Harness returns an empty preview inventory. Finish preserves borrowed worktree source.
Docker source-build tags are cache artifacts, not removed by this Finish: fixture teardown explicitly
removes its two owned tags, without pruning shared Docker caches. The provider connection is removed,
the test parent stops, and the entire disposable stand (including source, sessions, build output and
temporary authorization) is deleted. No raw JSON, logs or experimental patches enter the repository.

Verification: `npm test --workspace @haas/hosty-harness` passes 627 tests in 78 files;
`npm run lint --workspace @haas/hosty-harness` passes. The exact Core project builds successfully
with isolated artifacts (four existing warnings). The final follow-up also covers delegation expiry:
an active development approval survives, while replacing an idle client invalidates its old dispatch
guards and permits a fresh RPC namespace. Core behavior is unchanged by this MCP fix; Core tests
from D4 are not repeated.

## D6 Responsive, Navigation And Recovery Acceptance (2026-10-16)

A disposable data root runs the exact source Core project and Core-managed Shell/Harness with normal
bootstrap and browser password login. Two local Git fixture repositories provide a single multi-app
conversation with two changed files each; a separate quick chat has no workspace. Workspaces and
Plans are not installed. This probe makes no paid provider call and copies no provider credentials;
real-agent preparation/retained-data/Finish coverage remains the D4 and normal-mode acceptance above.

Browser acceptance uses 1440×900 and 390×844 viewports in the in-app browser. The narrow Shell leaves
256 CSS pixels for the embedded app: its document scroll width equals its client width, with no
horizontal page overflow. Session list, chat and details remain reachable through explicit toggles.
Diff text scrolls within its own pane. Checks include selection of the multi-app conversation and
the quick chat without a details panel, External/Sessions switching, both
repositories, all-workspace/uncommitted scope, second-file selection, Escape and focus restoration.
The final diff regression preserves each repository's file/scope on reopening.

The initial browser run exposed four continuity defects, now corrected:

- Compact-to-full navigation replaced the compact iframe. Explicit main placement now uses the
  Core-resolved entry and selected-session query, preserving the originating panel.
- The Shell page-link resolver duplicated the entry path when a session query was present; matching
  the declared pathname now preserves the query without prepending the entrypoint again.
- Picking a later conversation left Shell's original session in its URL. Selection now updates that
  destination and a browser reload restores the selected conversation and its own unsent draft.
- Uploaded draft references did not reach an already mounted second composer. Storage events now
  synchronize references, including removal, without sending a message.

A disposable text attachment is uploaded by Open in Harness and remains ready to send after a
Core-managed Harness stop/start. The text draft, selected session and two worktrees also survive.
Stopped Harness is shown as unavailable in Shell. The test then gracefully stops only the fixture
Core with keep-apps and starts the same built project/data root again. Its process identity changes
from PID 58531 to 55220; the factual launch remains dev with the expected worktree project. During
the outage the browser shows Cannot reach Hosty. Retry revalidates access; inventory stream resynchronization restores
names, source observations and workspace controls, retaining the conversation/draft/attachment.
The session inventory remains three idle sessions throughout; presentation changes start no run.

Coverage mapping for the broader D6 contract:

| Area | Evidence |
| --- | --- |
| Wide/narrow layout, filter, draft, attachment, panel/main navigation, browser/Harness/Core recovery | This normal-login browser probe and new continuity regressions |
| Multiple repositories and external ownership, no fabricated chat, denied cleanup/replay and revoked token | Earlier isolated external-workspace acceptance above |
| Real provider, questions/approvals, retained preview data and agent-owned Finish | D4 and normal-mode lifecycle acceptance above; existing provider/approval regressions rerun |
| Several PRs, missing/stale/failed CI, comments/reviews, unknown statistics and preview permission revocation | Workspace details/navigation/preview regression tests; Core inspection/workflow coverage recorded above |
| Completion, resume, deletion and unfinished-work preservation | UI/lifecycle and D5 retention acceptance; unified Delete uses the [lifecycle removal contract](../workspace-lifecycle-controls/feature.md#unified-delete-and-recovery) |
| Navigation migration | Harness manifest entry and no Workspaces/Plans dependency; the later standalone-app retirement leaves existing installations and data untouched and routes workspace viewers to the owning session |

Final verification:

- `npm test --workspace @haas/hosty-harness`: 657 tests in 79 files pass.
- `npm test --workspace @hosty-sdk/app`: 681 tests in 34 files pass, including negotiated main
  navigation, legacy-host refusal, response acknowledgement, request/query conflicts and revoked frames.
- `npm test --workspace @haas/hosty-shell`: 192 Node tests and 270 component tests pass.
- Harness backend TypeScript, web ESLint/TypeScript, SDK build and Harness/Shell production builds pass.
  Shell lint has no errors and two pre-existing warnings (callback dependencies and internal navigation).
- The exact Core project builds with isolated artifacts. No Core implementation changed in D6;
  the affected Core runs recorded above are not represented as a new full-suite run.
- Version consistency, documentation index/link validation and `git diff --check` pass.

The fixture's app runners and Core stop before teardown. Its labelled Docker container and
private data, temporary account/session credentials, fixture repositories and build output are removed.
No labelled test networks or volumes remain. Shared caches and the operator's main Core/apps are untouched. Raw evidence and logs are not repository
artifacts. The registered implementation worktree is retained for publication.

The UI plan's D1–D7 are complete. Artifact versions for the accumulated feature are Core/CLI
0.137.0 → 0.138.0, Harness 0.54.1 → 0.55.0, Shell 0.104.1 → 0.104.2 and npm app SDK
0.31.0 → 0.32.0. These are source version changes, not a claim that releases are published.

Workspace actions also offer non-destructive Close while the agent is active. Core journals admission,
Harness coordinates its owned Docker stop and the panel retains Retry for interrupted closure.
Closed source and conversation remain available; Resume is explicit. See
[workspace lifecycle controls](../workspace-lifecycle-controls/feature.md).

## Local App Authoring Controls

The Create app plus icon beside the Sessions heading opens the form that reviews app metadata/icon, Git author and the single bootstrap
commit, preserves its browser draft and recovers the original allocation/dispatch after uncertainty.
Creation status and Recover actions remain inside the dialog, with a dot on the icon when recovery
is available. The embedded Assistant places this icon in its header. There is no separate creation
toolbar above the conversation.
Retained development work opens through its workspace and conversation in Sessions. To start another
task, use New session, add the app through Add app context and describe the change. App context is
descriptive metadata; authorized workspace preparation remains separate and precedes source edits.
Repository panels expose reviewed commits, Accept locally, Use locally and optional existing-remote operations
without requiring publication to save or use the app. The
[creation feature](../app-prototype-workspaces/feature.md) owns source retention, replay, authorization
and verification; these controls reuse the same sessions, worktrees and child Core panels.

## Workspace Runtime Activation

[Workspace activation](../workspace-live-activation/feature.md) composes explicitly bound applications
and repository-matched Core with a reviewed selection, supervised handover and individual/group
Return. Runtime consumers persist independently of workspace Close and sandbox Finish. Core
participation requires separate Core authority; ordinary source or lifecycle access is insufficient.
Return preserves current data and live source edits.

Light and dark status text uses semantic foregrounds on soft surfaces; filled CI segments and
dots remain separate indicators. Narrow menus, model labels, transcript references, thread authors
and reply/comment forms wrap within their pane. Thread file locations and state badges occupy
separate rows. The retained workspace sheet includes safe-area padding and leaves portaled menu,
listbox, popover and dialog keyboard events to their own focus scopes. Escape inside a review
scope picker preserves the review and its comment draft.

The model catalog has explicit failure recovery. Read results and errors belong to the exact
session, provider connection and connection revision; binding changes hide previous choices and
errors immediately. A disconnected session has no unusable Retry models action. Retrying the
catalog does not save a new model selection.

The composer selects a shared [agent profile](../agent-profiles/feature.md) before the first message.
This applies its connection/model/reasoning, role instructions and skills together. After start the
profile remains fixed while existing model/reasoning controls remain available between turns.
Settings exposes one reusable profile editor alongside providers, common instructions and skills.

## Identity Readiness And Credential Recovery

The SDK session identity response uses Core-validated authority without awaiting unrelated live
conversation queues. Harness schedules one background credential-refresh job per actor, coalesces
the latest verified credential and retries failed conversation refreshes on the next identity check.
Failure warnings contain no credential-bearing provider details. An explicit conversation credential
refresh still waits for that selected conversation before confirming success; Core validates each
privileged command independently. Background scheduling stops during manager shutdown.

## Chats And Workspaces Verification

Verified on macOS on 2026-10-29 for the Harness 0.80.0 release; the initial counts below precede integration of main's 0.79.0 workspace changes:

- `npm run build:web --workspace @haas/hosty-harness` passes with both static pages.
- `npm run test --workspace @haas/hosty-harness` passes 1,887 tests in 175 files.
- Harness TypeScript and targeted ESLint checks pass. Documentation, version consistency and
  whitespace checks pass.
- `npm run test:integration -- sessions` passes with a parent-managed child Core, separate test
  accounts, shared workspace conversations, access revocation and retained source. Parent Finish
  confirms resource removal. No provider prompts are dispatched or provider credentials copied.
- The authorized current-runtime trial restarts Harness successfully. Standalone and Shell show
  separate Chats/Workspaces navigation and lists; development actions remain on Workspaces.
  A new chat has No profile and changes from Codex to Claude without sending a message. Shell
  restores that chat and provider. Workspace search and a reloadable workspace detail link pass;
  workspace row activation is checked standalone because browser automation loses its input target
  inside the embedded frame. Existing conversations and drafts are preserved, and the empty QA chat
  is deleted through the authorized API with a confirming 404 read.
- The operator's automatic General default is cleared through Settings. Explicit profile choices
  and existing conversation snapshots remain intact.

Conversation and pull-request pages fill the SDK content area's height, below the standalone
header or inside the host frame. The document establishes a definite full-height root for embedded
launches. Tasks use that same available area as their minimum height, while longer page content can
scroll normally. The header is not added to a second viewport-sized page; conversation lists,
transcripts and workspace details keep their own scroll regions.

Workspace details contains positioned accessibility labels within its own scroll area. Long
workspace content scrolls inside the pane without increasing the embedded document height.

## Workspace Navigation Summary

Workspace rows show a second line with lifecycle status, observed uncommitted files, confirmed
added/deleted line totals, an open PR count and aggregate CI status. Added lines use green and deleted lines
use red. The file count remains visible alongside the line totals. Lifecycle is independent of attached-session activity, whose counts remain beside the
title. Ordinary chat rows use the same two-line layout, with status and last activity on the second
line. Their activity indicator sits beside the title without an aggregate session count.
Completed workspaces remain visible; there is no
archive behavior in this UI enhancement.

The existing inventory includes a small authorized `pullRequestSummary` derived from retained
publication observations. The projection reads cached records, revalidates source/account access,
and excludes private review content. It does not fetch Git or call a provider. Rendering rows adds no
per-row requests, subscriptions or polling. The existing workspace event stream refreshes inventory. Active PR summaries become outdated after six
minutes, allowing the shared five-minute background cadence without promoting every list row to
visible provider demand. Private-source checks use local grant validation without refreshing credentials.
Open PR counts include drafts and exclude merged or closed history. Fresh counts remain visible
alongside Clean and successful, running or failed CI; all-draft open sets are labelled as drafts.
Incomplete fresh observations show a lower bound with `+`. Outdated or undated nonterminal
observations show only `PR outdated`; their tooltip retains last-known counts and timestamps.
They do not present a stale open/draft count or CI result as current activity.
Older Core summaries without separate open counts show an open/draft label without guessing a
count from the total number of linked PRs. Unpublished commits without a linked PR are not counted.

Merged requires every distinct linked PR to have an available merged observation. Closed-unmerged,
draft, open, failing/running/passing checks, unknown observations and outdated active PR status remain
distinct. Old merged history does not make a fresh corrective PR's checks stale. Source cleanliness
requires a complete successful observation; partial counts are marked as lower bounds. During an
ordinary queued Git refresh (`pending`), rows retain that observation's clean, conflict, file and line
facts, with a compact updating indicator and an explanation in the tooltip and accessible text.
Missing observations and watcher recovery still show unavailable source facts. Inactive
workspaces show lifecycle and retained PR information without claiming current local cleanliness.
Line totals aggregate the current local observations across all repositories. They appear only when
every source observation is readable and complete and every changed text file has observed line
counts, or the observation supplies confirmed aggregate totals. Missing, stale, recovering or
truncated observations omit line totals rather than substituting zero or an incomplete sum.
Narrow rows truncate the second line, with full details in its native tooltip and accessible text.
Older Core inventories retain lifecycle/source status and show PR unknown when only links are available.
An incomplete lifecycle observation renders Unavailable and does not claim clean source.

The 2026-11-04 acceptance passes 50 affected Core tests and 33 Harness navigation/presentation tests,
Core/CLI and Harness production builds, and the managed `harness-local` integration suite. Browser
checks cover eight summary states, selection, narrow layouts and authenticated Shell embedding with
controlled response fixtures; unselected rows make no detail requests. The final managed run verifies
cold startup, warm restart, missing-output recovery and owner-confirmed resource cleanup.


The column-resizing follow-up passes 133 affected Harness tests, targeted ESLint and the production
web build. Authenticated managed-sandbox browser checks cover both pointer boundaries, keyboard
limits, persistence, reset and retained compact details in standalone and Shell. A 1022 px standalone
window keeps a 320 px chat without document overflow; Shell uses its actual iframe/content width.
The managed local suite verifies warm restart, missing-output recovery and owner-confirmed cleanup.

The 2026-11-07 Sessions acceptance passes on macOS arm64 with normal child-Core password and
PKCE authentication. Real synthetic workspace/chat data verifies mixed-list grouping and search,
attached sessions in details, desktop and narrow layouts, the existing target-specific deletion
dialog, Cancel/focus restoration and retained chats after confirmed workspace removal. Actual Shell
embedding verifies the compatible `/development` URL, a single Sessions destination, parent URL
reporting without replacing the iframe document, retained unsent drafts and selected-chat/draft
restoration after Shell reload. The managed local suite also passes production startup, dependency
containment, warm restart, missing-output recovery and verified Finish cleanup without provider prompts.

Validation includes 1,319 Harness web tests, 13 runtime-packaging tests, and the full Shell suite
(209 Node and 891 component tests) after integrating current main and the navigation-priority fixes.
Harness/Shell lint and type checks, Harness production and Core/CLI builds, version consistency
and documentation validation pass. [Local runtime acceptance](../harness-local-runtime/feature.md#verified-acceptance)
records the startup/recovery measurements; Linux and Windows lifecycle checks are not run locally.

## Testing Expectations

- Exercise a stalled Delete request, a failed status check and a provider refusal. Verify draft retention,
  retry, and terminal event delivery after durable removal. In a signed-in child Core browser, hold
  the first DELETE for a synthetic failed chat and return a provider refusal on retry. Check that
  the dialog restores both actions, shows the refusal and keeps the chat when the owner closes it.

- Verify first-message and inventory-only title propagation without a reload, newer manual and
  cross-window renames against delayed metadata/rename replies, session-switch isolation and draft
  preservation. Embedded settings align with Shell without a duplicate heading or tab overflow;
  standalone settings keep their own page heading and spacing.

- Refuse a turn on the second repository before provider dispatch, recover its runtime fence and
  resume the same session without coordinator restart or duplicate messages. Preserve the draft
  and exact uncertain-send recovery rules across HTTP failures and reload.
- Open the actual task event ticket/WebSocket route, observe readiness and task changes, and verify
  revocation and unsubscribe cleanup. Test the transport target rather than replacing it with a mock.

- Open a long chat with historical events delivered in separate chunks: the transcript stays behind
  its loading state until the current-status boundary, then appears at the end without smooth
  scrolling. Verify live following, manual reading above the bottom, Jump to latest, reconnects,
  terminal initial errors, session switching and rejected late stream callbacks without losing drafts.

- Verify both column resize boundaries with pointer and keyboard, cancellation, reload persistence, unavailable storage and reset. Check container resizing in standalone and Shell, chat minimum width, mobile dialog focus/state retention and independent scrolling.

- Verify workspace second-line aggregation for multiple repositories, confirmed added/deleted line counts alongside file counts, missing/truncated line totals, duplicate PR links, closed-unmerged and corrective PRs, stale/missing source and CI observations, and owner/account revocation. Inventory reads must not trigger Git/provider observation or leak review bodies. Verify no per-row browser fetches and two-line narrow navigation in standalone and Shell layouts.

- Delay optional workspace section reads while switching workspaces: Feedback and Previews must
  not flash before empty results. Verify populated results, visible read errors/retries, retained
  content during refresh, rejected late results and the full Feedback page's loading state.

- Verify the single Sessions navigation entry, prompt ordering for chats and workspace groups,
  stable order during parallel agent replies and workspace updates, enqueue time across dispatch
  and reload, shared selection memory and counts, workspace grouping without duplicate or lost accessible chats, all creation actions and
  empty-page app creation. Keep existing workspace deep links, per-session drafts and assistant promotion.
- Verify workspace-row trash opens the existing target-specific dialog without switching the
  selected chat or deleting anything before confirmation. Cover manage permission, Cancel/focus,
  pending-request recovery, retained results and accessible chats after workspace removal.
- Verify that a new workspace inherits its originating chat's pin once, including after reload.
  Cover pinning and unpinning ordinary chats, workspaces and explicitly pinned attached chats,
  opening the selected chat, per-user persistence and normal deletion of pinned items.
- Run browser acceptance with `HOSTY_WORK_BROWSER=1 HOSTY_WORK_SHELL_BROWSER=1 npm run test:integration -- harness-local`.
  Supply an installed Playwright module through `HOSTY_WORK_PLAYWRIGHT_MODULE` and an available
  Chrome browser. The fixture uses normal child-Core password authentication, synthetic chats and
  a disposable workspace, checks the compatible `/development` URL and actual Shell frame, and
  verifies parent-route reporting, unchanged iframe identity, retained drafts and reload restoration
  before finishing its child resources. Optional `HOSTY_WORK_SCREENSHOTS` exports synthetic UI screenshots.

- Verify standalone navigation between Sessions and Tasks at wide and narrow widths, active-page
  selection and host-controlled navigation hiding without losing conversation/workspace controls.

- Measure short Tasks and Pull requests pages in standalone and actual Shell frames at desktop and
  phone widths. Their main area fills the available content below host chrome without document
  overflow. Long Tasks editors retain scrolling inside the content area without stretching the document.

- Cover expired stream admission followed by verified same-actor restoration, durable cursor replay,
  fast recovery races, terminal denial and listener/timer cleanup.
- Cover response loss before/after provider admission, coordinator restart, concurrent duplicate
  UUIDs, payload/actor mismatch, unknown/rejected receipts and corrupt receipt refusal. Verify
  browser receipt parsing and exact not-admitted recovery without generic 401/403/404 replay.
- Cover mounted and reloaded text/files, storage failure, concurrent views, identical newer drafts,
  late accepted/rejected results, and explicit Retry. Never use provider completion as an admission
  receipt or automatically repeat approval, question, GitHub or message mutations after restoration.


- Verify concurrent standalone and Core/Shell-embedded conversations beyond the former HTTP/1
  connection budget: fresh navigation, normal identity/bootstrap reads, live updates, drafts,
  reload and tab closure remain responsive. Use isolated test data and ordinary password login.
- Verify one-use ticket expiry, stream/path binding, exact browser origin, per-view bearer authority
  despite a different ambient cookie, rejected/revoked grants, subscription-admission cancellation,
  cursor replay, bounded buffering and cleanup of sockets, readers, timers and failed subscriptions.


- Verify identity/bootstrap availability with concurrent standalone, embedded and retained tool views,
  including hidden consumers, stream cleanup, missed-data recovery and unchanged actor/origin bounds.

- Verify activity ordering, legacy/missing/invalid dates, multiple repositories, repeated observations,
  replays, file edits and workflow changes. Keep attention indicators independent of ordering and
  preserve selection during refresh.

- Session-row deletion requires confirmation without selecting the row, preserves errors for retry,
  prevents duplicate pending requests and retains Core's workspace/resource guards. Verify selected
  session detachment, other drafts, single-row removal without resetting search or activity chips,
  and compact-only history controls across reloads. Verify accessible icon-only Create app and
  New session actions beside the Sessions heading and count, in that order, with tooltips,
  dialog focus restoration, retained creation drafts/recovery and no separate application selector.
  Retained work remains reachable in Sessions; New session plus app context does not allocate source.

- Preserve editable workflow defaults, custom/empty text, instruction delivery, independent retention
  policies and unsaved settings drafts. Keep retention protection consistent with Core's
  verified workflow; follow the retention feature's boundary, migration and recovery checks.

- Credential refresh with no app providers, last-provider removal and delegation expiry preserve
  pending development approvals. Revocation cancels only the affected provider; session teardown
  invalidates every dispatch guard and idle client replacement resets replay detection.


- Verify the local typography scale, heading/body/control weights, technical monospace and phone
  input sizing in standalone and SDK-hosted views; app-owned font utilities survive SDK chrome CSS.
- Verify the conversation workspace fits the available SDK content height in standalone and embedded
  views, including short and narrow windows. Long navigation lists, transcripts and Workspace Details
  scroll independently without moving the top bar, composer or outer workspace.
- Preserve existing assistant streaming, approvals/questions, providers, attachments and context tests.
- Verify hidden composer/send/Ask for completed and paused/closing/deleting workspace workflows in
  full-page and embedded conversations, initial inventory loading, known fences during unavailable
  inventory, retained drafts/attachments after verified Resume and writable ordinary idle/completed chats.
- Verify one mixed activity section for adjacent command/MCP/read/edit calls, preserving flat row
  order without nested type groups and keeping prose, unfolded approvals, questions and turns as
  boundaries; decided approvals fold only into their uniquely identified call in either event order,
  with refusal badges on the row and section header, and other decided cards collapse to one line;
  exact-source edit aggregation, unknown totals and retained Review/input actions; command ID reuse,
  duplicate/conflicting/late results, missing provider fields and legacy logs. Test bounded summary
  validation before worker/coordinator persistence, SSE replay and append-before-cursor recovery.
- Verify notices start collapsed with single-line previews, reveal the full literal message on
  expansion, and retain independent disclosure state and focus as new transcript events arrive.
- Verify separate tool-result text and JSON, command output, call/run/turn/parent/thread isolation,
  identical duplicates and conflicts, unmatched payloads, cancelled runs, and histories without
  results. Cover the 32,768-character bound, truncation, recursive `_meta` removal, binary omission,
  excluded setup/question/routing outputs and malformed worker/replay envelopes. Expanded details
  retain input and support output copy/wrapping with explicit empty, unavailable and unrecorded
  states. Verify **1 tool call** and **N tool calls** sections, nonzero-only destructive failure
  counts in collapsed and expanded headers, canonical command-metadata precedence without an
  output-status fallback, per-call deduplication and exclusion of cancelled/unknown/missing/
  conflicting outcomes. Verify retained disclosure/focus as calls arrive, immediately visible
  approval cards, and each command's own recorded result and input/output. Verify independent
  Changes/Tool calls collapse state, a visible Changes header while tools are collapsed, source-bound
  file counts and confirmed totals, partial lower bounds across files and repeated edits, independent
  addition/deletion completeness, genuine zero and unknown/overflow fallbacks, per-activity boundaries, separate
  legacy entries and retained exact-source Review bindings. Verify repository grouping by the exact
  recorded source tuple, one short/full-title repository heading per group and no per-file branch
  line or recorded caption. Repository cards start collapsed and retain independent expansion across observation updates;
  their unchanged headers show honest known/unknown change counts without app icons; branches appear
  only inside expanded details. Verify borderless command rows with single-line headers, right-aligned status, exit code
  and duration immediately before the far-right chevron, retained input/output code-block borders,
  no duplicate recorded command outcome in expanded output, and retained MCP/non-command error
  indicators.
- Verify one row per session, workspace labels/fallbacks, search by displayed workspace and original
  title/app context, newest-activity ordering, same-session draft/attachment continuity, conditional details and narrow-screen
  navigation. Panel promotion targets Shell's main area, current-surface navigation stays local,
  selection survives reload, and unavailable/legacy hosts never silently replace the panel.
- Verify both diff layouts, wrapping/scrolling, Hosty theme changes, literal untracked additions and
  metadata/malformed/binary/truncated fallbacks without changing file/scope selection.
- Preserve acknowledged/replay-safe SDK navigation and per-repository diff selection/focus on reopen.
- Verify standalone review at wide and narrow widths, hidden conversation/navigation/workspace panes,
  Back with retained draft/scroll and originating external-workspace selection, and Ask returning
  to the owning visible composer without sending or appending to another session.
- Verify bound-app icons load without chat metadata in Used by and stay absent from repository cards; cover
  failed lookup, access restoration, stale responses, selection changes and explicit refresh.
- Keep each repository's change scope and each PR's CI/review observation independent; test missing,
  binary, bounded, failed and stale evidence.
- Test published scopes independently of local edits, thread placement and comments-only files;
  retain failed-preview threads, structured Ask references and user-scoped drafts. Verify uncertain
  reply/resolve recovery with the original command after reload, PR closure and head changes.
- Verify compact bound-app lifecycle/health states independently of update operations and execution
  selection; package version/runtime, workspace name and source branch/path labels must not use
  installation provenance as a substitute. Verify exact workspace/worktree matching, current-target
  icon hiding, unavailable/permission/transition refusal, observation-driven primary actions, mixed-selection package alternatives and Core exclusion.
- Check manual entry and Return, cancellation before submission, and a healthy single-app action when another binding is missing.
- Exercise workspace-scoped BFF binding checks and minimal projections, automatic access confirmation, explicit Core approval, blocked/isolated popup, explicit cancellation and denial, retained review identity across reload and
  retained per-app arguments/UUID through approval, uncertain dispatch, retry and reload. Verify
  shared visible-consumer SSE, failed/disconnected snapshot clearing, scope changes and action
  refresh without fleet polling. Contract/UI fixtures cover per-app dispatch and review recovery;
  read-only authorized Core-managed preview checks cover observed rows, action visibility and narrow
  layout, without claiming a live runtime switch or broader provider/device acceptance.
- Use normal Core/Shell identity for embedded acceptance; standalone UI alone is insufficient.
- Exercise explicit complete/resume/delete and recovery with original IDs; never infer completion.
- Preserve external-owner authorization and no-chat behavior; do not synthesize provider evidence.
  Verify the header origin tooltip on keyboard focus and its absence for Harness-created workspaces;
  external origin does not imply current agent activity or exclude Harness sessions.
