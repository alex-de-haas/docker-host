---
created: 2026-09-30
updated: 2026-12-30
summary: Per-app permission reviews and a host-wide Security overview of Core permissions, provider roles and their installed-app holders.
components: [apps/shell, apps/core, packages/app-sdk]
---

# App Permission Management

Administrators manage an installed app's permission declarations and optional choices from the
Permissions tab in its existing settings panel. The tab is hidden when there are no declarations,
grants or provider roles; retained access remains reachable after declarations are removed.
It distinguishes effective access from accepted declarations and the currently
observed manifest, with descriptions, technical identifiers, additions, removals and transitions.
The settings panel displays required and optional access read-only in separate compact groups.
Each row shows the exact permission code on the left and a status icon and text on the right.
Hovering over or focusing an underlined code shows Core's description in a tooltip. Clicking or
tapping the code opens the same description. Codes without a distinct description appear as plain
text. Manifest additions, removals and transitions remain visible below the code.
Manage uses bordered row groups with readable status shapes and a separate confirmed provider-role
list. Reads are scoped to the visible section; errors retain their cause and prevent starting a new
review until refreshed. Its **Review permissions**
button opens Core's isolated page for every app, including Shell itself. Required access is not an
optional toggle. Core checks only rights already granted to this application; new optional rights
default off. The user can select or revoke optional rights only on that Core page.

## Observation

Core initializes permission observations at startup, then refreshes affected apps after Core registry
mutations or installed-manifest saves. Registry notifications with unchanged permission/source/runtime
inputs do not reread manifests. The permission observer has no periodic manifest sweep. Dashboard
reads cached structured `permissionState`; a source/installation/permission identity mismatch suppresses
old observations. Explicit administrator `GET /api/apps/{id}/permissions` reads fresh manifest bytes.
Changed observations publish `app.changed` events; these browser hints do not trigger observation.

Selected live manifests use shared, non-recursive filesystem subscriptions. The observer watches the
source directory entries needed for the selected file and the source root's parent, not entire
repository contents or every ancestor up to the filesystem root. It coalesces events for 150 ms and
handles writes, atomic replacements, deletion and recreation. An absent configured checkout is watched
before its first clone while observation retains the installed contract. Once observed in this Core
run, a disappearing checkout remains stale until it recovers. Replacing directories re-arms their
watchers even if the replacement already exists. Watcher errors/overflow invalidate affected consumers
and recreate subscriptions; creation failures and busy lifecycle locks retain per-app work with bounded
retry backoff. Idle healthy apps have no retry timer. Source/runtime changes rebind subscriptions;
removal and shutdown dispose them. Fresh reads after file events bypass the parser's file-stamp cache.

Development profiles use the effective local override, materialized source checkout or original
local install source. Locked profiles use the installed manifest; remote newer releases remain an
update-review concern. Missing or invalid sources retain grants and last verified information and
report unknown/stale state. Reads never adopt manifest fields or change grants.

Missing required access produces the actionable red "Required permissions need approval" problem,
which opens Permissions and contributes to Dashboard's attention count. For administrators, the
Dashboard row offers **Review Access** ahead of Start/Stop when known required permissions are missing.
An available **Update** takes precedence; **Review Access** remains available in the row's action menu.
Both access actions open Core's isolated permission review directly in a new window or tab.
Existing lifecycle progress, cancel-start, restart, diagnostics and configuration actions retain their
priority. Optional-only changes and unknown/stale observations do not promote the access action.
Confirmed permission changes refresh through the existing app event stream.
Unknown required and optional
names produce an amber compatibility warning: update the app or Core; ungranted access may leave
features unavailable. Ordinary Core review remains available for known permissions in the same manifest. Missing or unsupported required
permissions never block start, restart, autostart, runtime switching, or retained workloads.
The observer reports permission state without stopping applications. An unreadable manifest marks
running-app state as `stale`, retaining verified declarations and the read error.
A later successful observation clears that error. Privileged API calls still require current grants.
Disabled or unsupported optional permissions do not block execution. Declaration-only changes do
not produce a red problem. Unconfirmed provider roles
are listed separately and require the existing app update review.

## Confirmation

The existing installation transport accepts `permissionsAppId`. A delegated app can target only
itself. For another app, Shell opens the Core-owned `/install/permissions/{appId}` page.
The direct Core operator interface can target any installed app. Core loads the candidate and
binds its review to installation time, permission revision, source/runtime identity and manifest digest.
Preparation and application bypass the parser cache when verifying the complete digest.

