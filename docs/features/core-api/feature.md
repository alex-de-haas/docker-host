---
created: 2026-05-13
updated: 2026-12-14
summary: Core's browser and control APIs and the serialization rules every endpoint must follow.
components: [apps/core]
---

# Core API

## Description

Hosty Core exposes browser APIs for Shell and app auth, plus a local control API for the CLI. The current lifecycle surface is runtime-app oriented.

Every request-body record reachable from a mapped endpoint carries a `[JsonSerializable]` entry in `CoreJsonSerializerContext`. This is a hard requirement of the whole surface rather than a per-endpoint detail: routing builds the endpoint data source lazily on the first request and resolves JSON metadata for every mapped body type while doing so, so a single missing entry fails the build of the entire route table and Core answers 500 to every request while still starting, adopting containers and completing autostart. It also cannot be caught by running Core from source — `ConfigureServices` inserts the source-generated context at the head of the resolver chain, leaving the reflection resolver behind it under the JIT host, while the published Native AOT binary has that context alone.

## Browser APIs

A Host user session may be presented either as the `hosty_session` cookie or as `Authorization: Bearer <session id>`. The bearer form exists for non-browser clients (the native Apple client in `apps/shell-swift`); it carries the same session record, expiry, and revocation, and mints nothing new. Two rules hold it together: the cookie takes precedence whenever both are present, and only a bearer-presented session is exempt from the CSRF pair below — a browser request cannot opt itself out. See [Auth And Gateway Model](../auth-gateway/feature.md).

Mutating browser endpoints are CSRF-protected: `GET /api/auth/csrf` sets the double-submit cookie and returns the token to echo in `X-Hosty-CSRF`.

- `GET /api/core/status` - public Core status.
- `GET /api/storage` - administrator cached disk-usage snapshot; no acquisition on read.
- `POST /api/storage/refresh` - administrator background recount with a replayable UUID requestId;
  app-mediated calls require the dedicated storage metadata permission. See
  [managed storage usage](../storage-usage/feature.md).
- `GET /login` - Core-owned email/password login page in every environment, including Development.
- `POST /login` - verify local email/password credentials and create a Core session, then follow a validated continuation or return to Shell.
- `GET /api/auth/session` - inspect the caller's existing session. POST is not supported; knowing a user ID cannot create a session.
- `GET /api/apps` - apps visible to the active Host session, including the selected runtime and available `runtimeProfiles`.
- `GET /api/profile` / `PUT /api/profile` - current-user ID/email/display-name read and display-name edit. App identity is sufficient; no `users.read/manage`. These routes expose no source-provider metadata or Git identity.
- `/api/source-connections` - current administrator's source-provider summaries, Git attribution, PAT/device connection setup and connection management. App reads accept `apps.sources.full` or `sources.connections`; connection mutations require `sources.connections`. Credentials stay in Core. See [profile and source connections](../user-profile-connections/feature.md).
- `GET /api/users` - admin user directory state.
- `POST /api/auth/bootstrap` - consume a setup token, create the first administrator, store the submitted password credential, and create a Core session.
- `POST /api/auth/recovery` - consume a recovery token, create or restore an administrator, replace the submitted password credential, and create a Core session.
- `GET /api/auth/apps/protocol` - fixed no-store metadata `{ version: 2 }`.
- `POST /api/auth/apps/authorize` and `POST /api/apps/{appId}/launch-code` - authenticated issuers;
  require a canonical `codeChallenge` and `codeChallengeMethod=S256` alongside the validated redirect.
- `POST /api/apps/{appId}/sign-in-intent` - app-origin browser form initiation, with state, redirect,
  public S256 challenge and optional silent/popup mode. Exact Origin/navigation checks precede the
  isolated nonce cookie and 303 immutable continuation for HTTPS and HTTP literal-IP Core origins.
  HTTP on canonical `localhost` or `.localhost` instead returns Core-origin HTML that stores the
  nonce in the current context's `sessionStorage` and submits a body-proof continuation POST.
