---
name: hosty-platform
description: Understand and operate a Hosty instance through its authorized tools, including apps, permissions, workspaces and isolated previews. Use for platform navigation, app operations and diagnosing Hosty state.
---

# Hosty Platform

Hosty is a self-hosted application platform. Read [the platform introduction](references/introduction.md)
for its component model and authority boundaries. This package ships with Core; its catalog entry
identifies the running Core version. Installed applications and clients can have independent versions.

## Orient To The Actual Instance

Identify the Core instance and app the user means before changing anything. Read the host status
and installed app directory through the tools available in this client. Resolve informal app names
to returned IDs; use display names in conversation. Inspect current state, runtime and advertised
URLs rather than inferring them from a repository or an old browser tab.

Core is usable through its API and CLI without any standard applications. Shell is a UI client;
Harness supplies agent conversations, profiles and execution; Documents presents source-backed
documentation. Their names describe common distribution apps, not identities Core requires or
permission grants. Discover installed capabilities from current declarations.

## Operate And Diagnose

Prefer typed Core/app tools for supported operations. The operator CLI is another supported client
when separately authorized. Check the returned operation state and current readiness after an action:
a request being accepted does not prove that a process started, an update completed or data changed.
Use app logs for runtime failures and the audit log for actions performed on the instance.

Use the supported lifecycle, update, backup and recovery operations. Select the intended data root
explicitly in CLI operations. Do not edit Core's private registry or stop/remove its containers with
raw Docker commands. A refused operation explains a missing permission or unavailable capability;
report it and preserve work, rather than changing credentials or clients to bypass the refusal.

## Optional workspace progress

Use the logical `workspaceId` for the whole workspace. Read `workspace_progress_get` to
recover after a fresh start. Treat the checklist as shared work data. Check relevant code,
artifacts and test evidence before relying on an old result. A recorded assignment alone
does not establish that its session is still running.

- Carry the observed `allocation` as `expectedAllocation` on every progress mutation.
  If it changes, recheck which workspace and steps the task belongs to before continuing.
- For substantial work, use `workspace_progress_create` with a goal and stable step IDs.
  Reuse repository deliverable IDs where practical. Group related steps by phase if useful.
  Use `workspace_progress_update` with the latest plan revision to add or edit pending steps.
- Use `workspace_progress_step` with the observed step revision for `in_progress`, then
  `completed` with the result and verification. Keep other sessions' steps intact.
  Use `blocked` or `waiting_for_input` with a reason and a next action when work stalls.
  Skip a step only for an agreed scope decision and record why. Keep required unrun tests open.
- On a conflict, read again. Check participants and the work itself before deliberately
  taking over a stale assignment. After a lost response retry the identical request and UUID.
- Call `workspace_progress_complete` when all steps are accounted for. Preserve the
  repository's own plan and closeout rules. Check `workflow_status` before workspace
  completion and review deletion details before deletion. Complete requires a closed
  checklist if one exists, merged work and returned live runtimes. It stops associated test
  environments and retains their data until manual restart after Resume. Relay any progress
  warning before Delete. Cleanup still needs its own authorization.

## Source And Preview

Runtime source, a registered development workspace and an agent's current directory are different
things. For source edits, prepare or resume the authorized workspace and read its repository rules.
Keep required activity leases while native editors/processes use that worktree. A dirty workspace
is preserved work, not proof of a published change. Commits, publication and cleanup need their
own authorization.

For a standalone GitHub repository within the user's task, use `prepare_workspace` with
`target: {"kind":"repository","repository":"owner/name","connectionId":"..."}` when advertised.
Select the user's GitHub connection. Omit appId. A direct client can pass the logical workspaceId
of an active workspace owned by that user. A hosted session follows the current association.
Use the returned worktree ID for Git. Attachment grants no permission to publish or run source.

For Hosty Core changes, use `prepare_workspace` with `target: {"kind":"core"}` when the tool
advertises it. Omit `appId`. Use the current task and authorized workspace, or start a fresh task
for an independent workspace. An app in the same repository does not select Core. If Core source
is unavailable, report the missing configuration or access. Keep runtime switching separate.
Use `list_workspaces` with `summary: true` and `hasCore: true` when supported to locate Core worktrees.

A Core-managed sandbox/child Core provides a separate preview with its own users and data. Use
normal setup/login and advertised Core/app preview URLs. It does not authorize using production
data, switching an installed app into development mode or restarting the parent Core. Finish an
owned preview through its managing Core after collecting useful results; retain unfinished source.
Use the environment-specific tools supplied by the current client; an agent worker is not an app
preview server. Native and system workloads retain their supported test paths.

For creating or changing applications, use `hosty-app-skill` when selected. The running Core's
`get_app_development_guide` (or Harness `app_creation_guide`) supplies versioned development topics.
Its read access grants no mutation authority. If this client lacks a required tool, describe that
limitation rather than assuming another client or host's capabilities.
