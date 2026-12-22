namespace Haas.Hosty.Core;

internal sealed partial class CoreEnvironmentService
{
    // Older records may only carry the participant's session, even in a shared workspace.
    private async Task<SandboxContext?> ResourceContextAsync(CoreEnvironmentRecord child, CancellationToken ct)
        => workspaces is null ? child.WorkspaceContext
            : await workspaces.ResolveResourceContextAsync(child.Owner, child.WorkspaceContext, ct);

    // Launch and completion both hold the child's gate while checking/changing the workflow.
    // Replayed terminal operations do not pass through launch admission.
    private async Task RequireResumedAsync(CoreEnvironmentRecord child, CancellationToken ct)
    {
        // A pause fences new source use, but existing context-only previews remain independent.
        // Worktree attachment also checks the source fence in SetSandboxConsumerAsync.
        if (await HasWorkflowAsync(child, state => state.State is "completed" or "deleting" or "deleted" ||
            child.Request.WorktreeIds is { Length: > 0 } && !DevelopmentWorkspaceService.IsBackgroundActive(state), ct))
            throw new SandboxException("environment_workspace_closed", "Resume the workspace before starting this environment.", 409);
    }

    private async Task<bool> HasWorkflowAsync(CoreEnvironmentRecord child, Func<WorkspaceWorkflow, bool> matches, CancellationToken ct)
    {
        if (workspaces is null) return false;
        var context = await ResourceContextAsync(child, ct);
        // The dashboard can project a stopped preview from its own references without
        // enumerating every workspace for each retained environment.
        var workspaceId = context?.WorkspaceId;
        if (workspaceId is null && context?.SessionId is { } session && child.Owner.AppId is { } app && child.Owner.Installation is { } installation)
        {
            var owner = new WorkspaceOwner(app, installation, child.Owner.UserId, session);
            if (matches(await workspaces.WorkflowAsync(owner, ct))) return true;
        }
        foreach (var treeId in child.Request.WorktreeIds ?? [])
        {
            DevelopmentWorkspace tree;
            try { tree = await workspaces.Read(treeId, null, ct); }
            catch (AppLifecycleException ex) when (ex.Code == "workspace_not_found") { continue; }
            if (matches(await workspaces.WorkflowAsync(tree.Owner, ct))) return true;
            if (tree.WorkspaceId == workspaceId) workspaceId = null;
        }
        if (workspaceId is not null)
        {
            await foreach (var tree in workspaces.EnumerateRecordsAsync(null, true, ct))
                if (tree.WorkspaceId == workspaceId) return matches(await workspaces.WorkflowAsync(tree.Owner, ct));
        }
        return false;
    }

    // Completion already holds the workspace owner lock. A concurrent launch, Finish or
    // allocation may need that lock, so never wait for those gates in the opposite order.
    internal async Task<WorkspaceWorkflow> WithStoppedPreviewsAsync(WorkspaceOwner owner, string actor,
        DevelopmentWorkspace[] trees, Func<Task<WorkspaceWorkflow>> commit, CancellationToken ct)
    {
        static AppLifecycleException Busy() => DevelopmentWorkspaceService.Error("environment_busy",
            "A test environment is busy. Wait for the operation or stop its consumers before completing.");
        var ids = trees.Select(t => t.Id).ToHashSet(StringComparer.Ordinal);
        var required = trees.SelectMany(t => t.SandboxConsumers).ToHashSet(StringComparer.Ordinal);
        var held = new List<SemaphoreSlim>();
        var running = new List<CoreEnvironmentRecord>();
        if (!await allocation.WaitAsync(0, ct)) throw Busy();
        try
        {
            foreach (var entry in await store.ListAsync(ct))
            {
                if (entry.State == "finished") continue;
                if (entry.Request.WorktreeIds?.Any(ids.Contains) != true &&
                    !WorkspaceCleanupService.Belongs(entry.Owner, await ResourceContextAsync(entry, ct), owner, trees[0].WorkspaceId)) continue;
                var gate = Gate(entry.Id);
                if (!await gate.WaitAsync(0, ct)) throw Busy();
                held.Add(gate);
                var child = await store.ReadAsync(entry.Id, ct) ?? throw Busy();
                if (child.State == "finished") continue;
                if (child.Owner.UserId != actor || child.RootDeletionStarted || child.State is "finishing" or "cleanup-failed" ||
                    child.Consumers?.Any(c => c.State != "released") == true) throw Busy();
                required.Remove(child.Id);
                if (child.State != "stopped" || child.Process is not null) running.Add(child);
            }
            if (required.Count != 0) throw Busy();
            foreach (var child in running)
            {
                var result = await CommandUnderGateAsync(new(actor), child.Id, "stop",
                    new(Guid.NewGuid().ToString("D"), child.Revision), ct);
                if (result.State != "stopped" || result.Process is not null)
                    throw DevelopmentWorkspaceService.Error("environment_stop_failed",
                        "Could not stop a test environment. Check its status and retry completion.");
            }
            return await commit();
        }
        finally
        {
            foreach (var gate in held) gate.Release();
            allocation.Release();
        }
    }
}
