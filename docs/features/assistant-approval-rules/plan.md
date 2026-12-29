---
status: Draft
created: 2026-09-02
updated: 2026-12-29
summary: Session-scoped MCP permissions, development grants, revocation controls and permission-decision audit.
---

# Assistant Approval Rules

> This document covers the [retired implementation](../../root.md#harness-and-provider-history).

## Scope And Owner Direction

The owner approved this documentation split on 2026-10-10, without implementation. This Draft owns
which permissions an operator grants, their scope and lifetime, confirmation behavior, visible
revocation and decision audit. It does not own containers, filesystem/network enforcement, process
termination or Core operation authorization.

[Agent Session Containment](../assistant-runtime-containment/plan.md) owns the deferred execution
boundary. [Execution Authorization](../assistant-execution-authorization/plan.md) owns trusted Core
execution credentials, and [Workspace Lifecycle Controls](../workspace-lifecycle-controls/feature.md)
owns close and cleanup. Those plans remain independently unapproved for implementation.

## Current Behavior And Target Delta

[The shipped MCP policy](feature.md) already provides Ask / Run unprompted / Disabled, identity-bound
rules, broker-owned approval pauses, stale-call rejection and best-effort audit for Claude and Codex.
[Session autonomy](../assistant-session-autonomy/feature.md) runs available native commands and edits
without confirmation. Per-call decisions apply to MCP tools with an Ask policy.

Add reusable MCP permissions for the duration of a session and separate controls for bounded
development grants. Publication and lifecycle operations retain their existing Core checks.

## Workspace Delete Policy Coordination (Owner Clarification, 2026-10-29)

[Workspace Permissions And Deletion](../external-workspace-access-continuity/feature.md#one-delete-operation) documents the implemented
focused integration for a single workspace deletion tool: explicit Ask asks once, Run unprompted
dispatches directly and Disabled prevents dispatch. Core adds no UI review or second approval.
The broker enforces explicit per-tool Ask on deletion.

## Target Behavior

### Session Grants From Approval Cards

Offer Allow once, Deny and **Allow for this session**, showing the exact scope before granting.
An MCP grant binds to provider/installation/interface identity and tool definition, not just a tool
name. It can satisfy Ask only while the provider and tool remain enabled and verified. Disabled,
missing authority or an invalid call always wins over a remembered approval.

Generic card grants live only in the live Hosty session, never in persistent settings or a native
CLI permission store. Deleting the session, explicit revocation or Harness restart removes them;
closing a browser tab is not session termination. Native reconnect must revalidate identity and
policy rather than replay pending calls. New sessions start without grants. Decide the precise
live-session lifetime before shipping; it must be visible to the operator.

### Development Grant Model And Controls

Offer distinct **Edit source** and **Run project commands** permissions through explicit
development-grant controls for source-capable apps, independently of descriptive session context. Show the effective Core-resolved workspace/worktree scope, primary cwd and capability
availability. Several apps may be authorized; context selection alone grants nothing. The primary
cwd is navigation, not the allowed-root boundary. Unsupported source bindings show a reason rather
than an apparent enforced grant.

Persist these deliberate development grants with a revision, separately from transient card grants.
Bind them to the actor, assistant installation, conversation and Core-authorized source/workspace
identity. Consume authoritative bindings from Core and the execution backend; never accept arbitrary
browser paths or app IDs alone as source authority. Missing/replaced sources or changed roots
invalidate a grant. No-Git sources depend on the backend's explicitly supported binding.

Edit source permits routine reads/changes in the approved source scope. Run project commands permits
build/test/setup within the backend's verified boundary; without Edit source, commands cannot write
to source. Show all writable roots, declared output/cache locations and separately granted network
access. Source grants do not authorize global package installation, host administration, writable Git
metadata, push or PR merge. Core operation owners retain local-commit and remote publication semantics.

Revalidate grants before dispatch/resume. Explicit grant revocation invalidates future use and
pending decisions. Adding or removing descriptive app context neither grants nor revokes these
permissions; re-adding an app never restores a revoked grant. Report when a new execution generation is
required. Revocation is not a claim that already-running commands stopped or that a dispatched remote
mutation was rolled back; Containment and Lifecycle Controls own that evidence.

[App context](../assistant-app-context/feature.md) supplies descriptive metadata only;
[prototype workspaces](../app-prototype-workspaces/feature.md) consumes these same permission controls.
Do not make isolated grants a retroactive prerequisite for the shipped instruction-based workspace
workflow or administrator agent sessions. If enforced grants are unavailable, show that
fact without silently switching execution mode or weakening Core/MCP checks.

### Effective Policy And Audit

Show confirmed server state, scope, source of each permission and expiry/revocation behavior.
Changes must invalidate conflicting remembered grants and waiting calls. Preserve the shipped MCP
broker's provider identity, tool-definition binding, complete-discovery handling and dispatch rechecks.
An approval never creates missing Core/app authority.

Record grant creation, removal and automatic use with actor/session, policy revision, target and
matched rule, without credentials or full inputs/output. Extend the existing permission-decision
audit to cover session and development grants. Keep the existing best-effort reporting scope.
Core-managed operations retain their own outcome records.

## Ownership And Retired Deliverables

D1-D4 and D7-D10 are retired here and remain unfinished in their owning plans; their IDs are not
reused. The detailed transfer is recorded in
[Containment](../assistant-runtime-containment/plan.md#historical-evidence-and-transfer):

- D1/D2/D4/D7/D9/D10 move to Containment's source/Git, experiments and native enforcement work.
- D3's execution termination moves to Containment; coordinated revocation/cleanup stays in
  Workspace Lifecycle Controls.
- D8's app/action-scoped lifecycle contract belongs to App Development Controls D2-D3/D6;
  execution credential binding belongs to Execution Authorization D1-D3, and Git publication
  retains its PR Lifecycle owner. Permission-decision audit remains D15 here.

D5/D6 own development grant persistence and controls. D13, D15 and D16 cover session grants,
audit and documentation. D11, D12 and D14 are retired following the operator's 2026-12-08
decision to remove native command approvals and prefix rules.

## Deliverables

- [ ] D5. Implement revisioned session development-grant persistence using trusted actor/app/workspace bindings, multiple authorized apps, explicit primary cwd and stale-root invalidation; consume the execution authorization and containment contracts.
- [ ] D6. Add per-app Edit source / Run project commands controls, effective scope and unavailable states, revocation feedback and shared prototype integration; do not imply that context selection or cwd grants access.
- [ ] D13. Add Allow for this session with an exact pre-grant scope, defined transient lifetime, provider/tool identity binding and invalidation on disable, changed definition or revoked authority.
- [ ] D15. Extend decision audit to cover creation, revocation and automatic use of MCP and development grants. Record the available coverage and reporting limits.
- [ ] D16. Document shipped grant/approval behavior and limitations in feature.md and affected Harness/Bridge docs; delete this plan and regenerate the index only when the remaining deliverables pass.

## Open Questions

- What operator-visible event ends the live-session lifetime of transient card grants, beyond explicit
  revocation, deletion and Harness restart? How is that distinguished from persisted development grants?
- What trusted binding and capability response connects grant UI to Execution Authorization and
  Containment, including unavailable no-Git sources and native generations awaiting reconfiguration?
- Which revocation controls and audit view are needed in the first delivery? Define outcome and
  coverage wording without conflating policy decisions with execution completion.

## Verification

- Exercise transient MCP grants on both adapters: exact identity/definition matching, no duplicate
  prompt, Disabled precedence, authority changes between approval and dispatch, revocation, reconnect,
  restart and new-session isolation. Preserve existing timeout/cancellation/retry behavior.
- Verify persisted development grant ownership/revisions, multiple apps, context-only entries,
  independent edit/command controls, stale roots, remove/re-add and confirmed UI state. Check that
  unavailable enforcement and pending generation changes are represented honestly.
- Observe grant/revocation/automatic-use audit without secrets, and distinguish decisions from
  operation outcomes and process-stop evidence. Runtime escape and termination acceptance belongs
  to Containment; coordinated close acceptance belongs to Workspace Lifecycle Controls.
