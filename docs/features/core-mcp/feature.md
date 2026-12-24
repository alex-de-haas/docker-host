---
created: 2026-08-09
updated: 2026-12-23
summary: Canonical Core tools group platform features and mediate provider-owned tasks, sessions and history with current authority and conservative Harness policy migration.
components: [apps/core, apps/harness]
---

# Core MCP

An embedded Model Context Protocol endpoint on Core, giving agent clients typed tools for the things
Core already knows — which apps exist, what state they are in, what their logs say — instead of
leaving them to guess at shell commands. This is step 5 of the
[AI Agent Bridge](../ai-agent-bridge/feature.md) rollout; the umbrella's 2026-07-11
[decisions](../ai-agent-bridge/feature.md#decision-log) govern it:
Core MCP is embedded in Core rather than a separate service, and it stays control-plane only — it
never performs or proxies work that belongs to a runtime app's own domain API.

## Endpoint

- Streamable HTTP at `/api/mcp`, served in the Core process by
  `ModelContextProtocol.AspNetCore`, registered alongside every other endpoint group.
- The route lives under `/api` deliberately. Core's authorization guardrails sweep the live endpoint
  table and require every `/api` route to reject an anonymous caller; putting MCP anywhere else would
  have made it the one route in Core exempt from that sweep. A test asserts the route is visible to
  the sweep, so the SDK changing how it maps endpoints cannot silently drop the coverage.
- The HTTP transport is **stateless**. Each POST is self-contained: callers do not need a
  `Mcp-Session-Id` from initialization, and Core exposes no separate `/sse` endpoint. That suits
  read-only tools, which never need a server-to-client request, and it means the SSE lifetime problems Core's event stream had to solve
  (connected-flush, heartbeats, shutdown-linked cancellation) do not arise here.

## Authorization

- Admin-gated by an endpoint filter that runs before the protocol handler sees the request, so a
  non-admin never learns which apps exist. An anonymous POST gets 401 with a `WWW-Authenticate`
  protected-resource metadata challenge, allowing an external client to discover OAuth. An invalid
  bearer gets 401; a valid non-admin session gets 403.
- Cookie-authenticated requests require a matching CSRF token, as on every session-authenticated
  `/api` mutation; a missing or invalid token gets 403. CSRF validation is enabled only when the
  selected credential is a session cookie. Bearer credentials remain CSRF-exempt platform-wide.
- The direct credential shapes that pass the filter are: an administrator session, a
  [scoped access token](../scoped-access-tokens/feature.md) with audience `hosty:core` and
  `mcp:read`, and a delegated token addressed to `hosty:core` (the facade's on-behalf-of path, still
  administrator-only, re-read from the directory rather than trusted from the claims). Each accepted
  caller is resolved into `McpCallerGrants` — who is acting, and whether they hold lifecycle
  authority — which the mutation tools consult.
- An assistant-specific MCP credential is a separate path: Core revalidates the administrator,
  assistant link and parent authority online, then checks the installed assistant's Core permission
  for each tool. Audit search requires `core.logs`; lifecycle requires `apps.lifecycle`; updates
  require `apps.install`. Discovery-only credentials cannot call tools. See
  [Agent MCP directory](../agent-mcp-directory/feature.md).

[OAuth issuance](../mcp-oauth/feature.md#resource-indicators-are-the-audience-rule) can grant individual Core scopes or Full access to all current and future Core MCP permissions. Invocation enforcement is unchanged:
a catalog entry is not permission to execute it, and delegated/facade callers remain unable to mutate.
New authorization creates a new grant; refresh cannot exceed its approved authority.

## Tools

Read tools and lifecycle/update mutations, and every one **says what it is on the wire**: the read
tools advertise `annotations.readOnlyHint: true`, the mutations do not, and `stop_app`/`restart_app`
declare `destructiveHint`. A tool's nature is not something a client can see from the design — an
agent client with an approval gate must assume an unannotated tool may mutate (run unattended, that
means refusing to call it at all), and a mutation claiming to be read-only would sail through every
filter built on the hint. Hosty already holds *apps* to this bar (`hosty mcp` will not export a tool
that does not declare itself), so Core declaring nothing was Core exempting itself from its own
contract.

Results are shaped for a model rather than a UI: small, flat, and naming apps by their reverse-DNS id
so a follow-up call needs no disambiguation.

| Tool | Returns |
| --- | --- |
| `list_apps` | Every installed app's id, display name, version, runtime state, operation status, system flag, and last error |
| `get_app_development_guide` | One bounded topic with Core version, guide revision, manifest schema and topic index; see [app development guidance](../app-prototype-workspaces/feature.md#docker-preview-and-agent-guidance) |
| `get_app` | One app's detail: description, selected runtime profile, resolved endpoint URLs, declared platform interfaces, last error |
| `get_host_status` | Core version and app counts — total, running, not running, and how many report an error |
| `tail_app_logs` | The tail of one app's console output, with the line budget that was used |
| `search_audit` | Filtered audit records with actor, outcome and the effective query window |
| `plan_app_update` | Current/target version and runtime, changes, backup flag, source availability and plan digest |
| `apply_app_update` | Acceptance of that digest for background execution, or an explanation of refusal/failure |
| `get_core_development` | Factual launch identity, Source selection and pending revisions |
| `get_core_operation` | Durable status for a Core lifecycle operation |
| `restart_core` | A durable restart operation preserving the factual launch target |
| `repository_get`, `repository_list` | [Repository metadata](../repository-management/feature.md) for a selected GitHub account |
| `repository_create` | An empty personal GitHub repository with public (default) or private visibility |
| `actions_list_runs`, `actions_get_run`, `actions_get_logs` | [GitHub Actions](../github-actions/feature.md) runs, attempt-specific jobs, steps and bounded log excerpts |
| `actions_rerun_failed` | A reviewed retry of failed jobs and their dependents with a durable request ID |

- **Bounded by construction.** `tail_app_logs` clamps its line count to 1–500 and echoes the budget
  it actually used, so an agent that asked for more knows it was capped rather than concluding the app
  only ever logged that much. `list_apps` projects a fixed small set of fields; everything else costs
  one `get_app`.
- **Failures come back as results, not transport errors.** An unknown app id answers with a message
  naming the id and pointing at `list_apps`; an unreadable log answers with the reason alongside the
  app id and budget. A model can act on an explanation but can only give up on a JSON-RPC error.
- Missing required arguments return an `isError` result with `mcp_argument_required` and the declared
  argument name. Incorrect top-level JSON types return `mcp_argument_invalid` with the expected type.
  These checks use the tool's published schema before argument binding; `workspaceId` remains required
  for workspace observations. Optional defaults and nullable types retain their declared behavior.
  Tool-specific validation still owns value and nested-object constraints. Unexpected tool exceptions
  remain sanitized; these diagnostics include no supplied values or exception details.
- `tail_app_logs` is named for what Core has: an on-demand read of container or process output, not a
  searchable store. Structured, queryable logs live in the telemetry backend — an optional app whose
  query API carries no authentication and which Core deliberately stopped proxying. It should declare
  its own `mcp` interface and own those tools rather than have Core reinstate that proxy.
- Payloads serialize through Core's source-generated JSON context, the same path as every HTTP
  response, and are returned as JSON strings inside the MCP tool result.

## Lifecycle Mutations

`start_app`, `stop_app`, `restart_app` — the payoff "stop Solitaire" asks for. They were withheld
until the question "where does the approval live" had an answer, because a mutation tool here is
reachable by any external client holding a credential, and the assistant's harness gate pauses only
that harness's own calls. The answer is **the approval lives in Core**, as a standing grant: the
`mcp:lifecycle` scope on a [scoped access token](../scoped-access-tokens/feature.md). An
administrator issuing that credential *is* the approval, and revoking it withdraws it — for every
caller, whichever client they run.

The gate stopped being all-or-nothing the moment mutation tools existed. The endpoint filter
resolves each accepted caller into `McpCallerGrants` — who is acting, and whether they hold
lifecycle authority — and the tools consult it:

| Caller | Reads | Mutations |
| --- | --- | --- |
| administrator session | yes | yes — the full-role credential, by role, as on every `/api` lifecycle route |
| `hosty:core` token with `mcp:read` | yes | refused, naming the scope |
| `hosty:core` token with `mcp:lifecycle` | yes | yes |
| Direct Core OAuth token with `mcp:read` and `mcp:full` | yes | yes, subject to current administrator authority and operation requirements |
| delegated token (the facade path) | yes | **never** |
| assistant-specific MCP credential | per Core permission | per Core permission and confirmed assistant link |

Cookie-authenticated administrator calls to `apply_app_update` accept only routine cached plans;
review-required changes use Core confirmation. The filter derives this policy from the credential
actually authenticated, so an extra unscoped bearer header or tool argument cannot override a cookie session.
Scoped `mcp:update` bearer credentials retain their standing update authority and existing permission,
mount and source guards.

Delegated-token restrictions are deliberate and role does not override them: a delegated token
carries sub, role and audience, not its parent credential's scopes, so it cannot prove a standing
grant. The facade exports only `readOnlyHint: true` tools. Assistant-specific credentials use the
separate online permission checks described above. Issuance binds `mcp:lifecycle` to `hosty:core`
(`scope_invalid_for_audience` otherwise) and requires `mcp:read` alongside it
(`scope_requires_read`): `mcp:read` is the entry to the surface, so a lifecycle-only credential
would be minted cleanly and refused on every call — unable to invoke the very tools it names. Both
are the same refusal philosophy: a credential that cannot work is refused while the operator is
still looking at the form.

The details follow the surface's existing conventions, and one of its own:

- **A refusal is a tool result naming `mcp:lifecycle`**, never a transport error — a model can relay
  "this credential may not do that" and only give up on a JSON-RPC error. The scope answers *before*
  the app lookup, so a read-only credential cannot use refusal shapes to probe which ids exist.
- **Honest annotations**: no `readOnlyHint`; `stop_app` and `restart_app` declare `destructiveHint`
  (stopping interrupts whatever the app is doing for its users); `restart_app` is not idempotent —
  the end state repeats, but every call is another interruption. External surfaces key their filters
  off these hints, so a wrong annotation is a wrong permission model somewhere else.
- **Every call is audited** — `app.lifecycle.{start|stop|restart}`, with actor, target app id, the
  tool, `via: mcp`, and the outcome that actually happened (`succeeded`, `failed`, `refused`, `cancelled`).
  Refusals included: this is where an agent's word becomes an action on the host, and the refusals
  are the more interesting half of that record. The line is written **after** the outcome is
  settled, best-effort, and never on the request's cancellation token: once the action ran, nothing
  may rewrite what happened. An append that failed inside the response path would have reported a
  completed restart as a failed tool call — inviting the client to repeat it — and a client
  disconnecting right after its mutation completed must not be the reason it left no trace. A failed
  append costs the line (logged, so the operator can see the trail has a hole), never the truth of
  the answer.
- A lifecycle call without a standing grant returns the structured refusal; it does not create a
  pending approval.

Install and remove are not exposed as Core MCP tools.

**Verified live on 2026-08-25**, on the dev host (Core 0.88.0), through a stock `claude -p` with the
credential in an `--mcp-config` entry — no gateway code on the path. A `hosty:core` token carrying
`mcp:lifecycle` restarted the running `com.haas.solitaire` container (`RESULT: running`); the same
client holding a read-only token had `stop_app` refused and relayed the refusal's own text, which is
the tool-result-not-transport-error design doing its job. The stock client's own pair landed in the
audit log — `app.lifecycle.restart succeeded` at 12:09:43, `app.lifecycle.stop refused` at
12:09:59, actor named on both. A preceding `curl` pass had already produced the mirror pair
(`app.lifecycle.start refused` / `app.lifecycle.restart succeeded`), and issuing a lifecycle-only
credential was refused live with `scope_requires_read`.

## Audit Search And Lifecycle Coverage

`search_audit` is read-only and uses the administrator-only read authority described above. It returns
`entries` and `window`, including on an empty result. Optional `resourceId`, `actionPrefix` and
`outcome` filters combine with AND. Resource ids and action prefixes are case-sensitive; outcomes are
case-insensitive. The timestamp range includes both endpoints and excludes future timestamps.

| Window field | Meaning |
| --- | --- |
| `rangeSeconds` | Effective range, clamped to 60–2,592,000 seconds; default 86,400 |
| `rangeClamped` | The requested range was outside those bounds |
| `limit` | Effective result limit, clamped to 1–200; default 50 |
| `limitClamped` | The requested limit was outside those bounds |
| `returned` | Number of entries in this result |
| `skippedInvalidRecords` | Number of unreadable records encountered while scanning |
| `truncated` | The result limit or 20,000-record scan ceiling was reached, unreadable records were skipped, or retained history was discarded |

When a search skips unreadable records, the response includes an `audit_record_invalid` warning
with a diagnostic ID alongside the readable entries.

Entries are newest **append** first. Concurrent writers and clock adjustments can put timestamps out
of order, so an old timestamp does not end a search. Truncation is conservative: a retained-history
boundary cannot prove that no earlier match existed. The [audit log](../audit-log/feature.md) keeps
an 8 MiB live generation and one previous generation. An absent entry is evidence only within the
reported window and available history; audit writes are best-effort.

HTTP and local control start, stop, restart, update, configure, autostart and runtime-switch endpoints
record `app.lifecycle.<verb>` with the same resource/outcome shape as MCP. Action names follow the
matched route, including equivalent URL casing and trailing slashes. HTTP captures the acting
Host user before invoking the action, including Shell's authenticated app-management transport.
Local control authenticates a host secret rather than a Host user and records a null actor with
`via: control`. A refusal before app-management authorization establishes a principal also has a null
actor. HTTP and control operations include an `operationId`; MCP entries name their tool and transport.
These records cover operator endpoints and MCP, not autonomous runtime health transitions.

Details are constrained before serialization by the shared metadata policy: no request body,
settings, credential fields or exception text. App-reported `sessionId` becomes a fingerprint.
Unknown detail keys are omitted, with field-count and value-length bounds. This policy applies to
new writes; existing on-disk history is not rewritten. Lifecycle append failures do not change the
mutation's result, and completed actions are recorded independently of client cancellation.

## App Updates

`plan_app_update(appId)` and `apply_app_update(appId, planDigest)` require the separate `mcp:update`
standing grant (with `mcp:read`, audience `hosty:core`), or administrator-session authority. A
lifecycle grant alone cannot change the installed version. Planning is annotated read-only but still
requires update authority. `sourceConfigured: false` distinguishes an unavailable source from an app
with no available changes. Applying revalidates the digest and installed base; stale plans are refused.
Existing source, permission and mount guards remain in force. Cookie-authenticated calls accept only
routine plans; changes requiring review use Core confirmation.

The MCP apply response means **accepted** and reports `updating`, not a settled runtime state. Core writes acceptance
before launching detached work, then records `succeeded`, `failed`, or `cancelled` when that work
settles. Both entries preserve the original actor, `via` and `operationId`; MCP also records
`tool: apply_app_update`. Client disconnection does not cancel the worker or discard its audit.
Shutdown cancellation records `cancelled`; the existing boot recovery handles interrupted app state.
A failed post-apply availability refresh does not relabel an already completed update as failed.
Synchronous local-control updates record their terminal outcome directly.

## Dependency And AOT

`ModelContextProtocol.AspNetCore` (pinned at 2.2.0) is **Core's first NuGet package reference**. Core
having none had been load-bearing — the telemetry backend gave up AOT rather than fight SQLite,
Windows DPAPI was rejected for needing a package, and the extension model is HTTP+JSON precisely
because Core takes no in-process plugins. The dependency was adopted deliberately: the alternative was
hand-maintaining an evolving wire protocol (session handling, version negotiation, schema generation)
for no benefit, once a spike showed the SDK publishes AOT-clean and its attribute-declared tools are
discovered and callable from a published native binary.

Because a package that is AOT-clean today can stop being so on any version bump, `npm run core:aot`
publishes Core as a native binary and fails on any trim/AOT warning outside an explicit per-file
allowlist. CI runs it on every Core change; before this, `dotnet publish` ran only in the release
workflow, so a trimming regression could sit on main until a release surfaced it. The allowlist is
empty — Core's one remaining hazard was fixed separately — so today any warning at all fails the
build.

A root `NuGet.config` pins the package source and clears inherited ones. Core having no packages made
the machine's global NuGet configuration irrelevant here; with one, a developer who has an unrelated
private feed configured gets every restore in this repository blocking on that feed's authentication,
which presents as a build that hangs for minutes with no output.

## Core Restart And Recovery

`get_core_development` reads factual launch identity, selected Source and pending revisions.
`restart_core(requestId, instance, sourceRevision)` preserves the running mode/project, applies
pending Source changes, and returns a durable operation. Use a fresh 32-hex UUID for an intentional
restart; after transport loss call `get_core_operation` with the original ID. Accepted/building/
starting are not completion. `get_host_status` includes process-start identity and launch target.

The separate `mcp:core-restart` grant requires `mcp:read` and audience `hosty:core`. Administrator
sessions also carry it; app-lifecycle-only and delegated credentials do not. Shell token issuance
and OAuth consent expose the explicit scope. The tool is disruptive, with deduplication by request
ID, and records audit outcomes. Build/test final source edits first. If Core cannot start, use local
CLI logs and `core restart --keep-apps --project <absolute-csproj>` for recovery; omitting project
selects release. See [Core development mode](../core-dev-target/feature.md).

## Workspace Runtime Activation

[Workspace activation](../workspace-live-activation/feature.md) composes explicitly bound applications
and repository-matched Core with a reviewed selection, supervised handover and individual/group
Return. Runtime consumers persist independently of workspace Close and sandbox Finish. Core
participation requires separate Core authority; ordinary source or lifecycle access is insufficient.
Return preserves current data and live source edits.

## Core-Owned Capability Metadata

Every registered tool carries versioned `io.hosty/core-tool` metadata in MCP `tools/list`.
CoreMcpCatalog assigns each tool to Host & Core, App management, Logs & audit, Workspaces,
Git & pull requests, GitHub Actions, App creation, Runtime & development, Test environments, Agent sessions,
History & search, Tasks or Work lifecycle. Existing public tool names remain valid.
The metadata contains schemaVersion, platform owner `hosty:core`, stable operationId, feature ID/title
and current direct-scope/app-permission requirements. Conditional requirements remain explicit;
resource-specific guards belong to domain services.

Feature membership and authority are not inferred from names or `readOnlyHint`. Source reads require
workspace authority, history access has its own grant, and sharing, export and execution control
require their respective additional grants. Metadata grants no permission. The catalog also owns
assistant-app permission mappings and background-grant review.

Core rejects invocation of a registered tool without a catalog entry and refuses incomplete catalogs.
SDK descriptors are copied before decoration, preserving schemas, annotations and unrelated metadata.
Only the reserved platform resource owns these declarations; runtime application IDs remain opaque.

## Canonical Platform And Provider Boundaries

Core exposes equivalent HTTP and MCP entry points for registered source, publication, app creation,
workflow and independent environment operations. The HTTP families are `/api/workspaces/v1`,
`/api/publications/v1`, `/api/app-creations/v1`, `/api/workflows/v1` and `/api/core-environments`.
Callers retain the same domain request UUID and arguments after an uncertain response. Observation,
revision conflicts, source admission, native consumers and publication heads retain their domain
checks. Current application/user authority is revalidated at dispatch and before returning mediated
provider content. API source mutations and MCP source mutations record their actual transport and actor.

Tasks use `/api/tasks/v1` and the task MCP tools. Their records remain at independently selected
providers. Core retains operation and execution-authority metadata, not the task collection. An
executor can use a receipt-bound workspace broker for the selected existing workspace. The broker
checks the current source attempt, executor installation, input revision and originating grants;
it issues no general user credential. Stop acknowledgements after revocation release only the exact
previously admitted session and lease. `task_result` belongs to the bound executor's private channel.

External clients discover reviewed interfaces with `agent_session_providers`, then read approved
saved profiles and direct connection bindings with `agent_session_launch_options`. The
`agent_session_profiles` operation still lists approved saved profiles. Use `start_session` with
the qualified provider, the opening prompt, a fresh request UUID, and either a saved profile ID
and revision or a `direct` selection. The outer `provider` always identifies the session launcher.
For model-aware bindings copy `direct.provider` (the qualified native agent provider),
`direct.connectionId` and `direct.bindingRevision` from the same returned connection. Choose
`direct.model` from its model IDs and optionally set `direct.effort` to an advertised reasoning level.
The launcher checks the selection and the owner's grant. Launch options can read connection
models without starting a run. Connection-only launchers still accept the original ID and
revision pair. Core mediates a Normal Harness conversation for the authenticated user.
See [Agent launch access](../agent-launch-access/feature.md).

To continue a completed MCP chat, check for `session.continue` on the launcher. Read the
native session with `agent_session_get` using the reference returned by `agent_run_get`.
Use `start_session` with the original launcher, a fresh request UUID, the new prompt and
`continuation` containing `sessionId` from the observed session's `ref.id` and
`expectedRevision` from its `revision`. Omit both profile and direct options.
The receipt identifies the existing conversation and a new run. On a stale revision,
review the latest turn before sending another prompt.

Core binds the follow-up to the user, external principal, session launcher and executor
of the admitted opening. Each new run needs a fresh grant. This grant can resume the
existing session and observe or cancel its own run. It cannot create or reconfigure a
session, or control a previous run. The launcher rechecks the original selection and
its current eligibility. A conversation share alone does not grant execution rights.

Retain the same UUID and unchanged input after an uncertain response. The receipt returns the qualified
conversation and run. Use `agent_run_get` for current execution and stop confirmation, then
`history_read` for the assistant message recorded by the provider. The run can take time to appear
while Harness projects the provider's execution history. History access requires its own grant. Starting requires `mcp:agent-sessions-start` in addition
to `mcp:agent-sessions-read`. The external grant covers only the opening turn and supplies no
workspace or additional MCP target authority. Opening settings stay fixed while admission is
pending. A definitely rejected opening leaves the chat available to its owner and cannot be
resubmitted by retrying the launch. A potentially dispatched opening retains its recovery fence.
For a named launch interface, the grant and request replay are bound to its reviewed implementation
incarnation. The conversation reference points to a separately declared history interface.

The receiving installation may retain a validated opening through
`POST /api/internal/apps/{appId}/agent/launch/retain` before the two-minute request credential
expires. Only the installation can use its run reference with the sibling `renew` and `release`
operations. The reference survives restarts and queue delays. It is not a bearer token. No
browser session, access token or transcript is saved in this grant. Renewal rechecks the caller,
the original scope ceiling, installation and live permissions. Routine OAuth access-token rotation
does not end a grant. Revoking the underlying access prevents further renewal.

The first execution binds the launch to one native provider implementation and one opening run.
Short-lived credentials allow delivery, recovery, status, cancellation and output processing for
that run only. Existing admission fences still apply. The installation releases the reference
after terminal processing, including pending output acknowledgements. A released reference cannot
be reactivated by replaying the opening request.

The `agent-sessions` provider interface exposes minimal native-session references, current run
observations, read/control capabilities, cancellation receipts and subject-bound notifications through
`/api/agent-sessions/v1`. Conversation, native-session and run IDs are separate, provider-qualified
identities. Core does not store the provider's transcript or reconstruct its execution. Harness
persists its own observations and confirms native exit before recording a stopped run or releasing
source. Unknown native exit remains unknown. Full recovery and agent invocation stay scoped in the
[agent provider plan](../agent-provider-interface/plan.md).

History, sharing, search and explicitly consented export use the separate
[conversation history contract](../conversation-history/feature.md). Neither a conversation reference
nor a history share grants source access or native execution control. Environment lifecycle is
independent of conversations; deleting a chat does not dispose a child Core.

## Harness Tool Settings And Compatibility

Settings show two headings, **Hosty tools** and **Applications**. Hosty tools contains one expandable
row per catalog feature. Applications contains one row per application, including Harness's private
context, feedback and task-result tools under its actual installation identity. The headings do not
add another accordion level. Feature controls affect only available tools in that feature; unavailable
catalogs, unknown tools, effective counts and unsaved edits remain visible and preserved.

A transactional version-one migration archives original rules and a receipt. Legacy alias denials
are retained, restrictive choices win, and newly exposed or broadened tools start at Ask. Existing
reviewed direct Core choices survive. The 69 retained platform aliases use explicit argument adapters
and current canonical Core policy; discovery hides them once the canonical catalog is available.
Aliases cannot restore a disabled tool or bypass a changed definition. Private tool policy keys bind
the actual Harness installation. Saving after discovery uses the post-migration settings revision.

Harness coordinates its native execution around canonical tools: preparing source binds the explicit
conversation task ID and lease, while reviewed runtime switches and workflow completion wait for
native exit. The original Core transport and policy review survive that handover; changed permission,
restart or an uncertain native stop requires explicit recovery. Core contains no Harness route or
conversation dependency for these canonical operations.

## Testing Expectations

- Exercise retained launches beyond the original credential lifetime, including a busy retry,
  OAuth rotation and revocation, different installation, provider and run IDs, replay after release
  and cancellation without browser authentication.

- Exercise an external scoped client against an isolated Core, installed Harness and independent
  agent provider. Verify profile discovery, exact launch replay, a conflicting prompt under the
  same UUID, provider-confirmed stop and the final reply through history.

- Managed session acceptance verifies an empty Core, canonical MCP environment replay and disposal,
  cross-user history sharing/revocation, actual application ownership and Core/Shell password login.
  Browser checks cover independent feature controls, refresh with unsaved edits and persisted denial.
- Core catalog metadata is verified over real MCP HTTP requests with an empty app registry. Cover
  unchanged public names, scoped read operations, independent descriptor copies, schema/annotation
  preservation and invocation denial before an unmapped registered tool body executes.
- Argument diagnostics cover omitted argument bags and required workspace IDs, null and incorrect
  JSON types, optional defaults and nullable arguments. Invalid calls do not execute the tool body;
  unexpected body exceptions retain sanitized answers without supplied values or private details.

- HTTP suite over the real pipeline: `initialize`, then `tools/list`, then `tools/call` for **every**
  tool. Listing alone is not enough — attribute-declared tools are discovered by reflection, so the
  failure worth catching is a server that initializes cleanly and then advertises nothing, or
  advertises a tool that throws when invoked.
- **Every read tool advertises `readOnlyHint: true` and no mutation tool does, asserted on the
  wire** rather than on the attribute: what a client acts on is the `tools/list` payload, and an
  attribute that stopped mapping to it would leave tools uncallable — or worse, offered as safe —
  by any gated client while every other test stayed green.
- The mutation gate as pairs: a credential with `mcp:lifecycle` past the gate beside one without it
  refused with the scope named and nothing about the app (gate order); an administrator session by
  role; the delegated path refused whatever the actor's role; every outcome — including the
  refusal — in the audit log with the actor and what actually happened; issuance binding the scope
  to the `hosty:core` audience and requiring `mcp:read` beside it; and a broken audit store leaving
  the tool's answer untouched rather than falsifying it into a failure.
- The auth gate in all three shapes it can be reached: anonymous, invalid bearer, valid non-admin.
- Update HTTP tests pair cookie-authenticated review refusal with routine acceptance and scoped
  `mcp:update` bearer acceptance, including a cookie presented beside an unscoped bearer header.
- Audit tests cover match/non-match filter pairs, combined filters, both clamp bounds, empty windows,
  unordered and future timestamps, scan ceilings, rotation and retained-history truncation.
- Every producer family preserves its approved metadata while credential/payload canaries stay absent
  from serialized logs. Actual login, credential issuance and app-report HTTP tests check raw secrets.
- HTTP/control lifecycle tests cover all seven verbs, actor capture, early authorization refusals,
  disk failure and queued update success/failure/shutdown cancellation. Accepted and terminal entries
  share a correlation id, and a disconnected client cannot cancel accepted work.
- Live acceptance pairs MCP and Shell actions with `search_audit`, includes a refused mutation, and
  checks CLI attribution and settled updates on a disposable Core-managed fixture.
- The log-line clamp asserted at both ends of the range through the budget the tool reports back.
- Route visibility in the live `EndpointDataSource`, so the platform-wide anonymous-caller sweep
  provably covers this route.
- `npm run core:aot` gates trim/AOT regressions; extending the allowlist in
  `scripts/check-core-aot.mjs` must stay a reviewed decision, not a reflex.
- The gate is verified in both directions, because a green run proves nothing on its own: a build that
  does warn must turn it red. That is not hypothetical — the first version passed with the allowlist
  emptied against a still-warning tree, since MSBuild skipped the compile on a warm build and the scan
  read a log containing no warnings at all. The script clears the Release intermediates for exactly
  that reason. With the allowlist now empty, re-checking the failing direction means introducing a
  deliberate warning rather than shrinking the list.
- Exercised live on 2026-08-11 against Core 0.79.0 (the published native binary, not the test host):
  handshake, `tools/list`, and every tool called with real data — `get_host_status` reported the
  actual fleet (10 apps, 10 running), `get_app` resolved a real interface URL, `tail_app_logs`
  clamped a 100000-line request to 500 and returned real output, and an unknown app id came back as
  an explanation rather than a transport error. The fail-closed direction was checked on the same
  binary: anonymous 403, forged bearer 401. Those are historical results for 0.79.0; current
  anonymous requests return the 401 discovery challenge described above.
- **Verified with a stock client on 2026-08-15** (Claude Code, registered as an HTTP MCP server with
  an admin access token in an `Authorization` header): `claude mcp list` reported the server
  connected, and a session that asked which apps are installed answered from the real fleet — ten apps
  with their actual versions and system flags. The direct HTTP check above could not reach this half:
  driving the protocol with `curl` proves the server and says nothing about whether a client
  negotiates the same way.
- Two things that showed up only through a real client, and that matter for anything wiring these
  tools into a harness:
  - The client namespaces tools by server, so `list_apps` arrives as `mcp__hosty__list_apps`.
  - Tools are **deferred behind tool search** rather than loaded eagerly — the session searched for
    the tool before calling it. A consumer that assumes every MCP tool is present in the prompt from
    the first turn is assuming something this client does not do by default.
- Audit acceptance on 2026-10-10, Core 0.127.0: normal password login on an isolated data root,
  MCP handshake and read-only annotation, MCP/Shell/CLI stop-to-search loops, read-only credential
  refusal, and queued update success/failure with matching actor and operation id all passed.
  Raw issued credentials and browser identity values were absent from the on-disk audit. Core build,
  3,060 tests and the osx-arm64 Native AOT gate passed; four opt-in Docker/torrent/VPN tests were
  skipped because their external fixtures were not configured. The final MCP response-text change
  was checked by the affected 49-test MCP suite and a source restart/live update.
- Not covered: Codex as a client, a client carrying a Hosty skill, and any client reaching Core over
  a non-loopback origin. Tracked as unchecked items under step 6 of the
  [AI Agent Bridge](../ai-agent-bridge/feature.md) rollout rather than as prose here.
