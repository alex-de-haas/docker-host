---
created: 2026-06-03
updated: 2026-12-14
summary: Coverage, restore behavior and retention for primary-data, settings-only and versioned storage-group checkpoints.
components: [apps/core, apps/shell]
---

# Feature: App Data Backup Retention

## Description

Hosty manages retention for app data backups stored under the Hosty backup root. By default a backup covers the primary app `data/` directory. A reviewed `settings-only` policy instead selects one named JSON file from that directory. In both cases the app `cache/` directory ([app-cache-storage](../app-cache-storage/feature.md)), external mounts, and additional app storage mappings are excluded from backups and from retention cleanup. A directory link in primary data that resolves into its own managed cache is also omitted. File counts describe the contents written to the archive. A restore leaves the cache alone.

Codex, Claude Code and Ollama select `connections.json`. Core records the coverage on the
archive. Restoring it replaces that file atomically, or restores its absence if no settings
existed when the backup was taken. Other files in primary data survive. A legacy full-data
archive restores the primary directory on legacy installations. On a version 2 installation Core reconciles it against the reviewed layout. Core keeps settings-only archive and
metadata pairs in a distinct filename format, and computes automatic retention separately
for each coverage. The first update from a full-data installation still takes a full checkpoint.
External login and Core-managed secret values are outside these archives.

```mermaid
flowchart LR
  A["Backup archive and metadata"] --> B["Retention policy"]
  B --> C["Cleanup preview"]
  C --> D["Digest-verified apply"]
  D --> E["Deleted backup files"]
```

## Versioned storage-group checkpoints

A version 2 layout selects included and excluded private directories independently of their
cleanup policy. Unclassified primary data inherits the primary backup default. Files in cache
enter the archive only through an included binding. The current installation supplies the
coverage for manual, pre-update, runtime-switch, workspace and app-initiated checkpoints.

Each `.groups-zip` has a `.groups-meta` record. Payload names start with
`groups/<id>/<binding-slot>/` or `unclassified/`. The embedded index records the source
layout revision, bindings, file count, logical input bytes and a SHA-256 inventory.
The sidecar records the entire ZIP size and SHA-256. Full, settings-only and grouped checkpoints
retain separate automatic count limits for their coverage. The same archive list, review
and deletion controls serve all three formats.

Restore verifies the archive before publishing staged data. Core resolves each archived binding by stable group ID and exact physical path or an explicit transition from the archived revision. Reusing a numerical position in a later manifest cannot redirect old data. Unclassified primary data can enter a new included group at its original path. An ambiguous binding, changed directory identity or case alias stops restoration. Excluded groups and newer groups with no archived coverage survive. A legacy ZIP can supply a declared revision-zero source on a cold restore.
Core preserves a surviving destination and refuses a conflict between occupied physical
locations. A private installation-bound journal records the original and staged identities.
Recovery reverses an interrupted series of replacements or finishes cleanup after a committed
restore. The next app start reconciles retained assets with restored intent using its own
startup behavior.

## Retention Policy

The default retention policy is conservative:

- `manual` backups are kept until explicit deletion.
- `pre-update`, `pre-restore`, `pre-runtime-switch`, `pre-development-mode` and `scheduled` backups
  use a count limit of five per reason and application. The identified backup from leaving the
  installed package is protected separately from automatic cleanup. Switching from one workspace
  to another and returning to the package preserve that recovery point. The next verified
  departure from the package establishes a new one. The operator can explicitly delete a backup.
- No age-based deletion is enabled by default.
- Retention cleanup does not delete the only known backup candidate unless policy support is explicitly expanded later.
- Per-app retention overrides are not part of the current implementation. Future retention policy extensions are tracked in [Backup Retention Extensions](plan.md).

Backup list responses include retention status so Shell and CLI can show whether each backup is retained by policy, manually kept, or part of the current cleanup plan.

## Backup Consistency

Core copies the declared data scope without app-side coordination, so Core-initiated backups are taken against a non-live directory to keep the archive internally consistent (e.g. so an open SQLite transaction cannot produce a torn snapshot):

- `pre-update`, `pre-runtime-switch`, and `pre-restore` backups already run after the app is stopped as part of their lifecycle flow.
- An operator-triggered `manual` backup of a running app stops the app for the duration of the copy and restarts it afterwards. Apps that are already stopped are copied in place with no lifecycle change. If the restart fails, the failure surfaces through the normal start path (recorded and reported) and the app is left stopped.
- `app-initiated` backups are requested by the app itself, which is expected to flush or checkpoint its own state before calling, so Core does not stop the app.

If a surviving native process holds a source file against reading, Core returns
`409 backup_source_busy` and removes the incomplete ZIP for that attempt. A blocked
pre-update checkpoint keeps the installed version and records a failed update. Core
restarts a previously running app on that version. If restart fails, its error and
observed runtime state remain available. After the holder releases the file, a fresh
update can take the mandatory checkpoint.

A `scheduled` backup creation path is not implemented; if added, it should also copy stopped data (briefly stopping the app per run) rather than copying a live directory.

## Cleanup Preview And Apply

Core exposes cleanup preview and apply endpoints for browser Shell and trusted local control callers:

