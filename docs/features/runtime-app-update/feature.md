---
created: 2026-06-04
updated: 2026-12-14
summary: Reviewed update plans and their apply behavior, including permission changes and routine updates.
components: [apps/core, apps/shell]
---

# Runtime App Update

Update plans also display `corePermissions` additions/removals. New permissions require
[Core-owned confirmation](../app-installation-sdk/feature.md); the queued HTTP/MCP apply path
refuses additions with `approval_required`. Confirmed application records the reviewed grant set.
App callers with `apps.install` and an active administrator grant, and direct Core administrator
sessions, can apply routine cached plans through `POST /api/apps/{appId}/update` without Core confirmation. Non-routine plans still require
Core review; the browser cannot override the server's classification. The queued path rechecks
permission and role additions under the app lock and preserves only already granted permissions
still declared by the target. It never restores a revoked required permission. Explicit operator
and Core-confirmed updates retain their reviewed grant-selection behavior.
Existing approved grants are preserved during live-source projection and runtime switches.

## Description

Runtime app updates are reviewed changes from the currently installed `app.0.1` or `app.0.2` manifest to a new manifest or source snapshot, including a manifest resolved from the app's followed feed. Core owns the update check, plan, digest, classification, backup, apply, and failure state.

Update checking is **plan-first**: a check does not run a lighter probe than the update itself — it builds the real reviewed plan and caches it. That one resolution pass then answers everything: whether an update exists, whether it needs a human, and what an apply would do.

## Update Flow

1. Core loads the installed app record and current manifest.
2. Core resolves the target manifest from the installed app's stored feed, explicit manifest, or source snapshot.
3. Core creates an update plan with changed version, runtime, services, images, commands, ports, environment keys, settings, endpoints, storage, dependencies, and capabilities; classifies it as routine or review-required; and caches it as the app's pending plan.
4. The caller applies the reviewed plan by passing its plan digest.
5. Core pulls/materializes every exact reviewed image/source artifact before stopping a working app; a preparation failure preserves the runtime.
6. Core creates a `pre-update` backup when the app has a primary data directory.
7. Core applies runtime changes and records the final lifecycle state.

