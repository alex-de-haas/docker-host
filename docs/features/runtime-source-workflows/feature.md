---
created: 2026-06-03
updated: 2026-12-20
summary: Source checkouts, local overrides and runtime switching for installed apps, with Git inspection.
components: [apps/core, apps/shell]
---

# Runtime Source Workflows

Runtime source workflows let administrators and local operators inspect and update the source state stored for an installed Hosty runtime app. Manifests declare source metadata, Core stores managed checkout and local override state, local command runtimes run from those folders, and Core exposes Git inspection and reviewed file discard to authorized source tools.

```mermaid
flowchart LR
  A["app.0.1 manifest source"] --> B["Core app record"]
  B --> C["Managed checkout under apps/app-id/source"]
  B --> D["Local override worktree"]
  C --> E["Runtime start"]
  D --> E
```

## Source State

Core uses one app-level source repository for source execution. A manifest with named service
sources can prepare several repositories in a [development workspace](../multi-repository-workspaces/feature.md)
and designate its primary app-level source. Private repositories are read through
[private app sources](../private-app-sources/feature.md).

Core stores source state as Host installation state, not as public manifest metadata:

- repository type and URL/path;
- resolved ref;
- immutable commit SHA — the reviewed pin, advanced only by `source-resolve` or a reviewed update;
- managed checkout path, by default `apps/<app-id>/source/` inside the app root (pre-existing records may still point at the retired top-level `sources/<app-id>/` location);
- optional administrator-selected local source override path;
- the override folder's own commit, when one was recorded;
- update timestamp.

The reviewed pin and the override's commit are separate fields because they answer different questions: which upstream commit Core reviewed, and where the operator's folder happened to be. Configuring an override therefore never moves the pin, and a pinned start (reviewed source profile) runs the recorded pin as-is — fetching it when the checkout does not have it yet. A recorded commit that the repository does not contain even after a fetch falls back to the reviewed ref rather than failing the start, and the record self-heals. The override's commit is whatever `git rev-parse HEAD` answers in that folder, so a linked worktree or a folder nested inside a repository records one too; a folder git does not recognize records none.

Installation records predate this split at schema version 1, where both facts shared the `commit` field. Core migrates such a record on read — the commit of a record that has an override moves to the override's field and the pin re-resolves from the reviewed ref, exactly as a pre-split Core behaved — and the next write stores it at version 2, after which a recorded pin is taken as reviewed.

Managed checkouts are for public-readable `http`/`https` Git repositories or local filesystem repositories. Core rejects embedded credentials and SSH-style repository URLs, and git subprocesses run with interactive credential prompts disabled. Private repositories should be cloned by an administrator and connected through `source-override` until Hosty has a Core-owned credential provider.

For a manifest installed from a linked Git worktree, Core derives its repository-relative manifest
subpath from that worktree's Git root, including when the manifest declares an absolute path or file
URI for the original repository. The declared source repository retains its existing precedence as
the source location; choosing the linked worktree for execution uses a repo-root source override.
This preserves monorepo paths without treating the app subfolder as the checkout root.

## Development Profiles And Source Preservation

Development is selected through a manifest profile with `development: true`, not a separate toggle.
The profile name is arbitrary and its commands supply reload behavior. Old independent mode settings
are ignored; see [profile-bound development](../runtime-artifact-model/feature.md).

A profile named `dev` without the development flag is still a reviewed source profile. For a
remote install, it runs the managed checkout even when a local override is saved. Enabling the
flag in an updated manifest requires applying that manifest first; saving an override alone does
not change the installed profile. Reviewed update plans explicitly list changes to the selected
profile's development flag and require review, including when accompanied by a version bump.

A pinned start never discards edits or cleans new files. It refuses a dirty managed checkout and
instructs the operator to commit or explicitly discard work, or select a development profile.
Reviewed source updates check the whole managed checkout before stopping the app or replacing its
installed manifest, version and source pin. A dirty checkout leaves the previous installation and
running process intact. The error names the checkout and a bounded sample of changed paths, including
files outside the app's source-inspection scope. Start repeats the check immediately before checkout
to protect edits made after the preflight. Restart uses the same source preparation as Start, after
stopping the old process; it cannot bypass the reviewed pin or the dirty-checkout guard. Its preflight
also refuses existing changes before stopping a running app.
Preflight and pinned startup both accept a `.git` directory or file (linked worktrees), and treat
empty or whitespace-only stored checkout paths as the default managed path.
Switching to Docker leaves source intact. Returning to a reviewed source profile can therefore fail
with a source-change error; a running runtime switch then restores the previous selection and leaves
the app stopped. Source history and explicit discard belong to Git; data backups are not source backups.