```text
GET  /api/apps/{appId}/backups/cleanup/plan
POST /api/apps/{appId}/backups/cleanup

GET  /control/v1/apps/{appId}/backups/cleanup/plan
POST /control/v1/apps/{appId}/backups/cleanup
```

The preview response includes cleanup candidates and a plan digest. Apply requires that digest; Core recomputes the current plan before deleting files and rejects stale digests. Candidate deletion verifies paths stay under `<hosty-data-root>/backups/<app-id>/` and verifies archive SHA-256 before deleting archives.

Building a plan hashes only the archives it has no metadata for (`missing-metadata` candidates); everything else carries the SHA-256 its metadata already recorded. Those orphan digests are cached per process, keyed by the file's identity (length + last write time) rather than its path alone, because a plan is rebuilt on every backups-list request, after every retention-managed backup, and on every scheduler pass — while an orphan is never deleted automatically, so the same archive would otherwise be re-read in full indefinitely. An archive that changes is re-hashed, so the delete-time comparison keeps its meaning.

Cleanup handles missing archive or metadata pairs gracefully. Missing-archive metadata can be removed automatically. Archive-only candidates are exposed in previews but require explicit apply.

Host and application **Storage → Clean up** also offer **Delete all backups**. This opt-in
uses the backup service to enumerate complete archive and metadata pairs for each owner,
including settings-only archives and full-data archives from earlier versions. The dialog
shows each owner's archive count and compressed size before deletion. The global scope
includes retained archives of uninstalled applications. The app scope requires the reviewed
installation. Manual backups, the last backup and the checkpoint for returning from development
mode can all be explicitly deleted. Backup removal leaves the live application settings in place.

Apply uses the reviewed identities of both files. Archives created after review and files
with unverified ownership survive. A retry of the same operation resumes its recorded set.
[Storage review and batch receipts](../storage-usage/feature.md#cleanup-review-and-batch-receipts)

## Scheduled Cleanup

Hosty Core runs a background retention cleanup pass after startup and then periodically. Scheduled cleanup applies only automatic-safe candidates and writes audit/diagnostic records when cleanup deletes or skips candidates.

## Shell And CLI Controls

Shell backup details can:

- create manual backups;
- list backups with retention status and identify the backup from before the package-to-workspace switch;
- restore stopped apps from a backup;
- delete one backup with confirmation;
- preview retention cleanup;
- apply cleanup with confirmation and plan digest verification.

Each visit to Backups owns its list, cleanup preview, pending actions and errors.
Changing Core, user, app, installation or tab ends that visit, even when the
operator immediately returns. A queued command is cancelled before dispatch.
An operation that Core has accepted can finish,
but its late response cannot refresh another visit or change its controls.
Shell rechecks that a cleanup plan belongs to the current app before asking for
confirmation and again before submitting it.

Shell reports a manual backup as created only when Core returns a backup record.
If Core returns no record, Shell reports that no backup was created. A saved
backup with a waiting runtime gets a warning. A restart failure preserves the
message from Core and refreshes the archive list without resending the request.

CLI commands:

```text
hosty apps backup <app-id> [--reason <reason>]
hosty apps backup delete <app-id> <backup-id> --yes
hosty apps backups <app-id>
hosty apps backups prune-plan <app-id> [--format table|json]
hosty apps backups prune <app-id> --plan-digest <digest> --yes [--format table|json]
hosty apps restore <app-id> <backup-id> [--pre-restore-backup]
```

Destructive CLI commands require `--yes`. Manual filesystem cleanup remains a recovery fallback, not the preferred workflow.

### Recovery of primary data and explicit deletion

Core journals a full directory replacement before extracting primary data. An interrupted
switch restores the previous directory unless the commit record is durable. Recovery
checks the installation and directory identities before cleanup and runs before start.
An explicit deletion removes the archive first. A failed operation retains the metadata
for a retry and returns a lifecycle error. A missing archive permits metadata cleanup.
Ambiguous metadata requires operator review. Shell confirms deletion only when Core
explicitly reports success.

## Testing Expectations

- Delay list, preview and action responses across app, installation, user and
  tab changes, including a return to the original app. Check that the current
  list, plan, errors and pending actions stay independent. A current operation
  refreshes its own list. A null creation result never displays success.

- Reject a corrupt ZIP. Interrupt a full restore at each directory move and after commit, then recover twice.
- Lock each backup file in turn on Windows and retry explicit deletion after release.
- Verify that misnamed, duplicate and incomplete records cannot orphan an existing archive.

- Retention policy, cleanup preview/apply digests, and malformed-metadata tolerance — `AppBackupServiceTests`.
- Orphan-digest caching — `AppBackupServiceTests`: a rewrite that preserves the file's identity is served from the cache, one that changes its length is re-hashed, and a backups list still reports retention status now that it shares its parsed records with the plan builder.
- Storage archive tests cover both archive formats, retained archives after uninstall, changed file identities, partial operations and replay after interruption. HTTP tests exercise the archive opt-in, delegated authority, scope changes, reinstallation and unrelated app groups named `backups`.
- The scheduled cleanup pass — `AppBackupRetentionSchedulerTests`.
- Backup scope (the `cache/` sibling and directory links into it stay out of archives and restores) — `AppBackupServiceTests`.
