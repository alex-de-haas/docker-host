---
created: 2026-09-18
updated: 2026-12-29
summary: A shared install dialog for Marketplace and Shell, with final authorization on a separate Core-origin confirmation page.
components: [packages/app-sdk, apps/marketplace, apps/shell, apps/core]
---

# App Installation SDK And Core Confirmation

## Installation Ownership

Marketplace and Shell mount the same `InstallDialog` from `@hosty-sdk/app/install/react`.
Marketplace supplies a feed source; Shell accepts a manifest, directory or URL. Neither uses a
Marketplace-to-Shell installation message. The default dialog prepares the selected source and submits defaults immediately. Runtime,
automatic startup and permissions are chosen on the separate Core-origin confirmation page;
app settings, source/channel and mount editors are absent from that page. Custom authorized
clients retain configuration inputs.

The SDK provides three independent entry points:

- `/install`: typed request client and `InstallationFlow` for custom UIs, without React/Next.js.
- `/install/react`: `useInstallation` and the self-contained accessible native-dialog component.
- `/install/server`: an app-local route adapter forwarding only installation request operations,
  with separate app service and user identity credentials and same-origin mutation checks.

The server adapter accepts an explicit trusted `publicOrigin` for frameworks that expose an
internal request URL. Marketplace supplies Core's `HOSTY_PUBLIC_ORIGIN_HTTP`; forwarded-host
headers do not authorize browser requests. Without a configured public origin, the adapter also
accepts an exact Origin/Host match when the browser supplies `Sec-Fetch-Site: same-origin`.
This supports direct Core-managed local endpoints when Next reconstructs the request URL with
`localhost` but Shell opens `127.0.0.1`. Host alone, same-site metadata, opaque origins and
forwarded headers cannot authorize that fallback; configured public origins remain authoritative.

Core exposes create, submit and status operations under `/api/installations` for authenticated
operator clients, and `/api/internal/apps/{appId}/installations` for delegated app callers.
The app transport requires a currently enabled administrator and the installed app's approved
`apps.install` permission for installation, update and removal requests. An app can request review
of its own permission declarations and optional grants with `permissionsAppId` without that grant.
Shell uses app service and user identity credentials through its server, with the same permission
checks as other apps. Custom app clients use the SDK server adapter.

## SDK Dialog Presentation

The SDK-owned native dialog uses the shared platform cell mark, scoped local fonts, theme-aware
cards/fields and ink actions with lime interaction/focus. Preparation and execution display labelled
animated progress with a static reduced-motion form. The Core-window step retains its explicit
confirmation link when a popup cannot open. Installed is the installation result; it does not imply
that configuration is complete or that the app is running. Source freezing, cancellation, uncertain
submission and original-request retry retain the same installation state machine.

## Manifest Permissions

`corePermissions` is an optional array in `app.0.1`. The currently wired app-delegated operations use:

| Permission | App-delegated authority |
| --- | --- |
| `apps.skills.read` | Read agent skills published by installed apps |
| `apps.install` | Apply routine updates; prepare other installation/update/removal requests for Core confirmation |
| `apps.sources.full` | Session worktrees, local Git operations and session pull requests with the acting administrator's Git account |
| `apps.sources.read` | Repository documentation and workspace document changes, with current administrator and private-source ownership checks |
| `providers.speech-to-text` | List and use all confirmed speech providers |
| `providers.assistant` | List and make user-attributed requests to all confirmed assistant providers |

`optionalCorePermissions` adds separately selectable offers, unchecked on install. Required and optional
sets are disjoint. Core stores both reviewed declarations plus effective grants and a revision. Optional
changes use the same confirmation page and reject stale reviews; Shell exposes the review in app settings.
Removed declarations revoke grants, unchanged accepted optional choices survive updates, and moving an
optional declaration to required needs review. See [Provider consumption](../provider-consumption/feature.md).

The legacy manifest name `apps.sources` aliases `apps.sources.full`. Core normalizes declarations and
grants before unsupported-grant cleanup at startup, preserving accepted authority without a new review.
The read permission conveys no workspace mutation, connection selection or source-file authority.

