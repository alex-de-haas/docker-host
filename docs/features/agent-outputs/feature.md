---
created: 2026-12-15
updated: 2026-12-15
summary: Agent v2 delivers typed file results from a run to its owning application.
components: [apps/core, apps/codex-provider, packages/agent-provider-runtime, packages/app-sdk, packages/app-sdk-rust]
---

# Agent output files

An application that consumes Agent v2 can keep a permanent copy of a run's files.
The optional `outputs` list in the snapshot describes files, images, audio and video.
Each item has an opaque UUID, a kind and a state. A consumer can replace a generating
placeholder in place by matching the run and output IDs. Providers can also report
the finished file directly. Terminal runs close unfinished placeholders. Text-only
snapshots remain valid.

## Delivery

1. Observe the snapshot or its `run.updated` event. A ready output includes a file
   name, MIME type, size and SHA-256 digest. The public journal contains metadata only.
2. The owning consumer obtains a Core authorization for `runs.outputs.read` and
   fetches `GET /runs/{runId}/outputs/{outputId}`. Core binds the operation to the
   method and path. The provider checks the run owner and rejects cleanup grants.
   The TypeScript and Rust SDKs check length and digest. The limits are 16 outputs
   per run and 32 MiB per file. Treat names and content types as untrusted display metadata.
3. Persist verified bytes in consumer storage and commit their local reference.
   Only then authorize `runs.outputs.ack` and send `PUT /runs/{runId}/outputs/{outputId}/ack`
   with the SHA-256 digest. A lost receipt can be repeated while run metadata exists.
   A retry never needs to start a new generation.

The provider runtime stores the payload separately from event data in the same SQLite
transaction. The delivery buffer is bounded to 512 MiB per store. The window closes
on acknowledgement, expiry after 24 hours or earlier disposal of the source run.
GET returns HTTP 410 for a released or expired payload while the ready metadata remains.
Replay metadata is a record of what was produced. It does not extend the delivery window.

The current task executor retains delivery authority after completion or cancellation.
Core rechecks the owner, executor installation, attempt, root generation and original
grant for each operation. A replacement attempt invalidates the previous executor's access.

## Codex

The `output.images` capability describes the adapter. Actual generation depends on
the connection, model and native tool availability. The adapter handles native
`imageGeneration` items from the current thread and turn. It accepts inline data or
a verified generated image in the managed thread directory. An opaque file ID on its
own cannot deliver bytes. Text, Markdown links and arbitrary paths cannot trigger file
reads. The adapter never invokes an independent image API. No new MCP tool is exposed.

Acknowledgement releases the delivery buffer. Files belonging to the provider's
native history follow the native context deletion policy. A legacy consumer ignores
the new metadata and its unclaimed payloads expire automatically.

## Testing Expectations

Exercise image-only and text runs, wrong-thread events, unsafe paths, replay and
restart, cancellation, owner isolation, rejected cleanup grants and mismatched
digests. Verify both SDKs reject corrupt or oversized bodies. Check receipt replay,
expiry and native deletion. Run the managed `agent-providers` suite for compatibility.
