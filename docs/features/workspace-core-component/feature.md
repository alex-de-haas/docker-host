---
created: 2026-12-18
updated: 2026-12-19
summary: Clients attach configured Hosty Core source directly to an existing or new workspace and select it independently for preview and activation.
components: [apps/core]
---

# Core as a workspace component

Core is a source binding on a registered worktree. A workspace can combine Core, applications and [standalone repositories](../workspace-repositories/feature.md). Core has no application installation ID. Preparing an app from the platform repository leaves the Core binding absent unless someone explicitly selected Core.

## Preparing source

Use `prepare_workspace` or `POST /api/workspaces/v1/prepare` with a stable task ID, a short English name and distinct request and lease UUIDs.

```json
{
  "taskId": "workspace-inspector",
  "name": "Improve workspace inspection",
  "requestId": "97ef78fb-fde7-44bb-9848-e3425182e972",
  "leaseId": "02e0ad00-0b29-4b99-8573-2d18a1c43212",
  "target": { "kind": "core" }
}
```

- The source repository, Git connection, ref and project come from Core configuration. A supplied `target.sourceRevision` must match that configuration. A tag requires an explicit top-level `targetBranch`.
- Select exactly one source per request. An app accepts `target: {"kind":"app","appId":"example.app"}` or the original top-level `appId`. Core accepts neither an app ID nor per-app source connections.
- A direct client can pass the logical `workspaceId` to add Core to an active workspace owned by the initiating user. A hosted session can use it to check its current association. Omit it for normal task allocation. The worktree `id` addresses a single checkout for observation and lease release.
- The [external development workflow](../external-development-workspaces/feature.md) applies. Retry an uncertain operation with identical arguments. The receipt pins the allocation and configured source revision. A compatible checkout of the same repository retains its branch, local edits, application bindings and other users' leases. Replaying a released request does not reactivate its lease. If the configured Core repository changes, start a new workspace to develop against the new repository.

## Authority and discovery

The Core target requires `mcp:core-source` in addition to `mcp:read` and `mcp:workspaces` for direct scoped tokens. An app needs the reviewed `core.workspace.prepare` permission alongside `apps.sources.full`. A hosted agent also requires the permission on the consuming application and an active execution. Preparation grants no authority to reconfigure or restart the host. A changed MCP definition requires renewed tool approval.

Session clients read `GET /api/internal/apps/{appId}/workspace-core-target` for availability, source revision and ref. They post the selected target with the authenticated session ID and request UUID to `/api/internal/apps/{appId}/sessions/{sessionId}/workspaces`. Missing configuration or permission leaves app selection available.

`list_workspaces` and `POST /api/workspaces/v1/query` support an optional `hasCore` filter per worktree. The MCP tool defaults to [paged summaries](../external-development-workspaces/feature.md). The HTTP query uses `summary: true` to request metadata without Git observation. Rows carry `id`, `workspaceId`, name, branch, state, workflow information, `hasCore` and `appIds`. The detailed response retains the binding object in `core`. The workspace inspector reports a boolean `core` per worktree.

## Testing and activation

A client creating a source environment can supply `coreWorktreeId` with the selected `worktreeIds` and `context.workspaceId`. Core resolves the configured project inside the active bound checkout on the host. The request excludes `projectPath`. The normal consent and resource checks still apply.

[Live activation](../workspace-live-activation/feature.md) is a separate reviewed action. Adding source alone never changes a running instance.

## Testing Expectations

- Exercise MCP, REST and session preparation with an empty app registry where applicable, mixed repositories, legacy app IDs and invalid combinations.
- Verify replay and request conflicts, revoked grants, changed configuration, cross-session ownership, and preservation of dirty files and leases.
- Compare detailed and summary responses. Check the Core filter and the absence of operations, paths and source grants in summaries.
- Verify that source environments resolve only the selected, active Core checkout and that switching requires an independent activation decision.
