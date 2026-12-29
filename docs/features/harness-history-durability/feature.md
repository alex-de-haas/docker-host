---
created: 2026-11-12
updated: 2026-12-29
summary: Per-conversation append-only storage keeps finalized provider records in order, streams drafts from memory and isolates damaged history without replaying execution.
---

# Harness History Durability

> This document covers the [retired implementation](../../root.md#harness-and-provider-history).

## Importing Provider Results

Harness resumes one live subscription for each selected provider installation that supports
`installation-history.live`. A server restart begins catch-up using its app identity, including while
every owner is signed out. Each observation carries a qualified run, session and generation. Harness
looks up the durable association and hands the observation to the originating chat's own queue.
Every chat has exactly one queue and one writer, so a slow or failing chat delays only itself. The
stream pauses reading only when the whole instance has a very large backlog. A record that cannot be
written stays first in its chat's queue and is retried with backoff while the chat reports the
problem; other chats continue. A stream paused on a full backlog resumes when its feed stops or
Harness shuts down. If the chat record itself cannot identify the destination, Harness
can reread retained provider history once the binding becomes available.

The subscription expects a heartbeat at least once a minute, even during long
model operations. On loss of contact the chat shows its last observed state and offers Refresh.
Stable event identities allow redelivery after a crash between these writes.
A browser reads the local transcript through the conversation owner's normal access checks.
Providers with only per-run observation use the owner's existing authority. When a provider
rollback explicitly removes installation history, attached runs switch to that same per-run
read path with their original actor. A transient loss of
contact triggers a read-only retry against the same native run. If authorization has expired,
reopening or refreshing the chat can supply fresh credentials. While contact is lost, the chat
shows when the run was last observed. Missing legacy evidence stays visible as a coverage gap. The
[provider history contract](../agent-provider-interface/feature.md#installation-history-delivery)
describes retention, paging and stream authorization.

Harness opens the live subscription first. At its ready boundary it reads each owned session's
state and durable head, and each bound chat catches up to that head in position order. Records of
one provider session are applied strictly in position order. A live record whose position is past
the next expected one first reads the missing interval from the provider; later records of that
chat wait in memory until the interval is written, while other chats continue. A newly bound chat
needs no reconnect: its first positioned record reveals any earlier gap. A range the provider no
longer retains is recorded once as a transcript notice and skipped. A late state response or an
older run's record cannot move the current execution backwards. A temporary range error retries
quietly; if the stream itself is gone, the next ready boundary catches up instead. If a run summary
supplied shortened text or tool output, the original durable event fills in the existing transcript
entry when it arrives. Harness tracks the lifecycle separately from later message and control
events. Recovered usage and context update their own checkpoints, including when the terminal state
arrived first. Replay preserves the newest context and the run watermark.

Each chat saves the provider position it has fully handled in `delivery.json`, about every ten
seconds and at shutdown, and acknowledges that position to the provider only after saving it. The
saved position never passes the first record of a message that is still streaming, even when later
records of other agents are already written. After a restart the chat resumes only after its saved
position, so the provider, which retains everything unacknowledged, supplies the records written
since the last save again together with any unfinished draft. Repeated records are recognized by
their stable source identities, so a retry cannot duplicate a message. Positions belong to one
archive generation: when the provider's archive is replaced, the stream starts a new generation and
each chat reads that generation from its beginning. Pending catch-up requests and live records
that need a range from the replaced archive yield to the new generation's catch-up. Drafts and
acknowledgements belong to the generation that produced them. The stream saves its ancestry cursor
at most every five seconds and uses it to verify the provider archive on reconnect. Damaged ancestry
starts a fresh generation.

## Streaming Output

`message.delta` and `tool.output` observations are never written. The chat's queue keeps one
in-memory draft per message or tool output and forwards each fragment immediately to open browser
streams as a transient `provider_fragment` with the draft target and its character offset. A
finalized record is written once: a completed message, a completed tool, a decision, a status or
another non-fragment fact. For a completion without text or output, Harness writes the assembled
draft to the transcript separately from the size-limited public event. It also recovers the full
content when an earlier snapshot already supplied a shortened record. When a run reaches its
terminal state, Harness drops its drafts and takes any interrupted text from the run summary.
The acknowledged position never passes the first record of a message that is
still streaming. When a tool output fragment omits its name, Harness looks up the invocation to
decide whether to show the output to live and reconnecting subscribers.

An explicit Stop first reads the exact provider run. When that read finds a confirmed success or
failure, Harness records the final answer, available tool results and the original outcome. Stop
can still cancel an active run and fence a reserved continuation. A native turn may finish
successfully while the operator's broader task still needs an external action or verification.

## Source And Acceptance

A provider-backed conversation (consumer version 3) keeps `sessions/<id>/record.json`, an
append-only `transcript.ndjson` with one finalized record per line, `receipts.json` with its
exactly-once provider command authorizations, admissions and delivery origins, and `delivery.json`
with its handled provider positions. Commands are rare, so `receipts.json` is replaced whole when
one is authorized. Content-only provider records (messages, tool calls and results, command results,
agent details, content recovery and notices) append to the transcript without rewriting
`record.json`; the transcript tail is authoritative for the sequence. Local conversations keep
`events.ndjson`. Writes use unique temporary files, complete writes and file sync before atomic
replacement. Appends are flushed before publication. Parent directories are
flushed where Node supports it; Windows file sync precedes replacement and bounded
sharing-violation retries. This relies on successful OS/filesystem/device flush
semantics and does not recover a failed disk or an operating system that loses
acknowledged flushes.

Source message admission retains its original UUID, fingerprint and preparing or
dispatching intent before native execution. Acknowledged inputs, queue changes,
upload receipts and admitted immutable attachments have durable source evidence.
An incomplete or uncertain admission keeps its execution fence; an idle process
or a failed response does not prove that a model/tool call never started. A
same-session UUID recovers its original receipt instead of creating another send.
Accepted attachment receipts become claimed in the same source checkpoint as
their immutable snapshot, so repeated direct sends do not consume pending-upload
slots. Distinct retained bytes still respect the conversation's storage limits.
Re-admitting an older immutable version makes it the latest filename lookup target
without changing its identity or losing later historical versions. Input names
are normalized before binding each admitted digest, including duplicate references.
History metadata reconciliation reuses a bounded, payload-free integrity proof
for an unchanged physical attachment generation. Initial verification and every
actual content read check the full digest; file identity, size and nanosecond
modification/change times invalidate the metadata proof after replacement or damage.
Reconciliation passes its already-validated session snapshot to metadata checks,
so historical attachment references do not each reread the transcript. Actual
reads retain fresh source reconciliation, and final delivery refuses a source
that becomes corrupt or missing after the original query.

The source writer creates upload directory chains durably before acknowledgement
and settles their persisted session boundary. A verified existing blob or upload
receipt also re-enters the fenced writer and settles its publication before UUID
replay succeeds, including after reopening an uncertain first upload. A sealed
writer cannot acknowledge an upload through an existing-file fast path.

The API and Worker each hold an OS-backed exclusive writer lock for their data
role before startup recovery or mutation. The lock file contains no conversations.
Process termination releases ownership; PID reuse or an old heartbeat never
authorizes takeover. Ownership does not prove that detached native processes
from the previous Worker have stopped.

Settings, profiles and per-user suggestion preferences used during message admission
use the same flushed replacement primitive, so their unsynced writes cannot leave
a partial configuration file that blocks later messages.

Source commits settle before derived observers run, and the writer never waits for them. Each
observer handles one chat at a time; changes that arrive while it runs coalesce into its next pass.
The conversation-history projection waits half a second before a pass. A deletion runs its
observers immediately and its caller waits for them, so erased content leaves the projection before
the deletion returns. Shutdown waits for all pending passes. A history projection failure is
retained as a bounded diagnostic and retried on later reconciliation; it does not convert a
committed message into a rejected save. Reads of the history API still reconcile the current source.

Hot checks are answered from memory: the removal fence keeps each receipt it read until it changes
it, the store remembers verified deletion markers it owns, and parsed transcripts of recently used
chats are cached by their exact physical generation and follow the store's own appends.

## Opening Long Conversations

When a user opens a chat, Harness reads their most recent prompt and the complete transcript
after it, including tool calls, results and replies. The browser keeps the loading indicator
visible until the opening replay is ready, then shows the transcript already positioned at
the end. Earlier turns are available on upward scroll or through **Load older messages**.
After each page, the browser checks the restored reading position. While the reader stays
near the top, it loads the next page even when the previous page added only metadata.
A failed request pauses paging until the reader retries with **Load older messages**.
In child chats an assignment can start the turn. Chats with no prompt or assignment use
the recent event window.

The opening stream also supplies attachment metadata, outstanding decisions and applicable
context that precede the prompt. After the saved events it sends the full text of every
draft that is still streaming, starting at offset 0. The drafts
are captured in the same turn that attaches the live listener, so later fragments continue exactly
after them. The browser joins fragments by offset, ignores a part it already shows and replaces a
draft when the finalized record with the same target arrives. The client joins older pages by
their durable sequence and keeps the reading position during a prepend. Returning to a
recently viewed chat resumes from an applied cursor retained in memory for the same owner.
The server authorizes each stream and page, and current session status is delivered separately
from the replay cursor.

The browser folds settings notifications from initial replay into a current refresh. In-flight
settings and health responses are scoped to the selected conversation and discarded when a
newer request supersedes them.

## Per-Conversation Projection

Harness derives the shared history view from the session journal. In
`conversation-history-v2/history.sqlite` each projected entry and each change
has its own row. Appending a message writes its projection, a change for
consumers and the affected conversation and stream metadata in one transaction.
Earlier messages and retained change records can stay on disk as written.
Consumers can resume from the change high-water mark after a restart. A source
notification checks the affected conversation. For chats without attachments, a
matching transcript generation and the same projection inputs also let Harness
skip rereading the transcript. A changed transcript passes through the chat
projector so that a later event can correct an earlier message.

Share grants and their replay receipts commit with the ACL revision. Receipts
retain global `(principal, user, requestId)` identity across conversations.
Opening an existing v2 store imports its checksummed manifest and available
partitions once. The conversion retains revisions, change sequences, receipts,
cursor keys and evidence for unavailable conversations. A durable marker ties
the store to its database across restarts. After the conversion commits, Harness
removes the old manifest and obsolete partition files. Recovery of a damaged
legacy partition requires its original content hash and authority metadata.

The older `conversation-history` directory predates v2 and is outside this
migration. Its continuations require a rescan. An export grant whose checkpoint
exceeds the v2 store must be revoked, purged and replaced with a new
owner-approved grant. A rescan alone cannot reset Core's retained checkpoint.

## Corruption And Restart

Journal reads validate sequence identity and distinguish absent data from corrupt
or inaccessible evidence. A complete last event without a newline remains valid.
A proven incomplete terminal append is preserved as recovery evidence before
repair; another append cannot concatenate with it. A provider record lost with such a tail is read
again from the provider, because the chat resumes after its newest complete record. Interior damage
or conflicting sequences require recovery instead of silently dropping messages. The next event
uses reconciled durable high water even if the record checkpoint lagged behind
the journal when the process stopped. Only one exactly identified pending context
event may explain a checkpoint one sequence ahead of the journal; an outbox does
not excuse missing earlier input.

The single writer keeps one payload-free summary per retained conversation with
validated journal high water, byte count, prompt time and physical generation.
Owner-specific lists skip unrelated journals before projecting runtime state.
The owner index skips a checkpoint only when its physical generation still
matches a different owner's record. Every returned record is decoded afresh.
Deletion and inventory scans evict removed sessions. Clean append/checkpoint pairs
reuse it after a generation check; confirmed appends advance it only after the
flush and expected file identity/size checks. A changed or missing file, torn
tail, corruption, uncertain write or deletion invalidates the proof. Actual
history reads still parse and validate the complete retained transcript.

A removal accepted while a record read is in flight hides the transcript from that read; the read
reports the conversation as absent instead of sealing it as damaged.

The session list excludes pending handoffs and checks for accepted removals again after
all provider reads finish. On a cold read, an outstanding admission can have a newer
provider execution record than the conversation checkpoint. Reading that record leaves
the checkpoint and journal unchanged. Both list and individual reads look up recovery
details by conversation ID. The recovery overview still lists all reported issues.

Chats in the previous SQLite-backed consumer format (version 2) are not opened or imported.
They are listed with a `session_format_unsupported` storage notice and receive no provider history.
Delete erases their local data only; their provider keeps any native context it still retains.

Source deletion first commits an identity-only tombstone outside the removed
conversation directory. A stale restored directory or delayed callback cannot
recreate that retired identity. Unreadable deletion evidence requires recovery
instead of being interpreted as either a confirmed deletion or a new conversation.

An unavailable record is not deletion. Inventory and projection reconciliation
retain its authority and do not create false tombstones or remove shares. A
damaged conversation projection is omitted from common enumeration with explicit partial
coverage; authorized direct access reports recovery required. Corrupt global
authority blocks common sharing/export, while private source sessions remain
independent. Missing current authority never silently selects an older ACL,
receipt or idle state.

One bad Worker record retains its original run identity and blocks resubmission
of that identity. Startup continues for healthy runs and independent recovery
stages. An uncertain Worker publication cannot later report successful admission
without reopening and reconciliation. Neither recovery path repeats accepted
work automatically. Existing explicit native-exit confirmation remains necessary
for interrupted execution.

A provider-output write failure quarantines its live Worker run before asynchronous
cleanup. Late events, prediction deadlines and usage sampling do not retry the
sealed run or shut down healthy runs. Failed receipt finalization is contained;
confirmed native exit releases only volatile capacity/connection ownership, while
an unconfirmed stop retains both and its journal remains fenced. Native
configuration changes are refused during quarantine. An explicit Stop still
reaches the retained native handle through a storage-fenced preliminary receipt
read, and returns the original storage error without inventing durable exit proof.

The assistant shows bounded storage diagnostics to current administrators. A
valid owned session with a storage/admission fence retains its visible draft and
attachments while Send and mutation controls are blocked. Source-only admission
recovery uses the same explicit operator confirmation and stable recovery UUID
as interrupted-execution recovery; it preserves the transcript and original
message receipt. A retained native handle blocks attestation until supported Stop
confirms exit; Stop remains available for a failed admission. Live status changes
and a settled admission review refresh the authoritative session snapshot, so a
temporary admission fence does not permanently block a tab's preserved draft.
If source storage cannot record cancellation, Stop still attempts to stop the
retained native handle. Confirmed process exit clears only volatile execution;
the durable admission, run and source leases remain fenced for reconciliation.
The request reports the storage error instead of claiming a saved cancellation.
An unconfirmed Stop retains its handle and is not automatically retried.

Corrupt or expired paging snapshots invalidate their own continuation rather than
unrelated queries. Cursor keys are created exclusively from flushed bytes. Deleted
payloads are removed from active projections and snapshots. Rejected or uncertain
writes retain bounded recovery evidence.

## History Write Measurements On 2026-12-10

On macOS with Node 24, both versions opened copies of the same store with 256
messages and 21,500 change-feed records. The test appended one 20-byte message at
a time through the session store and ran its projection observer. The figures
are medians over seven appends after four warm-ups. Disk bytes come from the
process I/O counters. Elapsed time excludes the observer scheduling delay and
the one-time migration.

| Per message | v2 manifest and partitions | SQLite projection |
| --- | ---: | ---: |
| Projected history, disk bytes written | 8,626,176 | 143,360 |
| Source journal and projected history, disk bytes written | 8,630,272 | 159,744 |
| Source append and projection, elapsed | 101 ms | 14 ms |

Reopening each store returned all 267 message bodies and the eleven new changes
after the pre-existing export cursor.

## Delivery Measurements On 2026-12-07

Measured in a Linux Node 24 container whose temporary data directory was a Windows NTFS bind
mount through Docker Desktop, the storage used by the production Harness container on that host.
The scenario used the public provider fixture with live installation history: a chat with 150
earlier records, 200 streamed message fragments shown to an open subscriber, then 300 provider
records (100 messages with two fragments each) produced while Harness was stopped and caught up
after restart.

| Scenario | 0.114.1 | 0.115.0 |
| --- | --- | --- |
| 200 fragments visible to an open chat | 54.8 s (4 per second) | 0.08 s (about 2,600 per second) |
| Catch-up of 100 messages after restart | 158.7 s (0.6 per second) | 2.3 s (about 44 per second) |

Both versions ran one after the other with no other load on the disk. In 0.115.0 the remaining
catch-up time is mostly the synced append of each finalized message and other small file reads on
the bind mount.

## Verification On 2026-11-12

Verified in a registered local Core workspace on macOS ARM64 with Node 24.18.0,
.NET 10.0.402 and Docker 29.9.3:

- `npm run harness:lint` passes backend/web TypeScript and ESLint.
- `npm run harness:test` covers the complete backend and web suites. Four child-process
  crash probes stop after preparation, input commit, native-effect simulation and
  accepted-receipt commit; reopening never duplicates the synthetic effect.
- `npm run harness:build-web` and
  `npm run build:local --workspace @haas/hosty-harness` pass production web and
  API/Worker bundle preparation.
- `npm run test:integration -- worker` passes container lifecycle, identity and
  native-contract fixtures without provider credentials or model inference.
- `HOSTY_HISTORY_DURABILITY=1 HOSTY_SUGGESTIONS_BROWSER=1 npm run test:integration -- harness-local`
  passes normal child Core password login and launch-code identity, compiled
  assets, accepted paused input/attachment and UUID replay after real API/Worker
  restart, isolated corrupt session/run records and the controlled Chrome UI
  scenarios. Cold start is 56.911 s, warm restart 2.060 s and missing-output
  recovery 32.501 s. Parent Finish confirms resource removal.
- Version consistency, documentation links/index and whitespace checks pass.

Standalone storage checks on Windows with Node 24.19.0 pass 11 scenarios plus a
measured cold sharing-lock probe: real file sync/replacement, exclusive creation,
append, terminal JSON/UTF-8 repair, checkpoint fencing, corruption isolation,
deletion tombstones and writer-lock release after killing only the owned fixture.
A real `EPERM` sharing violation succeeds after the temporary handle closes.
The fixture processes exit and its private Windows temporary directory is removed.

These are synthetic storage faults, process termination and isolated runtime
restarts, not physical power-loss tests. Windows full-app/Core/browser deployment
and live provider inference are not exercised. Node's unsupported Windows
parent-directory sync is explicitly omitted. The optional heavyweight `tasks`
integration suite is not selected. Core/CLI fixture builds retain the existing
ILCompiler advisory/analyzer warnings and complete without errors.

## Testing Expectations

- Delay one provider read and remove another conversation during the wait. Check that
  the owner sees neither the removed chat nor another owner's chat or a pending handoff.
  Verify that a newer provider record appears on a cold read and that a damaged record
  affects only its conversation. Listing must not enumerate the recovery overview.
- Run `HOSTY_LIVE_HISTORY_ACCEPTANCE=1 npm run test:integration -- agent-providers` with Chrome
  and Playwright. Use two signed-in owners and three chats. Interrupt delivery twice, including a
  Harness restart, and hold the first chat's ranges. The other chats show a new live message at once;
  the first chat shows it only after its held range, in order. Check order, unique fact identities,
  that no fragment is written and ownership isolation.
- Deliver a live record past the next expected position: the chat reads the missing interval first
  and writes it in order, while another chat keeps delivering. Record an unavailable range once.
- Stream fragments to an open and a late subscriber: offsets join exactly, a reconnect restates the
  draft and the finalized record replaces it. A text-less completion receives the assembled draft.
  The acknowledged position never passes the first record of a message that is still streaming.
- Restart while a message streams and another agent's record is already written: resume from the
  saved position, rebuild the draft and write the message once. Restart after an interrupted
  transcript tail without duplicates. Replace an archive during a range read with another range
  and a live record queued. The new archive supplies the catch-up boundary and subsequent live
  records arrive in order, even when the new archive reuses a session, epoch and message ID.
- Fill the instance backlog with a failing chat and stop a feed and Harness without hanging.
- Hold a range with usage and transcript events while a newer context event arrives live. The newer
  context waits, then both apply in order and no new run starts.
- List a chat in the previous storage format as unsupported, deliver no history to it and erase it.

- Damage the execution metadata or root record of one conversation and deliver a later result to
  a different owner. The healthy chat receives its final answer immediately. Repair the damaged
  record and restart Harness. Its owner receives the original final answer exactly once with no
  new model invocation or user token.

- Inject failed/delayed writes, sync, replacement and publication; check the
  acknowledgement/dispatch boundary and the affected mutation fence.
- Repeat inventory walks at 256, 257 and 1,000 sessions. A warm walk reads no
  unchanged journals in full. An external append revalidates just one journal.
  Verify deletion, damage, owner filtering and checkpoint replacement.
- Count full journal reads across repeated append/checkpoint pairs. Keep validated
  high-water reuse payload-free and revalidate replaced, missing or
  modified files, and keep torn tails uncached until their evidence is repaired.
  Reject multi-event checkpoint gaps even when an outbox is present, while allowing
  the exact one-ahead outbox to reopen and complete.
- Kill an isolated writer and reopen its store. Preserve exact request identity,
  committed journal high water, queue pause, attachment bytes and unknown effects.
- Cover incomplete/NUL terminal appends, missing newline, interior corruption,
  duplicate sequences, missing records and per-session/run failure isolation.
- Verify interrupted migration, revoked shares, global receipt UUID conflicts,
  monotonic deletion of a damaged projection and bounded partial coverage.
- Verify accepted attachment identity after cache loss or same-name replacement,
  and repeated direct references without exhausting pending-upload capacity.
  Cover A-to-B-to-A admissions and duplicate names, comparing actual native input,
  transcript digests and retained bytes after reopening.
- Count payload reads across repeated history metadata/streaming updates. Verify
  actual content reads still hash bytes and physical-generation changes, exact
  restored-mtime corruption and missing cached files require recovery. Bound
  transcript reads independently of historical attachment-reference count.
- Inject first-upload directory flush and post-publication blob/receipt flush
  failures. Refuse same-process replay through a sealed writer, then settle the
  original UUID after reopen without skipping leaf or session directory flushes.
- Seal source storage during execution and verify Stop reaches the real native
  child or Worker while retaining durable recovery evidence and source leases.
- Attach during normal admission, settle it through authoritative refresh, and
  preserve the draft and newer live status without automatic send or recovery.
- Run real Worker subprocesses under strict unhandled-rejection handling with a
  one-shot journal rename failure. Keep healthy runs alive, coalesce cleanup and
  preserve occupancy for rejected, pending or unsupported exit confirmation.
- Exercise the normal Worker client Stop path through real storage-fenced HTTP
  reads; retain run/control identity, reject unrelated errors and never resend input.
- Exercise real Windows sharing/replace behavior and writer death in a private
  temporary fixture; separate this from physical power-loss evidence.
- Run affected unit/HTTP/component suites, Harness lint and production builds,
  `HOSTY_HISTORY_DURABILITY=1 npm run test:integration -- harness-local` with normal
  child Core login and real API/Worker restart, and the Worker integration suite.
  Finish the owned child and verify resource removal. No live provider credential
  or production fault injection is required.
