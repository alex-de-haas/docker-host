---
created: 2026-09-29
updated: 2026-12-09
summary: MCP access settings, per-tool Ask and automatic invocation, and dispatch-time authorization.
components: [apps/harness, apps/core]
---

# Assistant MCP Approval Rules

Harness stores MCP invocation preferences and supplies them to the selected provider. Its MCP access settings display the
provider's complete tool catalog with **Ask**, **Run unprompted** and **Disabled** controls. The policy
applies to writes as well as reads, including Core development/publication tools. Target access and application instruction review are available in the same Harness screen.
The access button opens Core's administrator confirmation for this assistant only, including the
exact instruction text; Harness itself cannot approve Core policy. Shell is not required. The page
refreshes after review and displays current access and approved instruction status. Local development
tools appear as a separate Core development group. Native filesystem/shell permissions are outside these MCP controls.

Refreshing tools does not require selecting or creating a conversation. Harness asks Core to read
catalogs for its permitted targets using the current administrator's active app identity. Core mediates
only initialization and tool listing and does not return its restricted discovery credential. This
creates no execution authority: actual tool calls still require current assistant app authority, a live Core sign-in and the
existing target/operation grants. No separate conversation approval is required.

Rules are keyed by provider/tool and bound to installation/interface identity and tool definition.
A call requires a verified catalog entry. New Core operations receive an explicit Ask rule on first
discovery. A changed tool definition invalidates its saved automatic permission. The first complete catalog
migrates an existing read-only grant only for tools declaring readOnlyHint; later tool additions or
reinstallations do not inherit that automatic grant. Unavailable or incomplete discovery preserves
settings and refuses an unverified dispatch. Settings updates serialize with catalog migrations.

The provider broker filters disabled tools during discovery and rejects them at call time.
An explicit per-tool Ask creates one approval request. A provider-wide Ask applies to tools that
inherit it. Enabled Core and application tools otherwise run automatically. Child-chat and
profile-management workflows also default to automatic execution. Task workflows retain their
own invocation policy. Workspace Delete uses the same per-tool settings.

Choosing Ask on an individual tool stores an explicit rule, even if its provider already asks.
Choosing Use default removes the exception. Tool configuration applies independently of native
commands and edits, which run without per-command confirmation. [Session autonomy](../assistant-session-autonomy/feature.md)

Approval is bound to session, native-client generation, provider, RPC request identity and argument fingerprint. Another user's
session cannot approve it. Denial, expiry, disconnect or session cancellation stops
pending dispatch. Pending approval references are persisted; startup recovery denies them rather than
replaying a mutation. Duplicate RPC identities within a transport session are refused. When the
upstream has no MCP session ID, the proxy supplies its own on initialization and strips it before
forwarding. A reconnecting or parallel native client can therefore start its RPC counter again.
The proxy preserves the tool arguments. For writes with durable receipts, a new transport call
can recover a lost response using the original operation request ID and arguments.
A native client start or server reconfiguration cancels pending approvals and starts a fresh RPC
namespace, invalidating old dispatch guards. Core operations retain their independent idempotent request IDs. Refresh/reconfiguration rechecks the
provider identity, current policy and a freshly minted token before forwarding. Already-dispatched
provider operations are not rolled back by a later settings change.

Automatic decisions report `ai_action_auto_allowed` with session/tool and mode through the existing
Core audit route; explicit approvals report `ai_action_approved`. Audit reports contain no tool input
or credentials. Reporting remains best-effort, as with existing assistant lifecycle reports; Core's
managed publication operations separately retain durable request/outcome records.

## Testing Expectations

- Verify all three modes for reads and writes on real local MCP transport, no dispatch before allow,
  disabled stale calls, changed definitions, concurrent settings writes and incomplete discovery.
- Verify cross-session/user denial, duplicate request IDs, cancellation, expiration and restart denial.
- Exercise two initialized clients on one run with a stateless target, a token failure before
  dispatch and a lost response after dispatch. Check that recovery observes one write effect.
- Verify that enabled tools inherit their provider policy and that explicit Ask and Disabled
  keep their behavior on new and resumed chats. Confirm native adapter execution never skips
  the MCP dispatch check. Keep Core credentials out of native process arguments.
- Verify settings controls remain available for both adapters and represent confirmed server policy.
- Verify no-chat catalog refresh, direct and embedded Core review, read-only refresh after approval,
  instruction text/status and no mandatory Shell navigation.
