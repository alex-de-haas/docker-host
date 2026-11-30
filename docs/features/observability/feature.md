---
created: 2026-06-28
updated: 2026-11-30
summary: OpenTelemetry from apps flows to a collector, an SQLite-backed telemetry backend and the telemetry UI app.
components: [apps/telemetry, apps/telemetry-backend, apps/telemetry-ui, apps/core]
---

# Feature: Observability (telemetry collection, storage, and UI)

Runtime apps export OpenTelemetry to a collector; a Hosty-native **telemetry backend** stores the
three signals in embedded SQLite and serves a query API; a **telemetry UI** system app renders
Metrics / Structured logs / Traces. All three run as services of one installable system app,
`hosty.telemetry`.

Core is **not** on the persisted telemetry query path. It contributes host resource metrics —
Docker and local process samples, re-exposed as a Prometheus endpoint the backend scrapes, and the
on-demand `docker logs` console tail Shell shows per app — plus the lifecycle and wiring that hands
every producer its endpoint. It also keeps **its own** log records in memory, serves them to Shell,
and lets the telemetry backend pull them — the one stream nothing else can produce, because Core is
the host kernel rather than an installed app, with no runtime to inject `OTEL_*` into.


Telemetry also declares a `dev` mixed profile: the collector stays in Docker while the backend and
UI run from source. They share the same app data and use consumer-specific peer URLs; see
[Mixed Development Runtimes](../mixed-development-runtimes/feature.md).

## Non-goals

- **No second dashboard.** Grafana / SigNoz are deliberately not used; the platform's own UI renders
  the data.
- **No external OSS telemetry stack.** A TSDB stores only metrics, so adopting one re-lands the
  three-component (Prometheus + Tempo + Loki) deployment this design rejects. One SQLite covers all
  three signals behind one query API.
- **No privileged telemetry container.** Neither the collector nor the backend mounts the Docker
  socket or host log directories. Infra metrics and console logs come from Core precisely so the
  default-installed system app stays free of root-equivalent access.
- **No OTLP without a collector.** The collector is a docker service, so a fully docker-less host has
  no collector and no OTLP — it degrades to Core's health, process metrics, and console log tail.
  When the collector *is* running, both `docker` and `localCommand` apps export to it (a
  `localCommand` process runs on the host and reaches the collector's host-published port over
  loopback).
- **Console logs are not stored.** Docker already retains and rotates them; they are read on demand
  and never duplicated into the backend's database.

## Architecture

```text
                             ┌───────────── hosty.telemetry (one system app) ─────────────┐
runtime apps ──OTLP/HTTP────▶│ collector (otelcol)                                        │
  (opt-in telemetry)         │   ├─ Prometheus /metrics ─────────scrape────▶ backend      │
                             │   └─ file sinks: logs.jsonl, traces.jsonl ──tail──▶ backend│
Core ──runtime resources────▶│ backend: embedded SQLite + query API ──────────▶ ui        │
  /api/internal/telemetry/metrics (scraped by the backend)                                │
                             └────────────────────────────────────────────────────────────┘
Core ──five-minute resource history + SSE─────────▶ Shell Dashboard
Core ──docker logs (on demand)──────────────────────▶ Shell per-app Console logs dialog
Core ──its own log records (in-memory rings)────────▶ Shell Core logs dialog
                             ▲ backend pulls the same rings (app service token) ─┘
```

The collector is a **dumb funnel, not a store**: it has no query API, no history, no retention beyond
file rotation, and no app attribution. The backend is what turns that stream into something
range-queryable, and it owns the durability the funnel lacks.

## The telemetry system app

`apps/telemetry/manifest.json` declares a hidden `role: system` app with `provides:
["otlp-collector"]` and three services sharing one app-data mount (`/etc/otelcol-contrib`):

| Service | Image | Ports | Role |
| --- | --- | --- | --- |
| `collector` | `otel/opentelemetry-collector-contrib` | `otlp-http` 4318 (`expose: host`, pinned `localPort`), `metrics` 9464 (default `expose: loopback`) | receives OTLP, re-exposes metrics, writes the logs/traces file sinks |
| `backend` | `ghcr.io/alex-de-haas/hosty-telemetry-backend` | `query` 8080 | ingest loops + SQLite store + query API |
| `ui` | `ghcr.io/alex-de-haas/hosty-telemetry-ui` | `http` 3000 (`public: true`) | the Metrics / Structured logs / Traces pages |

