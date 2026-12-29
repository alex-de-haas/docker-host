---
created: 2026-11-06
updated: 2026-12-29
summary: Core measures storage hourly and supports reviewed cleanup, optional cache policies and installation-scoped reset on Linux and macOS.
components: [apps/core, apps/shell]
---

# Managed storage usage

> Commands for the bundled Harness and providers refer to the [historical checkout](../../root.md#harness-and-provider-history).

Core measures disk usage inside its configured data root. Shell presents the measurement under
administrator-only Settings > Host > Storage and the Storage tab in application details. The overview
uses colored stacked bars and keyboard-accessible legends, with categories for applications,
sources/worktrees, test environments, backups, Core and other files. Categories and resources
are ordered by size. The overview bar represents measured Hosty storage; available space on
the containing volume is separate context.

Storage uses the existing Settings navigation at `/settings?tab=host&section=storage`; there is
no separate Storage item in the main sidebar. The previous `/storage` address redirects to that
Settings destination and preserves assistant continuation parameters. Application details link
back to the same Settings overview. Resource details link to each available owner surface, including application backup settings, workspace review and the dashboard's test environment controls.

## API and authority

`GET /api/storage` returns the cached `snapshot`, `isScanning`, `lastError` and `isStale`.
It advertises `cleanupVersion`, `supportsOptionalCleanup` and `supportsBackupCleanup` so
Shell presents the options the connected Core supports. Reading this endpoint leaves
filesystem acquisition to the scheduler. `snapshot` is null until the first recount. `POST /api/storage/refresh` accepts
`{ requestId: <UUID> }`, starts or joins one background scan and returns the same state with
HTTP 202. The previous completed snapshot remains available while its replacement is measured.
Refresh requests are retained for bounded replay within the Core process; an uncertain response
must be retried with its original UUID. Core persists the latest completed measurement, including partial results, in a private
cache bound to the instance ID and data root. It atomically replaces a single snapshot of up
to 8 MiB, with at most one equally bounded staging file and no historical series. Core keeps
the latest result in memory when persistence fails and reports the cache error. Replay IDs
apply within one process.

Core loads the cached measurement at startup and queues a bounded scan when it is missing,
incompatible, corrupt or at least one hour old. A background scheduler checks every minute,
including after sleep, and schedules the next due scan without a browser connection. A future
timestamp after a clock change triggers a fresh measurement. Failed scans retain the previous
measurement with an error and are retried after five minutes. Manual refresh and scheduled
refresh share one scan. Storage changes during a scan mark the snapshot stale and coalesce
into a subsequent scan.

Storage routes require the current acting user to be an administrator. Refresh also requires the
normal mutation CSRF contract. App-mediated requests additionally require `core.storage.read`
and `core.read` for GET, or `core.storage.read` and `core.configure` for refresh. The storage
permission exposes aggregate sizes, resource names and relative paths, without granting source
contents or source-management authority. An existing Shell installation needs the new required
permission approved through its ordinary permission review.

Snapshots contain an identifier, start/completion timestamps, duration, allocated and logical
byte counts, partial status, volume capacity when available, category totals and resources.
Resources include stable root-relative identities, type, label, path, application/workspace
associations and storage parts. Measurement issues carry bounded relative paths and machine
codes; the total issue count can exceed the retained issue list.

`GET /api/storage/core-artifacts` requests a separate read-only view of platform executables and
managed generations. It requires the same read grants as the main snapshot. It reads bounded
ownership metadata without hashing executables or starting a Storage recount. Items describe
protected resources, conditional cleanup candidates and unknown ownership, with paths relative
to the current managed root. A CLI outside this root is represented only by coverage status.
A later cleanup rechecks file integrity, live consumers and the owner's locks before deleting.

## Ownership and scope

An application's own files include its data, cache, logs and installed/runtime files. Managed
source checkouts are classified as sources, and worktrees and shared repository storage are
separate resources. Backups and child-environment storage have their own categories. Unclassified
files and files left by removed applications remain in the measurement.

App details reuse the same snapshot. Related source, workspace, backup and environment resources
are shown separately from the application's own total. Several applications can refer to one
resource without adding it to the overview more than once. Each measured filesystem identity is
charged to its first encountered resource; hard-linked files do not inflate category totals.

Only data inside the selected root is measured. Nested mounted filesystems, bind mounts and
symbolic-link targets are excluded. Docker images, container layers and other storage outside
that root are outside the measurement. The scanner reads filesystem metadata plus bounded
Core resource metadata for labels and associations; it does not read application file contents.

## Application storage groups

An installed manifest can describe named groups of existing directories under its enabled data and
cache roots. Core projects the validated bindings into the installation record and measures them in
the same bounded walk. Each group has a stable ID, label, purpose and class. A recoverable group
also explains the download or rebuild it needs. Unclaimed files retain their ordinary storage parts.
Both Shell views show the group sizes and current data-root backup coverage. The app details view
checks the installation identity when opening a persisted measurement.

Harness stores new conversation history query pages under the app cache when configured.
Previously issued cursors continue to use their legacy pages through normal expiry and source
deletion. Losing a cached page requires a fresh query. The transcript and sharing state remain durable.

Documents identifies parsed repository documents under `cache/documents`. OPUS identifies its model
and pinned source archive under `cache/models`. Both declarations adopt existing content in place.
Documents enables online cleanup of parsed files through its owner interface.

### Automatic cleanup policies

Storage opens on the last disk measurement. A cleanup review adds each owner's eligible
bytes and exclusion reason alongside its measured group. An administrator can open
**Automatic cleanup policies** at host or installation scope and preview the thresholds
offered by a disposable cache group. Saving a policy requires the separate optional
`core.storage.policy.manage` grant through an app client. Each run has file and byte budgets,
revalidates the initiating administrator and client, and uses the owner's current pins and
reader/writer coordination. Core records its result and reuses the confirmed request after
an interruption. A policy edit or disable waits until a pending owner request settles.
Documents implements age, size and free-space triggers for its parsed
document cache. Source documents remain available for rebuilding.

### Reset one installation

Documents declares the `private-state-v1` first-run contract. On Linux and macOS its Storage
tab offers a separate **Reset app** dialog. The preview covers all users of this installation,
declared settings, app-owned secrets and private history. The administrator can select a
checkpoint and inspect the installation's actual backup coverage before typing its app ID.
App-mediated access requires the additional `apps.reset` grant. Installations whose runtime
cannot guarantee exclusive ownership after Stop have no such declaration.

Core locks the installation, records the confirmed operation privately and verifies the stop.
It durably publishes the checkpoint archive and metadata when selected, verifies the complete
private data/cache trees and detaches only the reviewed filesystem objects. Mounted paths and files with aliases block reset.
Core restores declared settings to defaults through its registry, clears app-owned secrets
and prepares fresh private directories. Host logs, mounts, host settings, grants, installed
code and existing archives survive. A previously stopped app stays stopped. A previously
running app must reach healthy first-run readiness. Following an interruption, the same
request resumes from its durable phase. Core retains up to 32 completed receipts per app.
Replaying one returns its result without restarting the app or deleting data written since reset.
An evicted ID cannot authorize another reset.

### App-owned storage

Media Server offers downloaded artwork when a current catalog record points to a usable HTTP
source and the file has no active reader or downloader. It keeps local-only artwork. The two
historical diagnostic streams, `requests.log` and `playback-diagnostics.log`, are copied to
`cache/diagnostics/legacy` and verified before removal from their old locations. A conflict or
unavailable host path preserves the original. Old pre-update archives retain their old contents.

Telemetry exposes history retention through its declared application settings. Its storage owner
can separately clear rotated collector input after all bytes have been durably ingested. The
active streams, files with ingestion gaps and unverified older rotations are protected. Collector
input stays in the original data directories so a backup also covers any unpublished events.
The history database and its retention configuration remain under `data/store`. OPUS keeps
the downloaded source archive and converted model weights together for offline use and
reports their recovery cost. Project Manager backups and Torrent/Transcode jobs retain their
own management flows.

### Playback indexes and speech models

| Application and group | Default cache cleanup | Nonessential data selection | Recovery |
| --- | --- | --- | --- |
| Media Server 0.98.0 · `cache/remux-index` | Only indexes without a catalog source or external track owner are eligible. An offline mount retains ownership. | Referenced indexes are eligible when the original is available and the index has no active reader or builder. | The worker rebuilds from the original media, one index at a time. An idle worker checks again after five minutes. Indexed MP4 playback for that file becomes available when its build completes. |
| Speech 0.2.0 · `cache/models` | Verified model weights are protected. | Speech can unload an idle selected model and delete verified weights. Active recognition, loading and downloads prevent the operation. | On startup Speech reuses verified local weights and fetches missing requested models from their pinned sources. It checks length and SHA-256 before loading the selected model. Explicit model uninstall removes its installation intent. |

Media Server reviews up to 128 eligible indexes per group in one pass. Another review can
select the remaining indexes. Both applications validate cleanup through their running storage
owner. A stopped or unavailable owner is reported as blocked. Both use their existing cache directories. Default Core backups contain the media catalog or
speech settings and requested model IDs. Indexes and weights in the configured cache stay outside
those archives. Older Media Server installations using a data-directory fallback can still have
indexes inside earlier full-data backups. Speech 0.1.2 loads an existing verified selection and
requires a manual download when its weights are missing. Upgrading with a missing legacy selection
offers a recovery choice because that version did not record installation intent.

Codex, Claude Code and Ollama declare `data/connections.json` as their settings backup.
Both cleanup modes protect it. The providers also identify private engine context, execution
records, accepted attachments and local runtime builds. A native-context group measures its
declared paths. Its owner can offer a smaller set of verified idle conversation files for removal.
Selecting the nonessential native-context group permanently ends native continuity for the
affected sessions. A busy or unverified context stays on disk. In particular, the end of an
unrestricted macOS Codex process may leave a durable claim for a detached reader. Harness
retains its own transcript and attachments during Storage cleanup. The chat owner can choose
a fresh context for the next message. The default cache cleanup preserves native context.

Ordinary cleanup offers Codex's four migrated discovery caches and a separate **Curated plugin
catalog** entry in both Storage views. The provider checks each binding and acquires exclusive
custody of the native home. Both cleanup modes preserve installed plugin bundles, account
settings and external workspaces.
All three providers offer unused local runtime generations during ordinary cache cleanup, using
build and consumer leases and retaining the current generation and two fallbacks. On Linux and macOS the builder lock covers detachment. Ambiguous older build formats remain inspect-only. New provider upload chunks use private cache staging. An incomplete transfer becomes eligible after 24 hours without activity. Its durable owner and chunk digests allow an exact retry to refill removed chunks. Accepted attachments, active transfers and historical worker or login material remain protected.
A subset declared with `withinGroup` shares its parent’s measured bytes. Its owner supplies a
separate eligible count during cleanup review.

### Existing installations

Version 1 group declarations label and measure directories in place. A version 2 layout in
an `app.0.3` manifest declares a positive revision and a backup choice for each physical
group. Core adopts an existing location in place unless the manifest supplies a transition
for the installed revision. Existing backups retain their recorded scope. A pre-update
checkpoint of an installation that still stores catalogs in its primary data can therefore
still be large. For a mixed-version upgrade, install Core 0.190.0 or later before Codex
Provider 0.11.0. Core owns the ZIP writer that excludes links into the private app cache.

A path transition names its source revision, group, literal source and destination,
service and managed environment binding. The update review reports present bytes,
temporary bytes and conflicts for the installation. Both occupied paths block the operation.
A destination already in use can be adopted when the old path is absent. Core prepares the
candidate, confirms it can recover the previous executable, fences the writers and checkpoints the old layout before copying. It retains the image digest or the verified previous managed Git commit when the runtime requires it. The transaction
keeps an independent original even on one volume because a candidate can modify its copy
during startup. It verifies the copied inventory and publishes the destination by an exclusive
rename on that volume. The filesystem journal and installation receipt survive a Core restart.

Core keeps the previous layout through target readiness. It makes the target manifest, registry
binding and acceptance receipt durable before retiring the previous files.
An update of a stopped application
leaves validation pending until its first healthy start. When a candidate fails, Core restores
the previous binding and preserves independently changed candidate files for recovery.
A conflicting path or changed installation identity blocks automatic deletion. The application
owns semantic migrations such as updating absolute filenames stored in its catalog.

For rollout, install the compatible Core first. Review the proposed update on the local
instance, check its source and destination sizes, apply it and verify readiness and one real
asset through the new runtime. Check the first grouped archive and confirm the earlier
checkpoint is still available. Review production separately using its own inventory, free
space and receipt. A local confirmation carries no authority on production.

On managed startup the Codex provider migrates `remote_plugin_catalog`, `codex_apps_tools`,
`codex_apps_server_info` and `codex_app_directory` from existing native homes.
Each session gets its own destination under `cache/codex-native-sessions`.
The provider waits for previous runtime generations, native readers and detached recovery to
release the home. Busy homes are retried in the background, starting after 15 seconds and
backing off to five minutes. Large copies run independently of service readiness.

The provider verifies file names and contents on both sides, preserves the old native path
with a directory link and journals the switch in primary data. Core skips these links when
writing full-data ZIPs. A settings-only checkpoint excludes discovery files in either location. Divergent contents keep both copies and emit a warning. A filesystem that
cannot create the link keeps the old layout. Restoring to the original data location with
an empty cache recreates the bindings on use. The native thread database retains absolute
rollout paths. Credentials, history, installed plugins and unclassified files stay in data.

The native curated marketplace checkout at `.tmp/plugins` supports browsing and installing
plugins offline. Codex 0.167.0 locates it relative to the session's `CODEX_HOME`. During
synchronization it renames the old directory and puts a fresh checkout at the original path.
A directory link on that path is replaced too. Git synchronization checks that its staging
root under `.tmp` resolves inside the canonical home. The parent also holds named
marketplaces, local sharing metadata and locks for transcript maintenance.
[Checkout replacement](https://github.com/openai/codex/blob/086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a/codex-rs/core-plugins/src/startup_sync.rs#L523-L575) · [Git staging](https://github.com/openai/codex/blob/086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a/codex-rs/core-plugins/src/git_policy.rs#L52-L78)

A provider settings backup omits the curated checkout, its sibling `plugins.sha` marker and
installed bundles. Updating a legacy full-data installation still takes a full checkpoint
before the new policy applies. Installed plugin bundles live separately in the session's durable `plugins/cache` directory.
Codex reads local skills and the plugin manifest from the active installed version.
[Installed plugin loading](https://github.com/openai/codex/blob/086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a/codex-rs/core-plugins/src/loader.rs#L856-L937)

Storage treats `.tmp/plugins` and `.tmp/plugins.sha` as one cache entry. On macOS and Linux
the provider takes the native sync lock and verifies the checkout against the public catalog.
The first review can verify the current official revision or a proven ancestor. A saved
verification record lets the provider review the same revision offline. For a shallow Git checkout it also checks
the native refs, index, object contents and default Git metadata. Extra files, local commits,
staged changes, busy homes and unsupported layouts keep the catalog on disk. Windows retains
the catalog until a compatible native lock is available.

Before removal the provider fingerprints each installed version under the session's
`plugins/cache`, its installation metadata and the native plugin selections. A missing
selected bundle, a link or a configuration that could depend on the checkout protects it.
A confirmed cleanup saves the installation identities in the same private home. The installed
bytes stay there for the next native process, including when a local installation source is
gone. Each session retains its own packages. Native Codex can replace a version in place.

Cleanup moves the reviewed marker and checkout to a private directory before reclaiming
their bytes. An interrupted request resumes against that generation. A later native sync
can populate the live paths with a new revision. Replaying an earlier cleanup preserves it.
Browsing or installing additional entries can require synchronization.

Changing a directory's group does not reclaim bytes. Storage removes only the selected
candidates confirmed by an eligible owner.

## Cleanup review and batch receipts

**Clean up** lists groups eligible for deletion. In host Storage, each application and Core
has a collapsed row showing its eligible size. Expanding the row shows the individual
groups. Its checkbox selects or clears all eligible groups in that row and indicates a
partial selection. An application's Storage tab shows its groups directly.

Eligible cache is selected on entry. Recoverable and optional groups are marked
**Nonessential data** and start unchecked, as do the reviewed backup archives for each
application. Selecting optional data or backups shows the permanent effects before
confirmation. Recovery instructions for selected nonessential data or backups remain visible
when the owner row is collapsed. The displayed total follows the selection. Cancel closes the dialog
without deleting files. **Delete selected items** confirms the displayed selection.

When the cleanup finishes, Shell shows one notification with the result and the reported
amount removed. If any groups were skipped or failed, **View details** opens the per-group
results.

Both views use `POST /api/storage/cleanup/preview`. Shell requests `optional` when supported
and `recoverable` otherwise. Clients can request `cache` for disposable groups only.
The app view supplies both `appId` and `installationId`. Shell includes
`includeBackups: true` when supported. If the backup scope is refused, Shell can retry the
preview for ordinary groups. A cleanup applies only the groups explicitly sent in the selection,
including any selected application backup groups.
Core's host preview includes protected groups and unavailable owners alongside eligible groups.
The response returns bounded eligible logical byte and file counts and
a signed plan digest for each eligible group. Backup rows show the archive count and compressed archive bytes for each owner. Host review also finds retained backup sets for uninstalled apps. Each digest binds the operator, scope, mode,
owner, installation, group and owner plan. A bounded review reports when its result is partial.

`POST /api/storage/cleanup/apply` accepts the same scope and mode, a UUID `requestId`, and the
chosen groups with their owner ID, optional installation ID, group ID and digest. Backup selections carry the explicit source `backup`. Core validates
every selection before starting work. It retains a private receipt for the selected groups and
derives a stable request ID for each group. The result reports completed, skipped, failed or
pending groups and any observed removed logical bytes. Shell continues a confirmed request
with the same ID and selection while groups finish or the removed file or byte count grows.
If progress stops, the connection fails or the operator leaves, **Resume cleanup** reuses
the saved request. Affected groups use their owner's current
authorization, lifecycle checks and exact candidate evidence again at execution.

Review and apply require current administrator authority. Operator cookie sessions require
CSRF. Delegated clients require `core.read` and `core.storage.read` for both routes, plus
`core.storage.cleanup` for apply. Including backup deletion also requires `apps.configure`.

Core's backup service verifies each reviewed archive and its metadata under its app lock.
Manual archives, the last restore point and the backup used by Return are eligible. Deleting
them permanently removes those recovery options. A later archive survives. A replaced,
incomplete or unrecognized pair stays on disk. The results identify skipped or pending work.
The application's Backups tab still supports restoring, deleting one archive and pruning by
retention policy. [Backup cleanup](../app-data-backup-retention/feature.md#cleanup-preview-and-apply)

### Folders from uninstalled apps

In **Settings → Host → Storage → Clean up…**, **Storage groups** retains the ordinary
selection. On Core versions advertising `supportsUninstalledCleanup`, the administrator
can open **Uninstalled apps** to scan retained folders. Each row shows the exact app ID,
logical size including local source, and expandable categories. The largest folders come
first. No folder starts selected. Switching tabs keeps the two selections separate.
**Review folders** lists the chosen paths, total and permanent effects. **Back** preserves
the selection. **Delete folders** removes the reviewed `apps/<id>` trees, including saved
settings, secrets, logs and local changes. External directories, separate source roots
and backup archives stay in place. The normal Storage groups review handles retained
archives independently. Automatic policies and individual app views never offer this action.

Folder preview and apply use host-only mode `uninstalled` with no installation or backup
scope. Each signed selection has source and group ID `app-folder`. An administrator session
or an administrator using an application with `apps.install` and `apps.configure` is required
in addition to the Storage permissions above. A scoped credential alone cannot authorize it.

A missing registry summary alone is insufficient. Core excludes folders with a state file
(even if unreadable), an installed manifest, runtime or migration activity, shared paths,
unverified filesystem entries, links or mount crossings. It recognizes retained configuration
and known remnants of earlier uninstalls, including incomplete Git object stores. If Docker
inventory is unavailable, Core requires a verified shutdown recorded for a local-only
installation. Older retention records without this evidence stay protected until Docker
inventory is available.
A bounded or incomplete scan reports a partial review. Core rechecks ownership, entry identities,
versions and permissions under the corresponding lifecycle and storage locks before removal.
A reinstall or changed inventory invalidates the pick. Busy operations can resume through the
batch receipt. If a file becomes unavailable during deletion, review the remaining folder again.

### Core-owned artifacts

The two host review groups cover disposable updater files and build generations. Core retains
the verified prior executable pair, active or unresolved update artifacts, and generation output
referenced by live Core or app runners, launch targets or workspace handovers. Evidence from
another CLI owner or an external executable path cannot authorize cleanup. The updater and
Core launch locks fence apply during update, rollback, restore or pending handover. Cleanup
compares the original candidate set, quarantines matching managed artifacts on the same
volume and records the outcome. It leaves unknown ownership and paths crossing a symbolic
link or mount protected.

### App-owned cleanup

A reviewed version 1 storage group can name a `cleanupInterface` for its installed app’s
`storage-maintenance` provider role. Core validates the role, group, declared private paths and
explicit endpoint binding. Linked paths and nested mounted filesystems are ineligible. Introducing
or changing a cleanup group or interface requires review.
Essential groups stay protected. Cache cleanup covers cache groups. Recoverable cleanup can also
include recoverable groups. The optional mode also permits groups whose removal has a declared
permanent effect. Core calls existing cache and recoverable owners with their supported modes.
An installation without a healthy running owner reports cleanup as
unavailable and keeps its current lifecycle state.

`POST /api/storage/apps/{appId}/cleanup/preview` accepts `installationId`, `groupId` and `mode`
(`cache`, `recoverable` or `optional`). The response includes the group ID, an opaque `planDigest`, and
the owner’s eligible logical byte and file counts. Apply at the same path with `/apply` adds the
opaque digest and a UUID `requestId`. Apply reports removed bytes and files and skipped files.
Both calls require a current administrator. Direct cookie sessions require CSRF. Delegated app clients need
`core.read` and `core.storage.read`, plus `core.storage.cleanup` for apply.

Core checks the reviewed binding when issuing and introspecting the exact v2 provider request.
The preview token binds the owner’s plan digest to the reviewed installation, group, mode and
operator. Core records the apply request without its body. The owner verifies the still-current
candidate set under its storage locks and retains the apply outcome for exact replay after an
uncertain response. Reuse the original request ID and unchanged input. Core records bounded audit
outcomes and queues a recount after removals.

## Measurement semantics

Allocated bytes represent the filesystem's reported allocation. Logical bytes represent file
lengths, with directory allocation included only in allocated sizes. These figures are not a
promise of uniquely owned physical blocks or bytes reclaimed by deleting a resource: compression,
copy-on-write clones, filesystem snapshots and other sharing can affect physical capacity.

The scan is an observation over a time interval, not an atomic filesystem snapshot. Unreadable,
changed or disappearing entries and acquisition limits produce an explicitly partial result.
Unavailable allocation is represented as null rather than a logical-size substitute or zero.
The scanner bounds duration, entries, resources and retained issues. The UI preserves prior
measurements during refresh and distinguishes loading, partial, failed and unavailable states.

Shell loads state on entry and observes an active recount for a bounded period. Idle pages do
not poll or trigger scanning. Hidden pages pause recount observation; Check status performs an
explicit read when observation is paused or failed. Recount now retries retain an uncertain operation's
UUID. An older Core or missing permission is displayed as an error, without automatic mutations.

## Testing Expectations

- Folder tests cover explicit selection, changed or reinstalled apps, shared source, read-only
  Git packs, revoked permissions, concurrent operations and replay. The storage layout fixture
  removes a retained app tree after uninstall and checks that its checkpoint survives.
- Isolated fixtures cover empty registries, unrelated application IDs, classification, source and
  workspace relationships, backups, unknown files and additive category/resource totals.
- Filesystem checks cover allocation, hard links, symbolic links, mount boundaries, unreadable or
  disappearing entries, metadata races and bounded partial results. Linux ARM64 checks open a real
  directory and file with the platform's native flags and reject linked paths.
- HTTP checks cover anonymous/non-admin denial, CSRF, delegated storage permissions, explicit
  acquisition, concurrent refresh coalescing and request replay. Isolated scheduler checks cover startup, hourly expiry,
  clock changes, cache bounds and recovery, partial snapshots and retention on failure.
- Shell checks cover route authorization, bar/legend interactions, tiny resources, unavailable
  allocation, shared app resources, loading/errors, recount observation and no idle polling.
- Runtime acceptance uses a Core-managed child with synthetic files, normal password login and
  authenticated Core/Shell routes. Native behavior requires validation on each supported OS;
  macOS results do not establish Windows or Linux runtime readiness.
- `npm run test:integration -- agent-providers` exercises an old Codex installation, a busy
  checkpoint, migration after reader exit, ZIP membership before and after, and native
  resume of two surviving threads after a settings-only restore with an empty cache. The
  settings-only ZIP cannot recreate a thread lost with the provider's disk.
- The pinned Codex native fixture verifies thread resume, real restricted process closure and
  deletion of reviewed session files while keeping connection configuration and installed plugins.
  A simulated change of boot identity exercises reevaluation of a prior-boot custody receipt.
- The managed Codex storage fixture reviews and clears a native HTTP export while the source is
  unavailable, loads an installed local skill in a new process, syncs a new shallow Git checkout
  and clears that revision after a separate review. An explicit native skill invocation delivers
  the installed instructions to a loopback model with external network access disabled on macOS.
  The fixture also checks replay against the later checkout and strict resume of two original threads.
- `npm run test:integration -- shell` exercises storage through the installed Shell. Setting
  `HOSTY_SHELL_STORAGE_BROWSER=1` and `HOSTY_PLAYWRIGHT_MODULE` to an installed Playwright module
  adds browser navigation (Edge on Windows and Chrome elsewhere), recount, resource disclosure,
  mobile layout, both cleanup scopes,
  cancellation, folder confirmation and removal after uninstall, independent archive cleanup
  and preservation of a later archive.
  Browser credentials travel over stdin and browser state is discarded after the run.
