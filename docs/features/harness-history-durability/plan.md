---
status: In Progress
created: 2026-12-07
updated: 2026-12-29
summary: Store only finalized provider records in an append-only per-chat NDJSON transcript, keep streaming fragments in memory and process chats in parallel.
---

# Fast provider transcript delivery

> This document covers the [retired implementation](../../root.md#harness-and-provider-history).

This plan is stage A of a two-stage simplification. It changes only Harness and keeps the
current provider protocol. Stage B (fragments without durable positions, no provider
acknowledgements, provider reads from native agent history) is a separate future plan.

## Observed problem

On the production Windows host (Harness 0.114.1 in Docker Desktop, data on a Windows bind
mount, Claude Code Provider 0.8.0) streamed answers appear a few words per second and then jump
to the complete message. Catching up a chat that was not open for a while delivers only a few
records per second.

Measurements taken inside the running Harness container on 2026-12-07:

| Operation on `/app/data` (bind mount) | Cost |
| --- | --- |
| `durableWriteFile` | 10.5 ms |
| Open SQLite + one `synchronous=FULL` insert + close | 26 ms |
| Open SQLite + read + close | 9 ms |
| History projection `storage.read()` (manifest and all partitions) | 57 ms |
| `readEvents` of a 1.8k-row / 4.3k-row chat | 146 ms / 628 ms |

About 90% of retained transcript rows are `provider_fragment` records averaging 3.8 characters.
Every fragment passes through the full durable path one at a time for the whole provider
installation:

- the `.live` ancestry cursor is rewritten;
- the chat inbox receives, projects and marks it in three separate SQLite transactions, each
  opening the database again in rollback-journal mode;
- the transcript append reads `record.json`, reopens SQLite for the high water and inserts;
- `record.json` (about 100 KB, mostly a copy of execution state) and the run snapshot
  (36–149 KB) are rewritten;
- `appendEvent` awaits all change observers; the conversation-history observer rereads the
  manifest, all partitions and the complete chat transcript and may republish them.

The estimated cost is 300–900 ms per fragment and grows with the chat length. One slow chat also
delays every other chat of the same provider installation, because the single live stream awaits
each delivery before reading the next one.

## Target behavior

Diff against [feature.md](feature.md):

### Storage

- A provider-backed chat stores its canonical transcript in one append-only file,
  `sessions/<id>/transcript.ndjson`, with one complete JSON record per line. `chat.sqlite`, its
  inbox, stream and coverage tables are removed.
- Each chat has exactly one writer: a per-chat queue owns all transcript appends. A line is
  written with one append followed by file sync.
- Opening a transcript truncates an incomplete last line after preserving it as recovery evidence.
  The record it held is fetched again from the provider by position. Interior damage still
  requires explicit recovery, as today.
- Exactly-once command receipts (authorizations, admissions, delivery origins) move to a small
  per-chat `receipts.json` that is rewritten only when a command is authorized or admitted.
- `record.json` is rewritten only when chat metadata changes. The transcript high water and last
  prompt time are derived from the transcript tail and cached in memory.

### Streaming fragments

- `message.delta` and `tool.output` observations are never written. Harness keeps one in-memory
  draft per open message or tool output, keyed by its target identity.
- Every fragment is forwarded immediately to open browser streams as a transient event carrying
  the target identity and its character offset in the draft.
- A finalized record is written once: `message.completed`, `tool.completed`, a decision, a status
  or another non-fragment fact. When a completion carries no text (a message larger than one
  public event), the record is assembled from the draft. When a run ends with open drafts, each is
  written once as an interrupted message or output.

### Ordered delivery from the provider

- Records of one provider session and epoch are written strictly in position order. Each line
  stores its provider position and the durable `through` position: the highest position whose
  effect is complete in the file, which never passes the first fragment of a still-open draft.
- A position above `through + 1` that is not yet expected starts a `range` read for the missing
  interval. Later records of that chat wait in memory until the gap is written; other chats
  continue. A range the provider reports as unavailable is written once as a notice and skipped.
- After a restart or reconnect, each bound chat requests the range after its stored `through`.
  Duplicates are recognized by position and identity and skipped.
- The provider acknowledgement for a chat is its durable `through`. Acknowledgements are kept
  in memory and repeated after restart; a repeated acknowledgement is harmless.
- Stored interval coverage, gap markers in the transcript and `provider_history_order`
  reordering are removed: the file order is the display order.

### Parallel chats

- The single installation live stream is demultiplexed into per-chat queues. A slow or blocked
  chat delays only itself. Total queued memory is bounded; when the bound is reached the stream
  pauses reading instead of dropping observations.

### Derived data

- The `.live` ancestry cursor and the run snapshot are saved with written records, not with
  fragments.
- The conversation-history projection is updated after a per-chat debounce, only for written
  records, and reads and republishes only the changed partition. It never runs on the delivery
  path.

### Browser stream

- When a browser opens a chat stream, its first frame is a snapshot taken in the chat's queue:
  the latest window of records plus every open draft with its current text and length. All later
  events come through the same queue, so the snapshot and the live events neither overlap nor
  leave a hole.
- The client ignores the already-known prefix of a fragment by offset and replaces a draft when
  the record with the same target identity arrives. Reconnecting receives a fresh snapshot.
  Older pages still load on scroll.

### Compatibility

- There is no migration. Chats stored as `chat.sqlite` (consumer version 2) or as the earlier
  `events.ndjson` format are not opened. They are listed as unsupported with Delete as the only
  action. The code paths for both previous formats are removed.

## Deliverables

- [x] D1. Per-chat append-only `transcript.ndjson` with a single writer, synced whole-line appends, torn-tail truncation with provider refetch, `receipts.json` for command receipts, and removal of `chat.sqlite`.
- [x] D2. In-memory drafts for `message.delta` and `tool.output`: immediate forwarding with target identity and offset, one written record on completion, assembly of text-less completions; drafts of a finished run are dropped and its summary supplies interrupted text.
- [x] D3. Strictly ordered per-session delivery with a saved handled position, gap reads that hold later records of the same chat, unavailable-range notice, restart resume and acknowledgement of the saved position; removal of interval coverage and gap markers.
- [x] D4. Per-chat queues for the installation live stream with bounded memory and stream backpressure.
- [x] D5. `record.json`, run snapshot and `.live` cursor written only with metadata changes or written records.
- [x] D6. Debounced, incremental conversation-history projection outside the delivery path.
- [x] D7. Snapshot-first browser stream with drafts and offset-based fragment joining in the web client.
- [x] D8. Unsupported listing with local Delete for chats in the previous SQLite format and removal of the SQLite transcript code.
- [ ] D9. Before/after measurements in a managed sandbox, updated `feature.md` and related feature documents, Harness version 0.114.1 → 0.115.0.
  - Done: measurements on the production storage type (Linux container, Windows bind mount), documents, version, adapted browser acceptance scenario.
  - Remaining: run the managed sandbox and the `agent-providers` live-history browser acceptance.
- [x] D10. Answer the removal fence and deletion-marker checks from memory owned by the single writer.

## Implementation notes

- The handled position is saved per chat and archive generation in `delivery.json` (about every
  ten seconds and at shutdown) instead of on every transcript line. A restart resumes only after that
  position, which never passes an open draft; records written since the last save are read again and
  deduplicated by identity.
- Position ordering in the browser stays: a state summary at the ready boundary can write a run's
  final text before the catch-up writes its earlier records, and the provider position restores
  their order. Content recovery records stay for clipped summaries.
- Local, non-provider chats keep `events.ndjson`; only the SQLite transcript format is retired.
- The history projection reuses its last state while the manifest and partitions are unchanged,
  instead of reading only the changed partition. A deletion runs it immediately.
- Profiling on the bind mount showed the removal fence (a SQLite read) and the deletion-marker
  check (a failed file open) on nearly every store operation; D10 answers both from memory.

## Decisions

Approved by the owner on 2026-12-07:

1. A chat that is catching up a gap holds its newer records in memory until the gap is written.
   Other chats are not delayed.
2. Chats stored in a previous format are listed as unsupported with Delete as the only action.
   Harness starts normally.

## Verification

- Unit tests: torn tail and restart, duplicate and out-of-order positions, gap with held records,
  unavailable range, acknowledgement never passing an open draft with interleaved subagent and
  tool records, text-less completion, interrupted drafts, snapshot/offset joining in the client.
- Affected Harness unit, component and web suites, lint and production builds.
- `HOSTY_LIVE_HISTORY_ACCEPTANCE=1 npm run test:integration -- agent-providers` adapted to the
  ordered delivery model, and `npm run test:integration -- harness-local`.
- A managed child Core sandbox on the Windows Docker Desktop host with a scripted provider peer:
  characters per second visible in an open chat during a long answer, time to catch up several
  hundred records after Harness restart, and ten chats streaming at once. Compare with 0.114.1.