The browser surface runs step 4 in the background (see [Background Apply](#background-apply)); the CLI control plane applies synchronously.

The browser uses a [single Core review](../core-update-review/feature.md) for changes requiring
consent. Routine updates apply directly. Feed selection is available in app Settings → Source; full publisher/source migration is in Host → Updates.

## Digest Semantics

`manifestDigest` is the SHA-256 of the exact manifest JSON text loaded from a local manifest file, local app directory, `file://` URL, or HTTP(S) URL. For a locally installed `dev` runtime app, Core hashes the manifest JSON, not the app source folder or local command working directory.

If an update request does not provide a manifest reference and the app has both `FeedsUrl` and `FollowedFeedId`, Core re-fetches `feeds.json`, validates `app-feeds.0.1`, resolves the followed feed, and loads its current `manifestRef`. Otherwise Core resolves the source in this order: the stored manifest URL for remote direct installs; the original local manifest path or directory captured at install (so edits to the source folder are picked up on recheck); and finally the installed manifest copy under the app's Core state directory when that original source is no longer present.

That last fallback compares the app with itself, so it can never find a newer version. The plan reports it as `sourceConfigured: false` — a followed feed, an explicit manifest reference, a stored manifest URL, or a still-present install folder all count as configured — and the check's verdict carries an `error` naming the way out (`hosty apps update-plan <app-id> --manifest <url-or-path>`) rather than reading as "no updates". A record can be left without a source when it predates its feed binding or its install folder is moved. Applying an update planned from a URL stores that URL, so later checks resolve it on their own.

Before reporting a running reviewed source runtime as up to date, checks compare the managed checkout's HEAD with the
installed source pin. A mismatch reports an incomplete source update instead of an up-to-date
verdict, even when the manifest and recorded pin already match upstream. The diagnostic names both
commits, the checkout, and Restart as the recovery action; local changes blocking that restart are
reported across the whole checkout, including monorepo root files outside source inspection scope.
Checks do not fetch, check out files, or stop the app. Stopped apps are excluded because their next
start materializes the pin. Matching HEAD verifies the checkout only, not the code loaded in memory.
The plan's additive `error` field and MCP `plan_app_update.error` carry the same diagnostic as the
dashboard verdict, so an empty change list with an error does not mean the app is up to date.
Runtime state is re-read after remote probes and checkout inspection so a concurrent Stop does not
receive a running-checkout diagnostic. If Git cannot inspect restart blockers after confirming a pin
mismatch, the error retains both revisions and recovery guidance with a cleanliness-check caveat.

`planDigest` is the SHA-256 of the reviewed update plan seed: app id, current and target versions, current and target runtimes, current and target manifest digests, the target manifest path, the resolved feed identity (feeds URL, feed id, and feed document digest), whether a pre-update backup will be created, and the reported changes.

## Pending Plans

Core keeps **one pending plan per app** (TTL 1 hour), written by every successful plan build — an operator opening the update view, a fleet check, or the post-apply re-plan. A new build overwrites the slot.

Apply consumes the cached plan **verbatim**; it never rebuilds. Rebuilding was never reproducible across the plan→apply gap: it re-resolved the feed and re-hit the registry, so a transient blip or a feed that moved between review and apply produced a digest that no longer matched the one the operator confirmed. What apply does check is local and cheap, under the app lock:

- the supplied `planDigest` names the pending plan (`update_plan_digest_mismatch` / `update_plan_expired` otherwise);
- the app has not moved since the plan was reviewed — version, runtime, and installed manifest digest still match the plan's base (`update_plan_stale` otherwise), which is what stops a stale plan from silently downgrading an app that a concurrent update already advanced.

All three errors mean the same thing to a client: re-review against current inputs, then apply. A successful apply evicts the plan.

## State Across Core Restarts

Core persists each app's last verdict and fully resolved pending plan together in
`core/update-checks/<app-id>.json`. Writes use an owner-only temporary file and atomic rename.
These snapshots are separate from app data and backups. They include the selected manifest and
runtime, artifact probes, resolved source commit, plan digest, original creation time, and the
verdict's checked time and target revisions. Restoring them does not contact a registry, feed, or
git server and works even when scheduled update checks are disabled.

Before serving a verdict or pending plan, Core matches its base against the current installation:
installation timestamp, version, runtime, installed manifest contents and paths, feed binding, source
identity and pin, and artifact locks. Runtime state changes and ordinary
source timestamp refreshes do not invalidate it. A mismatched base or a live-source runtime drops
the snapshot; successful apply consumes it, removal and runtime switches clear it,
and sweep pruning removes snapshots for apps that are no longer targets. A concurrent replacement
plan is identified separately so consuming an older plan cannot delete it.

The one-hour plan TTL starts at the original check and is not renewed by reading or restarting.

The queue and synchronous apply path use the same local checks for the installed version,
runtime, manifest, permission revision, private sources and planned backup coverage. A queued
request repeats the check under the application lock. Expiry and post-read validation evict by
cache ID to preserve a replacement review for the same installed base. The pre-install checkpoint
requires a confirmed stop and keeps the previous selection available for recovery if copying is busy.
An expired plan is removed from the snapshot while its last-known verdict remains visible; applying
requires a fresh review. Missing, malformed, or incompatible snapshots are ignored and a later
check replaces them. Snapshot restoration never applies an update. Boot recovery clears the snapshot of an interrupted
apply so it requires fresh review.

Failed checks are persisted with their error and can retain an earlier, still-applicable reviewed
plan. A source or registry failure retains the last successful offer for the same installation.
`checkedAt` describes the latest attempt, while `lastSuccessfulCheckAt` preserves the successful
check time. A partially resolved replacement plan clears the one-click digest from the verdict
and requires review. A later successful check replaces the result and clears the error.

## Changes

The `changes` list is a human-review summary of the update plan. Core reports specific contract changes when it can classify them, such as `version`, `runtime`, `role`, `service`, `image`, `command`, `port`, `environment`, `setting`, `endpoint`, `data`, `dependency`, and `capability` changes, plus `artifact:{service}:{current}->{target}` for compiled-image digest movement. When the target manifest digest differs but none of those contract categories changed, Core reports `manifest` as a fallback meaning "manifest content changed." A recheck against the same installed manifest returns an empty `changes` list.

Core-owned `HOSTY_PORT_*` host-port overrides and `HOSTY_LOCAL_NAME_*` local browser names are never reported as `setting:*:removed`: an update carries them forward, so reporting a removal would promise a change apply does not make — a same-version plan that could never converge. Both update and runtime-switch plans use the same preservation rule as apply. Removed app settings remain reviewable, including other `HOSTY_*` keys.

The existing native-preference migrations retain the last launch value for Harness session retention
and Marketplace source selection after their settings move into the apps. The first removal from an
installed manifest remains review-required. Once the installed manifest no longer declares that
setting, its retained migration value is excluded from subsequent update and runtime-switch removal
summaries. A same-version recheck, including after a Core restart, does not offer that completed
removal again. Other apps using the same key and later declarations or schema changes still undergo
normal review; the retained value is not deleted to clear an update offer.

## Classification (`requiresReview`)

Every plan carries `requiresReview`, derived from its change list. It is the gate for one-click updating: a client may apply a routine plan without showing it, but must never silently apply a review-class one.

**Routine** — the app's own build moving forward, with nothing else changing:

- `version:*` and the `manifest` fallback;
- `artifact:{service}:{current}->{target}` with a resolved target digest;
- `image:{service}:{currentRef}->{targetRef}` while both references point into the **same repository** (a tag advancing inside the app's own repository is an ordinary release).

**Review-required** — everything else, because it changes the app's shape, privileges, or where its bytes come from: `runtime`, `role` (a manifest newly declaring `role: system` escalates the app — surfacing it here is what makes the escalation operator-approved), `service` added/removed/changed, `setting`, `dependency`, `endpoint`, `data`, `capability`, an `image` change that redirects to a different repository, and `artifact:*->unknown` (applying an artifact nobody could resolve is not a routine act).

The classification is deliberately conservative and not operator-tunable: it is a security boundary, not a preference. The cost of a false review is one extra click.

`updateAvailable` requires a fully verified candidate. Any unresolved required artifact blocks the complete app offer, even when its manifest or version changed.

## Update Availability (`update-status`)

`GET /api/apps/{appId}/update-status` reports availability and per-service digest detail. It is a **projection of the app's cached plan**: with a fresh plan it does no network work at all. Without one it builds a plan (caching it) and projects that. `?refresh=true` forces a single-app rebuild — the app row's More > Check for updates action and Manage's Check now.

The candidate is whatever the reviewed plan would use: the followed feed's current `manifestRef` for feed-bound apps, or a refetch of the stored manifest URL for non-feed URL installs. Refetching the external manifest matters for candidates that move to new *versioned* image tags: comparing the registry against the installed copy's old tags would report "up to date" forever. Resolution failures degrade service detail to `unknown` and set an explicit error on the summary verdict; the installed app is left untouched.

Typed readiness includes `ready`, `pending-publication` and explicit failure states/codes for missing
images, malformed content, platform mismatch, registry access, rate limits and transport failures.
Core checks the OCI index, requested platform manifest/config and required layers; authenticated
Docker verification can use the host's existing registry access. The check does not copy publisher
credentials or enable emulation. Failed checks retain the last-success timestamp as history but clear
actionable target digests/plan identity. Shell, Marketplace, SDK, CLI and MCP share that verdict.
An error-bearing plan cannot be approved, submitted or applied.

Published app.0.2 images carry repository/digest pairs and production source profiles use full commit
pins. Legacy app.0.1 tags remain readable. A missing authored source commit cannot fall back to the
repository's moving branch. Different content can be a new release without a version bump;
lower/unknown ordering requires explicit review and source selection itself never downgrades.

## Fleet Check

`POST /api/apps/update-check` (admin, CSRF) starts a fleet sweep, or joins the one already running, and returns immediately. The sweep runs on the application lifetime token, so the triggering request or tab may go away without stopping it. Progress is server state: `GET /api/apps` carries an `updateCheck` block (`running`, `lastCompletedAt`), so a page opened mid-sweep — or reloaded — still shows the check in progress, for every admin rather than only the one who clicked.

The sweep builds a plan for every app with a reviewed-update path (live source apps are skipped). Apps are checked concurrently; what is bounded is the registry digest probe, host-wide rather than per app, because that is the only scarce resource a check contends for — so an app with no compiled services never waits behind one with five.

Failures are captured per app: one dark feed marks that app's verdict with an `error` instead of failing the sweep. Two deadlines keep an unresponsive remote from holding the fleet's spinner, since the operations underneath carry budgets sized for their heavy cousins (`docker pull`, `git clone`):

- a single remote digest lookup gets 30 seconds, after which that service degrades to `unknown` like any other unreachable registry;
- a whole per-app check gets 90 seconds, recorded as that app's `error` verdict.

Neither is reached on a healthy host, where a check is a handful of registry round-trips.

Unresolved image errors name each affected service and its candidate image reference. The message
includes an unpublished tag as a possible cause alongside registry access problems; the detailed
probe diagnostics remain in Core logs. A source manifest can advance before its image build finishes,
so retrying after publication clears the error without changing the installed app. The sweep logs
and counts plans carrying an error as failed checks, as well as checks that throw exceptions.

An app with no update source (see [Digest Semantics](#digest-semantics)) is also recorded as an `error` verdict. Its plan still builds and is cached for review, but the verdict offers no one-click apply, and a sweep that meets one reports the check as incomplete rather than every app up to date.

### Resolving a Digest

A compiled service's candidate digest comes from the registry's HTTP API directly: `HEAD /v2/{repository}/manifests/{tag}`, declaring the OCI and Docker manifest media types, reading the `Docker-Content-Digest` response header. A `401` carrying a `WWW-Authenticate: Bearer` challenge is answered with an anonymous pull token from the realm it names, scoped to that repository and cached for its stated lifetime. Registries that omit the header on a `HEAD` are handled by fetching the manifest and hashing it — the digest is by definition the SHA-256 of those bytes.

`docker buildx imagetools inspect` (then `docker manifest inspect`) remains the fallback, used whenever the HTTP probe cannot answer cleanly: a registry needing real credentials, a redirect (not followed — a manifest probe must not be bounced to an unvetted host), a malformed digest, or any transport failure. This is what keeps a private registry working: the operator authenticated it with `docker login`, and Core never reads those credentials.

The reference is parsed the way docker's own parser does: a first path component is a registry only when it contains a dot or a port or is literally `localhost`, so `alex/app` is Docker Hub rather than host `alex`, and a single-component name resolves under the implicit `library/` namespace. A reference that cannot be turned into a URL unambiguously is declined rather than escaped.

The contract is the same either way: an unresolvable digest is reported as `unknown` and never fails the plan.

Each app's summary then carries the last-known verdict as `updateCheck`: `{ updateAvailable, requiresReview, planDigest, checkedAt, error, targetVersion, targetSourceCommit, targetArtifactDigests, lastSuccessfulCheckAt }` — null until a check has run for it, and suppressed for a live-source runtime so a verdict from before the app went live cannot keep offering an update the plan flow would refuse. Because caching a plan overwrites the app's pending slot, a fleet check also refreshes what a one-click apply would apply.

The last three fields name the target the verdict refers to, projected from the same plan build so a client can say *what* the update is without fetching its plan: the candidate manifest's version, the commit the source probe resolved, and the candidate image digest per service key. `targetVersion` equals the installed version whenever the update advances the build rather than the version — a source app tracking a branch, or a re-pushed image tag — which is why the revisions travel with it. Probes that did not resolve contribute nothing rather than a placeholder, so an unreachable registry is never rendered as a revision the operator would get.

Alongside them, `AppSummary.sourceCommit` reports the *installed* reviewed source pin, so the current build's revision is readable from the list without opening the app's Source tab.

A background scheduler runs the same sweep on an interval (`HOSTY_UPDATE_CHECK_INTERVAL_MINUTES`, default 60, `0` disables; first run 2 minutes after startup so autostart settles). The interval is re-read every cycle, so a change from the Core settings panel applies without a restart. Each successful scheduled check replaces the plan; delayed or failed checks do not extend its TTL.

## Background Apply

`POST /api/apps/{appId}/update` **enqueues** the apply and returns as soon as it is accepted. The synchronous part is only the local validation above plus an `update_in_progress` rejection when an apply is already running for that app; the apply itself runs detached on the application lifetime token.

This is what makes the flow reload-safe. The request-scoped cancellation token used to flow into the docker operations, so a page reload or a Shell self-update mid-apply aborted the apply half-done.

Progress and outcome live on the app record, not in a client:

- `operationStatus: "updating"` is persisted for the duration — every client renders progress from it, and it survives reloads, second browsers, and the Shell restarting itself. It is the update operation's in-progress marker, separate from the actual runtime state: a successful apply of a *running* app ends at `started` when the post-update restart completes. A target with incomplete required configuration stays stopped and ends at `updated` with a completed outcome.
- Core records runtime `stopping` atomically with the update's stopping progress before invoking the runtime adapter. A confirmed stop settles runtime to `stopped` and clears stale health. A failed or cancelled stop settles the transition to `unknown` instead of claiming the app is running or stopped. Update progress never substitutes for runtime evidence.
- Completion flips the record (`updated`/`started`, or `failed` with `lastError`), so a reloaded page still learns the outcome. A post-apply single-app re-plan settles the app's verdict against its new base immediately instead of waiting for the next sweep.
- A record still marked `"updating"` at startup means Core stopped mid-apply: the boot sweep flips it to `failed` with an actionable "interrupted by a Core restart" error. It runs before autostart reconciliation, and skips any app whose apply is genuinely in flight.
- No update outcome is published to the notification inbox. An apply is always something the operator just asked for, and its result is already available through transient feedback and persistent diagnostics; there is no separate durable inbox entry. Core purges any `app-update-applied:` / `app-update-failed:` advisories left by earlier versions on boot.

`POST /control/v1/apps/{appId}/update` stays synchronous — the CLI's confirm-and-wait shape is the right one there.

## Shell UX

Manage application's Updates tab displays an applicable cached Core plan without rebuilding it on
entry. It shows installed/target version, check time, review classification, reported changes and
known permission additions. Check now explicitly rebuilds through the existing Shell plan handler;
Update and Review update delegate to the same queue/confirmation handler as Dashboard. Source/feed
and account editors remain available alongside the plan. The app’s Updates tab selects channels
from its publisher-provided feed index; it does not edit that index. Host settings retain reviewed
publisher migration suggestions and recovery, without a manual publisher/feed URL editor. A failed check stays incomplete rather
than current, mismatched base/digest evidence is not displayed as a fresh offer, and live source
explains its supported restart behavior. Download size and automatic-update policies are not
inferred. Dashboard retains all existing update entries.

After each app-record change, Shell re-reads the installed-app list through the shared Core event
stream. The same subscription resyncs after a reconnect or returning to the tab. Full-page and event
reads bypass the browser cache and share a request sequence: a late older response cannot replace
newer versions, runtime states, or update verdicts. Full refreshes still replace the app list when
the authenticated session changes. This applies to individual and bulk updates; Shell self-updates
additionally wait for their restart before reloading the page into the new assets.

Rows render from the app summary's `updateCheck` verdict, so the affordances survive navigation and reloads without re-probing:

- **routine** — Update checks the configured source again and applies the fresh routine plan by digest through Core's queue, without a confirmation dialog;
- **review-required** — the existing review path opens Core confirmation; there is no silent path;
- **check failed** — the problem icon after the app name carries the error;
- **applying** — active update progress appears beneath the current runtime/health status in the Status column, driven by `updateProgress` and `operationStatus`.

Individual and bulk update actions rebuild the plan before submission, so an earlier offer does not
pin the action to an older source head. A refreshed individual plan requiring review opens Core
confirmation. Bulk updates check each app in order, with Shell last; a candidate newly requiring
review is skipped with a review notice while the remaining apps continue. A fresh empty plan clears
the old offer without applying anything. Failed checks never fall back to an older cached candidate.

Package metadata shows the installed and available versions as `current → target`, including a
new build with the same version. Revision/build tooltips distinguish those builds. A verdict with
no target version leaves the installed version alone rather than inventing one. Active source or
workspace metadata keeps its source identity; package update information remains in its disclosure
and Manage. Update actions remain separate from version metadata.

Both version values are tooltip triggers, marked with a dotted underline rather than an icon, and spell out the exact revisions that version identifies — the reviewed source commit, each service's image digest — in full. The installed value carries its tooltip whether or not an update exists: a version string alone cannot separate two builds of the same version, which is exactly what a source app tracking a branch ships.

Update activity does not add a line beneath version/source metadata. The primary Status label
uses actual runtime state and applicable health; update operation progress occupies the line below it.

App actions > Check updates triggers or joins the fleet sweep. "Update all (N)" applies every routine verdict, leaving review-class ones on their rows; the Shell's own app goes last, because its apply restarts the Shell serving the page.

The toolbar and App actions menu disable Update all immediately on activation and show
"Updating apps…" throughout fresh checks and queue submissions. The action remains visible while
busy even when no routine offers remain. Completion or failure clears the local busy state;
repeat activation during the same batch is ignored.

An accepted update follows the existing queue/Core-confirmation flow. An explicit stale, expired or
digest-mismatch refusal before acceptance permits one fresh preparation and submission, using the
new classification. Already-updating, authorization and transport failures do not authorize replay;
neither do errors after acceptance. Manage reads the applicable cached pending plan for display;
Update, Check now and source/feed changes rebuild it. Progress needs no poll: every app-record
commit publishes a hint on Core's event stream, and the page re-reads the list from it.

### Update stages and check feedback

App records persist `updateProgress: { stage, changedAt, service }` and publish their ordinary event
hints as the operation moves through queueing, preparation, stopping, backup, installation, runtime
start and readiness. Docker reports downloading only when it actually pulls an image; local-command
setup reports preparation. Running apps retain `operationStatus: updating` until readiness finishes.
The terminal status remains `started` for a restarted app and `updated` for an app left stopped,
maintaining compatibility with existing Shell self-update waiters. `lastOperation` remains `update`.
Dashboard always keeps actual Running, Starting, Stopping or Stopped primary, composed with
applicable health; missing runtime observations show Unknown. Shell never derives lifecycle from
an arbitrary operation label. Active update phases `stopping` and `starting` show only Updating
beneath the primary status, without a service suffix. Other supported phases show Update queued,
Preparing update, Creating backup, Installing, Downloading or Checking readiness, with the reported
service when present. Queueing or preparation can coexist with Running; readiness checking can
coexist with a newly running runtime.
Terminal update outcomes add no row message or expiry timer. Only error/readiness-problem
toasts use the same app-state outcomes rather than treating installation as proof of readiness.
Readiness warnings retain affected service states and an addressable console-log action; problem
icons and Manage keep failure/interruption diagnostics. Healthy recovery clears the readiness warning.

Update-check tooltips distinguish never checked, no updates, and a failed attempt, and include the
last successful check time. A failed check keeps the found target visible and opens review; bulk
update skips failed verdicts. A fleet check with failures and no offers reports an incomplete check.

Core's detached updater does not expose download percentages or internal stages. Shell shows
installing, reconnecting and verifying based on live status reads. It confirms completion only when
Core is running and the accepted update operation reports completion. The progress line then
disappears immediately, with no terminal label or expiry timer, matching ordinary app rows.
A five-minute deadline yields an unconfirmed result, without claiming success. Failed Core
checks retain the previous offer only for the same installed version and release channel.

## System Apps

System apps (Shell, Telemetry, Marketplace) update through this same reviewed flow, gated on `host.admin` alone. Lifecycle operations are inherent to Core managing an app and are authorized on the endpoint, never by the manifest `capabilities` list — an app cannot opt out of being updated by omitting a token (see [Core App Shell](../core-app-shell/feature.md)).

Core startup never applies updates or silently migrates an existing app source. Distribution seeding installs the selected defaults and retries only retained pending installs; source changes use the reviewed migration flow. A Shell self-update briefly restarts the Shell serving the page; the apply survives the tab, so the UI warns, keeps the tab alive through the swap, and reloads into the new build — after two signals, in this order: Core's record settling the apply **and** the restart it hands off to, and then the page's own document URL answering again (the new server is listening). Settled means `"started"` after the post-update restart, `"updated"` when no restart is needed, or `"failed"` with an error. Core keeps `"updating"` throughout installation, runtime preparation and readiness. Shell also tolerates older Core versions that use an intermediate `"updated"` before starting the runtime. Both signals are needed because the enqueue returns before anything is torn down — the old Shell keeps serving its origin for the whole apply, so an origin probe on its own resolves immediately and reloads the old bundle. The record arrives on the event stream the page already holds (Core stays up across the swap), so no poll is involved; a `"failed"` record toasts the error instead of reloading, and a record that never settles — the deadline passed, the app was removed, or the page never saw the flip — leaves the operator on the working old page with a note to check the row and reload once the Shell answers. The [release publisher](../repository-release-model/feature.md) provides publication, selective builds and digest reuse; the reviewed update/source flows provide staged preparation and source migration. The separate [recovery and compatibility plan](../runtime-app-update-recovery/plan.md) tracks automatic rollback, Core version ranges and compatibility notices.

## Live Source Runtimes

A reviewed update does not apply to a **live source** runtime: an app whose selected runtime is a source artifact (`localCommand` in v1) running from the operator's own folder (a `source-override`, or the original folder install) with no recorded manifest URL. For these the manifest is the operator's own contract and is re-read, validated, and adopted on each start — there is no trust boundary to gate, so changes take effect on restart rather than through an update plan (see [Runtime App Marketplace](../runtime-app-marketplace/feature.md), "Live source").

Core reports this on the app summary as `live: true`. Clients mark the runtime **Live** and hide the Update affordance; it returns when the operator switches to a compiled (Docker) runtime. When no explicit manifest reference is supplied, `update-plan` for a live source app is refused with `update_live_source_runtime` instead of re-reading and validating the (possibly mid-edit) folder manifest. Passing an explicit `--manifest` path or URL remains available as an escape hatch for an out-of-band comparison. A URL/publisher install is never live source: its code may run live, but its manifest **contract** is still reviewed on change.

## CLI

```bash
hosty apps update-plan <app-id> --manifest apps/demo-app
hosty apps update <app-id> --plan-digest <digest> --manifest apps/demo-app
```

## Failure Behavior

Failed updates leave enough state for diagnosis and retry. Runtime state and app data are not deleted automatically. Restore uses normal app backup restore behavior.

## Release feed acceptance

The repository's apps publish complete digest-pinned releases through the
[publisher workflow](../repository-release-model/feature.md#first-publication-and-existing-installations).
Canonical daily/stable indexes and catalog defaults are public; publisher-defined names and defaults
remain generic. Source selection does not itself update or downgrade an installed application.
A completed development Return retains its journal for recovery but no longer blocks an explicit
feed source review. An old folder-install path is historical when the installation now has a URL
update source. Active development, local overrides, folder-only installations and private source
grants remain protected; missing or inconsistent development journals fail closed for that app.
Suggestion collection skips an unavailable journal without hiding other installations or batch recovery.

Managed sandbox acceptance uses separate accounts, normal password login and Core-assigned app
origins. An unavailable image yields pending-publication with no actionable offer while the installed
app keeps running. A two-service app updates from 1.0.0 to 1.1.0 with a new web digest and the previous
backend digest; Core's reviewed plan changes only the web artifact, and both resulting services are
healthy with exact artifact locks. Separate Shell acceptance preserves a stopped installed 1.1.0
when switching to a feed offering 1.0.0, completes Core-owned source confirmation and preserves the
old binding when confirmation is cancelled. Only the disposable test Shell receives the source
permission needed for that trial. Core Finish removes the owned processes, containers and data.

The [native acceptance matrix](https://github.com/alex-de-haas/docker-host/actions/runs/41801218739)
also passes paired Core/CLI replacement and frozen recovery on Windows x64, Linux x64/ARM64 and
macOS ARM64. The separate [recovery and compatibility plan](../runtime-app-update-recovery/plan.md)
retains D2, D4 and D5: app-data rollback and compatibility policy are not delivered by release feeds.

## Testing Expectations

- App-authenticated routine updates succeed without a Core confirmation request; callers without
  `apps.install` remain denied. New required/optional permissions and non-routine runtime changes
  return `approval_required`, and queued updates do not restore revoked required grants.


- An otherwise up-to-date running source app with an unmaterialized installed pin reports an error
  with both revisions and checkout-wide restart blockers; checking preserves files and processes,
  a successful restart clears the error on recheck, and stopped apps remain eligible for normal start.
  Cover Stop during a delayed manifest probe and a failing Git status after a confirmed HEAD mismatch.

- **Plan and classification** — change detection per contract category, `requiresReview` routine/review split (including `role: system` escalation and a cross-repository `image` move), `updateAvailable` treating `->unknown` as "cannot tell", and plan-digest stability across a rebuild.
- **Apply** — digest mismatch, expiry, and stale-base rejection; verbatim consumption of the cached plan; `update_in_progress`; the interrupted-apply boot sweep.
- **Core-owned settings** — host-port overrides and local browser names survive apply and a fresh check after recreating Core reports no phantom update; removal of ordinary app settings still requires review.
- **Retired native preferences** — the first same-version manifest removal requires review; retained migration values do not reappear in update availability or runtime-switch changes after apply/restart. The same keys in unrelated apps and subsequent schema changes remain reviewable.
- **Shell self-update wait** — the page stays put through `"updating"` and through the intermediate `"updated"` while the restart is still to report, settles on that restart's `"started"` (and on `"updated"` when no restart is coming), reports a `"failed"` record with its error, treats a failed read as no outcome at all, and gives up on its deadline (and when the app is gone) without reloading.
- **Fleet check** — availability projected into summaries (target version and revisions alongside the verdict, and nothing named for a probe that did not resolve), live-source apps skipped and an earlier verdict suppressed, per-app failures captured without failing the sweep, an app with no update source reported as an error rather than as up to date (and cleared by a plan from an explicit manifest), per-app timeout recorded as that app's error while the rest of the fleet still completes, shutdown not recorded as timeouts, single-flight joining, and the finish announced only once the run no longer reports running.
- **Version metadata** — the target version shown whether or not it advances, and nothing shown when the verdict names no version; installed revisions read from the app record alone, so the tooltip stands without an update.
- **Check diagnostics** — unresolved images name the candidate service and reference; returned plan
  errors and exceptions both contribute to the fleet failure count. A tag published after its
  manifest clears the error on recheck, preserves the installed version, and replaces the retained
  offer only after a successful probe.
- **Digest resolution** — reference parsing (Docker Hub defaults, `library/` normalization, host detection) and rejection of references that cannot be turned into a URL unambiguously; bearer-challenge handling with token reuse and one re-challenge when a cached token stops working; the hash-the-manifest path when the digest header is absent; fallback to the docker CLI on every unclean answer (auth, redirect, malformed digest, transport failure); cancellation propagating rather than being swallowed as a fallback.

Digest resolution is covered offline against a stub transport — the suite must not depend on reaching a registry. Agreement with `docker buildx imagetools inspect` on real registries is verified out of band when the resolver changes.

- App-list refreshes — an older full-page response cannot overwrite an event-delivered update;
  an older event response cannot overwrite a newer full-page read; versions, source revisions,
  runtime state, and update verdicts move together, including multiple apps updated in one batch.

- Restart regression coverage recreates Core services over the same data directory, checks offline
  Docker and same-version local-command source updates, exact-plan apply and consumption, original
  TTL, disabled scheduled checks, changed bases, malformed snapshots, owner-only files, removal,
  retained failures, pruning, and unresolved git probes after restart.

- Update-stop tests cover atomic runtime/progress publication before the adapter, a confirmed stop
  clearing stale health, and failed/cancelled stops settling to Unknown without claiming success.
- Update-feedback tests cover real download callbacks, continued updating through readiness, healthy
  completion, synchronous failure, retained offers after failed source/registry checks, and recovery.
- Core availability tests cover retained results and timestamps, successful recovery, and rejection
  of a retained offer after the installed version or release channel changes.
- Shell tests cover actual runtime/health status above active update progress, generic Updating for
  stopping/starting phases, specific other phases and optional service, absent terminal row labels
  and timers, unknown/failed/empty checks, and bulk-update exclusion of failed, review-required,
  expired and already-updating offers.
- Update actions recheck an older offer before their first submission, route fresh review-required
  changes to Core review, and never apply an older candidate after a failed check. Bulk checks each
  candidate sequentially with Shell last and continues after a skipped or failed app; definite
  pre-acceptance stale refusals permit one rebuild while uncertain or accepted mutations never replay.
- Shell distinguishes installed-but-unready updates from successful readiness: a terminal warning
  names affected services and opens logs, while persistent details survive page reloads. A separate
  available update remains visible; healthy recovery clears stale readiness feedback.