The submit request carries settings and autostart, without permission selections. Legacy or hostile
`optionalPermissions` JSON fields are ignored. Checkbox defaults come exclusively from Core's
persisted grants in the reviewed plan, including a previously granted required right that becomes
optional. The isolated Core page displays required permissions, optional choices, transitions and removals. Only its authenticated
administrator decision with a session-bound single-use nonce authorizes changes. Apply rechecks the
candidate under the app operation lock and rejects stale reviews.

In active [development mode](../app-development-controls/feature.md), the same page shows the
live manifest path and runtime. It binds the decision to the active development operation as well
as the reviewed manifest. An interrupted transition blocks preparation and application. Leaving
and re-entering the same workspace invalidates an open development review.

An administrator can approve required permissions and change optional choices without publishing
or restarting the app. Core stores the temporary grants with the effective permissions in one
registry write. The same workspace can retain still-requested grants on restart. A different
workspace and the installed package receive none of those additions, even when the package
declares the same optional permission. Revocations and reviewed removals persist on Return.
An additive review keeps existing runtime consent for the same workspace across restarts.
Permission review does not approve additional provider roles or host access.

Accepted required/optional declarations, effective grants and a new permission revision are persisted
together. No install, build, restart, unrelated manifest adoption or provider-role approval occurs.
Existing provider token/introspection and queued-update revision checks enforce revocation and stale
update rejection. Legacy null declarations use effective grants as their baseline; observation alone
never grants or revokes access. Startup cleanup and registry writes remove unsupported grants,
retain declarations for diagnostics and invalidate old permission reviews by changing the revision.

Shell refreshes permission state and app summaries when focus returns from Core and offers an
explicit Refresh button. It holds no editable permission draft and submits no choices. Closing the
confirmation window alone is not success; Core reports the decision and applies confirmed changes.
Updated grants drive the existing embedded-app iframe policy. Harness uses Core's
`reviewAvailable` capability for accurate dictation guidance, including legacy installations.

Core exposes `/install/permissions/{appId}` as an administrator recovery entry point. It works
without the target app or Shell running and forwards to the normal Core-only confirmation page.
Unknown names remain visible on the Core confirmation page, including removals from older manifests.
Approval stores declarations but filters grants to the current permission catalogue. A later Core
that recognizes a previously unknown required name reports missing access and requires a new review;
installation, update, observation and restart never infer a grant from an accepted declaration.

## Verified Acceptance

The 2026-10-02 optional-default correction passes 35 Core tests with `dotnet test
apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj --artifacts-path
/tmp/hosty-removal-build --no-restore --filter 'FullyQualifiedName~Optional|FullyQualifiedName~InstallationApproval'
--verbosity quiet`. This includes app-token HTTP attempts to preselect optional rights through
both request transports, install/update/review defaults, preserved grants and Core-form grant/revoke.
`npm run test --workspace @hosty-sdk/app` passes 143 tests; Shell's corresponding workspace test
passes 177 Node and 71 component tests; Marketplace passes 104 tests. Core and SDK builds pass;
Shell and Marketplace production builds pass from isolated copies under `/tmp/hosty-removal-web`.
The Shell component tests cover read-only grants, Core navigation for itself and other apps,
blocked-popup fallback and focus refresh. No live browser deployment or Core restart is part of
this correction. Existing feature versions remain Platform 0.117.0, Shell 0.92.0 and SDK 0.19.0.

On 2026-10-02, seven observer regressions cover missing/invalid live manifests with and without a
prior observation, recovery, strict start/restart refusal, and a busy real lifecycle operation.
Before the correction, five failed and the two launch-refusal cases passed; after it, all pass.
The related suite passed 84 tests with:

```sh
dotnet test apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj \
  --artifacts-path /tmp/hosty-removal-build --no-build --no-restore \
  --filter 'FullyQualifiedName~Permission|FullyQualifiedName~StartAutostartAppsAsync|FullyQualifiedName~ApplyRuntimeSwitch' \
  --verbosity quiet
dotnet build apps/core/src/Haas.Hosty.Core/Haas.Hosty.Core.csproj \
  --artifacts-path /tmp/hosty-removal-build --no-restore --verbosity quiet
```

The final Core build succeeds. Documentation-index, version-consistency and whitespace checks pass.
This verification uses isolated stores and fake runtime adapters; no live workloads were restarted
or stopped. The existing platform feature bump remains 0.117.0.

On 2026-09-30, the owner confirmed the remaining real-installation checks: cancelling the Core
review preserves effective access, and revoking/restoring Harness speech permission updates the
interface without a page reload. This completes the permission-management acceptance plan.

Earlier Core-managed browser checks verified live/legacy manifest drift, isolated confirmation,
Dashboard warning removal and iframe microphone policy refresh without restarting Harness.
Automated coverage includes 2,233 passing Core tests (four environment-gated integrations skipped),
a final 46-test permission/installation/provider run, 177 Shell node tests, 40 Shell component tests
and 132 App SDK tests. The combined Harness changes pass 452 tests. Affected builds and lint pass;
Shell retains two pre-existing navigation warnings.

