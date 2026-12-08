---
created: 2026-12-05
updated: 2026-12-08
summary: Harness administrators independently grant agents access to exact connections and reviewed saved profiles.
components: [apps/core, apps/harness]
---

# Agent launch access

**Harness > Settings > Agent launch access** has independent checkboxes for direct connections and saved profiles. Both lists start closed, including new accounts and profiles. A direct grant covers the selected provider installation, interface, account and account revision. A profile grant covers the saved profile revision and its displayed, explicit connection. Only profiles with an explicit, available connection can be enabled. An account binding change or a profile edit requires a new review. Settings keeps inactive grants visible and revocable after a connection goes offline or an entry is deleted. Revoking while offline prevents access when the account reconnects. Administrator chat and profile controls retain their full directory.

A granted profile can launch on its pinned connection even while the direct connection checkbox is clear. The direct checkbox controls whether the account appears as a separate choice. In native chat, `profile_list` shows available grants and omits the connection ID from profiles whose account is outside the direct list. `profile_options` lists granted direct choices and checks the account binding before a model lookup. Newly created and edited profiles require operator review before agents can launch them. Chat subagents use the same profile grants and retain the binding reviewed for the queued assignment. Status and wait receipts remain available after Harness restarts. Agents choosing saved profiles through session-owned task executor tools also use the reviewed profile directory.

## External MCP

Discover the Harness interface with `agent_session_providers`, then send its qualified reference as `input.provider` to `agent_session_launch_options`. The response contains the selectable `profiles` and `connections`. The older `agent_session_profiles` operation returns the same approved profiles.

For `start_session`, send that same Harness reference, the opening `prompt` and a fresh `requestId`. Supply either `profileId` and `profileRevision` or `direct: { connectionId, bindingRevision }` using the returned values. Core mediates discovery and start through the installed agent-session interface. Direct launch requires that interface to advertise `session.launch-options`. Harness opens a separate chat with the exact reviewed selection. Its available native commands run autonomously, and MCP tools follow the operator's invocation rules. The caller can replay the original request and input to recover its receipt. A new admission checks current grants before dispatch. The caller observes the run through `agent_run_get` and reads the reply through `history_read`.

## Testing Expectations

- Verify unchecked, unknown, newly added and stale choices are blocked before execution. Verify independent toggles, restricted model lookups, and normal operator access.
- Replay a legacy profile receipt and enable a direct connection after a restart. Exercise the real Core MCP gateway and installed Harness against a scripted provider in the managed `harness-local` and `agent-providers` suites.