New installs and updates retain unknown names as compatibility warnings without granting them.
Empty, whitespace-padded and duplicate entries remain invalid. Core review explains that the app
or Core may need updating and that some features may not work. Core removes unsupported persisted grants at startup and on
registry writes, preserves their declarations and changes the permission revision when removing grants.
The catalogue also recognizes `apps.read`, `apps.logs`, `apps.notifications`, `apps.lifecycle`,
`apps.configure`, `core.read`, `core.update`, `core.lifecycle`, `core.configure`, `core.logs`,
`users.read` and `users.manage`; their management-API integration remains tracked in the
[local browser origins plan](../local-browser-origins/plan.md). These are distinct from lifecycle UI
`capabilities`, platform `provides` slots, and external-client OAuth/MCP scopes.

Core records the approved set as `GrantedCorePermissions` on installation and reviewed update.
Live-source projection, restart, runtime switching and manifest backfill preserve that stored
set; editing a source manifest does not grant new permissions. Update plans include additions and
removals. Routine updates requested by authorized apps use the queued apply endpoint without a
confirmation popup. The queued update path, including MCP callers, refuses additions with
`approval_required` and preserves existing grants without restoring revoked required rights.
App callers cannot use it for non-routine manifest changes; these retain Core review.
After accepting confirmation, Core applies the reviewed update in the background. Explicit local control-secret
operations remain trusted operator operations.

Live-source apps can review an explicit manifest path to approve permission changes. These plans
survive list reads and fleet checks without becoming automatic update offers. A source change
between review and apply invalidates the plan.

Confirmed `provides: ["assistant"]` roles are persisted separately as `ConfirmedRoles` and exposed
through app summaries. Install plans include `requestedRoles`, `permissionDescriptions` and
`roleDescriptions`; update plans include `currentConfirmedRoles` and `targetRoles`. Additions require
confirmation exactly like permission additions. Source projection never confirms a role.
See [assistant provider permissions](../assistant-provider-permissions/feature.md).

## Required Permissions And Runtime Lifecycle

Missing or unsupported required permissions do not block start, restart, autostart, runtime
switching or retained workloads. Privileged API calls check current grants independently of runtime
state. A source manifest can declare new requirements without acquiring their authority; changing
runtime preserves the approved set and still requires explicit review to grant those permissions.

The permission observer initializes at startup, then responds to relevant Core mutations and selected
live-manifest file changes. It reports missing or unsupported requirements without stopping services.
Unreadable manifests produce stale observations for running apps, retaining the last verified
declarations and read error. Busy lifecycle operations retain per-app invalidations for bounded retries
without rereading other apps. Explicit review and application verify fresh manifest bytes. Optional
permissions, including unsupported names in an installed manifest, do not block execution. See [App permission management](../app-permission-management/feature.md).
Shell shows unsupported requirements separately from missing approval; only supported requirements
can be approved. Direct Core navigation to `/install/permissions/{appId}` prepares a review without
running Shell or the target app. It requires an administrator cookie on Core's isolated origin,
then uses the ordinary nonce-protected confirmation page; visiting the URL grants no permissions.

## Trusted Confirmation

Removal uses the same request/submit/status flow with `removeAppId` and optional `removalOptions`.
Preparation binds the installation identity and initial cleanup options. `deleteRuntimeState`
defaults to true; `deleteData`, `deleteBackups`, `deleteSource` and `ignoreRuntimeErrors` default to
false. Shell prepares only `removeAppId`, leaving these defaults to Core. Explicit API/CLI options
remain supported, including a false `deleteRuntimeState`; a short runtime-state explanation
reflects and preserves that flag rather than offering another checkbox.

The isolated Core page shows the requester, target ID/name/version, a short runtime-state
explanation, stop/removal warning, permanent deletion warning and advisory dependency/publication
impact. It also shows the active-Shell availability warning and recovery hint when applicable.
The first step offers one **Delete all app data** checkbox, initially unchecked. Keeping data
preserves settings, secrets, cache, backups and managed source for reinstallation. Checking it
requests removal of the entire app folder (including logs and other local files), Hosty backups
for this app and both current and legacy managed checkouts. Source appears in the summary only
when a managed checkout exists. Advanced options contains Ignore runtime errors, which is
incompatible with full removal. A request that explicitly preserves runtime state cannot delete
the folder. Caller-supplied cleanup flags never preselect full removal.