- `GET /api/apps/{appId}/open?requestId=...` - cookie-bound one-time browser continuation for HTTPS
  and HTTP literal-IP origins. It checks the nonce before login, then claims and issues once after
  normal access checks. On named HTTP localhost hosts it only returns a reader for existing stored
  proof, without creating a nonce or issuing a code. Successful popups post only code/state to the
  validated app origin. Bare validated redirect links bootstrap the app without a code; direct
  proof-bearing GETs are refused.
- `POST /api/apps/{appId}/open?requestId=...` - named-HTTP continuation requiring the exact Core
  Origin and the frozen intent's navigation mode. Its URL-encoded body is bounded to 8 KiB and
  contains the nonce plus at most sixteen browser nonce proofs; the nonce never enters a URL.
  Current session and access checks precede atomic claim and issuance. Silent frames never receive
  login HTML; unavailable nonce storage returns state-bound `login_required`, while popup recovery
  reports an actionable error without credentials. Named HTTP has no plain-cookie fallback.
  Other HTTP DNS hosts and Core/app cookie-host collisions are refused.
- `POST /api/auth/apps/token` - exchange `{ code, codeVerifier }` using the target app service-token
  bearer. App match and constant-time S256 proof validation precede consumption. See
  [App Code Exchange](../app-code-exchange/feature.md).
- `POST /api/auth/apps/revalidate` - validate an app identity token; requires the calling app's `HOSTY_APP_SERVICE_TOKEN` as a bearer token and rejects tokens issued for another app.
- `POST /api/auth/trusted-proxy/session` - create a session for a reverse-proxy-asserted user; disabled unless `HOSTY_TRUSTED_PROXY_SECRET` is configured and the proxy presents it via `X-Hosty-Trusted-Proxy-Secret`.
- `POST /api/apps/{appId}/switch-runtime/plan` - admin runtime switch review for browser Shell clients.
- `POST /api/apps/{appId}/switch-runtime` - admin runtime switch apply for browser Shell clients; CSRF-protected and requires the reviewed plan digest.
- `GET /api/apps/{appId}/update-status` - read-only update availability, projected from the app's cached plan (no network work when one is fresh); `?refresh=true` forces a single-app rebuild. Applies to system apps too.
- `POST /api/apps/update-check` - admin fleet update check: starts or joins a sweep that builds and caches a plan per updatable app, and returns immediately. Progress is the `updateCheck` block on `GET /api/apps`; per-app verdicts land on each app summary.
- `GET /api/apps/{appId}/update/plan` - the app's cached pending plan, or null when none is pending (never built, expired, or consumed by an apply).
- `POST /api/apps/{appId}/update/plan` - admin reviewed update plan for browser Shell clients (system apps included); caches the plan as the app's pending plan.
- `POST /api/apps/{appId}/update` - admin update apply; CSRF-protected and requires the reviewed plan digest. Enqueues the apply and returns immediately: validation errors answer inline, then the apply runs detached from the request, with `operationStatus: "updating"` on the record as progress. The `/control/v1` twin stays synchronous.
- `POST /api/apps/install/feed/plan` - admin install review from an untrusted HTTP(S) `app-feeds.0.1` URL and optional feed id.
- `POST /api/apps/install/feed` - CSRF-protected feed install apply; Core re-resolves the feed and manifest and requires the reviewed plan digest.
- `GET /api/apps/{appId}/feeds` - list the feeds resolved from an installed app's stored `FeedsUrl` and return its followed feed id.
- `POST /api/apps/{appId}/feed` - select a future update feed from the installed app's stored feed document without changing the running app.
- `GET /api/internal/apps/{appId}/directory/users` - scoped app directory for runtime apps with `HOSTY_APP_SERVICE_TOKEN`.
- `GET /api/internal/apps/{appId}/secrets` - list the app's stored secret **key names** (never values); `HOSTY_APP_SERVICE_TOKEN`.
- `GET /api/internal/apps/{appId}/secrets/{key}` - read one stored secret; `404` means no secret is stored, an expected reconnect-required state.
- `PUT /api/internal/apps/{appId}/secrets/{key}` - store or replace a secret (`{ "value": … }`, non-empty UTF-8 ≤ 16 KiB, ≤ 256 keys per app).
- `DELETE /api/internal/apps/{appId}/secrets/{key}` - delete a secret; idempotent. See [App Secrets Store](../app-secrets-store/feature.md).

