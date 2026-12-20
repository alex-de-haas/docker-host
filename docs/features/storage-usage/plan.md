---
status: In Progress
created: 2026-11-26
updated: 2026-12-20
summary: Show hourly storage measurements and offer host-wide or per-app cleanup, a separate app reset and declarative migration of existing storage groups.
components: [apps/core, apps/cli, apps/shell, apps/codex-provider, apps/harness, packages/agent-provider-runtime]
---

# Managed storage cleanup

## Goal

Reduce disk use and pre-update downtime while preserving cold restore, active work and intentional offline capability. Extend the [existing Storage page](feature.md) with operations that an owner can justify and repeat safely. The [writer inventory and production measurements](../../reviews/2026-11-26-managed-storage.md) cover Core, the distributed apps and additional installed apps.

## Target behavior

### Named app storage groups

Distinguish essential files, disposable caches, recoverable assets and optional data whose removal permanently loses context. The unit of presentation, backup selection and cleanup is a stable named group such as **Playback indexes** or **Speech models**. The app can choose its directory names and declare one or more disjoint managed directories for a group. `data/` remains the default primary location. New apps can use distinct Core-provisioned directories for each group, including additional primary groups. A fixed third directory name is unnecessary.

| Group class | Typical contents | Routine backup | Clear cache | Clear nonessential data |
| --- | --- | --- | --- | --- |
| Essential | Settings, keys, installation intent, library metadata, saves and unique content of any size | Included according to the reviewed backup policy | Protected | Protected |
| Disposable cache | Downloaded artwork, discovery responses, temporary pages | Excluded by default | Eligible when the writer can tolerate absence and coordinate removal | Eligible when the declaration allows it |
| Recoverable assets | Referenced media remux indexes, requested downloadable models and verified packages | Excluded by default. Allow optional inclusion when the owner supports a portable restore, for example for offline use. | Keep assets the app wants ready. Offer orphan or superseded-version cleanup separately. | Eligible by explicit selection when the owner can coordinate removal and reconstruct the group. Preserve desired state in an essential group. |
| Optional, irreversible | Provider-owned native context for a retained Harness chat | Excluded for providers | Protected | Requires explicit selection and owner verification. |

Declare backup policy, online eviction and explicit removal of recoverable files separately. Exclusion from backup never grants deletion rights. A slow rebuild, a network download and irrecoverable data loss have different consequences. Locally supplied unique models or artwork with no trusted replacement belong in an essential group or separately backed-up primary storage. Apply established domain retention to history, audit, backups and recovery points. Keep accepted uploads and unacknowledged work recoverable. Manage sources, workspaces, external mounts and unknown files through their existing owners.

