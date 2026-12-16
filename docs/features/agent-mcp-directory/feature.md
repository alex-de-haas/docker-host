---
created: 2026-09-26
updated: 2026-12-16
summary: Core reviews installation-bound MCP tool grants and checks the active rule and caller before execution.
components: [apps/core, apps/harness, apps/shell]
---

# Agent MCP Directory

Core owns which MCP providers and tools an installed assistant can use. Harness edits its own
relationships in Settings → MCP access; there is no fleet-wide Shell Agents tab. An assistant
starts without provider grants, including `hosty:core`. Current user assignments and role further
restrict every invocation. The [settings experience](../settings-experience/feature.md) owns navigation.

## Reviewed tool access

Declare `apps.mcp.use` for an MCP consumer. This single permission allows catalog discovery and
requests for changes. Every tool starts disabled. A missing rule means new, including after a
source reinstall or a definition change. An explicit `disabled` rule acknowledges a tool.
Only `run` and `ask` allow execution. No source default grants future tools.

The app backend sends its service bearer and the active administrator's `X-Hosty-App-Identity`.
All paths below are relative to `/api/internal/apps/{consumerId}`.

- `GET /mcp/sources` returns the Core and installed app interfaces, keys, installation IDs,
  readiness, enabled names and grant revisions. It performs no remote tool discovery.
- `GET /mcp/tools/{targetId}?key=default` returns each current protocol definition, name,
  source-bound digest, effective mode and `isNew`. Only Core sends the read-only discovery
  credential to registered app endpoints. Unavailability does not clear rules.
- `POST /installations` accepts `{mcpTools:{requestId,changes:[{targetId,key,name,digest,mode}]}}`.
  Use a fresh UUID per batch. Submit and observe the ordinary installation review. Core renders
  the changed entries and previous modes on its own origin. Confirmation rechecks current rights,
  installations, definitions and revisions before replacing the policy in one owner-only write.
  Denial, stale reviews and expiry leave the previous rules intact.
- `POST /mcp/call` accepts `{targetId,key,name,arguments}` for a direct, interactive app request.
  Core selects the registered endpoint and forwards the reviewed invocation. This grants no
  corresponding direct HTTP API permission. The current user's rights and resource checks apply.

The [agent provider runtime](../agent-provider-interface/feature.md) receives the same rules for
the originating installation. Core and the receiving apps enforce the active tool selection at
dispatch. For `ask`, Core sends a notification linking to an isolated confirmation page for the
specific user, consumer, source, tool and arguments. Only a signed-in user can confirm, within two
minutes. The full arguments must fit the 16 KiB confirmation limit. Credentials are short-lived
and single-use. Answering a generic Decision cannot release a call.

## Legacy access and reviews

The following target-wide model remains for consumers that have not opted into reviewed tools.
Declaring `apps.mcp.use` prevents falling back to these grants even if the permission is revoked.

Each assistant/provider relationship binds both installations and carries a revision, enabled
state and explicit denied-tool names. Enabled relationships include future tools automatically.
Denials survive discovery failure and tool disappearance. Disabling and re-enabling cannot revive
old credentials; reinstalling either party requires a current relationship.

Harness requests an `assistantAccess` batch through the existing installation request API. The
`apps.mcp.access.request` permission permits requesting a review for the caller's own installation;
`core.configure` is required for another assistant. A current administrator browser confirms the
exact before/after batch on Core's isolated origin. Caller credentials cannot approve it.
Core rechecks request identity, directory revision, current user/caller authority and installations
under the affected application locks before one atomic policy write. Other assistants' grants remain
unchanged. Same-ID retries require identical inputs and recover the retained request.

The former direct `PUT /api/core/agents/{targetId}` cannot bypass review. Trusted legacy Core
`/install/agents` review remains for compatible consumers of tool access.
Legacy relationships without an explicit enabled value use their old Offered bound. New reviewed
relationships use their own enabled value; the extra host-wide offer is not their gate. Batch changes
preserve the global offer: without a stored policy, Core defaults to offered and other providers to
not offered. Existing global values and other assistants' legacy grants remain unchanged.