`dependsOn` chains them (`backend` → `collector`, `ui` → `backend`), so each service receives its
sibling's intra-app URL as `HOSTY_SERVICE_<KEY>_URL`. The OTLP port is host-exposed and pinned
because sibling containers sit on isolated per-app networks and reach it via
`host.docker.internal:4318`; the pin keeps the advertised port stable across restarts.

**Core owns the collector config.** It is embedded in Core (`CollectorBootstrap.ConfigYaml`) and
mounted over the image's default config directory, so the stock `--config` entrypoint picks it up.
Core (re)writes it on the **start path**, keyed by the `otlp-collector` platform capability rather
than by app id or install path — so the collector is provisioned identically whether it arrived from
the boot bootstrap, the marketplace, or a direct `hosty apps install`. The config is OTLP in →
Prometheus out for metrics (with `resource_to_telemetry_conversion`, so `service.name` /
`hosty.app.id` become metric labels for attribution) and OTLP in → rotated newline-delimited JSON
files for logs and traces (separate files, so the two signals rotate and tail independently). Because
the upstream collector image is distroless and runs as a non-root UID, Core provisions the sink dirs
— and the backend's `store/` dir — world-writable on Unix at start
(`EnsureSystemAppDataSubdirectory`); the contents are non-secret telemetry.

The backend image builds from the repository root and includes the Core `Shared*Contract.cs`
files linked by the .NET app SDK. The Docker build therefore has the same shared contract sources
as a repository build; adding an SDK contract does not require another individual `COPY` entry.

## Enabling it

Observability is **off by default** — an install with no telemetry consumer never pulls the images.
The telemetry app is a distribution-list entry (`defaultEnabled: false`), so enabling it is a
distribution catalog ([removable-system-apps](../removable-system-apps/feature.md)):

```sh
hosty setup --with hosty.telemetry   # or the Shell platform panel's Extensions section
```

From Shell, enabling installs and starts the app immediately; via `hosty setup` the choice applies on
the next `hosty core start`. The shared Core resource sampler runs while Telemetry is running or
a visible Dashboard holds a viewing lease. With neither consumer it idles and serves empty text;
a live enable needs no Core restart. `HOSTY_OBSERVABILITY_ENABLED` is not a supported setting — an ambient export
is honored only as a legacy bootstrap override that enables the telemetry app.

Autostart is the normal per-app setting: the first install defaults to autostart on, and the
operator's later choice survives boots. The manifest location resolves from the distribution list;
`HOSTY_COLLECTOR_MANIFEST_PATH` and `HOSTY_COLLECTOR_BOOTSTRAP_RUNTIME` remain ambient-env-only
overrides for a fork or air-gapped mirror, not `hosty config` launch settings. The collector starts
**before** other autostart apps, so its OTLP endpoint is resolved and persisted before their
start-time env injection reads it.

## App opt-in

An app opts in with a `telemetry` block in its manifest (additive under `app.0.1`; both `docker` and
`localCommand`):

```jsonc
"telemetry": { "enabled": true, "sampleRatio": 0.1 }
```

When the app opts in **and** the collector endpoint is available, Core injects the standard `OTEL_*`
env at start (the docker adapter at docker-run, the localCommand adapter into the child process env;
both share `RuntimeTelemetrySettings.BuildEnvironment`), so any OpenTelemetry SDK exports with no
app-specific wiring:

- `OTEL_EXPORTER_OTLP_ENDPOINT` — the collector OTLP origin. For a **docker** app the loopback host is
  rewritten to `host.docker.internal:<port>` (the same rewrite as `HOSTY_CORE_ORIGIN`); a
  **localCommand** app runs on the host and gets the loopback origin unchanged.
- `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`
- `OTEL_SERVICE_NAME=<app id>`; `OTEL_RESOURCE_ATTRIBUTES=service.name=…,hosty.app.id=…,hosty.app.service=…`
- `OTEL_TRACES_SAMPLER=parentbased_traceidratio` with `OTEL_TRACES_SAMPLER_ARG=<sampleRatio>`.

The endpoint is the *base* OTLP URL, which every OTel SDK uses for all three signals (`/v1/metrics`,
`/v1/logs`, `/v1/traces`) — so an app that wants structured logs or traces only enables its
language's SDK, with no extra Hosty env or manifest field. **An app never learns about the backend**:
it exports to a URL Core handed it. The collector's presence is the gate — when observability is off
the endpoint resolves to null, no `OTEL_*` env is injected, and apps degrade to emitting nothing.

## Signals

