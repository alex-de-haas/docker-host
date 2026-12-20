# App Manifest Reference

Use this reference when authoring or reviewing Hosty runtime app manifests, storage, settings, dependencies, endpoints, install/update behavior, or app data backups.

## Sources Of Truth

- `docs/features/runtime-app-manifest/feature.md`
- `docs/features/domain-model/feature.md`
- `apps/core/src/Haas.Hosty.Core/RuntimeAppManifest.cs`
- `apps/demo-app/manifest.json`

## Required Contract

- Use `app.0.1` for compatible authored/local manifests. Generated immutable releases use `app.0.2`: every Docker image is a `{repository, digest}` pair, and production local source carries a full commit. Core reads both; an app version bump alone never changes the contract schema.
- Store repository-local manifests as `apps/{app-name}/manifest.json`.
- Local installs can pass the app directory that contains `manifest.json`; from inside a runtime app repository, use `hosty apps install .`.
- Remote installs must pass an HTTP(S) URL that points directly to the manifest file.
- Define one or more runtime profiles.
- Define one or more services.
- Define endpoints for service access.
- Define `ui.entrypoint` when the app has a Shell UI.
- Do not set the top-level `role` field: it accepts only `"system"` (anything else fails validation), and `role: "system"` is reserved for first-party platform system apps. The system role describes a platform app; user access still follows administrator-controlled assignments.

## Versioning

The manifest carries two independent version fields:

- `schemaVersion` - the manifest *contract* version, owned by Hosty Core (the required value is fixed under Required Contract above). Do not change it for ordinary app changes; it moves only when the manifest format itself changes.
- `version` - the app's own release version, in `major.minor.patch` semver. Bump it in the same change that ships the work:
  - **patch** (`x.y.Z`) - bug fix or small enhancement to existing functionality.
  - **minor** (`x.Y.0`) - new functionality, or a large change to existing functionality. While the app is in `0.x`, breaking changes also go here.
  - **major** (`X.0.0`) - reserved until the app declares a stable `1.0.0`; after that, breaking changes for the app's users (breaking data migration, removed endpoint/behavior, or requiring a higher `schemaVersion`).

Each runtime app versions independently from Hosty Core/CLI and from other apps. See `docs/features/repository-release-model/feature.md` for the repository-wide policy.

## Runtime Environment

Core injects:

- `HOSTY_APP_ID`
- `HOSTY_APP_SERVICE_KEY`
- `HOSTY_APP_SERVICE_TOKEN`
- `HOSTY_CORE_ORIGIN`
- `HOSTY_APP_DATA_DIR`
- `HOSTY_PORT_{KEY}`
- `HOSTY_DEPENDENCY_{KEY}_URL` (cross-app: another installed app's public endpoint)
- `HOSTY_SERVICE_{KEY}_URL` (intra-app: a sibling service's internal base URL — see Service Dependencies)
- `HOSTY_MOUNT_{KEY}` (one per declared `externalMounts` slot — see External Mounts)
- `OTEL_*` (only when the app opts into `telemetry` and the host has observability enabled — see Telemetry)

For `localCommand` runtime profiles, do not hard-code development ports by default. Omit `localPort` and `hostPort` so Core assigns an available loopback port and injects it as `HOSTY_PORT_{KEY}`. If a service declares exactly one port and the app did not explicitly set `PORT`, Core also injects `PORT=<assigned-port>` for common dev servers such as Next.js.

A `localCommand` service may declare `setup` — a one-shot preparation command Core runs to completion **before** `command`, in the same `workingDirectory` with the same environment. Use it to install dependencies or build from the source Core checked out (`npm install`, `dotnet restore`, `pip install`, …); that checkout has no `node_modules`/build artifacts, so a source-run app that needs them must declare `setup` or its `command` fails to start. Setup runs on every start (it should be idempotent — `npm install` no-ops when up to date), so it also picks up dependency changes after Core pulls new source. A non-zero exit fails the start with the setup output in the service log. Docker source services with an explicit `sourceMount` also support `setup`, inside the container after the image entrypoint. Other Docker services reject it.

### Runtime Artifact Kind

Each `services[].runtimes[<key>]` may declare `artifact`, which tells Core how the running code is delivered and therefore how it updates:

- `image` — a compiled OCI image, locked to the reviewed digest. Default for ordinary Docker services.
- `source` — editable code for development profiles or pinned Git source for reviewed local-command profiles. Default for local commands and Docker services with `sourceMount`.
- `prebuilt` — a content-hashed folder delivery for reviewed local-command profiles. Not allowed in development profiles.

### Docker And Mixed Development (Core 0.104.0+)

A profile with `development: true` can use `type: docker` or `type: mixed`. Mixed profiles declare each service's type explicitly (`docker` or `localCommand`). At least one service must execute source; third-party image dependencies remain image services.

Docker source recipes declare `sourceMount: { path: ".", target: "/workspace", mode: "ro", caches: ["bin", "obj"] }`, a `command`, and either `image` or `build: { context: ".", dockerfile: "Dockerfile.dev", revision: "1" }`. Paths are contained in the authorized checkout; workingDirectory is relative to the source mount. Cache directories use isolated Docker volumes. Core creates missing empty mountpoint directories in the host checkout before mounting it read-only; its account needs permission to create them. Existing files are preserved and symlink/file collisions are rejected. Setup/command become CMD, preserving the image entrypoint (including VPN initialization). Build environments lock by image ID; change the build revision through manifest review to rebuild. Source mounts require a local Docker engine. Image/build/mount/privilege/network edits require review even in development.

`source.paths` optionally lists source files or directories relative to the repository root for source inspection/discard; do not include unrelated monorepo code. Service-specific data/cache targets use `service` alongside the profile's `runtime` key. See [Mixed Development Runtimes](https://github.com/alex-de-haas/docker-host/blob/main/docs/features/mixed-development-runtimes/feature.md) for the full contract and example.

### Service Dependencies

A service's `dependsOn` lists sibling services. Each entry is a service-key string (`"api"`) or a `{ "service", "port" }` object naming a specific port. From that one declaration Core both **orders** startup (the depended-on service starts first) and injects the sibling's **internal** base URL as `HOSTY_SERVICE_{KEY}_URL` (e.g. `HOSTY_SERVICE_API_URL`). Use this for a BFF/proxy service to reach an internal API service without pinning ports or exposing the internal port publicly:

- Target port = the named port, else the sibling's first non-`public` port.
- `docker`: resolves by service-name DNS on a per-app network, e.g. `http://api:3000` (internal port not host-published).
- Host consumers, including local services in mixed profiles: assigned loopback URLs.
- Container consumers of local services: `host.docker.internal` plus the assigned host port; the target must explicitly declare `expose: host` and bind a host-reachable address.
- Distinct from `HOSTY_DEPENDENCY_{KEY}_URL` (cross-app public endpoint); the two namespaces never collide.

Use explicit `localPort` only when a fixed local port is a real requirement. If that port is occupied, Core fails start with a lifecycle error instead of silently routing Shell to another app.

## Settings

Manifest settings are app-owned configuration. Each entry supports `key`, `type`, `default`, `secret`, `required`, and the optional presentation fields `label` and `description`.

Settings marked `required: true` must have a usable effective value before launch. Browser installation does not ask for settings: it uses defaults and retained configuration. An incomplete app is installed stopped with a Configuration required warning and can be configured afterwards in Shell. Do not define settings with the `HOSTY_PUBLIC_ORIGIN_` prefix. That prefix is reserved for Hosty-managed public endpoint origin settings, and Core ignores manifest-provided entries with that prefix so apps cannot pre-seed redirect origins.

**Author recommendations (not schema requirements).** Prefer defaults so the app installs without a questionnaire. Keep installation-wide, infrequently changed inputs such as service credentials and bootstrap paths in manifest settings. Put dynamic or user-specific preferences in the app's own Settings UI when it has one; prefer live application/reinitialization where practical. Headless apps retain manifest settings and do not need a UI or public origin. Keep one authoritative owner for each setting rather than duplicating values across Core and app storage. Existing applications need no forced migration or new restart-notification protocol. Runtime, automatic startup and permissions are the only Core installation choices; choose the feed beforehand.

`label` and `description` are presentation-only hints for the Shell settings UI: `label` replaces the raw env-var `key` as the field's friendly name (the `key` stays visible on hover), and `description` surfaces as an info-icon tooltip next to the label (shown on hover or focus). Both are optional — omit them and the Shell falls back to showing the `key`. Core never validates or acts on either.

```jsonc
"settings": [
  {
    "key": "APP_MODE",
    "type": "string",           // "string" | "number" | "boolean" | "url"
    "default": "standard",
    "required": true,
    "label": "Operating mode",  // optional: friendly name shown instead of the key
    "description": "Controls how the app processes incoming requests." // optional: help text
  }
]
```

## Storage And Backups

Use `data.enabled: true` when the app needs a primary persistent data directory. By default a backup covers that primary app data directory. An app can instead declare
`"backup": { "mode": "settings-only", "files": ["preferences.json"] }` to select a single
top-level JSON file of up to 4 MiB. Core uses the installed policy for each checkpoint,
including the checkpoint before an update. Coverage changes require review. Restoring
a settings-only archive touches only the declared file. Core-managed secrets are separate.

When an operator takes a manual backup of a running app, Core briefly stops and restarts the app to copy a consistent snapshot (the same happens for updates and runtime switches). Design the app to tolerate a clean stop/restart at any time and to flush or checkpoint persistent state on shutdown.

### Named storage groups

Apps can label existing storage for the host and per-app Storage views. A version 1 layout describes
up to 32 groups with distinct lowercase IDs. Each group declares 1 to 8 non-overlapping paths
under an enabled `data` or `cache` root. Use portable slash-separated paths. Declare `essential`,
`cache`, `recoverable` or `optional`. Describe the rebuild for recoverable groups and the permanent consequences for optional groups. For a logical subset already counted in a removable parent, declare `paths: []`, `withinGroup: "<parent-id>"` and the same `cleanupInterface` as its parent. Core binds both path scopes to the review. The owner returns the eligible subset size at preview.

```json
"storageGroups": {
  "version": 1,
  "groups": [{
    "id": "models",
    "label": "Downloaded models",
    "kind": "recoverable",
    "description": "Verified model weights used for speech recognition.",
    "paths": ["cache/models"],
    "recovery": "The service downloads missing selected models at startup."
  }]
}
```

Only describe recovery behavior the installed app supports. These bindings label the files at their
current locations. Service mounts, backup coverage and cleanup authority retain their independent
contracts.

#### Versioned backup coverage and path moves

Use `schemaVersion: "app.0.3"` for a version 2 layout. Older Core releases reject this
schema during manifest validation. The release publisher preserves the schema in the emitted
manifest. Every physical group declares `backup: "include"` or `backup: "exclude"`.
Logical subsets use their parent's physical backup choice. Give each independent backup
unit a stable group ID. Multiple paths in one group use ordered slots inside the ZIP. Cross-revision restore requires the same physical path or an explicit transition from the archived revision for each restored binding.

```json
"storageGroups": {
  "version": 2,
  "revision": 1,
  "groups": [{
    "id": "weights",
    "label": "Model weights",
    "kind": "recoverable",
    "description": "Downloaded inference model files.",
    "recovery": "The service downloads the selected model on startup.",
    "paths": ["cache/models"],
    "backup": "exclude"
  }],
  "migrations": [{
    "id": "relocate-models",
    "fromRevision": 0,
    "groupId": "weights",
    "from": "data/models",
    "to": "cache/models",
    "service": "api",
    "environment": "MODEL_DIR"
  }]
}
```

For this example the service declares a managed cache target for `MODEL_DIR` pointing at
`models`, or a mapped parent used by its documented relative lookup. The binding must work
in every selectable runtime profile. Enable the relevant data and cache tiers. A transition
moves directories only. Keep database rewrites and selection reconciliation in the service.

Revision zero represents a legacy installation. For a physical move, declare each supported
source revision and its direct moves to this target. Increment the revision when changing
physical coverage. Omit migrations for adoption in place. An update checkpoints the installed
layout first. Operators can review estimated temporary space, already-adopted paths and conflicts
before applying it.

#### App-owned cleanup

An application can opt a `cache`, `recoverable` or `optional` group into administrator-triggered online
cleanup by setting `cleanupInterface` to a key in `interfaces["storage-maintenance"]`. Declare
`"provides": ["storage-maintenance"]` or add the role to the existing list. Each interface
declares its endpoint by key, an absolute path, `version: 1` and
`"capabilities": ["preview", "apply"]`. This contract uses a fixed interface and configured
group IDs. Core reviews additions and changes before routing to the owner.

Core calls `POST <interface path>/preview` with the installation ID, group ID and mode. It calls
`POST <interface path>/apply` with those fields plus the owner’s plan digest and a request
UUID. The TypeScript SDK exports the owner wire types from `@hosty-sdk/app/providers`.
Use `ProviderClient.validateMediated` from `@hosty-sdk/app/providers/server` with the
`storage-maintenance` kind, declared key, operation, route suffix, and exact raw body on every
request. Verify that the current caller is a host administrator and that the operation covers the
supported group and mode. Resolve file locations from the app’s own reviewed configuration.

Return `{ groupId, planDigest, eligibleBytes, eligibleFiles }` when preview succeeds. The
owner’s digest is a lowercase SHA-256 hexadecimal string for the eligible candidate set and
its conditions. Apply verifies the plan again under the same coordination used by readers
and writers. Check containment, mount boundaries and file identities before removing files.
Record durable receipts keyed by request ID, and return
`{ groupId, requestId, removedBytes, removedFiles, skippedFiles }`. Return a stale conflict
after the plan changes. Return the original result for an exact replay and reject reuse with
different input. Counts are nonnegative safe integers, and bytes are logical file lengths.
Keep original user files in essential groups. The Core API wraps the owner digest in its own
signed plan token before presenting it to the caller.

#### First-run reset

An app can declare `"reset": "private-state-v1"` on `storageGroups` when its stopped
runtime releases all writers and readers of its private data, and first launch initializes
from empty data and cache roots. Include background children and detached work in that
decision. Essential files, local history, app-owned credentials and manifest settings must
be safe to return to first-run defaults together. Host-managed logs, mounts, port and origin
settings, installation grants and backups survive. An app that needs to clear an external
database or close a detached writer requires its own recovery procedure. Documents declares
this contract. It is independent of group cleanup and requires a separate administrative
review under `apps.reset`. Core implements the native file transaction on Linux and macOS.

#### Scheduled cache maintenance

A physical `cache` group bound below private `cache/` may declare
`"maintenance": { "version": 1, "triggers": ["age", "size", "pressure"] }`.
Only list triggers implemented by the owner. `generations` is also supported. An optional
`defaults` policy is a recommendation. Scheduled eviction starts only after an administrator
saves a policy. The same reviewed interface adds `policy-preview` and `policy-apply` alongside
`preview` and `apply`. Existing manual interfaces keep their original two capabilities.

Both policy routes accept `installationId`, `groupId`, `mode: "cache"`, `policy`, an ISO
`observedAt` timestamp and nullable `availableBytes`. A policy requires `intervalMinutes`
(60–10080), `maxFiles` (1–4096) and `maxBytes` (1–8589934592). Choose one or more
declared triggers. Use `minAgeHours` (1–8760), ordered `lowBytes` and `highBytes` for group
size, ordered `pressureLowBytes` and `pressureHighBytes` for free space, or `keepGenerations`
(1–512). Watermarks are nonnegative and have a ceiling of 1125899906842624 bytes. Size
triggers above its high watermark and evicts toward its low watermark. Pressure triggers
below its low watermark and evicts toward its high watermark. Owners verify current
available space before taking pressure-driven action. Protect the newest retained
generations even when another configured trigger fires.

Use the same owner inventory and writer/reader coordination for manual and scheduled
cleanup. Report protected, busy and wanted candidate counts as available and keep
those candidates out of automatic plans. The TypeScript SDK exports the policy DTOs,
`isStorageMaintenancePolicy` and `selectStoragePolicyCandidates` from
`@hosty-sdk/app/providers`. The .NET SDK exports equivalent wire records.

Return `groupId`, `state` (`eligible`, `no_candidates`, `blocked`, or `protected`),
and nullable `eligibleFiles` and `eligibleBytes`. Include `planDigest` for an eligible
selection. The scheduler calls `policy-apply` with that exact observation, digest and
request UUID. Validate the mediated credential again under the owner fence before
side effects. The apply result accounts for every selected file as removed or skipped.
If a fresh plan becomes stale before any side effect, return `storage_plan_stale`.
For an uncertain operation, preserve the receipt so Core can retry the same UUID
and payload across process restarts. Actual removals remain bounded by the preview
and the saved policy.

### Cache Directory

Use `cache.enabled: true` for **derived, rebuildable data** — media indexes, transcode output, downloaded artwork — that would bloat backups for nothing. The cache directory persists across restarts, updates, and runtime switches like `data` does, but it is never backed up and never restored, and it is deleted together with `data` when the operator removes the app with its data. The block mirrors `data` exactly:

```jsonc
"cache": {
  "enabled": true,
  "targets": [
    { "runtime": "docker", "service": "api", "containerPath": "/app/cache", "environment": "HOSTY_APP_CACHE_DIR" },
    { "runtime": "dev", "environment": "HOSTY_APP_CACHE_DIR" }
  ]
}
```

- Under a `docker` profile with no explicit target, Core synthesizes the default: `/app/cache` bind-mounted into the first service, announced as `HOSTY_APP_CACHE_DIR`.
- Under `localCommand`/`dev` runtimes no target is needed: `enabled: true` alone injects `HOSTY_APP_CACHE_DIR` with the host path.
- **The app must treat cache content as absent-at-any-time**: a restore can make the database older than the cache, a runtime switch to a profile without a cache target runs without the variable entirely (that is not an error, unlike a missing `data` target), and the operator may delete the directory between runs. Key cache entries so stale ones invalidate themselves — for example by stamping them with the source file's size and mtime.
- Additive under `app.0.1`; a Core that predates the contract simply never sets the variable, so apps should fall back (typically to a subdirectory of `HOSTY_APP_DATA_DIR`).

## Scoped Service Inputs

Use ordinary declared services for background workers. Services can exclude Core credentials and
settings with `injection: { "appServiceToken": false, "appIdentityToken": false, "settings": [] }`;
omitted fields preserve defaults, and `settings` can contain an explicit allowlist. Data/cache
targets accept contained relative `subPath` and `mode` (`ro` or default `rw`). Multiple targets
must use unique environment variables and non-overlapping container destinations. Profile targets
override runtime-type defaults for the same environment key.

Do not declare memory, CPU or PID limits in the app manifest. `app.0.1` ignores the runtime
`resources` field, including existing legacy and newer shapes, without rejecting the app.
Resource enforcement belongs to Core's operator/environment policy. Child Core environment
budgets remain effective independently of manifest content.

Apps with reviewed full-source permission can declare an automatic Core collection:
`externalMounts.development: { "kind": "managed-workspaces", "scope": "instance", "service": "worker", "mode": "rw", "required": true }`.
For this collection kind, `HOSTY_MOUNT_DEVELOPMENT` is a JSON object with `trees` and `repositories`
path values (container paths in Docker, host paths in Local), not the operator-bound comma format.
Core exposes development trees and read-only repository metadata; no operator path or global-mount
assignment is accepted. It exposes all managed trees, not a session sandbox. Use ordinary specific
workspace activity leases while processes use a tree. `agentWorker` is retired and rejected.
See [Harness services](https://github.com/alex-de-haas/docker-host/blob/main/docs/features/assistant-shared-docker-runtime/feature.md).

## External Mounts

Use `externalMounts` when the app needs large operator-owned host folders that live **outside** app data — for example media catalog roots. Unlike `data`, external mounts are operator-configured after install, are never backed up or deleted by Hosty, and survive update / restart / runtime-switch / app removal.

Declare slots in the manifest. The manifest declares *what the app can accept*; the operator later binds concrete host paths to each slot.

```jsonc
"externalMounts": {
  "catalogRoots": {
    "kind": "host-path",   // operator-owned path slot
    "multiple": true,       // allow more than one host path in this slot
    "mode": "rw",           // "rw" (default) or "ro" — authoritative, the operator cannot change it
    "service": "api",       // optional: bind only into this service (omit = all services)
    "required": true         // optional: Core blocks start until at least one path is configured
  }
}
```

- Slot keys match `^[A-Za-z][A-Za-z0-9_-]{0,62}$` (camelCase is allowed).
- The operator configures each path with a stable **label**; Core exposes it at a deterministic container path `/mnt/{key}/{label}` so it does not move when sibling paths are added or removed.

**How Core injects it.** For each slot that has configured paths, Core injects `HOSTY_MOUNT_{KEY}` (the key uppercased, non-alphanumerics → `_`) with the active bindings comma-joined as `label=path` and sorted by label:

- Under the `docker` runtime the path is the container path, and each path is bind-mounted (`-v host:/mnt/{key}/{label}[:ro]`):
  `HOSTY_MOUNT_CATALOGROOTS=anime=/mnt/catalogRoots/anime,movies-4k=/mnt/catalogRoots/movies-4k`
- Under `localCommand`/`dev` there is no container, so the path is the operator host path read directly:
  `HOSTY_MOUNT_CATALOGROOTS=anime=/srv/anime,movies-4k=/srv/movies-4k`

Read the variable, split on `,`, then split each entry on the **first** `=` into `label` and `path` — the contract is identical across runtimes. Each path is a single bind/mount point, so hardlinks work within one path but not across two different paths. The label is each bind's stable key; use it to address a specific mount (e.g. to pair a root with a sibling app's mount on the same host path). A host path may contain `=`, so split on the first `=` only (labels match `^[a-z0-9][a-z0-9._-]{0,62}$`).

**App responsibilities.** Validate each injected root yourself (e.g. exists, is a single filesystem via `st_dev` if you hardlink within it). Do not assume two roots share a filesystem.

**Operator configuration.** Paths are not in the manifest. The operator sets them via Core (`POST /api/apps/{appId}/mounts`, admin-only) after install. Core rejects host paths inside the Hosty data root or sensitive system paths, and fails app start if a configured path does not exist.

## Telemetry

Opt in to OpenTelemetry export with a top-level `telemetry` block (additive; absent or `enabled: false` means the app emits nothing). `docker` runtime only in v1.

```jsonc
"telemetry": {
  "enabled": true,       // opt in to OTLP export
  "sampleRatio": 0.1      // optional, traces head-sample ratio in [0,1] (default 0.1)
}
```

When the app opts in **and** the host has observability enabled (`HOSTY_OBSERVABILITY_ENABLED=1`, off by default), Core injects the standard OpenTelemetry env so any OTel SDK exports with no app-specific wiring:

- `OTEL_EXPORTER_OTLP_ENDPOINT` — the collector's OTLP/HTTP origin (reachable from the container).
- `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`
- `OTEL_SERVICE_NAME` — the app id; `OTEL_RESOURCE_ATTRIBUTES` also carries `hosty.app.id` and `hosty.app.service`.
- `OTEL_TRACES_SAMPLER=parentbased_traceidratio` with `OTEL_TRACES_SAMPLER_ARG` = `sampleRatio`.

Instrument with your language's OTel SDK and read these env vars (most SDKs read them automatically). If the env is absent, observability is off or the collector is not up yet — degrade gracefully and emit nothing. See `docs/features/observability/feature.md`.

`OTEL_EXPORTER_OTLP_ENDPOINT` is the base endpoint for all signals — traces, metrics, and **logs** (`/v1/logs`). Apps that want structured, trace-correlated logs only need to enable their OTel logs SDK (no extra Hosty config). These OTLP logs are a **separate stream** from the app's console (`docker logs`) output and are never merged with it; Core/Shell support for receiving and viewing them is planned for P4 (the collector currently has no logs pipeline).

## Interfaces

Declare platform interfaces the app exposes for other components to discover with a top-level `interfaces` map (draft extension, additive under `app.0.1`; absent means the app exposes none). Keys are interface names (lowercase kebab, e.g. `assistant`); unknown names are inert and forward-compatible, like `provides` slots. Each declaration names an HTTP surface on the app's own origin:

```jsonc
"interfaces": {
  "assistant": [
    {
      "key": "default",     // optional, names the declaration within the interface (default "default")
      "endpoint": "web",    // optional endpoints[] key that serves the interface (same reference as ui.entrypoint.endpoint)
      "path": "/api/assistant/v1", // absolute path on that origin
      "version": 1,
      "capabilities": ["attachments"] // optional features; [] is valid
    }
  ]
}
```

Core validates names and keys as kebab tokens, unique keys per interface and absolute paths. An `assistant`, `speech-to-text`, `text-to-speech`, `translation`, `tasks`, `task-executor`, `conversation-history` or `agent-sessions` declaration also requires a positive integer `version` and a list of unique capability names (kebab tokens or dot-qualified tokens such as `history.search.text`, at most 200 characters); clients support version 1 and refuse unsupported versions. Core preserves these fields through installation, persistence, update and discovery, and surfaces the declarations on the apps API with each declaration resolved to a ready-to-call URL, so clients can gate features on an installed provider — e.g. Shell identifies assistants by the confirmed `assistant` role plus the `assistant` interface. Declaring an interface does not grant the app anything; it is discovery metadata. See `docs/features/ai-agent-bridge/feature.md` ("Manifest Interfaces And Registry").

The version-1 base contract accepts prompt text and app IDs through prepare/finalize, returning a conversation reference and provider-owned UI destination. `attachments` adds raw uploads of any type, with a guaranteed floor of ten files of 10,000,000 bytes each. Use `@hosty-sdk/app/assistant` and retain request/upload identities across retries. See `docs/features/hosty-harness-rename/feature.md` for routes, expiry and recovery. Interface metadata is separate from endpoint transport and UI navigation.

### Assistant Role And Core Permissions

An assistant declares `"provides": ["assistant"]`, an `assistant` interface and its UI entrypoint
or panel. The role is inert until administrator confirmation at installation or reviewed update.
`"corePermissions": ["apps.skills.read"]` requests permission to read installed apps' agent skills;
`apps.install` covers installation and update requests with Core confirmation.
`apps.update`, `apps.workspaces.manage` and `apps.publications.manage` are retired. The full-source
capability `apps.sources.full` covers session-owned worktrees, local Git operations, selected
source-provider connections and publication, review and merge using the acting administrator's
connection. Core accepts `apps.sources` as a legacy alias and migrates stored declarations/grants
before unsupported-grant cleanup, without re-reviewing unchanged authority. Install Core before
updating Harness to the canonical name.

`apps.sources.read` grants administrator-only repository documentation and workspace document
changes. It grants no source mutations, Git operations or connection selection. Personal source
account settings use the separate `sources.connections` permission, and Shell owns that UI.
Every operation retains user and resource checks; the external read-only facade gains no mutation
authority. Shell must not request full-source authority for profile or connection settings.

Missing or unsupported required grants do not prevent launch; per-call checks refuse operations
without effective authority. Optional permissions remain optional.
Unknown required or optional names are compatibility warnings during install, update and workspace
restart. Core retains their declarations but never grants them. Explain that the app or Core may
need updating and some features may not work; do not infer which one is older from an unknown name.
Removing unsupported declarations does not block updating the app. If a later Core recognizes a
previously unknown required name, obtain normal explicit approval; restarting never grants it.
Retired grants are removed without erasing manifest requirements. A blocked Shell can be reviewed
on Core at `/install/permissions/hosty.shell`; approval still requires the Core confirmation page.

Changing a source manifest grants no roles or permissions. Shell shows each confirmed assistant
as a separate tab and owns its choice for Ask assistant. The role does not replace the existing
`role: system` restriction on delegated-token exchange. See
`docs/features/assistant-provider-permissions/feature.md`.

### Optional Permissions And Inference Providers

A translation supplier declares `provides: ["translation"]` and `interfaces.translation` entries with version 1. Each key identifies an independently selectable implementation. Consumers request `providers.translation` and call the server SDK with the selected app ID/key. See `docs/features/translation-provider/feature.md` for the text/Markdown request contract and limits.

Core supports `optionalCorePermissions` and category-wide `providers.speech-to-text` / `providers.text-to-speech` /
`providers.live` / `providers.translation` / `providers.assistant` consumer permissions. A grant covers listing and use of every confirmed provider
in that category. Required/optional lists must be disjoint; optional offers start unchecked and can
be changed in Shell app settings through Core confirmation. Apps read effective choices through
`ProviderClient.permissions()` or `HostyProviderClient.PermissionsAsync()` and degrade on denial.
An embedded app can direct the operator to Shell app settings; a standalone app can request its own
optional review with `createInstallationClient().prepare({ permissionsAppId: appId })` and the existing
server adapter. The Core decision page must run outside a sandbox and on its isolated cookie host.

A speech provider declares `provides: ["speech-to-text"]` and `interfaces.speech-to-text` with version
1, capabilities `["recording"]`, and its own HTTP endpoint/path. Validate every provider credential
against Core using the server SDK; service tokens never go to callers or another provider. The
baseline recording format is 16 kHz mono PCM16 WAV. See
`docs/features/provider-consumption/feature.md` for routes, limits, cancellation and assistant usage.
`providers.agent` is not an accepted permission or interface in this release.

### Named provider implementations

An interface entry with the capability `implementations.named` publishes its current options
from the provider backend. Publish a complete snapshot for each declared key through
`ProviderClient.publishImplementations(kind, key, { revision, implementations })`.
Each entry carries `id`, `displayName` and `available`. Keep the ID stable across renames and
use a fresh identity when replacing an account. Persist the positive, increasing revision and
resubmit the same snapshot after startup. An empty list withdraws every option for that key.

Consumers use `listImplementations(kind)` or `ListImplementationsAsync(kind)`. Save the app ID,
installation ID, interface key and optional implementation ID for each selection. Use the label
only for display. Pass the whole selection when requesting capabilities, transcription or
synthesis. The provider resolves the exact implementation from server-side credential introspection.
The legacy `list` and `ListAsync` methods return static entries.

Live v1 providers declare the reviewed role `live` with capabilities `webrtc` for
`POST /sessions` and/or `grounded-text` for `POST /answers`. Use `implementations.named`
for independent billing connections. Consumers need `providers.live`. Exchange a Core
invocation credential on the server and keep the vendor key at the provider.

Text-to-speech v1 requires the reviewed provider role `text-to-speech` and the consumer grant
`providers.text-to-speech`. The provider serves `GET /capabilities` with `version: 1`, `ready`,
`backend`, `mediaTypes` containing `audio/pcm` and a positive `maxCharacters` up to 4,000 UTF-16
code units. `POST /speech` accepts JSON `{"text":"..."}` and streams mono signed little-endian
PCM16 at 24 kHz with media type `audio/pcm;rate=24000`. Cancel the request and stop generating
when the listener stops. Keep section text and audio out of logs.

### Tasks And Task Execution

A task store declares `provides: ["tasks"]` and `interfaces.tasks`; an executor independently declares
`provides: ["task-executor"]` and `interfaces["task-executor"]`. Each entry has an endpoint, path, key,
version 1 and capabilities. Consumers request `providers.tasks` and/or `providers.task-executor`.
Core defines the common contract and checks current installation/user/app authority; apps own storage
and execution. Do not infer an executor from its app ID or expose another app's private profiles.
Use the TypeScript `/tasks/server` or .NET task clients and preserve request/execution IDs on replay.
See `docs/features/basic-tasks/feature.md` for the HTTP protocol, explicit outcome and stop confirmation.

### MCP Interface

An app that declares `interfaces.mcp` serves MCP over Streamable HTTP at that path: JSON-RPC in a
`POST` body. `apps/demo-app/src/app/api/mcp/route.ts` is the reference; `docs/features/app-mcp/feature.md`
is the contract.

- **Authenticate MCP credentials only on the MCP surface.** Callers send a bearer. Legacy
  delegated tokens from CLI clients use `validateDelegatedToken` / `HostyDelegatedToken.Validate`.
  For other credentials use `introspectMcpToken` / `HostyScopedTokenClient.IntrospectMcpAsync`: it
  handles external scoped/OAuth tokens and the distinct `hosty_mcp.1` assistant credential.
  Introspect every request; do not cache. An unavailable Core is 503, not an invalid-token 401.
  Require `mcp:read` for reads, or `mcp:invoke` for assistant mutations, and apply the acting user's
  app permissions in either case. Never infer mutation authority from `readOnlyHint` or an admin
  role alone. The result includes `callerAppId` for assistant credentials.
- **Keep ordinary APIs separate.** App login does not itself grant cross-app MCP access. Core
  checks an administrator-configured assistant-target relationship when issuing and validating
  `hosty_mcp.1` credentials. Use the ordinary identity/scoped helpers on non-MCP APIs; they reject
  MCP-only credentials. Do not call the MCP helper from a generic authentication middleware.
- **Acknowledge notifications with HTTP 202 and no body.** Answer `initialize` with a JSON-RPC result,
  then answer `notifications/initialized` (and any other message without an `id`) with a bare `202`:
  no body, no content type. **Do not answer an empty `200`.** Some clients accept it, including
  Hosty's own catalog readers, so it can look fine. The assistant's Codex harness rejects it while
  sending the notification, which surfaces as `Transport channel closed, when send initialized
  notification` and drops every tool the app offers from the session.
- **Declare `annotations.readOnlyHint` on every tool.** `hosty mcp` and the gateway's external MCP
  endpoint are fail-closed: they export only tools whose `annotations.readOnlyHint` is the boolean
  `true`. A missing `annotations` object, a top-level `readOnlyHint`, or the string `"true"` all
  hide the tool rather than widening access.
- **Authorize per tool for the resolved actor**, whichever credential it arrived on, with the same permission model the app's HTTP
  routes use. A refusal is a tool result with `isError: true`, not a JSON-RPC error.

Test the transport on the executed HTTP response (status, body length, content type). An empty `200`
and a `202` are both ordinary result objects in most frameworks, and only the wire shows the
difference.

## UI Surfaces

`ui.entrypoint` and `ui.navigation` place an app's pages in a shell's sidebar. Two optional sibling
fields place pages elsewhere, chosen by **who the page is for and what it changes** — not by whether
it looks like settings:

```jsonc
"ui": {
  "entrypoint": { "endpoint": "http", "path": "/" },
  "navigation": [ { "label": "People", "path": "/people" } ],

  // At most one. Lands on Shell's Settings page, which is administrator-only.
  "settings": { "endpoint": "http", "path": "/settings" },

  // Any number. Tabs on Shell's right panel, docked beside the content.
  "panels": [ { "id": "session", "label": "Session", "icon": "contact-round", "endpoint": "http", "path": "/panel" } ]
}
```

| Field | How many | Audience | Where it lands |
| --- | --- | --- | --- |
| `ui.navigation` | any | users | the shell's sidebar |
| `ui.settings` | at most one | administrators | one app-named entry under Settings |
| `ui.panels` | any | users | icons on Shell's right panel |

Litmus tests: *would a `host.user` ever legitimately open it?* → `navigation` or `panels`. *Does it
change the app's behaviour rather than produce or consume content?* → `settings`.

**A sidebar row comes from `ui.navigation` and nothing else.** An app that declares `ui.entrypoint`
but no navigation gets no pages in a shell — no sidebar row, no entry on the Apps page. The
entrypoint still says where `hosty apps open` and an explicit deep link land; it does not buy a
place in the navigation. Declare navigation for every page you want offered.

A workspace manager can add `"workspaceReview": true` to a navigation entry with a public HTTP
or HTTPS endpoint. The page accepts a `workspace` query parameter containing the Core workspace
ID and opens its review using the current user's access. Shell offers this link in Storage only
when the app is accessible to the user and holds the reviewed `apps.workspaces.read` grant.
Opening a review leaves lifecycle actions to the app's own authorized controls.

Both fields are additive under `app.0.1` and need no `schemaVersion` bump. `endpoint` is optional and
defaults to the entrypoint's; `path` is absolute on that origin. A panel's `label` names its tab —
several apps' tools share one strip, so the app's own name is a poor label, and a system app must
declare one. Use distinct labels to make different tools recognizable.

Give each panel a stable optional `id`: a lowercase letter followed by up to 63 lowercase letters,
digits or hyphens, unique within that app. The `legacy-` prefix is reserved. Core derives IDs for
older declarations from endpoint and route; changing those fields changes their identity. An explicit
ID survives route, label, icon and array-order changes. SDK references also include the installation
identity, so a reinstall never silently rebinds an old panel target.

Every panel in a new install or update must declare a non-empty `icon`: a Lucide icon
name describing that tool (for example `bot` or `contact-round`), following the `ui.icon`
naming convention. This applies to ordinary and system apps; settings need no icon.
Shell shows the label and app name in tooltips and uses a visible fallback for unknown
icons or legacy installed records. An old installed manifest can still be read and
started without this field, but publishing an update requires adding it.
The icon rail remains visible when its body is collapsed. Activating the selected icon
collapses its body; activating another icon opens that panel.

Each app contributes one Settings entry. Organize larger settings inside that app-owned page using
internal tabs or navigation. Apps own padding and modal overlays inside the full-workspace iframe.

**A surface declaration is placement metadata, not access control.** The page stays reachable
standalone (`hosty apps open`) and Shell's embedding grants it nothing, so the app keeps enforcing
its own authorization on every request regardless of where it is embedded. For a `role: system` app
Core does refuse a non-administrator a session at all — `RequireAccessibleUserAsync` runs on every
identity flow including revalidation — but an ordinary app gets no such rule and must check for
itself.

Embedded surfaces authenticate exactly like a sidebar page: Shell mints a launch code and the frame
lands with a real Hosty app session (see `app-auth-and-users.md`). A surface that only works with a
delegated token is an app authenticating differently from every other, not a supported shape.

While the app is stopped its tabs remain, dimmed and saying so, rather than disappearing — a surface
that vanished with its app would read as uninstalled.

## Agent Skills

Apps may supply several complete portable skill packages:

```json
"agent": {
  "skills": [{ "key": "default", "path": "skills/my-app" }]
}
```

Each manifest-relative directory contains `SKILL.md` with YAML `name` (matching the directory)
and `description`, plus optional references, scripts and assets. Preserve the complete directory
in publication artifacts. Stable keys preserve existing selections; new keys remain unselected.
Keys/paths must be unique and directories must not overlap. Core validates metadata, containment,
regular files and size limits; symbolic links and reserved data/runtime locations are refused.

Core adds packages to its shared library when the app is installed or updated and removes them
with the supplying app. Consumers select stable IDs independently of MCP permissions and standing
instructions, then discover files through native exports. There is no digest approval or prompt
concatenation step. Skills grant no permission to tools or bundled scripts.

`agent.skillFile` is retired: move its content into `skills/<name>/SKILL.md`, add YAML metadata and
declare a stable `default` key to preserve migrated Harness choices. New installs and updates reject
the old field; existing installed apps remain manageable until upgraded.

Write procedures, domain vocabulary, tool sequencing and failure handling rather than repeat the
tool inventory. See the repository's shared skills and app-provided skills feature documents for
the Core API, package limits and native delivery contract.
