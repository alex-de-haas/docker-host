---
created: 2026-12-19
updated: 2026-12-19
summary: Attach an independent GitHub repository to a new or existing workspace using an explicitly selected user connection.
components: [apps/core]
---

# Standalone workspace repositories

A workspace can contain Git repositories on their own or alongside installed applications and [Core](../workspace-core-component/feature.md). For example, an app and a marketplace catalog can share a workspace while keeping separate branches, commits and pull requests. The catalog needs no application manifest or installation.

## Selecting a repository

In Harness, choose **GitHub** during workspace creation or when adding a repository to an existing workspace. Select a connected account and enter the full repository name or choose from the available pages. The branch field defaults to the remote's default branch. The repository needs an existing branch with a commit.

For `prepare_workspace` and `POST /api/workspaces/v1/prepare`, send one target per request. Use the actual connection ID for the acting user.

```json
{
  "taskId": "catalog-entry",
  "name": "Add catalog entry",
  "requestId": "1cdfe0ec-aabb-4793-a546-a37c367f90b8",
  "leaseId": "61d85936-e757-4802-9384-6daaab410ab0",
  "target": {
    "kind": "repository",
    "repository": "team/catalog",
    "connectionId": "selected-github-connection"
  },
  "targetBranch": "main"
}
```

- Supply a GitHub.com `owner/name` without a URL, a local path or a `.git` suffix. Omit `appId`, `sourceRevision` and `sourceConnections`.
- A direct client can send the logical `workspaceId` to select an active workspace owned by the initiating user. A hosted session follows its association and can supply the ID as a check. Otherwise Core uses the task or session allocation.
- Keep the original UUIDs and arguments for recovery. Reuse checks repository access and preserves the existing checkout, edits and leases. A conflicting explicit branch or a different retained connection fails. A released lease stays released on replay.
- The worktree ID identifies the checkout for diff, refresh, commit review, commit, push and PR operations. Use the [workspace Git and publication procedures](../external-development-workspaces/feature.md). Each publication requires its own configuration and authority.

## Permissions and visibility

Direct scoped credentials require `mcp:read`, `mcp:workspaces` and `mcp:repository-source`. Discovering connections with `pr_connections` and browsing repositories with `repository_list` have their own permissions. The updated MCP definition requires renewed approval where the client's policy pins tool definitions.

An installed client needs `apps.sources.full` and the reviewed `repositories.workspace.prepare` permission. A hosted execution also checks the consuming installation. The session endpoint accepts the same target at `POST /api/internal/apps/{appId}/sessions/{sessionId}/workspaces` with that session ID and a request UUID.

- `GET /api/internal/apps/{appId}/workspace-repositories/connections` returns the user's connected GitHub account names, labels and IDs plus `canList`.
- `POST /api/internal/apps/{appId}/workspace-repositories/query` accepts `connectionId`, `page` and `limit`. Listing also requires `core.repositories.read`. Manual entry remains available without listing.

Core uses the selected connection for authenticated Git access. The local checkout follows normal workspace visibility rules. Administrators with workspace access can inspect retained source, including private repositories. Attachment grants no permission to push or publish.

## Runtime behavior

Worktree details and summaries expose `standaloneRepository`. The workspace inspector marks a worktree with only this binding as `repositoryOnly`. Such a checkout is excluded from runtime selection, activation and preview, even if its URL matches Core. A compatible application or Core binding can reuse the checkout through its own preparation checks. Live activation is a separate operation.

## Testing Expectations

- Exercise standalone and combined workspaces through MCP, REST and authenticated sessions. Check missing permissions, invalid selectors, revoked access, request conflicts and retry recovery.
- Verify local Git with selected files and a pinned HEAD. Exercise publication configuration, commit, push and PR creation with an isolated provider.
- Check account and repository selection, manual input without listing rights, pagination and branch preservation on retry.
- Verify exclusion from runtime operations and preservation of dirty files when an authorized runtime binding reuses a checkout.