Continue always rechecks impact and source facts for the same installation. The second step lists
what Hosty deletes and keeps. Edit choices returns to the prefilled first step and invalidates the
previous confirmation. Only Confirm removal submits the reviewed choice. The digest and audit
include the distinct full-folder decision. Legacy API and CLI flags retain their granular meaning
even when all three cleanup flags are true.

Both steps show a spinner and a status message while submitting. The page blocks repeat actions
and preserves the submitted button and options. Core consumes the page nonce before starting
the review and issues a new nonce for the result. A stale nonce or digest cannot approve or change
options. Legacy decisions without either review field retain their frozen prepared choices.
App submit payloads cannot change cleanup flags.

Full removal requires verified runtime shutdown. Core checks managed directory boundaries and
does not follow links to external data. The registry lock fences state and secret writes through
folder deletion. Incomplete cleanup is reported as a failure. Files already removed are not restored.
Source deletion has no file count or byte limit. The second step warns about uncommitted changes
in the managed checkout and allows confirmation. Core rechecks source and workspace facts under
repository admission before deletion.
Combining source deletion with ignored runtime errors or unverifiable source paths keeps
the choices editable and shows a warning. Core withholds the confirmation action and revalidates
the requesting app/user grants and checks the installation identity under the target lifecycle lock
immediately before removal. Missing, reinstalled or changed targets require a new review. Audit
events include the reviewed cleanup choices. See [source protection](../app-prototype-workspaces/feature.md#source-protection-during-removal-and-selection).

App credentials cannot invoke `POST /api/apps/{appId}/remove` directly, even with `apps.install`.
Shell's Dashboard, Manage and administrator-only Apps Uninstall open Core confirmation directly,
without a preliminary Shell cleanup dialog, and wait for successful execution before reporting
removal. Denial leaves the target and selection intact; popup fallback, visible errors and
original-request recovery remain available. Trusted operator sessions and the local CLI
control-secret route retain direct removal, including cleanup of retained data for an already absent
application.

A request starts as `draft`. Submit freezes caller-supplied settings and an optional autostart
preference, then changes it to `pending`. Omitting both uses defaults and retained configuration.
Core confirmation offers the frozen manifest's supported runtimes and automatic startup. Changing
runtime renews the review and nonce from cached manifest bytes, without re-fetching the feed.
Callers reserve a confirmation window synchronously in the Install gesture and pass
`confirmationWindow` to the default dialog. The SDK opens `/install/confirm/{id}` in a top-level window; a visible link is available when a
popup is blocked. The page displays the target, version, source, requester, provider roles and Core permissions.
Update review includes version/runtime changes, backup outcome, safe settings schema deltas and
actual manifest changes. Permission badges compare previous declarations, separately from
missing effective grants; older baselines are explicitly unavailable. Secret values are absent. Direct host-command installs carry a warning.

Shell allows confirmation popups to escape the iframe sandbox only when Core's app summary
reports a persisted `apps.install` grant. Workspace, settings and panel surfaces
use the same policy; ordinary apps retain sandboxed popups. Missing grants remain restricted,
and a changed sandbox policy remounts the frame.

Approved work continues on Core's application lifetime token. The requesting app polls for
completion or failure. For removal, the confirmation window shows progress throughout execution
and refreshes its authenticated GET every two seconds. Success and cancellation attempt to close
the window. A failure stays visible. Other workflows attempt to close on acceptance of either
decision. A manually opened tab retains a readable result if the browser refuses to close it.

The content security policy permits a fixed, hash-pinned form script only on the pending removal
page and a fixed closing script only on responses that attempt to close the window. Native form
submissions work without JavaScript. Other review pages remain script-free. Closing the window
does not reconnect the app to Core through `window.opener`.

The decision requires the requesting user's current administrator browser session, a nonce issued
only to this Core page and bound to that session, and a same-origin form submission. App tokens,
full-role bearer tokens and the ordinary CSRF token do not authorize this decision. The page
refuses framing, disables CORS and uses a restrictive CSP. App-authored strings are HTML-encoded.
An approval atomically claims exactly one execution; denial, expiration and failure cannot be
replayed. The request store is bounded to 64 entries, expires pending requests after 15 minutes,
and is cleared by a Core restart. Status responses expose neither secret settings nor decision
nonces. Approval events are recorded in the audit log.

If recording a decision fails, Core returns HTTP 503, marks the request failed and clears its
credentials without starting the operation. The error page stays open, and normal expiration
releases the failed request's store capacity.

Installations consume the cached manifest selection, including feed-selected content. Changes to
the source after review do not alter the approved installation. Legacy `/api/apps/install` and
`/api/apps/install/feed` apply routes refuse direct execution with `approval_required`.
Feed and direct-manifest plans share cache admission: expired entries are pruned and the oldest
pending plan is evicted when the 64-plan cache fills, so abandoned reviews do not block new ones.

## Browser Cookie Boundary And Migration

Cookies are scoped to a hostname, not a port. Confirmation therefore refuses to operate on a
hostname also used by any registered public app endpoint, its configured public origin or its
generated browser origin.
The Core browser session must have been issued on the exact confirmation origin; legacy sessions
need a fresh login. Core login preserves the confirmation continuation without requiring Shell.

The [local browser origin policy](../local-browser-origins/feature.md) supplies a dedicated Core
hostname by default. Browser compatibility is tracked there. Shell and Marketplace server transports
use app-scoped credentials and have no dependency on cross-origin Core cookies. Confirmation uses
Core's own host-only browser session cookie, issued on the exact confirmation origin. HTTP
named-localhost sign-in additionally validates a Core-origin storage proof. Moving Core to another
port does not isolate its cookies.

New trusted distribution installs record their declared permissions. Existing Marketplace/Shell
installations acquire declarations through a reviewed update, without silent ID-based grants.
The operator can approve that initial update through the browser Core-session request path or
apply it through the existing trusted CLI control plane. Changing public origins and deploying
new binaries to a running host are operational migration steps, not implicit SDK behavior.

This protects the app-token API boundary. Full operator credentials and localCommand processes
running as Core's OS account are separate trust boundaries; it is not an OS sandbox.

Permission-only reviews read the app's current local manifest in Core and freeze its digest and
installation/source/runtime identity. `submit` accepts only settings and autostart; requesting apps
cannot preselect or clear optional rights. Legacy `optionalPermissions` request fields are ignored.
Core checks only already granted rights from the reviewed plan; optional rights on a new install
start unchecked. Required/optional transitions
and removals are shown on the isolated page. See [App permission management](../app-permission-management/feature.md).

## Host Path Confirmation

`InstallationSource.hostPathChange` uses the same draft/submit/decision/status flow for source
selection, inline app mount bindings and shared-registry upserts. Each request contains exactly one
operation. Its required permission is respectively `apps.lifecycle`, `apps.configure` or
`core.configure`, not `apps.install`. Core renders the path and effects from its frozen plan and
revalidates the caller and snapshot under the mutation locks. Denial, expiry, replay and stale plans
do not apply the change. Shell tries the direct operation once and opens review only for a structured
confirmation-required error. Every app source-override POST returns that error, including worktrees;
protected paths are rejected during review preparation and never produce an approvable plan. Blocked popups retain an explicit link,
and completion is reported only after Core returns `succeeded`.

## Browser Acceptance

Acceptance on 2026-10-10 covers the current source with Core-managed Shell and Marketplace in an
isolated temporary data root. The administrator uses normal browser setup and password login;
no browser session is seeded. The checks use desktop Chromium, including narrow viewport emulation.

- **Independent embedding:** Demo App 0.14.0 installs from Marketplace inside Shell and Solitaire
  0.3.1 installs from a script-free generic iframe embedder. Both use official feeds and isolated
  Core confirmation with automatic startup disabled. Core records both installations; the
  Shell-embedded catalog changes to Installed without reloading.
- **Revocation:** a QA-only Marketplace manifest makes `apps.install` optional for ordinary Core
  permission review. Revocation detaches Shell's old frame and removes
  `allow-popups-to-escape-sandbox` from its replacement. A later installation request is refused
  while Marketplace stays running. The production manifest is unchanged.
- **Blocked popup and narrow layouts:** with Chromium's native popup blocker enabled, an Install
  action without transient user activation opens no window. The visible Open Core confirmation
  link opens that pending request on a normal click; Cancel closes the popup and the caller reports
  Installation cancelled. The SDK dialog and Core review fit 390 x 844 and 320 x 640 viewports;
  scrolling reaches every review control without horizontal overflow. Native mobile devices are
  outside this viewport check.
- **Fresh login and cookie isolation:** removing the QA Core cookie sends a pending request through
  password login and back to the same confirmation. A browser cancellation POST to the shared
  loopback hostname is refused with HTTP 409 without consuming the request; legacy GET navigation
  redirects to the isolated Core origin. Assigning Core's hostname to an app is refused with
  `origin_host_conflict`.
- **Runtime switching:** a local fixture starts with no grants, then its source declares
  `apps.install`. A reviewed switch between two development profiles succeeds with the service
  running, empty persisted grants and unchanged accepted declarations. Its permission view reports
  the new requirement as missing approval.

Verification at the same baseline passes:

- `dotnet test apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj` with an isolated
  artifacts directory: 3002 passed, 4 existing opt-in Docker/torrent integration tests skipped.
  The exact Core project also builds and runs from an isolated source generation; existing compiler
  warnings remain. Native AOT publishing is not repeated for this documentation-only closure.
- `npm run sdk:test`: 398 passed; `npm run shell:test`: 182 Node and 188 component tests passed;
  `npm run marketplace:test`: 111 passed.
- `npm run build --workspace @hosty-sdk/app`, `npm run build --workspace @haas/hosty-shell` and
  `npm run build --workspace @haas/hosty-marketplace -- --webpack`: successful in a separate copy
  with matching source, preserving the running apps' development output.
- `node scripts/check-versions.mjs`, `node scripts/docs-index.mjs --check` and `git diff --check`:
  successful. Acceptance requires only documentation corrections, with no artifact version change.

## Testing Expectations

- Test real HTTP decisions, separate app/user credentials, rejected cross-origin decisions,
  framing headers, nonce secrecy, ownership, expiration and single-use behavior.
- Test frozen manifest execution and persisted grants, including source changes during approval.
- Test direct app-removal denial with destructive flags; Core-only reviewed cleanup changes,
  fresh impact/source facts, nonce/digest rotation, legacy frozen decisions and explicit runtime-state
  compatibility. Cover unsafe source choices, denial/replay, missing or reinstalled targets, revoked
  grants and trusted operator cleanup.
- Verify that full removal warns about uncommitted changes and clears extra app files without
  affecting link targets or sibling apps.
  Verify retention on failed runtime verification, edited source and ordinary uninstall.
- Test both removal steps with default and changed choices, editing, double submission, the form
  script hash, progress until completion, error visibility and narrow layouts.
- Test administrator-only Apps Uninstall and direct Core review from every Shell removal entry.
  Preserve Open/Standalone, popup fallback, completion/denial/errors and lost-submit/status recovery
  without repeating the mutation or reporting success for an unknown outcome.
- Test cache recovery after abandoned reviews and decision audit failures without stuck execution.
- Test that only persisted installation grants enable unsandboxed popups across Shell surfaces.
- Test permission additions on updates and that source adoption cannot silently grant rights.
- Test required-permission per-call refusal, runtime preservation on lost grants, unsupported-name
  cleanup and direct Core review, including optional-only revocation.
- Test `apps.sources` manifest normalization and startup migration before unsupported-grant removal,
  preserving accepted declarations, grants and review state for unchanged source authority.
- Test client races, duplicate submits, lost responses, API errors and the server adapter boundary.
- Build and test Core, SDK, Shell and Marketplace; check package exports and artifact versions.
- Verify managed-runtime installation in standalone Marketplace, Shell and an embedder without an
  installation responder; cover grant revocation, popup fallback, narrow layouts, fresh-login
  continuation, cookie-host isolation and preservation of grants during runtime switching.
- Verify source/mount approval, protected paths and symlinks, stale snapshots and caller revocation;
  require confirmation for app-selected workspaces and preserve operator authority and intentional Docker source mounts.