## Source Inspection And Selected Discard

Core inspects the effective source root (local override first, otherwise managed checkout). In a
monorepo it narrows inspection to the recorded manifest subdirectory. Source summaries expose that absolute
scope: changes in shared libraries outside the app directory are not included. No extra source
registry, history, automatic commit, fetch or push is involved.

The administrator-only Dashboard version cell shows branch, HEAD, scope, observation time and
aggregate changed-file/line counts. This summary is available under `apps.lifecycle`; it contains
no file list, patches or image bytes. Shell links to a running source-capable app instead of
reading or discarding files itself. Core's source status/diff/discard APIs remain available to the
direct administrator interface and to apps with `apps.sources.full` plus administrator user authority.
A clean observation describes files on disk, not a process's loaded code or successful hot reload.


Status distinguishes `none`, `missing`, `no-git`, `clean`, `changes` and `unavailable`. Unborn branches
have no HEAD; detached HEAD and linked worktrees are supported. No-Git folders have no invented
clean/dirty state or recovery promise. Failed probes are unavailable, never clean. Results contain
all observed files, subject to an 8 MiB status/numstat output safety limit, with a truncation flag
only if that resource limit is reached. Each Git invocation has a ten-second deadline and bounded
output. File counts are independent of preview loading. Git paths are literal and no credentials
or remote URLs are returned by these reads.

Core's metadata compares HEAD with the working tree without double-counting staged changes.
Files removed from the index but retained on disk use a temporary HEAD index; the operator's real
index is preserved. Binary files do not contribute to textual totals; incomplete totals remain
unknown.

Core obtains tracked counts in one scoped `git diff --numstat -z` call per non-clean status
observation, with external diff/text conversion disabled and the existing output/time limits.
Untracked files, and working-tree files on an unborn branch, are counted as additions using bounded
regular-file reads: at most 4 MiB per text file, a 16 MiB aggregate read budget (including binary
probes), and a two-second deadline. POSIX regular-file checks run in batches of 64, with paths
passed as literal arguments, avoiding a process per new file and rejecting FIFOs before opening.
Binary NUL bytes stop text counting. Missing final newlines
count as one final line. The existing 15-second status refresh cadence is unchanged; opening
previews and validating discard plans use status without computing statistics again. A truncated
file list never exposes its partial sum as a complete total.
Text previews allow up to 4,194,304 decoded characters per Git patch part, or 4 MiB of raw
untracked contents, and mark truncation beyond that bound. This protects response size and browser
parsing without cutting off ordinary documents of several hundred kilobytes. Binary detection is
independent of size: tracked files follow Git's binary classification; untracked previews detect
NUL bytes in the inspected contents. Rename detection is disabled:
a rename appears as the old path's deletion and the new path's addition, so each path is explicit.
Symlinks, submodule directories and special files cannot be previewed through the API.

PNG, JPEG, GIF and WebP paths render image previews instead of text diffs. Core returns the
HEAD version (Before) and the working-tree version (After), or only the existing side for an
addition/deletion. Each version is limited to 4 MiB, identified by its raster signature and
encoded inline in the existing authenticated diff response. Missing, oversized, unsupported or
undecodable versions have an explanatory message. Binary files without an image preview display
“Binary file — a preview is not available for this format. Open it locally to view its contents.”
instead of a misleading text-truncation warning. Images have no line counts or pixel comparison.

Image reads accept only an exact entry from the current scoped change list. The client cannot
choose an absolute filesystem path, Git revision or object ID. Core checks the canonical app
scope and regular-file path, rejects symlinks and special files, and accepts only regular blobs
from its observed HEAD. Git paths remain literal; Git reads have bounded output and deadlines.
No public image/file-download endpoint or image optimizer is involved, and SVG/HTML is never
returned as an image. These checks share the existing trusted-local-worktree boundary: they
do not sandbox a malicious local process racing filesystem changes or controlling Git storage.

**Review discard** accepts 1–32 selected paths. The review names the exact HEAD, source scope and
files, marking new files for deletion. It expires after five minutes and is single-use. Apply checks
HEAD, canonical source binding, selected Git status/index, file mode and contents again. A changed
review is refused before mutation. Complete status and an existing HEAD are required; no-Git and
unborn repositories cannot discard against a fictitious baseline.

Tracked selections restore both their index and worktree to the reviewed HEAD. Only exact selected
new files are deleted; unrelated edits/staging are preserved. Files above 4 MiB, conflicts, unsafe
paths, symlinks and submodules require an external Git workflow. Core never recursively cleans the
source tree and keeps no recovery copy. Its app/scope locks serialize its own discard operations;
external editors and Git clients are not locked. A concurrent external write or filesystem failure
can interrupt apply or leave a partial result, so callers must refresh status after failures as well as success. Users reload/restart explicitly when the profile commands do not provide hot reload.