**Media Server.** The 0.97.0 remux index records sample offsets, lengths and timing in the original Matroska media or eligible sidecar. The server uses it to construct the MP4 header and serve requested byte ranges from the originals. Direct play has its own path. The worker already builds missing or outdated eligible indexes sequentially in the background. Ordinary cleanup should remove proven orphans once their catalog owner and readers are gone. A temporarily unavailable mount or an unwatched film still has an owner. The broader cleanup can include current, referenced library indexes only when the owner can fence all readers and builders, and its preview explains the rebuild and temporary loss of remux readiness. Currently busy candidates are skipped. If the active worker would immediately rebuild an eligible index, show its recovery trigger and expected transient savings. Reuse valid indexes and rebuild missing ones on the next start. Downloadable posters belong to disposable cache. [Remux layout and recovery](https://github.com/alex-de-haas/media-server/blob/a8b0e3008049de919b4c4eb5857409317ee46195/docs/features/remux-streaming/feature.md) · [Index ownership](https://github.com/alex-de-haas/media-server/blob/a8b0e3008049de919b4c4eb5857409317ee46195/src/api/MediaServer.Api/Remux/RemuxIndexService.cs#L157-L263)

**Speech.** Version 0.1.2 records the selected model in `data/settings.json`. Startup verifies existing weights and loads the saved choice when available. If the file is absent, recognition stays unavailable until the model is downloaded and loaded. Explicit removal can leave the same saved model ID. In the proposed design, persist wanted installations and the active choice. After accidental loss or an explicit cleanup of recoverable files, reconcile them at startup, fetch missing wanted weights from the pinned source, check size and SHA-256, publish atomically, and activate the requested model. Reuse verified local weights offline. Expose progress, unavailable-source status and bounded retry after network failure. Explicit model uninstall updates installation intent. At upgrade a missing file with an ambiguous legacy selection needs a recovery choice, and a fresh-install default ID alone does not request a download. [Speech initialization and selection](https://github.com/alex-de-haas/hosty-speech/blob/f9abc8293a0f99540bf7e44547bd92bd5f051390/src/service.ts#L26-L66) · [Removal](https://github.com/alex-de-haas/hosty-speech/blob/f9abc8293a0f99540bf7e44547bd92bd5f051390/src/service.ts#L127-L151)

### Hourly footprint available on entry

The hourly measurement now ships in this worktree. Its API and cache lifecycle are documented in [Managed storage usage](feature.md).

Core should load its most recent measurement from a bounded, private, atomically replaced cache tied to the instance and data root. When no usable measurement exists or the last one is at least an hour old, queue a scan after startup without delaying readiness. While Core is running, schedule a full measurement about once per hour independently of any open browser. Resume after sleep or downtime with one due scan. Use the existing scan budget and global single-flight gate for periodic, manual and post-cleanup recounts. Coalesce triggers, including a burst of cleanup results, and back off after failures. Store aggregate/resource/group sizes, timestamps and partial-coverage metadata. Bound both the serialized file and staging space. No time-series history is required.

Both Storage views read the same snapshot immediately on entry, show **Measured at**, partial/stale coverage and refresh-in-progress, and retain **Recount now**. On first use show that measurement is queued or in progress. On refresh failure keep the last usable figures and show the error. Validate a persisted snapshot on load, discard incompatible/corrupt cache and rebuild. Scope app attribution to the measured installation so a reinstall cannot inherit an old installation's figures. Live eligibility is recomputed by the owner at cleanup review. After an operation show its immediate outcome, mark affected figures stale and queue a shared recount. Preserve administrator access checks and resource deduplication across the host.

### Cleanup in two scopes

Settings → Host → Storage offers cleanup across installed apps **and Core**. Application details → Storage offers the same controls limited to the selected installation. Show named groups first, for example **Library and viewing history**, **Playback indexes**, **Downloaded artwork** and **Diagnostics**. Each row shows measured footprint, backup status, eligibility or protection reason, and the recovery cost. Keep filesystem details and unattributed bytes available for diagnosis.

Use one **Clean up** dialog in each view. Open with eligible cache groups selected. Two
independent, initially unchecked options include nonessential data and delete application
backups within the current scope. Checking either option refreshes the review. Show backup
counts, archive sizes, affected owners and the loss of restore points before confirmation.
Cancel dismisses the review. An archive created after review survives the confirmed request.
Keep per-archive deletion and retention pruning in the application's Backups tab. App reset
retains its own single-installation operation.

Neither cleanup mode deletes essential state. Both operate in the current lifecycle state. Keep Stop in the existing app lifecycle UI. For a running app, use live owner-coordinated cleanup wherever possible. If a group needs shutdown or has an active reader, identify it as blocked, process the independent eligible groups, and allow retry from the same Storage view after the operator resolves the dependency. An already stopped app uses its verified offline contract. Cleanup does not start a stopped app or stop a running one. Preserve desired installations and configuration for subsequent recovery. Distinguish immediate disk savings from assets likely to be regenerated on next access or next start.

Global review lists affected owners/groups, protected bytes and restoration effects. Apply a stable batch ID with independent idempotent per-owner outcomes. Revalidate each installation, group and authority immediately before execution. A blocked or failed owner does not roll back unrelated successful owners. A retry resumes only pending work. The host scope includes only Core groups whose owning service proves eligibility. The backup service owns the explicit archive-deletion option, including retained archives after uninstall. Active runtime dependencies, rollback points, audit, workspaces, external mounts and unclassified content keep their own lifecycle controls.

### Reset one app

Expose **Reset app** separately in the app's destructive actions. Define its effect as returning this installation's private application state to first-run defaults. A distinct administrative preview identifies the exact app, essential data including histories and settings, app-owned credentials, derived groups, irrecoverable contents and affected users. Provide an explicit destructive confirmation and offer a pre-reset checkpoint with its actual coverage. Preserve installation identity, installed package, external/mounted content, unrelated apps, Core accounts/grants and existing backup archives. App-owned secret entries or Core-managed app settings require their owning services and appropriate authority. Indicate the scope of credentials and configuration in review.

Coordinate reset with the app lifecycle, quiesce writers and require an owner-supported first-run initialization or validated offline reset contract. Use an installation-bound, durable operation that can finish or recover after interruption. Preview and preserve the prior running/stopped state on successful completion. Show partial failure or failed readiness honestly. Where complete ownership or first-run recovery cannot be established, keep reset unavailable with a reason. Reset never participates in host-wide selection, ordinary cleanup, or scheduled maintenance.

### Ownership, backup and compatibility

The reviewed, versioned manifest declares each group's ID, label and purpose, fixed bindings to private app-managed directories, class, allowed backup choices, cleanup modes and recovery prerequisites. Existing mapping mechanisms can expose these directories to local and Docker services. A versioned optional runtime interface adds availability, semantic counts, wanted/pinned/in-use state, recovery status, and owner-executed previews/actions by group ID. Core measures filesystem bytes, enforces installation boundaries and independently checks execution conditions. An offline app still has meaningful labels and defaults. Runtime-only estimates have a timestamp and an unavailable state. A dynamic response cannot expand a reviewed binding or permission. The platform accepts unrelated third-party IDs and operates with an empty registry.

Bind directories relative to an approved private app storage root or a Core-provisioned handle. Reject explicit overlaps/aliases that could double-count or assign conflicting policies, case-folding collisions, links/junction escapes, foreign mounts, source trees, binaries and control directories. Files inside the legacy primary root not claimed by an explicit group inherit its essential backup default. Resources with unknown provenance elsewhere remain inspect-only. Groups within shared SQLite files or other inseparable consistency units use one physical backup policy and owner-level logical cleanup. Register changed exclusions and broadened cleanup permissions through existing update review.

For apps with the new contract, archive the effective included groups under stable group IDs. Pre-update, runtime-switch and workspace-return checkpoints use the installed layout and a consistent snapshot of every required group before mutation. Preserve the app-initiated writer checkpoint contract. Keep secrets held separately by Core in the keychain under their existing recovery rules. Retain a complete checkpoint as one recovery point. A selective export must disclose its coverage and cannot displace a complete or pinned recovery point under retention. Record layout version, group bindings/coverage, sizes and integrity metadata at backup time. Stage and verify the complete restore before switching included roots, using a durable, recoverable transaction across all groups. Keep excluded directories isolated during replacement. Reconcile any retained assets against the restored desired state and content versions. Exercise restore across manifest upgrades, renames, absent directories and interrupted swaps. Interpret older ZIPs as legacy `data/` backups followed by Core's versioned layout adoption for the target runtime and any required owner-specific content reconciliation. Apps without declarations retain existing `data/` backup/restore and `cache/` semantics and an aggregate read-only Storage view. Adding or narrowing backup coverage requires a visible migration path. Archive traversal must not follow data-side junctions into excluded content.

Model cleanup execution on [backup preview and apply](../app-data-backup-retention/feature.md). Use the administrator's current grants, CSRF/delegation checks, separate cleanup authority and any required lifecycle authority. Bind preview, apply and replay to the installation/resource revision, group IDs, selected effects and a stable operation ID. Recheck pins, file identities, containment and consumer state under owner locks at deletion. Recover interrupted operations, audit bounded outcomes, and report unknown eligibility honestly. For offline deletion Core needs an explicitly reviewed whole-group contract or a still-valid fenced candidate set. An opaque path reported by an app, a size scan, or an offline status cannot create authority. Core-owned updates and generations use their own services under `hosty:core`.

### Migrating existing installations

Prefer **adoption in place**. The target manifest can give an existing managed directory a group ID, backup policy, label and cleanup policy while keeping its physical location and service-visible binding. For example, Media Server can declare `cache/remux-index` as recoverable playback indexes and `cache/images` as disposable artwork. Speech can declare `cache/models` as recoverable model files. The new policies apply without moving a byte. Clearing a legacy parent cache must enumerate eligible groups and protect reclassified children. Backups with explicit group coverage must also observe exclusions within a legacy primary root. These changes to coverage or eviction become visible in update review.

When a physical move is necessary, let Core execute a declarative storage-layout transition bundled with the app release. Use a stable migration ID, supported source layout(s), group ID, exact source and destination bindings, target runtime binding and rollback compatibility. For example, moving an older `data/remux-index` installation into the target group is a literal directory move. The declaration contains no shell commands and grants no access outside approved private storage. Prefer mapping a new host location to the existing Docker path or supplying a supported path setting in local runtimes. If a program requires a fixed nested path, classify it in place until the target version offers compatible lookup. Changing where files are counted or backed up alone does not free disk space.

1. Inventory and preview each instance's actual layout before its update. Recognize fresh installs, supported older layouts, partially completed transitions and an already adopted destination. Show logical bytes to move or copy, required temporary space, backup coverage, downtime and conflicts.
2. Prepare the target first, then quiesce all affected writers under Core's existing update lock. Complete the ordinary pre-update checkpoint against the installed layout before moving anything. A cache-only source may be absent from that archive, so keep independently recoverable original bytes or a verified reversible move until target validation. [Update lifecycle](../../../apps/core/src/Haas.Hosty.Core/CoreLifecycleService.cs)
3. Revalidate containment, directory identity, ownership, volume and conflicts at execution. Prefer a same-volume rename. Across volumes stage the copy, preserve access restrictions, verify file inventory and integrity, then publish the target. Reject collisions or divergent copies without merging or overwriting them. Journal transitions durably and reuse the original request on retry. Keep the old layout usable if a copy, restart or validation fails.
4. Start or prepare the new runtime according to its prior state. Verify that it resolves the new binding and can use the preserved asset. Defer cleanup for a stopped app until its required validation has run. Restore or rebind the previous layout if the old version must run again. Reapply compatible adoption when restoring a legacy backup. File relocation belongs to Core. Changes to application data formats, absolute paths embedded in a DB or installation intent require semantic support from the app. For example, the legacy Media Server artwork migration also rewrites stored paths, so adopting the present location avoids bypassing that reconciliation.
5. Roll out the generic engine before manifests that depend on it. Require capability/version negotiation so an older Core cannot start an app against an unintended empty location. Exercise Windows and macOS fixtures, then run the preview and verified rollout on the local installation, followed by a separate production preview and operation. Each host owns its receipt, layout and checks. Do not copy application data between them. No operator or agent has to rearrange directories before installing the update.

### Automatic maintenance

Reuse existing retention schedules and locks. Group owners can propose time-to-live, byte high/low watermarks or a retained generation count, with per-run I/O/time limits. A stale derived object can be removed only when the owner can recreate it and no active reader or writer needs it. Preserve each owner's current defaults on upgrade. New disk-pressure policies start opt-in, apply only to opted-in disposable cache groups, stop at a configured low watermark and record the outcome. Wanted recoverable assets (including live catalog indexes and requested models), rollback points, user history, workspaces, external data and unknown files never enter pressure-driven cleanup. Backup age/override design already belongs to the [backup retention plan](../app-data-backup-retention/plan.md).

## Deliverables

### Prevent repeat growth and reduce backup downtime

- [x] D1. Prevent release-runner copies of updater artifacts. For a published single-file Core, stage its exact executable. Preserve framework-dependent runtime dependencies. Make partial runner preparation recognizable and recoverable. Short-circuit a verified no-op platform update before staging and record enough ownership for terminal sidecar collection under update locks.
- [x] D2. Expose Core-owned cleanup evidence for binaries and generations. Preserve active/previous/prepared execution targets, current recovery pairs, live runner references and in-flight transactions. Recognize eligible legacy artifacts using trusted evidence. Return a protected or unknown reason where proof is missing.
- [x] D3. Move Codex discovery and connector caches out of data for both new and existing native homes. Preserve session isolation, credentials, SQLite state, thread history, native probes and strict resume. For installed bundles, persist the verified identity and keep local-only content durable. Reuse identical immutable package bytes only when installation scope and safe concurrency permit it.

  The provider cleans verified HTTP and native Git marketplace checkouts together with their
  revision markers under exclusive home custody and the native sync lock. Existing installed
  versions stay in their own session and load offline. Codex can replace these directories in
  place, so they remain private to each native home. See [existing installations](feature.md#existing-installations)
  for the supported platforms, evidence required for cleanup and native synchronization.

- [x] D16. Back up only declared provider settings. Protect account settings from both cleanup modes. Expose verified disposable caches to ordinary cleanup and eligible native context to explicitly confirmed nonessential cleanup. Keep the Harness transcript and active work. Protect credentials, installed local-only content and external workspaces.
- [x] D17. Physically remove each owned native context when its Harness chat is deleted, including prior contexts. Persist exact ownership and removal progress, retry an unavailable provider and preserve unrelated chats and files.

### Generic operator controls

- [x] D18. Combine both Storage actions in one review dialog with independent opt-ins for nonessential data and deletion of all reviewed application backups. Support host and app scope, archive counts and sizes, protected settings, exact retry and a separate confirmation from opening or cancelling the review.

- [x] D22. Add an administrator-only Uninstalled apps tab to host cleanup. Review and remove explicitly selected retained app directories with a fresh ownership, runtime and installation check. Keep backups, external paths, normal cleanup and automatic policies separate. Verify mixed selections, changed folders, reinstall, read-only files, replay and confirmation in Core and Shell.

- [x] D4. Publish the optional manifest group bindings and live owner interface, permission model, bounded policy schema and SDK guidance. Implement preview, apply, durable replay, audit and partial failure handling. Demonstrate the contract with an empty registry and an unrelated third-party app ID.
- [x] D5. Make named groups the primary app view. Show Core-measured bytes alongside owner-reported eligibility, backup inclusion, recovery cost, protected/unavailable reasons, progress and recount in both Storage views. Route backups, workspaces and test environments through their owning flows. Keep read-only installations and older Core/app versions usable.
- [x] D6. Implement group policy scheduling with owner locks, pins, bounded work and pressure/age/size settings. Provide previews using the same eligibility rules as manual cleanup. Link existing backup and chat controls and the new Telemetry preview. Preserve each owner's retention semantics.

### Adopt in writers

- [ ] D7. Expose lease-aware pruning of Codex, Claude and Ollama runtime generations. Cover legacy generation formats, locked Windows binaries and owner-verified orphan staging. Move rebuildable Windows helper binaries/index out of app data. Preserve durable attempt ownership, referenced helper generations and recovery state.
- [x] D8. Move Harness pagination snapshots into cache, and coordinate expiry/retirement with provider references and attachments. Prune redundant finalized upload chunks and expire abandoned uploads only after validating their durable content or abandonment. Cover historical installations and inspect legacy worker/login material before exposing any cleanup.
- [ ] D9. Coordinate release of the prepared Media Server and Speech versions after the compatible Core is available. The app changes and Linux/macOS implementation checks are documented below and in D19 and D20. External publication and live installation rollout require an explicit selection.
- [x] D19. Expose eligible Media Server playback indexes to explicit Storage cleanup and catalog-proven orphans to cache cleanup. Fence readers and builders, retain offline catalog entries and media files, and verify remux index recovery and backup exclusion.
- [x] D20. Expose verified Speech weights to explicit Storage cleanup. Preserve settings and installation intent, fence active jobs, release idle weights, and verify backup exclusion, offline reuse, startup recovery, reactivation and explicit uninstall.
- [ ] D10. Verify migration, backup contents, cold restore, active use and size outcomes on the supported runtimes. Record logical input, compressed archive, elapsed backup time, owner-eligible bytes, and observed post-cleanup usage as distinct measurements.

### Backup coverage, cleanup scopes and migration

- [x] D11. Support manifest-defined backup coverage across disjoint private directories, archive layout/version validation, restored-state reconciliation and crash-recoverable multi-group restore. Preserve old archives, existing whole-app checkpoint consumers and pre-migration fallback.
- [x] D12. Implement both cleanup modes in host and app scope, including eligible Core groups in host scope. Preserve running/stopped state, revalidate writer conditions, return per-owner outcomes and resume uncertain batches.
- [x] D13. Schedule a bounded full recount hourly and when due after startup, persist the last usable snapshot per instance, render it immediately in both views and coalesce manual and post-operation refreshes.
- [x] D14. On Linux and macOS implement a separately authorized and confirmed single-app reset to first-run state with explicit scope, checkpoint coverage, recovery and lifecycle/readiness verification.
- [x] D15. Implement versioned manifest adoption and generic path-only migration in Core, with secure runtime bindings, journaling, safe conflict handling and rollback. Verify an old and an already adopted layout on both target platforms and record the local-first rollout procedure.

### Windows after the main release

- [ ] D21. Implement and validate equivalent native reset filesystem guarantees on Windows before advertising installation reset there. Verify stopped and running installations, a locked private file, reparse points, interrupted clearing and first-run readiness on the native filesystem.

## Rollout and verification

For D10 and D15, the synthetic application went through a reviewed update both in a managed
macOS ARM64 child Core and on Linux ARM64. The Windows x64 CI fixture also completed
the cycle on native volumes. A conflicting destination preserved both paths.
A candidate then wrote different bytes to its bound weight, flushed and exited before readiness.
Core restarted the previous version with the original 1 MiB intact and retained the changed
candidate copy separately. The next reviewed update succeeded. Both pre-update archives
contained the complete old layout. The fixture exercised an owner-initiated grouped checkpoint,
busy and idle cleanup, exact request replay, ordinary restore, legacy ZIP adoption and three
consecutive grouped restores with empty private directories on each platform.

| Measurement | macOS ARM64 | Linux ARM64 | Windows x64 |
|---|---:|---:| ---: |
| Logical backup input, legacy → grouped (bytes) | 1,048,673 → 96 | 1,048,673 → 96 | 1,048,673 → 96 |
| Complete ZIP, legacy → grouped (bytes) | 1,049,554 → 1,849 | 1,049,554 → 1,828 | 1,049,554 → 2,505 |
| Manual checkpoint request, legacy → grouped (ms) | 379.5 → 308.6 | 299.3 → 274.8 | 579.2 → 378.0 |
| Owner-eligible bytes | 1,048,576 | 1,048,576 | 1,048,576 |
| Observed group logical bytes before → after cleanup | 1,048,576 → 0 | 1,048,576 → 0 | 1,048,576 → 0 |
| Observed group allocated bytes before → after cleanup | 1,048,576 → 0 | 1,052,672 → 4,096 | 1,048,576 → 0 |

The time is one end-to-end manual request per layout on synthetic data. The native
Windows CI run verified old and adopted layouts, failed-candidate rollback and three
cold restores. D10 retains the native Windows provider update and session restore.
Linux and macOS are the current release targets.
Production rollout requires its own instance selection and review.

For D4–D6 the Core policy owner tests cover an empty registry, an independently named app,
permission withdrawal, stale revisions and recovery of an uncertain scheduled operation.
Documents demonstrated scheduled cleanup and rebuilding from a source in a managed fixture.
Both Shell views distinguish cached disk usage and live eligibility. Workspace links use a
declared management route, and environment links open the dashboard's management section.
D14 ran through the Shell in a managed child Core. The test verified a healthy replacement
process, the chosen checkpoint, preservation of external files and a completed reply after
loss of the first response. Replaying the original request preserved subsequent state.

The D9 Media Server fixture moved both historical logs byte-for-byte and cleared a
13-byte downloadable poster while preserving local artwork, its catalog row and the
mounted originals. A replay preserved a subsequently downloaded copy. The Core ZIP
excluded the migrated logs and artwork. An isolated Collector produced a 7,868,176-byte
size rotation. Host and installation reviews in Telemetry agreed on its exact length.
Cleanup preserved the active stream and a byte-identical rotation with no acknowledgement.
The durable ingested record remained queryable after cleanup and restart. The [storage
groups](feature.md#app-owned-storage) describe the OPUS, Documents and job-owner boundaries.
Core, the dependent apps and both external worktrees still require ordinary release publication.

For D11, native filesystem tests on macOS ARM64 and Linux ARM64 restore both private
tiers, unclassified primary files and nested exclusions. They cover a changed binding,
a reused slot, case aliases, a missing or substituted published directory and both sides of
an interrupted swap. Full primary ZIPs, settings-only ZIPs and grouped ZIPs remain
readable. The D15 cross-volume fixture verifies 8 MiB on two devices and preserves the
source when a 64 MiB copy cannot fit on the 32 MiB destination.

For D19, a managed child Core ran the Media Server API in Linux with a synthetic Matroska
original on a catalog mount. Cache cleanup removed one 250-byte orphan index. Nonessential
cleanup removed the 250-byte referenced index and kept the catalog and media intact. Repeating
each request returned its original outcome. After restart the worker rebuilt the identical index.
Core backups excluded the index, storage cleanup journal and mounted original.

For D20, a managed child Core ran the Speech service with a synthetic native engine and two
small, pinned weight fixtures. A host review and an installation review saw the same two
weights. Active recognition returned a busy group. Default cache cleanup preserved the weights.
Explicit cleanup unloaded the selected model
and reclaimed both weights. The backup ZIP before and after cleanup contained exactly
`settings.json` and `model-installations.json`. Restart restored both requested files and
reactivated the selected model. Replaying the original request preserved the recovered files.

For D18, the managed Chrome fixture counted four archives across three applications and
cancelled the review. It then deleted two reviewed archives from one application, confirmed
a newer archive survived, and finally removed all three remaining archives in one host
operation, including one retained after uninstall. It verified that the installed apps kept
their settings. Core tests exercise interrupted cleanup and changed file identities on
macOS and Linux ARM64.

The first development batch covers updater staging and ownership evidence (D1–D2),
both interactive cleanup scopes (D12) and hourly measurements (D13). On macOS the
managed Shell browser fixture opened both reviews after a normal sign-in. The managed
Documents fixture applied an exact group selection through the host batch, regenerated
the parsed document from its source and replayed the original request without clearing
the regenerated copy. The HTTP fixtures also exercise an unavailable or denying owner
alongside a successful independent owner.

The managed macOS Codex fixture exercises the original pre-update ZIP, deferral with an
older native reader, in-process retry, and a subsequent ZIP containing only connection
settings. After a same-root settings restore with an empty cache, the two surviving native
threads resume. A fresh offline process loads an installed local skill after a reviewed catalog cleanup.
Native sync fetches a new revision and a repeated cleanup request preserves it. A Linux fixture with
separate data and cache filesystems exhausts the cache volume, reopens the intact old
session, then retries an 8 MiB migration after space becomes available. The native
Windows update and restore remain part of D10.
D7 retains the Windows helper relocation and native locked-binary checks. The Linux and
macOS generation checks preserve live builders, two fallbacks and ambiguous legacy files.
Native Windows migration and restore under D10 and D15 follow the main release. The [current storage behavior](feature.md#existing-installations) specifies which
already-written files this batch adopts, moves or retains.

Start with the Core duplication defect and Codex backup layout. Measure both independently. Introduce the Storage actions with one cheap derived cache and one lease-protected generation store before enabling model or historical-data actions. Publish the contract before external adopters. Use a repeatable migration receipt with source/destination verification and bounded batches. Check available staging space, handle cross-volume copy and interruption, establish the new durable layout, then reclaim old owned files. For a first upgrade the existing pre-update backup still runs against the old layout.

- On Windows, seed a staged/retired release and a locked runner, exercise no-op update, failure before replacement, restart after completion and cross-root shared CLI use. Verify the new runner contains only its release dependencies and that a live old runner survives. Run native filesystem/locking checks on macOS and Linux as well.
- In an isolated Core, migrate representative old Codex homes, create a new thread, update, inspect ZIP entries, restore with an empty cache and resume the original thread. Exercise offline/local plugins, connector recovery, simultaneous sessions and accounts, and loss of network during rehydration.
- With a retained Media Server catalog, simulate a temporarily unavailable mount, removal of a catalog owner, an index-format change and loss of only the indexes. Verify direct play, remux readiness, retained indexes and bounded background rebuilding. For Speech cover old missing vs present selections, a fresh install, offline restart with valid weights, failed or interrupted downloads, explicit uninstall and recoverable-file cleanup followed by verified automatic reactivation.
- Exercise grouped checkpoints with custom primary roots, nested declarations under the implicit default, alias rejection, unclassified files, stored credentials outside ordinary app backups and interrupted multi-root restore. Verify restored old settings against newer surviving assets, rollback to the old runtime, and app-initiated backups. Verify that both cleanup modes keep essential data and lifecycle state. Exercise a mixed global batch with busy Core resources, one failed owner and a concurrent app start, then retry. Verify reset affects just the chosen app, requires separate confirmation, preserves external data and existing backups, and reaches first-run state.
- Exercise live media indexing/streaming, model inference/download, active uploads, replay/receipts, telemetry ingestion, active/prepared/rollback generations, dirty worktrees and stale/orphan candidates. Simulate partial cleanup and process termination. Retain outputs and replay the original request.
- Use a controlled clock to cover empty/fresh/stale startup, hourly scheduling while Shell is closed, restart with a cached snapshot, concurrent manual recount, failed and partial scans, clock changes, cache corruption and bounded disk use. Assert that opening either view reads the same timestamp without starting an extra scan.
- Exercise in-place adoption, already moved and conflicting layouts, interrupted same-volume rename and cross-volume copy, locked files, legacy archive restore and rollback with both runtimes. On each instance verify known media indexes remain usable and model weights validate without unnecessary rebuilding or download.
- Verify authorization, account isolation, links/junctions/mount swaps, hard links, partial scans, changed installation revision and older clients. Run the affected Core and provider tests/builds, plus `npm run test:integration -- shell` with the managed browser flow for preview, apply, progress and recount. Heavy task integration follows repository selection rules.

## Approved decisions

Adopt named groups with independent backup and removal policies and keep existing apps compatible. Start with manual cleanup and opt-in automated eviction for disposable groups. Clearing wanted recoverable assets is an explicit broader cleanup choice. Default new periodic measurements to one hour. Keep factory reset specific to one installation. Retain one verified previous Core/CLI pair for operator recovery, subject to data compatibility, alongside files required by in-flight transactions. Keep the existing [platform update recovery boundary](../platform-release-feeds/feature.md) after target launch. Let the installed app own deletion when eligibility depends on database rows, users, pins or live jobs. The operator approved this plan on 2026-11-26. Production operations require a separate selection.