Public ingress (see [Cloudflare Ingress](../cloudflare-ingress/feature.md)). The connection endpoints are
host-admin; the publication ones are app-scoped and also host-admin. Both refuse when the active ingress
provider is not `cloudflare-remote`.

- `GET /api/core/cloudflare/token-template` - the dashboard token page plus the permission groups to grant.
- `GET /api/core/cloudflare/status` - the connection projection: masked token summary, discovered
  account/zone/tunnel, connector health, and the connector-locality verdict.
- `POST /api/core/cloudflare/connect` - connect a scoped API token. `{ token, accountId?, zoneId?, tunnelId? }`;
  the three ids answer an ambiguity a previous attempt reported. Answers `409` with
  `{ code, message, selection: { kind, options } }` when a choice is required.
- `POST /api/core/cloudflare/disconnect` - `{ removePublished? }`. Keep (the default) leaves every published
  route and record; Remove deletes them first and answers `409 cloudflare_disconnect_incomplete` without
  disconnecting when any deletion fails.
- `GET /api/core/cloudflare/diagnostics` - read-only drift check of stored publications against Cloudflare,
  plus the public endpoints that have no address at all. Mutates nothing.
- `GET /api/apps/{appId}/public-origins` - this app's publications with their per-endpoint state.
- `POST /api/apps/{appId}/public-origins/publish` - `{ endpointKey, label, adopt? }`. `adopt` takes over a
  pre-existing DNS record after a `409 cloudflare_hostname_conflict`.
- `POST /api/apps/{appId}/public-origins/unpublish` - `{ endpointKey }`.

Core exposes no catalog or Marketplace proxy endpoints. The optional `hosty.marketplace` system app owns its source and storefront. Shell accepts its bounded install intent and calls the generic feed endpoints above; Core independently validates the feed and manifest.

`/api/core/status` reports effective public origins. If `HOSTY_CORE_PUBLIC_ORIGIN` or `HOSTY_SHELL_PUBLIC_ORIGIN` is unset, Core falls back to `http://localhost:<core-port>` and `http://localhost:<shell-port>`.

Native in-place activity renewal additionally sets `interactiveRenewal: true` only after fresh normal Core login. This flag requires a live primary-session bearer; device, delegated, app-service and scoped credentials receive `native_session_required`. Generic launch remains identity-only.

## Source Document Reads

The bounded read endpoints under `/api/internal/apps/{appId}/source-documents` require the calling
app's service bearer, `apps.sources.read`, and a current administrator credential in
`X-Hosty-User-Token`. Accepted user credentials are the app's current session, an assistant MCP
invocation credential addressed to this app, and an app-scoped access token with `mcp:read`.
Discovery-only MCP credentials and mixed Core session cookies are refused. MCP credentials do not
authorize other Core APIs.

- `GET /repositories` lists installed source repository/branch entries and workspace-derived entries.
- `GET /repositories/{repositoryId}/documents` lists `docs/**/*.md` for `version=target`, `base` or
  `worktree`, with `workspaceId` for workspace versions and `refresh=true` for a target fetch.
  Optional `path` returns a focused listing for one guarded document instead of reading all blobs.
- `GET /repositories/{repositoryId}/content` reads `path` using the listed target/base `commit` or
  worktree `expectedSha`; stale versions and arbitrary commits are conflicts.
- `GET /workspaces?repositoryId=...` projects unreleased workspace states and their own document changes.

Responses are no-store. Content is restricted to regular Markdown documents under `docs/`, at most
one MiB per file. Component and link validation receives only existence/directory metadata for
paths mentioned by a document. The contract and grant/fetch rules are documented in
[Plan Tracking](../plan-tracking/feature.md).

## Control APIs

The CLI discovers Core control information from the local run directory and sends `X-Hosty-Control-Secret` to `/control/v1`.