Browser API routes under `/api/apps/{appId}/source`:

| Method and suffix | Purpose |
| --- | --- |
| `GET /summary` | Dashboard observation with file count and line totals, without a file list or previews |
| `GET /status` | Complete scoped file metadata list and summary for the source dialog, subject to resource limits |
| `POST /diff` | Preview a currently changed `path` as text, bounded raster image sides or a binary-file message |
| `POST /discard/plan` | Review explicit `paths` and return an opaque `reviewId` |
| `POST /discard` | Apply that `reviewId` once after revalidation |

All require a Host administrator; browser POSTs require CSRF. Equivalent trusted local control
routes use `/control/v1/apps/{appId}/source` and the control secret. Responses are `no-store`.
Scoped assistant credentials do not become administrator sessions through these routes. Assistant
source grants and runtime orchestration remain tracked in
[development controls](../app-development-controls/plan.md) and
[approval rules](../assistant-approval-rules/plan.md). No new CLI or MCP discard wrapper is exposed.

## CLI Commands

- `hosty apps source <app-id>` shows the current source state for an installed app.
- `hosty apps source-resolve <app-id> [--branch <name>|--tag <tag>|--commit <sha>] [--fetch]` prepares or refreshes the managed checkout and records an immutable commit SHA.
- `hosty apps source-override <app-id> --path <worktree> [--commit <sha>]` stores an administrator-selected local worktree override in installation state. `--commit` (or the folder's `HEAD`) is recorded as the override's commit; the reviewed pin is left alone.
- `hosty apps source-clear-override <app-id>` removes the local override and its commit, and leaves managed source state intact.
- `hosty apps health <app-id>` reports runtime health. For `localCommand` runtimes, Core reports each service process status, PID, exit code, log path, and working directory.
- Add `--format json` to any source command for scripting.

Only one of `--branch`, `--tag`, or `--commit` may be passed to `source-resolve`. If none is passed, Core resolves the app's stored ref or `HEAD`.

## Runtime Behavior

Local command runtime profiles require a source root. Core resolves it in this order:

- administrator-selected `source-override` path, when configured;
- local worktree inferred at install/update time when the manifest was loaded from a local filesystem path;
- managed checkout under `apps/<app-id>/source` when the manifest was loaded from an HTTP(S) URL.

When a manifest is installed from a local manifest file or app directory, Core treats that filesystem location as a developer/operator-owned worktree. It does not clone or fetch `source.repository`; instead it records the nearest Git root above the manifest when one exists, or falls back to the manifest directory/relative `workingDirectory` inference.

When a manifest is installed from an HTTP(S) URL and the selected runtime profile is `localCommand`, Core requires an app-level `source.repository` that can be cloned as an absolute Git URL or local repository path. Relative repositories such as `.` are rejected for this remote-manifest start path because Core has no repository root to resolve them against.

Image-only Docker profiles do not need a source root. Docker source and mixed development profiles resolve the app source root and preserve image dependencies; see [Mixed Development Runtimes](../mixed-development-runtimes/feature.md). Source override state is not public manifest metadata; it belongs to the local Hosty installation.

Docker-only apps remain valid without source metadata. Resolving source for an app with no source repository returns a Core validation error instead of changing the app.

The managed checkout lives inside the app root. Selecting **Delete all app data** in Core removes
the app folder and any legacy checkout at `sources/<app-id>`. The granular CLI source option
continues to remove only managed source when requested on its own. The dedicated `source-cleanup` commands and Core cleanup endpoints were removed together with the top-level `sources/` root.

Local command runtimes are Core-supervised process runtimes. Core starts each service command from the resolved working directory, injects app data/settings/dependency/port/Core identity environment, captures stdout/stderr into app logs, and reports per-service health with process state, PID, exit code, log path, and working directory. Core fails the start when the resolved working directory does not exist; it does not create missing source directories on behalf of the app.

Core places each published `localCommand` service inside an operating-system process-tree boundary before the platform shell starts: a dedicated process group on POSIX and a kill-on-close Job Object on Windows. Stop terminates that boundary rather than relying only on a snapshot of parent/child relationships. A command chain such as `cmd → npm → tsx → node` therefore cannot leave the final Node runtime holding its assigned port when an intermediate process exits during shutdown. Setup commands use the same temporary Windows boundary, and closing Core itself also closes every owned job.

## Runtime Switch Reviews

`hosty apps switch-runtime-plan <app-id> --runtime <key>` returns a reviewed plan with a digest and a `changes` list. The plan compares the current and target runtime contracts, including runtime type, service images or commands, ports, service environment keys, settings, dependencies, endpoint contracts, data target compatibility, and generated Docker container names. `hosty apps switch-runtime` requires the reviewed digest, and Core includes the `changes` list in the digest seed so a stale review is rejected if the runtime contract changes before apply.

Runtime switching can move between Docker, `localCommand`, and mixed profiles. Core rejects switching an app with existing primary data to a target runtime that cannot preserve a compatible primary data target.

When a running app is switched, Core stops the current runtime, updates selected runtime state, and starts the target runtime. If the target runtime fails to start, Core restores the selected runtime in installation state to the previous runtime, leaves the app stopped, records `LastError`, and returns `runtime_switch_restart_failed`. Any `pre-runtime-switch` backup created before mutation remains available through normal backup commands.

Caller cancellation applies during lock acquisition and plan validation. Once mutation begins, Core owns completion using its application lifetime, so stopping Shell cannot cancel the switch by disconnecting its own proxy request. Core shutdown still cancels the operation.

## Default Hosty Apps

Hosty Shell is also a runtime app. Its manifest declares Docker and `dev` local command runtime profiles, so administrators can use the same source commands for Shell-only local runtime work:

```bash
hosty apps source-override hosty.shell --path "$PWD"
hosty apps switch-runtime-plan hosty.shell --runtime dev
hosty apps switch-runtime hosty.shell --runtime dev --plan-digest <digest>
```

Core and combined-Host self-runtime changes are different from Shell-only changes. Core cannot complete its own replacement after it stops, so Core runtime switching still requires the trusted CLI or another outer supervisor.

Shell also exposes Hosty Shell runtime switching in the Installed Apps System Apps table when Core reports multiple runtime profiles. System apps also use the ordinary lifecycle controls; stopping Shell interrupts its UI.

For its own runtime switch, Shell waits for Core to report the requested runtime running after startup, then reloads the page. A dropped apply response does not trigger a second apply or an immediate failure message. Explicit Core refusals still appear as errors; an unconfirmed switch times out with CLI recovery instructions. If Core confirms the target is running but the browser-address probe times out, Shell retains the confirmed runtime selection, reports a completed switch with an unreachable page and asks the operator to reload when it becomes reachable. App-list responses from reads started before confirmation cannot restore the previous runtime; later authoritative reads remain accepted. Selecting that same runtime again, including from a stale row reference, does not submit another switch. Concurrent lifecycle clicks for the same app are suppressed while the switch is pending.

## Source Selection Authority

App-mediated source override requires `apps.lifecycle`, an administrator actor and an isolated Core
confirmation for every folder, including registered Core worktrees. The app-facing POST always
returns `source_override_confirmation_required`; the existing approval flow performs the change.
Direct Core operators and CLI users can select permitted folders and worktrees without that dialog. The reviewed snapshot binds the installation, source
state, resolved folder, effective manifest digest and development commands; changed state requires
another review. Core explicitly explains that future edits in the folder can execute on the host.

All override writers, including CLI and bootstrap, reject app storage/managed-source directories
except the owning local Git app's validated canonical source, and reject legacy source storage and external/shared mount directories, resolving symlink ancestors and the
effective manifest location. Protected paths cannot be approved. Core stores the resolved source
path. Source selection/clear share the lifecycle operation lock, and source/mount mutations share
a cross-app path lock. A background Git resolution preserves the current override rather than
restoring its earlier snapshot.

Source selection/clear and removal also share repository admission with registered workspace writers
and sandbox consumers. Active leases/consumers, pending or unknown operations and unreadable records
block mutation. Reviews display source/worktree loss facts; selection keeps existing files and does
not retarget old workspaces. Local Git override clearing restores canonical source. Removal defaults
to keeping source; explicit deletion requires fresh verifiable facts and successful runtime removal.
See [local source protection](../app-prototype-workspaces/feature.md#source-protection-during-removal-and-selection)
for retained-source reinstallation and the bounded destructive review.

`apps.sources.full` permits modifying code that Hosty can execute on the host in development mode.
This API policy does not sandbox native agents with direct filesystem access. Clearing an override,
runtime switches and normal lifecycle operations keep their existing authorization.

## Development Launch Observations

App inventory exposes optional `launchProgress` and `development` observations. Core records its own
preparation, Docker environment build/reuse, service start, readiness, failure and interruption.
Successful configuration application records the source manifest digest. Live-source inventory
compares the bounded manifest contents and source location with the applied state, detecting even
same-size/same-mtime edits. A changed live manifest contributes to `restartRequired`; an unavailable
manifest or missing historical baseline remains explicitly unverified. Generic app compiler/hot
reload state is application-managed, not inferred from container health. Protected contract edits
retain the normal review requirement instead of being adopted by a restart.

## Testing Expectations

- A runtime switch survives caller disconnection during stop, persists the selected runtime, preserves its backup and starts the target. A target startup failure still rolls back after disconnection. Pre-admission cancellation leaves the running app intact; Core shutdown cancels the operation.
- Shell self-switch recovery waits through the old runtime, proxy outages and target startup, without replaying apply. Explicit refusals, persisted rollback and bounded timeout remain distinct from a confirmed target startup. A confirmed switch with an unreachable page retains its selection across older in-flight app-list responses, prevents duplicate switches from stale row references and accepts later authoritative reads.

- Changing the selected profile's development flag in either direction appears in the update plan and requires review, even alongside a version bump.
- `source-override` records the folder's commit as the override's own and leaves the reviewed pin unchanged, including for a folder nested inside a repository; clearing the override drops both.
- A schema-version-1 record that has an override reads back with its commit moved to the override's field, once, and keeps a reviewed pin recorded afterwards.
- A pinned start (reviewed source profile) checks out the recorded pin — including one a reviewed update has just advanced to — with an override configured, and fetches when the checkout does not have that commit yet.
- A pinned start whose recorded commit is unreachable even after a fetch falls back to the reviewed ref instead of failing.
- A pinned start refuses a dirty checkout with `source_changes_present`, preserving staged, unstaged and untracked work. Non-forcing checkout also protects ignored files that would be overwritten.
- A reviewed update refuses a dirty managed checkout before stopping the app or changing its installed
  manifest, version or pin; this includes root lockfiles outside the app's inspection scope. Its reviewed
  plan remains available for retry, and the error identifies the checkout and changed paths.
- Restart prepares the reviewed pin after stopping the old process, including a pin left ahead of HEAD
  by a failed update. Existing changes refuse restart without stopping the app; edits during stop still
  refuse the replacement launch. Development profiles continue to allow local edits.
- Linked managed worktrees and legacy blank checkout paths use the same source root for preflight,
  pin materialization and execution; clean updates/restarts succeed and dirty ones preserve the app.
- On Windows, stopping a `localCommand` service terminates descendants held by its Job Object even when an intermediate command process has already exited; an immediate start can reuse the assigned port.
- Source status covers clean, staged, unstaged/untracked, unborn, detached, linked-worktree, no-Git,
  missing and truncated states; monorepo observations exclude sibling apps and shared root files.
- Reviewed discard refuses changed content/index/HEAD/bindings, symlinks and special files, preserves
  unrelated staging, and handles literal filenames, renamed files and cached deletions.
- Browser source routes reject non-admin sessions and missing CSRF; trusted control routes require
  the control secret. Large child-process outputs are drained with bounded retention.
- Text preview coverage includes complete documents above the former 64 KiB limit and tracked/
  untracked content above the 4 MiB/character limit returning a marker with no partial payload.
- Image previews cover added/staged, modified and deleted images, exact binary round trips from
  HEAD, nested app scopes, literal names, format detection, both-side size limits and disguised
  active content. Unauthorized sessions, absent CSRF, unlisted/ignored/unchanged files, traversal,
  filesystem symlinks and deleted Git symlinks must not expose source bytes. Source preview clients accept only
  inline raster data URLs and reports unsupported binary formats, including older Core responses.
- Source statistics cover staged/unstaged cancellation, untracked and unborn text, binary files,
  missing final newlines, scoped paths with tabs/newlines, deleted files, large text limits and
  symlink/FIFO rejection and literal shell syntax in paths. File headers show counts before
  expansion; Dashboard distinguishes changed
  file count from added/deleted line totals, and never presents unknown totals as zero.
- Lists beyond 512 files retain all observed entries and exact file counts, and their last files
  remain previewable/reviewable. Summary serialization contains neither file paths nor previews;
  summary routes enforce administrator/control-secret authorization. Verify a large list in the
  Core-managed dialog while Dashboard continues to request summary metadata only.
- Verify Shell's source summaries contain no file contents and source actions link to an authorized
  source tool. Browser and API tests must preserve the `apps.lifecycle` / `apps.sources.full` boundary.

- Verify source/mount approval, protected paths and symlinks, stale snapshots and caller revocation;
  require confirmation for app-selected workspaces and preserve operator authority and intentional Docker source mounts.