## Mixed operations

`apps.sources.read` permits repository-document and workspace-document reads as the current
administrator. `apps.sources.full` retains source operations and is the canonical name of the
legacy `apps.sources` manifest alias. Startup migrates persisted declarations and grants before
removing unsupported grants; unchanged source authority does not require a new review.

Personal account and Git identity management requires `sources.connections`; `apps.sources.full` permits
only selection/use and source operations. Shell declares connection management as optional, so a
manifest edit cannot silently grant it or make public management unavailable.

Private-source installation/update requests require `apps.install` plus either `apps.sources.full` or
`sources.connections`, including
retaining or removing existing private bindings. Current connection ownership and Core confirmation
still apply. Cached plans cannot bypass these checks; submission and execution recheck both grants.
Core's host-wide telemetry scrape requires `apps.read` and `core.read` even for system apps.

## Shared setup notice

The SDK provides `readOwnPermissionNotice` on the server, `permissionNotice` and
`requestPermissionReview` for framework-neutral clients, and `MissingPermissionsNotice`
for legacy React consumers. [HostyOverlay](../hosty-overlay/feature.md) combines identity and
required-setup readiness in Shell, Harness, Marketplace, Plans, Demo App and Telemetry UI. It blocks
missing required setup for ordinary users with an administrator-configuration explanation and no
action buttons; only administrators receive details and the Core review action. Existing notice
endpoints remain compatible. The app service credential stays server-side.
Only administrators see actionable notices. Missing known required names open Core review;
unsupported required names explain that the app or Core needs updating in a non-blocking warning.
Mixed known/unknown requirements retain the review action for missing known access. Optional-only declarations never trigger a notice. Legacy notice dismissal lasts until reload;
the root overlay remains blocked for missing known required access; unknown names alone do not hide app content.

Standalone review opens directly from a click. Embedded apps ask Shell with
`hosty:request-permission-review`; Shell checks the sending window and origin and derives
the app id from its mounted frame. Claimed ids and URLs in the payload are ignored. Shell
keeps a clickable fallback if the browser blocks the popup. Focus and pending polling refresh
state after review. Denial leaves the installed app running with the same grants.

## Launch authority

Core permissions are never minted from required or optional declarations at launch.
Local and Docker runtime environment builders inject an app service token identifying the
app; that token is not a permission grant. Core's management/provider/skills APIs
read persisted grants on each call. App identity authenticates the user and app separately.
Runtime mounts come from approved stored bindings and the mount path policy, not from
`corePermissions`; declaring `apps.configure` adds no mount. Provider provisioning uses
confirmed capabilities. Shell's iframe sandbox and microphone policy use persisted grants,
not manifest declarations. Local-command runtime and explicitly approved host mounts retain
their existing host access; Core permission names are not an OS sandbox.

## Host-wide overview

Settings → Security → App permissions (`/settings?tab=security&section=permissions`) lists every
known Core app permission and consent-bearing provider role, descriptions and installed-app holders
with icons and names. Entries without holders remain visible. Search matches identifiers,
descriptions, role type, app names and app IDs. The table scrolls horizontally in narrow content areas.
It is read-only; per-app changes retain the existing Core confirmation flow.
Holder icons use the standard lifecycle projection: live-source URLs require revalidation, while
locked app versions retain their versioned asset URLs.

`GET /api/apps/permissions` requires an administrator, and app-mediated requests additionally require
`apps.read`. The uncached response uses Core's permission catalogue and consent-role catalogue;
holders come from persisted `GrantedCorePermissions` and `ConfirmedRoles`, regardless of whether
an app is running. Required/optional declarations, unsupported names and the manifest system label
never create holders. The legacy `otlp-collector` declaration appears separately as provisioning,
with an explanation that it is not a confirmed provider role or Core permission. User roles and
per-assistant MCP access remain separate settings.

Shell refreshes when returning to the window, when the app-list snapshot changes, and on Refresh.
Same-version metadata and legacy provisioning changes also refresh the holder lists.
Loading and failed reads remove the previous table, so an error cannot present stale grants as
current. Ordinary users cannot reach the tab or read its endpoint.

The 2026-10-10 overview completes its bounded plan. Core Extension Model's remaining delegation,
lifetime, provider-identity and UI consequence work is assigned by
[vision decision 31](../../vision.md); the overview does not imply completion of those contracts.

Verification on 2026-10-10:

- `dotnet test apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj --artifacts-path
  /tmp/hosty-permission-overview-build --no-restore --filter
  'FullyQualifiedName~AppPermissionOverviewHttpTests|FullyQualifiedName~EndpointAuthorizationHttpTests|FullyQualifiedName~AppManagementHttpTests|FullyQualifiedName~InstallationApprovalStoreTests|FullyQualifiedName~Provider'
  --verbosity quiet`: 147 passed. The test runner needed local socket access outside the filesystem sandbox.
- `npm run shell:test`: 182 Node tests and 195 component tests passed.
- `dotnet build apps/core/src/Haas.Hosty.Core/Haas.Hosty.Core.csproj --artifacts-path
  /tmp/hosty-permission-overview-build --no-restore --verbosity quiet` and `npm run shell:build` passed.
  `npm run shell:lint` passed with the two existing Shell callback/navigation warnings.
- A separate Core-managed Shell used normal first-administrator setup and browser password login.
  Its Security deep link showed all 23 entries; searching Hosty Shell showed its 13 required grants,
  while optional ungranted permissions remained unassigned. Refresh and the visible table were checked.
  Role holder/revocation and non-admin denial cases are covered by HTTP/component tests; no broad
  browser/OS matrix was run for this page.
- Versions: platform 0.127.0 → 0.128.0; Shell 0.97.4 → 0.98.0. No version change in other artifacts.

## Testing Expectations

The 2026-10-29 compatibility follow-up passed 345 Core tests using
`dotnet test apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj --no-restore --filter 'FullyQualifiedName~Permission|FullyQualifiedName~WorkspaceManifest|FullyQualifiedName~InstallationApproval|FullyQualifiedName~AppManifestService'`.
The SDK passed 701 tests with `npm run test --workspace @hosty-sdk/app`; the affected Shell component
suite passed 47 cases and `node --test apps/shell/test/app-problems.test.mjs` passed 25.
Core, SDK, Shell and Harness web builds passed, as did targeted Shell lint, documentation,
version and whitespace checks. `npm run test:integration -- shell` passed on macOS arm64 with
Docker, ordinary password login, SSE recovery and verified removal of the managed child resources.
The authorized ordinary-data trial restarted the existing workspace Core, Harness and Shell
successfully; Harness retained its selected workspace and cleared the obsolete-permission failure.
No automatic stopping policy, migration of old sandboxes or new permission aliases were added.

- Keep the host-wide overview complete with zero-holder entries; cover persisted permissions/roles,
  declaration-only requests, legacy collector labeling, revocation and administrator/app-grant gates.
- Preserve the lifecycle asset-cache policy for live-source and locked app icons.
- Cover search by app and description, loading/error/retry, stale-response cancellation, focus/live
  app-list refresh (including same-version provisioning changes) and denied direct navigation for ordinary users.

- Assert idle running apps and unrelated registry writes retain the same observation beyond five seconds.
- Verify installed-copy saves, install/removal, grant changes and source rebinding update affected apps only.
- Exercise real filesystem events for same-stamp atomic saves, missing/invalid files, directory replacement,
  initial checkout materialization and recreation; re-arm failed watchers and dispose unused subscriptions.
- Observe live edits without restart; retain installed-release behavior and recover from invalid sources.
- Keep running apps alive through missing/invalid manifests, including the first observation;
  expose stale/error state and recover without restart. Launch still rejects unreadable contracts.
- Hold a real lifecycle operation open and verify an observation pass skips it, checks other apps,
  and retries the retained invalidation after its lock is released.
- Verify that known and new codes appear verbatim, descriptions come from Core on hover, focus
  and tap, and codes without a description have no empty or duplicate tooltip.
- Cover legacy declarations, additions, removals, required/optional transitions and optional revocation.
- Exercise the active development page, approval, denial, stale decisions and interrupted transitions.
  Verify temporary grants across restart, workspace replacement and package Return.
- Reject stale installation, source, runtime, revision and full manifest changes, including unchanged
  file stamps; reject replay, foreign callers and non-administrator browser access.
- Assert permission-only application preserves unrelated app state. Start apps with missing or
  unsupported requirements, retain them after revocation, and deny privileged calls with
  `app_permission_required` until explicit approval; never infer grants from declarations.
- Test cleanup idempotence, preserved declarations, stale reviews and Core-only recovery without Shell.
- Verify Dashboard severity/action/count semantics and read-only Shell grants, empty/unavailable
  states, Core navigation for Shell and other apps, blocked-popup fallback and return-focus refresh.
- Reject caller-selected defaults across installation, update and permission review; existing
  grants remain checked, new rights start unchecked, and only the Core form can grant/revoke them.
- Exercise Core-managed browser navigation, isolated confirmation, iframe policy changes and narrow
  layouts; do not infer runtime acceptance from a successful build alone.