- `GET /control/v1/apps`
- `POST /control/v1/apps/install`
- `POST /control/v1/apps/{appId}/start`
- `POST /control/v1/apps/{appId}/stop`
- `POST /control/v1/apps/{appId}/restart`
- `POST /control/v1/apps/{appId}/update/plan`
- `POST /control/v1/apps/{appId}/update`
- `POST /control/v1/apps/{appId}/switch-runtime/plan`
- `POST /control/v1/apps/{appId}/switch-runtime`
- `POST /control/v1/apps/{appId}/feed`
- `POST /control/v1/apps/{appId}/remove`
- `GET /control/v1/apps/{appId}/health`
- `GET /control/v1/apps/{appId}/logs`
- `GET /control/v1/users/summaries?appId={appId}`
- `POST /control/v1/auth/setup-token`
- `POST /control/v1/auth/recovery-token`
- `POST /control/v1/apps/{appId}/identity`
- `POST /control/v1/apps/{appId}/open-link` - validated credential-free app/Shell URL; no expiry or
  claimed user, and legacy `user` fields receive explicit migration guidance.

## Backups

App backups cover the primary app data directory only:

```text
<HOSTY_HOME>/apps/<app-id>/data/
```

External mounts are excluded.

An operator-triggered manual backup of a running app briefly stops it to copy a consistent snapshot, then restarts it; the Core-managed `pre-update`/`pre-runtime-switch`/`pre-restore` backups already run against stopped data. See [App Data Backup Retention](../app-data-backup-retention/feature.md) for the full consistency behavior.

The manual backup response keeps the nullable `backup` field. `runtimeRecovery` is
`not_required`, `restored` or `waiting` for dependencies. A restart failure remains an HTTP
error with `code` and `message`. It also reports `runtimeRecovery: "failed"`, `backupOutcome`
(`created`, `no_data`, `not_started`, `cancelled` or `failed`), the saved `backupId` when
available, and `backupErrorCode` for a failed stop or copy. Check for an existing archive
before repeating the operation.

## OAuth Credential Administration

- `GET /api/auth/oauth/clients`: active OAuth registrations for administrators, including exact
  client id and live-grant count; deleted registrations are omitted.
- `DELETE /api/auth/oauth/clients/{clientId}`: administrator browser session plus CSRF; tombstone,
  grant/session cascade and stream closure. Idempotent retries finish incomplete cleanup;
  `503 oauth_cleanup_incomplete` means issuance is blocked but the session cascade needs retry.
- `GET /api/auth/credentials`: credential fingerprints and metadata, never token values. OAuth rows
  include `oauthClientId`, `oauthClientName`, `lastRequestAt` and `lastRefreshAt`; timestamps can be
  absent for unknown activity. Existing `lastSeenAt` remains for compatibility.
- `PATCH /api/auth/credentials/{fingerprint}/label`: `{ "label": "..." }`; administrator browser
  session plus CSRF. Renames a device/manual credential or OAuth grant without changing authority.
- `POST /api/auth/oauth/requests/{id}/decide`: browser session plus CSRF; optional `scopes` on an
  approval selects a validated subset of the parked request (omitted means read). Core audience
  approval requires an administrator. See [OAuth](../mcp-oauth/feature.md) for issuance/refresh policy.

## Core Development Control

The admin Source/status/operation routes and the CSRF-protected restart contract are documented in
[Core development mode](../core-dev-target/feature.md#durable-restart-operations). Restart takes a
client UUID and live instance identity; its 202 result means accepted, with durable status lookup.
Source saves use revisions, and stale launch intent is refused. Public status omits launch paths;
authenticated status and local control include the factual mode/project/generation and start identity.

## Testing Expectations

- Every browser endpoint enforces its documented authorization: session, admin session, or app service token.
- Mutating browser endpoints reject a missing or mismatched CSRF pair unless the session was presented as a bearer.
- Control endpoints reject a missing or wrong `X-Hosty-Control-Secret`.
- Reviewed-plan endpoints refuse an apply whose digest does not match the plan that was built.
- `/api/core/status` redacts host detail for an anonymous caller while still identifying the component and version.
- Every request-body record reachable from a mapped endpoint resolves in `CoreJsonSerializerContext`. Asserted against the context directly rather than through the request pipeline, whose fallback resolver under the JIT test host is exactly what would hide the defect, and guarded against inspecting nothing so a change to the endpoint metadata shape cannot make it pass vacuously.