Core filters the assistant-facing directory and checks live relationships at token issuance,
Core MCP invocation and app MCP introspection. Per-tool exclusions apply even when a caller uses
a cached catalog or sends tools/call directly. Harness also filters its proxy, but is not Core's
security boundary. See [MCP delegation](../delegated-token-exchange/feature.md).

## Invocation Preferences And Instructions

Harness stores provider Ask/Do not ask defaults and per-tool exceptions locally. Bulk controls
never remove Core denials. New tools inherit the provider default. Existing read-only/default rules
retain their compatibility behavior until the operator selects an explicit provider default.

Skill packages use the independent [shared library](../agent-skills/feature.md). Harness selects
stable IDs; current complete files reach native agents without digest approval. Tool access is
unaffected by package selection, changes or removal. Legacy policy fields are inert migration
data, not an instruction-delivery gate. The CLI and facade do not inject skill text through MCP.

## Directory And Discovery

`GET /api/internal/apps/{appId}/app-directory` authenticates the installed service identity and
returns the app roster plus `agents: { revision, targets, settingsUrl }`. Targets include identity,
MCP interfaces/readiness, installation and tool policy. The legacy skills list is empty. In this assistant-specific view,
`offered` projects that assistant's enabled relationship and `deniedTools` its exclusions. Other
assistant IDs and credentials are omitted. `?revision=<current>` returns 304 for unchanged data.
Policy, installation, fleet metadata, endpoints, and readiness changes invalidate the revision.
The trusted local control endpoint exposes a credential-free administrative directory.

MCP interface URLs use the registered service transport address, including its assigned port and
declared interface path. Core catalog discovery and assistant backends dial that address directly;
browser-only app origins and configured public ingress do not replace it. A missing transport URL
makes the interface unavailable. Browser navigation keeps its separate app origin.

Settings catalog discovery needs a current administrator app activity and the narrow request
permission, but can preview a provider before access is granted. Core mediates initialize/tools-list,
with a 30-second discovery-only credential that never reaches Harness. It cannot invoke tools or
create chat authority. Catalog exchange is bounded to 20 seconds, 20 pages and 1,000 tools.
Unavailable catalogs do not reset access or preferences.

## Consumers

Harness sessions refresh at start and before turns. The proxy obtains fresh target tokens and checks
current access for calls. Claude reconfigures servers between turns; Codex restarts its idle app
server and resumes the native thread after a successful replacement. A failed resume retains the
old process, while revoked access remains blocked. Unrelated metadata changes do not emit a server
change notice or restart a conversation.

External OAuth/facade clients see providers available to the user and reviewed credential without
an Offered gate. Facade tool export remains read-only, validates every call and introspects the
external credential online. Its per-user cache has a 30-second TTL under an unchanged revision;
cache retention during discovery failure grants no offline invocation authority. Direct OAuth
credentials and assistant delegation retain distinct provenance and scopes.

The local CLI retains its compatible tool-offer path; skills use separate native exports. Removing a user assignment, disabling
a user or revoking a grant still blocks subsequent calls. Already dispatched work is not rolled back.

## Testing Expectations

- Cover MCP discovery through IPv4, IPv6 and non-loopback service transport URLs, independently of
  isolated browser origins and configured public ingress; a missing transport stays unavailable.
- Check batch identity/revision/nonce/Origin authority, same-ID recovery, disabled direct mutation,
  cancellation, global offer defaults and preservation of other assistants' legacy bindings.
- Check installation replacement, parent logout, per-tool denial on direct calls/introspection and
  rejection of discovery credentials for calls or chat authority.
- Cover future tools, absent-tool exclusions, default inheritance, local-only saves, bulk controls,
  stale refresh, partial-save recovery and legacy skill-selection migration.
- Verify external OAuth user/scope bounds and facade read-only filtering without Offered gating;
  skill selection must not broaden tool permissions.
- Run Core/CLI and Harness tests and production builds; verify normal authenticated Shell embedding
  and standalone settings. Repeat the native protocol probe when pinned agent SDK behavior changes.
