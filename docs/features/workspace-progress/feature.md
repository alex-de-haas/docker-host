---
created: 2026-12-17
updated: 2026-12-22
summary: Optional Core workspace checklists track parallel steps, session attribution and recovery notes independently of source completion and deletion.
components: [apps/core, skills/hosty-platform]
---

# Workspace Progress

A [logical workspace](../assistant-session-workspaces/feature.md) owns at most one optional
checklist. A fresh workspace has revision zero and no progress. Reading it creates nothing.
All its repositories and authorized sessions share one goal and ordered list of steps.
Losing a chat or native session leaves the checklist available. Core does not schedule agents,
infer success from a finished turn or require progress for a small fix.

## Operations

Use the aggregate `workspaceId` returned by preparation. Each [Core MCP](../core-mcp/feature.md)
mutation accepts `workspaceId` and an `input` object containing a UUID `requestId` and the
operation fields. Read progress first and pass its opaque `allocation` as `expectedAllocation`
on every mutation. It remains stable across changes to the checklist and attached repositories.
A request from a previous allocation or a different workspace fails even if the same step ID
and revision exist. The matching HTTP endpoints use the input object directly, under
`/api/workspaces/v1/{workspaceId}/progress`.

| Tool | HTTP | Input and behavior |
| --- | --- | --- |
| `workspace_progress_get` | GET | Returns `workspaceId`, `revision` and nullable `progress`. |
| `workspace_progress_create` | POST `/create` | Supply `goal` and `steps` with stable `id`, `title` and optional `phase`. Each starts pending at revision 1. |
| `workspace_progress_update` | POST `/update` | Supply `expectedRevision` and a goal or step definitions. New IDs append. Only pending definitions can change. Omission preserves previous steps. |
| `workspace_progress_step` | POST `/step` | Supply `stepId`, `expectedStepRevision` and `status`, with optional `result`, `nextAction` and `takeOver`. |
| `workspace_progress_complete` | POST `/complete` | Supply `expectedRevision` and an optional `summary`. All steps must be completed or explicitly skipped. |

Progress holds up to 128 steps. IDs use up to 64 ASCII letters, digits, periods, underscores
or hyphens. The goal, title and phase allow 500, 300 and 120 characters respectively.
Use short references to verification evidence. Results and summaries allow 2,048 characters
each and next actions allow 1,024. Avoid credentials and private conversation text.

Use `in_progress` to claim a step. An update to a different step leaves that claim's revision
valid. The workspace progress revision advances on every mutation. Concurrent edits to the
same step require a fresh read and reconciliation. Each write stores its receipt atomically
with the checklist. Retrying the identical request as the same actor returns the current
snapshot without applying it again. Reusing the request ID for different input or an actor
change is a conflict. Writes notify the [workspace event stream](../workspace-event-observation/feature.md).

## Handoff and authority

The actor on each changed step identifies its last reporter. An authenticated session
contributes the app and session ID. Other clients have a scoped opaque ID and display label.
A claim is durable, even after the reporter stops. Consult [participants](../workspace-sessions/feature.md)
and inspect the actual artifacts before taking over another actor's active step with
`takeOver: true`. The current step revision is still required.

For `blocked` and `waiting_for_input`, record the cause in `result` and a concrete
`nextAction`. Resuming with `in_progress` retains that context unless replaced.
`completed` requires a result and `skipped` requires a reason. The reporter verifies the
work. Core checks that required fields are present. An explicit transition to `pending`
reopens finished work and clears checklist completion while the workspace is open.

The canonical API and MCP use existing workspace authority. Apps can also use the same
operations under `/api/internal/apps/{appId}/workspace-inspection/{workspaceId}/progress`
or `/api/internal/apps/{appId}/sessions/{sessionId}/workspaces/progress`. Inspection allows
workspace readers to read, and requires full source authority to change progress. The session
route requires authorized access and the current workspace binding. Detaching a session removes
that binding. Caller-supplied step data never establishes identity or grants access.

## Lifecycle

[Workspace workflow](../workspace-lifecycle-controls/feature.md) and checklist revisions
are independent. Workflow observations and deletion details carry an optional
`progressWarning` with remaining and blocked counts and a message. The deletion preview also
includes that message in `warnings`. Complete requires any existing checklist to be readable
and closed. An absent checklist needs no action. The warning remains advisory for Delete and
does not invalidate a discard review or add a confirmation. Completing the checklist
leaves source, leases, workspace state and publication unchanged. Workspace completion retains
progress. Final deletion removes the progress record and receipts.

The [platform introduction](../core-platform-skills/feature.md) explains when to track work,
how to resume and when to surface the warning. Clients control their own presentation.
Repository plans and their verification requirements remain authoritative for development.

## Testing Expectations

- Exercise absent progress, invalid definitions, simultaneous claims, stale edits, explicit
  handoff, retry across service restart, and close/reopen without Git or workflow mutations.
- Check authenticated MCP, canonical HTTP, inspection and session requests with an unrelated
  app, a detached session, access revocation, and no fabricated session for direct callers.
- Verify workspace notifications, optional warnings with unreadable data, verified workflow
  completion and eventual cleanup. Check the packaged introduction without installed apps.