**App metrics.** Apps push OTLP metrics to the collector, which re-exposes them as Prometheus text on
its `metrics` port. That port takes the default `expose: loopback`, so Core publishes it on the
host's `127.0.0.1` like any unexposed port — but the backend does not go through that binding: it
scrapes its sibling by service name over the per-app docker network
(`http://collector:9464/metrics`, pinned in the manifest as `HOSTY_TELEMETRY_METRICS_URL` because the
`dependsOn` fallback would resolve the collector's *first* port, the OTLP receiver). It attributes
each series to its app via the
promoted `hosty_app_id` label, which is then dropped since the row is already keyed by app.

**Runtime infra metrics.** The [shared resource sampler](../runtime-resource-usage/feature.md)
collects Docker containers, Local Command process trees, and Core itself. Docker acquisition remains
on a 10-second cadence; local samples use 3 seconds while Dashboard is viewed, otherwise 10 seconds
for Telemetry. Core retains only five minutes in RAM. Dashboard reads those snapshots directly;
Telemetry's existing backend scrapes `GET /api/internal/telemetry/metrics` as its second target and
keeps its normal SQLite history. The scrape authenticates the installed app's service token and
requires both `apps.read` and `core.read`; revoking either blocks the next scrape. Telemetry declares
both as required permissions. These samples do not pass through the OTLP collector.

Docker metrics retain their names: `container.cpu.percent`, `container.memory.bytes`, and
`container.memory.percent`. Local services and Core expose `process.cpu.percent` and
`process.memory.bytes`. Both carry app/service attribution; Core uses the reserved `hosty.core` id.
CPU is percent of one logical core and can exceed 100%; local memory sums process working sets.
The Metrics UI pins both families and includes Core in its resource selector. No app instrumentation
or privileged telemetry container is required.

The `container → app` map is read from `docker ps` once and reused across ticks. It is re-read when it
is empty (nothing running yet — the state a starting app changes), when a sample names a **Hosty**
container it has no owner for (something started since — foreign containers are excluded by the
`hosty-` name prefix, or a host running anything outside Hosty would re-read on every tick and cache
nothing), and once the map is a minute old. That age cap is not decoration: container names are
derived by `BuildContainerName`, which normalizes punctuation, so `foo.bar` and `foo-bar` with the
same service key produce the same container name — a collision the removal path already guards
against. Nothing in a sample would reveal such a takeover, so the map is bounded by age rather than
trusted until contradicted. The map is also **dropped when a tick finds nothing to sample at all**
(everything stopped, or docker is unavailable), so the next tick goes back through the cheap
`docker ps` and skips sampling: a map kept past the containers it describes would leave the expensive
call running every tick over a host with nothing to report, making the idle host the costly case. `docker stats` is deliberately
left unscoped rather than given the known container names: naming them would fail the call over a
container that stopped since the last refresh, and would hide exactly the new containers that signal
the map is stale. The sampling call itself is still one `docker stats --no-stream` per tick, which
internally waits for two cgroup samples to compute CPU% — removing that would mean supervising a
long-lived streaming child process (a new abstraction, plus restart/EOF/daemon-restart handling), a
trade deliberately not taken for a background producer with no request-path impact.

That endpoint **requires an app service token**, like every other app→Core route, and rejects a token
whose app is no longer installed. Any valid app token is accepted — the exposition is host-wide, so
there is no per-app scoping to enforce, and the token proves only that the caller is an installed
app. The backend presents its own `HOSTY_APP_SERVICE_TOKEN`, and only to Core — never to the
collector, which is a third-party image. Living under `/api/internal/` also places the route inside
the endpoint-authorization harness, which enumerates `/api` routes; the older `/internal` path sat in
that harness's blind spot, which is how it shipped unauthenticated for months (C-M10 in the
2026-07-10 Core review, since fixed and superseded; see
[the consolidated review](../../reviews/2026-09-06-consolidated-review.md#superseded-reviews)). The related ingress work is
[internal-endpoint-exposure](../internal-endpoint-exposure/plan.md).

**OTLP logs** and **traces** ride the collector's `file` exporters. The backend tails each sink every
tick, resuming from a byte offset persisted in the store's `ingest_state` table (so a restart resumes
instead of replaying), aligning to whole lines and resetting on rotation, and parses the records with
tolerant OTLP/JSON walkers. Each record or span is attributed to its app via the `hosty.app.id`
resource attribute. Spans keep OTLP nanosecond precision in the store; the query API converts to
fractional unix-milliseconds, since raw nanos exceed the JS safe-integer range.

**Console logs** (`docker logs` stdout/stderr) are a separate stream that is **never merged** with
OTLP logs. Core serves them on demand from `GET /api/apps/{id}/logs` — no store, no instrumentation,
every app covered. Shell shows them in a per-app **Console logs** dialog opened from the Installed
Apps actions menu, gated on the app's `logs` capability, so minimal logs stay reachable even with the
telemetry app uninstalled or stopped. OTLP logs are the opt-in counterpart: structured records with
severity, attributes, and `trace_id` / `span_id` correlation, only for apps that wire a logs SDK.

**Core's own logs** are a third stream, and the only one whose producer is the kernel itself. Core
feeds every record the logging pipeline emits into two fixed-capacity in-memory rings — its own
categories in one, `Microsoft.*` and `System.*` in the other — and serves them from
`GET /api/core/logs?ring=&tail=&level=`, host-admin only, because request paths run through those
records (and in Development so do app secret *key names*). Shell reads it in a **Core logs** dialog on
the Dashboard's Core card, opening on Core's own records with the request trail behind a toggle.

The rings are deliberately not `~/.hosty/core/logs/core.log`: that file exists only because the CLI
redirects Core's stdout into it on a background start, so a foreground or `npm run dev` Core has none
at all. It remains the post-mortem artifact for a Core that is **not** running, and the CLI now
rotates it (`core.log.1`…`.3`) instead of letting the next start's `>` redirect truncate the run that
just crashed.

Two rings rather than one because their densities are nothing alike: measured over 26.6 h on a live
host, ~96 % of records were the ASP.NET request pipeline and ~0.06 % were Core's own, so one shared
ring would evict the events worth reading within the hour. The same measurement sets the logging
defaults — Core previously configured none at all, which left every request at Information. The
console (which *is* `core.log`) now drops `Microsoft` and `System` to Warning and carries UTC
timestamps, where before it carried none; a provider-scoped rule keeps those categories at
Information for the rings alone, so the request trail stays available in the dialog without going to
disk. The defaults ship as the lowest-precedence configuration source, so an operator debugging an
ingress problem can still raise a category the ordinary way — `Logging__LogLevel__Microsoft.AspNetCore=Information`
in Core's environment — and win.

**Into the store, by pull.** With the telemetry app installed, the backend adds a third ingest loop
beside its two file tails: every ~10 s it reads `GET /api/internal/telemetry/logs?after=<sequence>`
with the same app service token that guards the docker-stats exposition, and records what comes back
under the reserved id `hosty.core`. Only Core's own ring is exported — at ~96 % of all records the
request trail would evict the fleet's logs from a 3-day store with a ~1 GiB ceiling — and a folded
repeat travels as one row plus a count, so a tick failing every 10 s costs one row rather than 360 an
hour. A repeat that is still going gets a fresh sequence once a minute so the pull sees it again:
otherwise the store would hold the first occurrence's count of 1 and let that row age out of retention
while the failure was still happening. This is the metric heartbeat's shape, applied to logs. The cursor lives in the store's existing `ingest_state` table alongside the file offsets; each
response carries Core's run id, and when that changes the cursor resets to zero, because Core's rings
are in memory and a restarted Core numbers from 1 again.

**Core standard tracing also uses authenticated pull.** The pinned OpenTelemetry SDK supplies
ASP.NET Core/HttpClient instrumentation and a stable internal ActivitySource. Capture is demand-driven
and bounded; Telemetry persists pages and replay cursors. `hosty.caller.app.id` identifies the verified
caller without changing the `hosty.core` producer. Core log records retain trace/span/caller identity
through the existing log pull, with no second log exporter. See
[Core API activity and tracing](../core-api-observability/feature.md) for settings, bounds and coverage.

`hosty.core` is **reserved, not registered**. The store, the query routes, and the MCP tool schemas all
treat an app id as an opaque key with no roster validation, so Core rides the same columns with no
roster registration. The Core trace extension adds its own idempotent SQLite column/index migration. What it costs instead
is a handful of deliberate special cases: the telemetry UI names it and injects it into the logs and
traces resource filters (the roster-driven dropdowns would otherwise leave its records visible under
"All resources" and impossible to isolate), the fleet responses exclude it from the *app* count they
report, and Core's MCP `tail_app_logs` answers that it is the host kernel rather than surfacing an
"app not found". It is deliberately **not** added to the app-directory roster: the ai-gateway reads
that same payload to discover providers, and Core would leak into it.

## Store, retention, and pruning

The backend's store is **embedded SQLite** (`Microsoft.Data.Sqlite`) at
`/etc/otelcol-contrib/store/telemetry.db` on the shared app-data mount — one file, no separate server
process, surviving restarts, and covered by the app-data backup model like any other app file.

The ingest loop ticks every second for the log and trace tails, but **metrics scrape on their own
~15 s cadence**: the Prometheus exporter re-serves last values on every scrape, so scraping at the
tail cadence inserted roughly a row per series per second and collapsed retention into hours of prune
churn. A flat series is additionally skipped rather than re-inserted, with a ~60 s heartbeat so it
stays legible as live and range queries keep an anchor point.

Retention is a **per-signal age cap plus a global size ceiling** — metrics 14 days, logs and traces
3 days, ~1 GiB total, all overridable by env. Pruning runs on its own ~1-minute cadence and is
**budgeted to ~250 ms per tick**: the prune shares the ingest loop and the store lock with the tails,
so an unbounded pass starves them (on a ceiling-pinned database this produced logs arriving in 3–4
minute bursts). An in-progress pass resumes on later ticks at roughly a 25 % duty cycle.

### Administrator retention review

Telemetry exposes its **Retention** page as its declared app settings. Host administrators can
use the environment defaults or set each signal's maximum age and the database size limit. The
preview counts rows beyond each age cutoff and shows active SQLite page bytes. Counts above
100,000 appear as a lower bound. The ceiling can also evict newer rows from the largest signal
tables, so a preview does not promise a specific number of bytes freed. A ten-minute review is
bound to the administrator and current policy. Confirmation changes the policy in SQLite and
the existing bounded pruner enforces it on its normal schedule. Returning to host defaults follows
the current environment after each restart.

### Consumed collector files

Storage includes the SQLite store and separately measures the log and trace exporter directories.
**Clear cache** offers ordinary, timestamp-named rotated files only after ingestion has committed
every complete record from that physical file and an acknowledgment of its full content in one
transaction. The active file, partial records, unqualified legacy offsets and unrelated files
remain in place. The owner verifies the file identity and digest again before removal. Retrying
a reviewed operation preserves newer rotations at a reused name. Deleting an acknowledged input
leaves its SQLite observations available under the normal history policy. Existing app-data
backups continue to include the SQLite store and any remaining exporter inputs.

## Query API

The backend serves appId-keyed reads on its `query` port. All of them answer 200 with an empty result
rather than failing when there is no data — observability just enabled, an app with no
instrumentation, and a stopped app all look the same:

- `GET /api/apps/{appId}/metrics?range=<seconds>` — one app's series (name, labels, timestamped points).
- `GET /api/apps/{appId}/otlp-logs?range&severity&limit` — one app's structured records.
- `GET /api/observability/logs?range&severity&limit&apps&q&callerAppId&traceId` — records merged across apps, with the
  severity floor and a case-insensitive body search applied, ordered chronologically and capped
  across apps.
- `GET /api/observability/traces?range&limit&apps&q&callerAppId` — the window's spans grouped by trace id into
  summaries (root span name/kind/app, falling back to the earliest span for a partial trace and
  flagged via `hasRootSpan`; start, duration, span/error counts, contributing apps), newest first.
- `GET /api/observability/traces/{traceId}` — every stored span of one trace, merged across apps,
  each tagged with its source app, ordered by start time. An unknown or aged-out id yields an empty
  span list with an unavailable explanation, never a 404.

`callerAppId` filters verified Core callers independently of producer. A `traceId` log query searches
all retained time ranges, retaining other filters. Both list/detail responses expose the latest Core
capture coverage. Trace details link to related logs, and correlated logs link back to the trace.

Traces are fleet-shaped by nature — one distributed trace's spans can come from several apps — so
unlike metrics and logs they have no per-app twin.

**This query API carries no auth today, and it is not confined to an internal-only network**: the
query port is published to host loopback and the collector's OTLP ingest port is host-exposed, so any
local process can read the fleet's telemetry, and anything that reaches the OTLP port can inject
spans or metrics attributed to any `hosty.app.id`. Run it on a trusted network and firewall the OTLP
port (4318). Closing this is tracked in [plan.md](plan.md); until then nothing here may assume a
trust boundary.

## Telemetry UI

The `ui` service is a Next.js app built on the marketplace system-app pattern. It reads **its own
backend directly**: its server routes proxy to `HOSTY_SERVICE_BACKEND_URL` and enrich the appId-keyed
payloads with display names from a generic Core app-token endpoint,
`GET /api/internal/apps/{appId}/app-directory` — a roster read any app can use, not a
telemetry-specific contract.

Its three pages (`/metrics`, `/logs`, `/traces`) appear through Shell's existing app navigation,
driven by the manifest's `ui` block (`entrypoint` + `navigation`).
Shell itself contains no observability code: the section, the per-app Observability tab, and Core's
read proxy were all removed once the UI moved into the app. Console logs are the one telemetry view
that stayed in Shell, because they run off Core alone.

### Telemetry Web Presentation

Telemetry UI imports the shared local fonts and light/dark Hosty tokens. Purple owns the first
chart series and Blue moves to the second slot, preserving distinct data colors. Charts use themed
cards, axes and tooltips, with independent gradient IDs. Technical table values use JetBrains Mono;
selection and keyboard focus use the shared lime controls. External navigation SVGs use a neutral stroke with at least 3:1 contrast against the adopted
light/dark navigation backgrounds; external images do not inherit the surrounding link color.

The app-owned Telemetry cell mark identifies empty states. Loading remains labelled and animated,
with a static reduced-motion form. Initial roster errors block dependent pages with Retry rather
than showing empty telemetry. Logs and traces start in loading during the existing debounce.
Failed first metric/list/detail reads show unavailable; successful empty and not-found responses
remain distinct. Confirmed nonempty lists and metric results stay readable with a refresh error;
Actual query/roster failures use a red failure notice with a distinct icon; WARN records remain
amber data. Retained log/trace lists identify their last successful resource, range, severity and
search scope whenever pending or failed filters differ, including the search debounce. The Logs
source column follows the displayed data, and retained metric sections report their own successful
range after partial refreshes. Successful results clear the previous-results notice;
trace details keep their existing clear-on-read behavior. Successful filtered log/trace searches report no matches
for nonempty trimmed search text, retaining the separate no-data, loading and unavailable states.
Trace detail focuses its All traces control once and restores the originating list row on return,
with an enabled-control fallback if that row disappears; refresh retains the current focus.
Row action chevrons use the full muted foreground. The light fourth data series uses stronger amber
without changing the dark palette. Inside waterfall labels sit on a neutral card backplate, retaining
bar positions and readable durations for full and near-end minimum-width spans.
 The backend Core-roster empty fallback
and existing routes, resource selection, authorization and query contracts remain unchanged.

Resource pickers wrap complete labels within the viewport. Header actions wrap rather than consume
the heading at intermediate widths. Filtering the metric tree to no selectable matches reports that
result without hiding pinned infrastructure or clearing selected charts; whitespace-only search is
not a no-match result. Log and span detail attributes retain complete selectable keys and multiline
values, with stacked phone rows and bounded wide columns; table scrolling remains available.

## Design decisions

**Why the store left Core.** Core does not consume telemetry for its own logic — it only re-served it
— while owning a store in the lifecycle kernel cost a 10 s poll latency, no persistence across
restarts, and a responsibility off-model relative to the platform's capability-provider split
([final-hosty-architecture.md](../domain-model/feature.md)). The fix was not "delete the store"
but "move it where it belongs": something has to be queryable, because the collector is a funnel, a
browser cannot tail `traces.jsonl` or run `docker stats`, and `container → app` attribution is
host-side knowledge.

**Why Core cannot fully exit.** Infra metrics and console logs fundamentally require host Docker
access, which only Core has, and the whole split exists to keep the telemetry containers
unprivileged. Giving the backend `docker.sock` is explicitly rejected — it re-introduces exactly the
root-equivalent access this design avoids. So Core keeps a thin producer role and loses only the
store.

**Why SQLite over a TSDB.** A TSDB natively stores only metrics (logs need Loki, traces need Tempo),
so "use a TSDB" re-lands the three-component external stack the non-goals reject; and at single-host
scale, with a ~15 s cadence and days of retention, its compression and high-cardinality advantages do
not pay for a second process, a foreign query language, and a separate ops model. SQLite is also
AOT-clean (`SQLitePCLRaw.bundle_e_sqlite3`) and backs up by copying a file. Its cost — no columnar
compression, and range-bucketing and eviction written by hand — is small here. Not chosen: a straight
in-memory lift (still loses data on restart) and DuckDB (immature .NET AOT story, weaker under
concurrent writes for a write-heavy profile). The store sits behind a store seam, so if *metrics*
volume ever outgrows it, only metrics need to move.

**Why writes go direct and reads no longer proxy.** Writes must go direct: routing every app's OTLP
through Core would re-seat Core on the high-volume data path — the exact thing this design removed —
and break the standard OTLP contract for no gain. Reads were briefly proxied through Core to reuse
its admin session gate; once the UI became a system app with its own origin and Hosty identity, the
proxy was pure indirection and was deleted. The generalized platform rule
([ai-agent-bridge/feature.md](../ai-agent-bridge/feature.md#token-mechanics)) still holds: a thin Core
proxy is right only for admin-only, low-volume, request/response reads whose surface already lives in
Core.

**Auth model: reuse the platform's, split by direction.** Host-user auth (Core sessions) gates the
console-log read; app-service tokens gate app→Core routes, including the docker-stats exposition and
the app-directory roster; app-to-app auth is deliberately absent platform-wide
([cross-app-dependencies.md](../cross-app-dependencies/feature.md): single-tenant homelab, all installed apps
trusted), and telemetry inherits that. What the telemetry data path itself has is a **network**
posture, not a token: the collector's OTLP ingest port is `expose: host`, so it binds `0.0.0.0` and
is reachable from the LAN unless the host firewall blocks it (see [raw-ports.md](../raw-ports/feature.md)),
while the backend's query port takes the default loopback bind and is reachable by any process on the
host. Neither is on an isolated network, so neither is behind a boundary that would justify their
lack of auth. Closing that gap is [plan.md](plan.md)'s first deliverable.

## Key code

- `apps/telemetry/manifest.json` — the three-service system-app manifest, endpoints, and `ui` block.
- `apps/core/src/Haas.Hosty.Core/CollectorBootstrap.cs` — app id, container paths, the owned collector
  config, and the capability provisioner.
- `apps/core/src/Haas.Hosty.Core/RuntimeResourceSampler.cs` — shared acquisition, RAM history and
  Prometheus snapshot. `DockerStatsExposition.cs` / `DockerStatsParser.cs` acquire Docker samples;
  `LocalResourceReader.cs` measures owned process trees.
- `apps/core/src/Haas.Hosty.Core/LifecycleEndpoints.cs` — `GET /api/internal/telemetry/metrics` (app
  service token required) and `GET /api/apps/{id}/logs` (console tail).
- `apps/core/src/Haas.Hosty.Core/CoreLogBuffer.cs` — the two rings, their capacity and
  collapse-on-repeat; `CoreLogBufferLoggerProvider.cs` feeds them from the logging pipeline and
  `CoreLogEndpoints.cs` serves `GET /api/core/logs`. `HostyCoreApplication.ConfigureLogging` sets the
  console/ring split. `CoreCommand.RotateCoreLog` (CLI) rotates the file.
- `apps/shell/src/app/shell/dialogs/core-logs-dialog.tsx` — the Core logs dialog, opened from
  `CoreSection` in `pages/dashboard-page.tsx`.
- `apps/telemetry-backend/src/Haas.Hosty.TelemetryBackend/Telemetry/CoreLogPullParser.cs` — parses
  Core's pull payload and attributes it to `hosty.core`; `Ingest/TelemetryIngestService.PullCoreLogsAsync`
  is the loop and its cursor/run-id reset.
- `apps/telemetry-ui/src/lib/core-source.ts` — the reserved id in the UI, used by `lib/enrich.ts` and
  the logs/traces resource filters.
- `apps/core/src/Haas.Hosty.Core/DomainEndpoints.cs` — `GET /api/internal/apps/{appId}/app-directory`,
  the roster the UI labels appIds from.
- `RuntimeTelemetrySettings.FromManifest` / `BuildTelemetryEnvironment` (`RuntimeAppManifest.cs`) —
  manifest opt-in and `OTEL_*` injection; `ResolveTelemetryEndpointAsync` (`CoreLifecycleService.cs`)
  resolves the endpoint per start.
- `apps/telemetry-backend/src/Haas.Hosty.TelemetryBackend/` — `TelemetryBackendOptions.cs` (env
  contract, cadences, retention), `Ingest/TelemetryIngestService.cs` (scrape + tails + budgeted
  prune), `Ingest/MetricDeduplicator.cs`, `Telemetry/SqliteTelemetryStore.cs`, `Query/`, and
  `Program.cs` (the query routes).
- `apps/telemetry-ui/src/lib/backend.ts` / `roster.ts` — backend URL resolution and appId→name
  labelling; `src/app/api/**` — the UI's proxy routes; `src/app/{metrics,logs,traces}` — the pages.
- `apps/shell/src/app/shell/dialogs/app-details-dialog.tsx` — the capability-gated Console logs section
  in standalone App Details; Core console logs retain their separate Shell dialog.

The app exposes the SDK GET/POST adapter at `/api/hosty/ui/[...action]` behind the existing
administrator session gate. It supplies host verification, navigation metadata and tool resolution,
so Shell policy hides app navigation after reloads and standalone navigation finishes loading.

## Testing Expectations

- Check a signed-in administrator can preview, confirm and reset retention through the app settings. Verify age counts, saved overrides after restart, unchanged host defaults, denied origins and stale reviews.
- Send OTLP to the collector and confirm its acknowledged rotation can be removed through Core. Preserve active streams, unknown copies, rejected records, retained database history and new files on replay.
- Build the backend Docker image from the repository root for both `linux/amd64` and
  `linux/arm64`; SDK-linked Core contracts must be available during `dotnet publish`.

- Verify red request failures remain distinct from amber WARN records. Preserve cached data and its
  actual resource/query/range provenance through new filter debounce, delayed reads and errors;
  keep Logs source attribution visible and check per-resource ranges after partial metric refresh.
  Successful fresh reads clear the retained-results cue without resetting input or selected metrics.
- Visual/keyboard checks distinguish successful search misses from empty, loading and failed reads;
  preserve search and focus through trace entry/return, refresh and a disappearing-row fallback.
  Verify labelled severity, full-contrast action chevrons and readable waterfall durations in both
  themes, including near-end minimum-width spans without changing their timing geometry.

- SDK UI routes cover authenticated bootstrap/navigation/panels reads, same-origin navigation
  resolution, and rejection of anonymous, non-administrator and cross-origin requests.

- **Collector config and bootstrap.** The provisioner writes the config and creates the logs, traces,
  and store subdirectories, keyed off the `otlp-collector` capability rather than an app id.
- **`OTEL_*` injection.** Opt-in manifests produce the full env set in both the docker
  (`host.docker.internal`) and localCommand (loopback) endpoint forms; an app that has not opted in,
  or a host with no resolvable collector endpoint, produces none.
- **Core's own logs.** The rings keep order, drop oldest-first at capacity, and fold a repeat of the
  newest record into a count with first/last-seen stamps rather than spending a slot per repeat — repeated producer failures must not consume a new slot on every tick.
  Framework categories reach the framework ring and never Core's own. `GET /api/core/logs` refuses a
  non-admin session, honours `ring` / `tail` / `level`, and rejects a malformed filter with its own
  error code. The shipped logging defaults quiet `Microsoft`/`System` while sitting beneath every
  other configuration source, so an environment override still wins. The CLI's rotation keeps the
  previous runs and is a quiet no-op when there is no log yet.
- **The pull.** `GET /api/internal/telemetry/logs` rejects a missing, invalid, or uninstalled-app
  token, exports only Core's own ring, caps one page, and holds the caller's cursor when nothing is
  new. The backend's loop resumes from its persisted cursor rather than replaying, and re-asks from
  zero when the run id changes — but *not* on a first pull against an empty store, which is a cursor
  of zero already. An unreachable Core contributes nothing and keeps the cursor.
- **The reserved id.** `hosty.core` is selectable in the UI's resource filters, is excluded from the
  app count the fleet responses report, and makes Core's MCP `tail_app_logs` explain the category
  error instead of reporting a missing app.
- **Core producer.** The shared sampler preserves the three `container.*` series, adds the two
  `process.*` series with app/service attribution, and survives a Docker-less host. It idles only
  when neither a Dashboard lease nor a running Telemetry app needs samples. Resource history,
  lifecycle-state and process-identity coverage is specified in
  [runtime resource usage](../runtime-resource-usage/feature.md).
  The owner map is read once across ticks, re-read when a sample names a *Hosty* container it does not
  know, re-read once it reaches its age cap (the guard for a container name taken over by a colliding
  app id), left alone for foreign containers, dropped when a tick finds nothing to sample, and never
  latched by an empty result — a host with nothing running keeps asking cheaply and skips the sampling
  call entirely.
  The exposition endpoint rejects a missing, invalid, or uninstalled-app token with 401 and serves a
  valid one — the regression guard for the "internal means safe" class of mistake — and the
  endpoint-authorization harness must keep enumerating the route.
- **Backend ingest.** Prometheus parsing (including dotted metric names), OTLP/JSON log and span
  parsing, tail resumption across offsets and rotation, and the metric deduplicator's unchanged-skip
  plus heartbeat behaviour.
- **Backend store and query.** Schema init, per-signal retention and the size ceiling, prune
  resumption across budget slices, and every query shape returning an empty result — never an error —
  for unknown apps, empty windows, and unknown trace ids.
