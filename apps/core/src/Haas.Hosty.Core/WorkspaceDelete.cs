using Haas.Hosty.Launch;

namespace Haas.Hosty.Core;

internal sealed record WorkspaceDeleteCommand(string RequestId, bool RemoveAttachedSessions = false, string[]? ReturnTargets = null);
internal sealed record WorkspaceDeleteOwner(string? AppId, DateTimeOffset? Installation, bool RemoveAttachedSessions,
    WorkspaceDeleteReturn[]? Returns = null, WorkspaceActivationActor? Authority = null);
internal sealed record WorkspaceChatRemoval(string WorkspaceId, string RequestId, string UserId, string[] SessionIds);
internal sealed record WorkspaceWriterStop(string Consumer, DateTimeOffset Installation, HostySdk.App.HostyProviderRef Provider, string AdmissionRef, string RunId);
internal sealed record WorkspaceDeleteActivity(string Kind, string Reference, string State, string? Detail = null);
internal sealed record WorkspaceDeleteBatchCommand(string RequestId, string[]? WorkspaceIds = null, bool All = false);
internal sealed record WorkspaceDeleteTarget(string WorkspaceId, string RequestId, string State = "pending", string? Error = null, string[]? Allocations = null);
internal sealed record WorkspaceDeleteBatch(string Actor, WorkspaceDeleteBatchCommand Command, WorkspaceDeleteTarget[] Targets);

internal sealed partial class DevelopmentWorkspaceService
{
    // Delete may retire unfinished source and external activity claims. Runtime bindings remain
    // dependencies until their owner explicitly switches away; owned test environments Finish first.
    internal Task RequireDeleteRuntimeIdleAsync(DevelopmentWorkspace tree, CancellationToken ct, IEnumerable<string>? finishingResources = null)
        => CheckConsumers(tree with { Leases = [], SandboxConsumers = tree.SandboxConsumers.Except(finishingResources ?? []).ToArray() }, ct);

    internal Task RequireDeleteRuntimeIdleAsync(IEnumerable<DevelopmentWorkspace> trees, CancellationToken ct, IEnumerable<string> finishingResources)
    {
        var finishing = finishingResources.ToHashSet(StringComparer.Ordinal);
        return CheckConsumers(trees.Select(tree => tree with
        {
            Leases = [], SandboxConsumers = tree.SandboxConsumers.Where(id => !finishing.Contains(id)).ToArray()
        }).ToArray(), ct);
    }

    private Task ValidateDeleteTreeAsync(DevelopmentWorkspace tree, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!Directory.Exists(tree.Path) || MountPathPolicy.ResolveRealPath(tree.Path) != Path.GetFullPath(tree.Path)
            || CoreDataPaths.ContainsSymbolicLink(Root, RepoPath(tree.RepositoryId)))
            throw Error("ownership_invalid", "The registered workspace or repository path was replaced with a link.");
        // Read has verified the immutable allocation and exact Core-owned path. Deletion does
        // not require a working Git checkout: detached HEAD, missing .git and nested repositories
        // are source contents to remove, not additional user approvals.
        return Task.CompletedTask;
    }

    internal Task<WorkspaceDiscardPlan> DeleteDetailsAsync(WorkspaceOwner owner, WorkspaceDiscardResource[] resources, CancellationToken ct)
        => Locked(Hash(OwnerIdentity(owner)), async () =>
            await WithProgressWarningAsync(owner, await BuildDiscardPlan(owner, resources, ct, direct: true), ct), ct);

    internal Task<WorkspaceDiscardJournal> AdmitDeleteAsync(WorkspaceOwner owner, string actor, string requestId,
        WorkspaceDiscardResource[] resources, CancellationToken ct, string[]? expectedAllocations = null, WorkspaceDeleteOwner? deleteOwner = null)
        => Locked("workspace-participation", () => Locked(Hash(OwnerIdentity(owner)), async () =>
        {
            RequestId(requestId);
            await RequireWorkspaceUserAsync(actor, ct);
            var id = WorkspaceIdFor(owner);
            var prior = await ReadDiscardAsync(id, requestId, actor, ct);
            if (prior is not null)
            {
                if (prior.State == "pending")
                {
                    if (prior.DeleteOwner?.Returns is not { Length: > 0 }) await RequireDeleteRuntimeIdleAsync(prior.Snapshots ?? [], ct, prior.Resources.Select(r => r.Id));
                    await EnsureDiscardFence(owner, prior, ct);
                }
                return prior;
            }
            var pending = (await PendingDiscardJournalsAsync(actor, ct, id)).FirstOrDefault(j => j.WorkspaceId == id);
            if (pending is not null)
            {
                if (deleteOwner?.RemoveAttachedSessions == true || pending.DeleteOwner?.RemoveAttachedSessions == true
                    || deleteOwner?.Returns is { Length: > 0 } || pending.DeleteOwner?.Returns is { Length: > 0 })
                    throw Error("request_conflict", "A deletion with a different confirmed selection already owns this workspace.");
                await RequireDeleteRuntimeIdleAsync(pending.Snapshots ?? [], ct, pending.Resources.Select(r => r.Id));
                return pending;
            }
            var trees = await DiscardTrees(owner, ct);
            if (expectedAllocations is not null && !trees.Select(WorkspaceCleanupService.DeleteAllocation)
                .Order(StringComparer.Ordinal).SequenceEqual(expectedAllocations))
                throw Error("allocation_changed", "The original workspace allocation was replaced; the replacement is preserved.");
            if (trees.Length == 0) throw Error("not_found", "Workspace not found.");
            if (deleteOwner?.Returns is not { Length: > 0 }) await RequireDeleteRuntimeIdleAsync(trees, ct, resources.Select(r => r.Id));
            var workflow = await WorkflowAsync(owner, ct);
            // Admission records identities, not a human review of mutable source bytes. Inspection
            // is optional and cannot veto deletion when Git status or an external writer is unknown.
            var plan = new WorkspaceDiscardPlan(id, trees[0].Name ?? "Workspace", workflow.Revision,
                Hash(id + "\n" + requestId), DateTimeOffset.MaxValue,
                trees.Select(t => new WorkspaceDiscardTree(t.Id, t.Repository, t.Path, t.Branch,
                    t.Observation?.Head, "", [], [], [], 0)).ToArray(), resources, []);
            var command = new WorkspaceDiscardApply(requestId, workflow.Revision, plan.Digest, plan.Name);
            var participants = deleteOwner?.RemoveAttachedSessions == true
                ? await ReadParticipationAsync(id, ct) ?? throw Error("membership_invalid", "Workspace participation is unavailable.")
                : null;
            var selectedSessions = participants?.Sessions.Where(s => s.DetachedAt is null && s.Kind != "execution" &&
                    s.Session.UserId == actor && s.Session.AppId == deleteOwner!.AppId && s.Session.Installation == deleteOwner.Installation)
                .Select(s => s.Session.SessionId).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
            var journal = new WorkspaceDiscardJournal(actor, id, command, "pending", owner, plan, trees,
                trees.Select(t => new WorkspaceDiscardItem(t.Id, t.State == "released" ? "removed" : "pending")).ToArray(),
                resources.Select(r => new WorkspaceDiscardItem(r.Id, "pending", r.Kind)).ToArray(),
                resources.Select(r => new WorkspaceCleanupResource(r.Id, r.Kind, Guid.NewGuid().ToString("D"), r.Revision)).ToArray(),
                Direct: true, DeleteOwner: deleteOwner, SelectedSessions: selectedSessions, Activity: trees.SelectMany(t => t.Leases.Select(l =>
                    new WorkspaceDeleteActivity("lease", l, "retained", "External process exit is unknown. The lease is retired when source is removed."))).ToArray());
            journal = journal with { Writers = await new CoreAgentAuthorizationStore(paths).WorkspaceWritersAsync(trees, ct) };
            await SaveDiscardAsync(journal);
            await EnsureDiscardFence(owner, journal, ct);
            foreach (var tree in trees)
                await Save(tree with { Operations = tree.Operations.Select(o => o.State is "pending" or "unknown"
                    ? o with { State = "failed", Error = "Canceled by workspace deletion " + requestId + "." } : o).ToArray() });
            return journal;
        }, ct), ct);
}

internal sealed partial class WorkspaceCleanupService
{
    private async Task RequireDeleteAuthorityAsync(string userId, string? caller, CancellationToken ct)
    {
        if (caller is not null) await RequirePermission(caller, CoreAppPermissions.Sources, ct);
        await workspaces.RequireWorkspaceUserAsync(userId, ct);
    }

    private async Task<WorkspaceDiscardResource[]> DeleteResourcesAsync(string workspaceId, WorkspaceOwner owner, CancellationToken ct)
    {
        var resources = new List<WorkspaceDiscardResource>();
        var worktreeIds = (await workspaces.ListAsync(null, true, ct)).Workspaces.Where(t => t.WorkspaceId == workspaceId && t.Owner.SameIdentity(owner))
            .Select(t => t.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var child in (await environments.ListAsync(ct)).Where(e => Belongs(e.Owner, e.WorkspaceContext, owner, workspaceId)
            || e.Request.WorktreeIds?.Any(worktreeIds.Contains) == true))
            if (child.State != "finished" || DevelopmentWorkspaceService.PathEntryExists(environments.Root(child.Id)))
                resources.Add(new(child.Id, "core", child.Request.Label, environments.Root(child.Id), child.State, child.Revision));
        return resources.OrderBy(r => r.Kind).ThenBy(r => r.Id).ToArray();
    }

    public async Task<WorkspaceDiscardPlan> DeleteDetailsAsync(string workspaceId, string userId, string? caller, CancellationToken ct)
    {
        await RequireDeleteAuthorityAsync(userId, caller, ct);
        var owner = await inspection.WorkflowOwnerAsync(workspaceId, userId, ct);
        var plan = await workspaces.DeleteDetailsAsync(owner, await DeleteResourcesAsync(workspaceId, owner, ct), ct);
        var trees = (await workspaces.ListAsync(null, true, ct)).Workspaces.Where(t => t.WorkspaceId == workspaceId);
        string[] blockers = [];
        try { await workspaces.RequireDeleteRuntimeIdleAsync(trees, ct, plan.Resources.Select(r => r.Id)); }
        catch (Exception ex) when (ex is AppLifecycleException or IOException or UnauthorizedAccessException)
        { blockers = [ex.Message]; }
        var transitions = returns is null ? [] : await returns.InventoryAsync(workspaceId, userId, ct);
        return plan with { Blockers = blockers, ReturnTargets = transitions };
    }

    public async Task<WorkspaceDiscardProgress> DeleteStatusAsync(string workspaceId, string userId, string? caller, string requestId, CancellationToken ct)
    {
        await RequireDeleteAuthorityAsync(userId, caller, ct);
        var journal = await workspaces.ReadDiscardAsync(workspaceId, requestId, userId, ct)
            ?? throw DevelopmentWorkspaceService.Error("not_found", "Deletion request not found.");
        return journal.Progress();
    }

    public Task<WorkspaceDiscardProgress> ApplyDeleteAsync(string workspaceId, string userId, string? caller, WorkspaceDeleteCommand input, CancellationToken ct,
        string[]? expectedAllocations = null, WorkspaceActivationActor? authority = null)
        => workspaces.WithResourceContextAsync(new(userId), new(WorkspaceId: workspaceId),
            () => ApplyDeleteUnderResourceLockAsync(workspaceId, userId, caller, input, ct, expectedAllocations, authority), ct, cleanup: true);

    private async Task<WorkspaceDiscardProgress> ApplyDeleteUnderResourceLockAsync(string workspaceId, string userId, string? caller,
        WorkspaceDeleteCommand input, CancellationToken ct, string[]? expectedAllocations, WorkspaceActivationActor? authority)
    {
        await RequireDeleteAuthorityAsync(userId, caller, ct);
        var gate = gates.GetOrAdd(workspaceId, _ => new(1, 1)); await gate.WaitAsync(ct);
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        long? admitted = null, cleaned = null;
        try
        {
            var journal = await workspaces.ReadDiscardAsync(workspaceId, input.RequestId, userId, ct);
            if (journal?.DeleteOwner is { } retained && (retained.RemoveAttachedSessions && journal.Actor != userId || retained.AppId != caller ||
                caller is not null && retained.Installation != (await apps.GetAppAsync(caller, ct))?.InstalledAt ||
                retained.RemoveAttachedSessions != input.RemoveAttachedSessions ||
                !(retained.Returns ?? []).Select(t => t.Key).SequenceEqual((input.ReturnTargets ?? []).Order(StringComparer.Ordinal))))
                throw DevelopmentWorkspaceService.Error("request_conflict", "This request belongs to another actor or confirmed selection.");
            if (journal?.State == "removed") return journal.Progress();
            var recovering = journal is not null;
            if (journal is null)
            {
                var owner = await inspection.WorkflowOwnerAsync(workspaceId, userId, ct);
                var resources = await DeleteResourcesAsync(workspaceId, owner, ct);
                // Fencing this workspace can stop the agent carrying this very request. Keep
                // caller cancellation through preflight, then let Core own admission and cleanup.
                // The journal write and fence must share that lifetime too.
                ct.ThrowIfCancellationRequested();
                ct = hostLifetime?.ApplicationStopping ?? CancellationToken.None;
                var installation = caller is null ? null : (await apps.GetAppAsync(caller, ct))?.InstalledAt;
                if (input.RemoveAttachedSessions && installation is null)
                    throw DevelopmentWorkspaceService.Error("forbidden", "An installed conversation owner is required.");
                WorkspaceDeleteReturn[] reviewed = [];
                if (input.ReturnTargets is { Length: > 0 })
                {
                    if (returns is null || authority is null || authority.UserId != userId || authority.AppId != caller)
                        throw WorkspaceActivationAccess.Denied();
                    reviewed = await returns.InventoryAsync(workspaceId, userId, ct);
                    if (!reviewed.Select(t => t.Key).SequenceEqual(input.ReturnTargets.Order(StringComparer.Ordinal)))
                        throw DevelopmentWorkspaceService.Error("selection_changed", "The workspace runtime selection changed. Review the current consumers.");
                    await returns.RequireAuthorityAsync(authority, reviewed, ct);
                }
                journal = await workspaces.AdmitDeleteAsync(owner, userId, input.RequestId, resources, ct, expectedAllocations,
                    new(caller, installation, input.RemoveAttachedSessions, reviewed, reviewed.Length == 0 ? null : authority));
            }
            // A retained request has already crossed admission; recovery must also survive
            // disconnects. Core shutdown still preserves its journal for the same-ID retry.
            ct = hostLifetime?.ApplicationStopping ?? CancellationToken.None;
            if (!journal.Direct)
            {
                // Legacy accepted requests retain their target set and child request IDs. Delete
                // upgrades their execution semantics without requiring a second review ceremony.
                journal = journal with { Direct = true, State = "pending", Error = null };
                await workspaces.SaveDiscardAsync(journal);
            }
            var removalOwner = journal.Owner!;
            try
            {
                if (recovering)
                    journal = await workspaces.AdmitDeleteAsync(removalOwner, userId, journal.Command.RequestId, [], ct);
                if (journal.Writers is { Length: > 0 } writers)
                {
                    var admissions = new CoreAgentAuthorizationStore(paths);
                    foreach (var writer in writers)
                        if (CoreAgentAuthorizationStore.HasWriterClaim(await admissions.Get(writer.AdmissionRef, ct), journal.Snapshots!))
                            throw DevelopmentWorkspaceService.Error("cleanup_pending", "Waiting for the provider to stop the workspace writer and release its original lease.");
                }
                if (journal.DeleteOwner is { Returns.Length: > 0, Authority: { } actor } transition)
                {
                    await (returns ?? throw DevelopmentWorkspaceService.Error("cleanup_pending", "The runtime replacement service is unavailable."))
                        .AdvanceAsync(workspaceId, journal.Command.RequestId, actor, transition.Returns, ct);
                    // A replacement may have introduced a different live target.
                    var trees = (await workspaces.ListAsync(null, true, ct)).Workspaces.Where(t => t.WorkspaceId == workspaceId);
                    await workspaces.RequireDeleteRuntimeIdleAsync(trees, ct, journal.Resources.Select(r => r.Id));
                }
                admitted = elapsed.ElapsedMilliseconds;
                foreach (var entry in journal.Cleanup.ToArray())
                {
                    var resource = entry;
                    var revision = resource.Revision;
                    var recorded = false;
                    if (resource.Kind == "core")
                    {
                        var record = await environments.ReadAsync(resource.Id, ct);
                        if (record is null || !Belongs(record.Owner, record.WorkspaceContext, removalOwner, workspaceId)
                            && record.Request.WorktreeIds?.Any(id => journal.Snapshots?.Any(t => t.Id == id) == true) != true)
                            throw DevelopmentWorkspaceService.Error("consumer_unavailable", "The accepted child Core cannot be identified.");
                        recorded = record.Operations?.Any(o => o.Id == CoreEnvironmentService.RequestId(resource.RequestId)) == true;
                        if (!recorded && record.Revision != resource.Revision)
                        {
                            revision = record.Revision;
                            resource = resource with { Revision = revision };
                            journal = journal with { Cleanup = journal.Cleanup.Select(r => r.Id == resource.Id && r.Kind == resource.Kind ? resource : r).ToArray() };
                            await workspaces.SaveDiscardAsync(journal);
                        }
                        var result = record.State == "finished" ? null : await environmentService.CommandAsync(new(userId) { DeletingWorkspace = workspaceId, DeletingOwner = removalOwner,
                            DeletingWorktreeIds = journal.Snapshots?.Select(t => t.Id).ToArray() }, resource.Id,
                            "finish", new(resource.RequestId, revision), ct);
                        if (result is not null && result.State != "finished") throw DevelopmentWorkspaceService.Error("cleanup_pending", "Child Core shutdown remains pending.");
                        if (DevelopmentWorkspaceService.PathEntryExists(environments.Root(resource.Id))) throw DevelopmentWorkspaceService.Error("cleanup_pending", "Child Core data removal remains pending.");
                    }
                    else throw DevelopmentWorkspaceService.Error("ownership_invalid", "Unknown accepted resource kind.");
                    journal = journal with { Resources = journal.Resources.Select(r => r.Id == resource.Id && r.Kind == resource.Kind ? r with { State = "removed" } : r).ToArray() };
                    await workspaces.SaveDiscardAsync(journal);
                }
                await RequireFinishedResourcesAsync(workspaceId, removalOwner, ct);
                cleaned = elapsed.ElapsedMilliseconds;
                var finished = await workspaces.FinishDiscardAsync(removalOwner, userId, journal.Command, ct);
                return finished.Progress();
            }
            catch (Exception ex) when (ex is AppLifecycleException or AppIdentityException or CoreProviderException or SandboxException or IOException or HttpRequestException or UnauthorizedAccessException or OperationCanceledException or InvalidOperationException)
            {
                journal = await workspaces.ReadDiscardAsync(workspaceId, journal.Command.RequestId, userId, default) ?? journal;
                var code = ex switch
                {
                    AppLifecycleException lifecycle => lifecycle.Code,
                    SandboxException sandbox => sandbox.Code,
                    UnauthorizedAccessException => "workspace_access_denied",
                    IOException => "workspace_io_failed",
                    _ => "workspace_cleanup_failed"
                };
                if (journal.Error != ex.Message || journal.ErrorCode != code)
                {
                    journal = journal with { Error = ex.Message, ErrorCode = code };
                    await workspaces.SaveDiscardAsync(journal);
                }
                return journal.Progress();
            }
        }
        finally
        {
            gate.Release();
            var total = elapsed.ElapsedMilliseconds;
            logger?.LogInformation("Workspace delete {WorkspaceId} took {TotalMs} ms (admission {AdmissionMs} ms, child cleanup {ResourcesMs} ms, source and metadata {SourceMs} ms)",
                workspaceId, total, admitted ?? total, (cleaned ?? total) - admitted, total - cleaned);
        }
    }

    internal static string DeleteAllocation(DevelopmentWorkspace tree)
        => tree.Id + ":" + tree.Operations.FirstOrDefault(o => o.Kind == "prepare")?.Id;

    public async Task<WorkspaceDeleteBatch> DeleteBatchAsync(string userId, string? caller, WorkspaceDeleteBatchCommand command, CancellationToken ct)
    {
        await RequireDeleteAuthorityAsync(userId, caller, ct);
        if (!Guid.TryParseExact(command.RequestId, "D", out _) || command.All == (command.WorkspaceIds is { Length: > 0 }))
            throw DevelopmentWorkspaceService.Error("request_invalid", "Supply a UUID requestId and either workspaceIds or all.");
        foreach (var id in command.WorkspaceIds ?? []) DevelopmentWorkspaceService.Id(id);
        var path = Path.Combine(paths.CoreRoot, "development", "delete-batches", command.RequestId + ".json");
        if (CoreDataPaths.ContainsSymbolicLink(paths.CoreRoot, path))
            throw DevelopmentWorkspaceService.Error("ownership_invalid", "Deletion receipt storage contains a symbolic link.");
        var gate = gates.GetOrAdd("delete-batch:" + command.RequestId, _ => new(1, 1)); await gate.WaitAsync(ct);
        try
        {
            var batch = await JsonStorage.ReadAsync<WorkspaceDeleteBatch>(path, ct);
            if (batch is not null && CoreJson.Text(batch.Command) != CoreJson.Text(command))
                throw DevelopmentWorkspaceService.Error("request_conflict", "Reuse the accepted batch command and requestId.");
            if (batch is null)
            {
                var trees = (await workspaces.ListAsync(null, true, ct)).Workspaces;
                var ids = command.All ? trees.Select(t => t.WorkspaceId) : command.WorkspaceIds!;
                batch = new(userId, command, ids.Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal)
                    .Select(id => new WorkspaceDeleteTarget(id, Guid.NewGuid().ToString("D"), Allocations: trees.Where(t => t.WorkspaceId == id)
                        .Select(DeleteAllocation).Order(StringComparer.Ordinal).ToArray())).ToArray());
                ct.ThrowIfCancellationRequested();
                await JsonStorage.WriteAsync(path, batch, restrictToOwner: true);
            }
            // The frozen target set is accepted as one operation. Stopping the calling agent
            // while removing one target must not abandon the remaining accepted targets.
            ct = hostLifetime?.ApplicationStopping ?? CancellationToken.None;
            foreach (var target in batch.Targets.Where(t => t.State != "removed").ToArray())
            {
                WorkspaceDeleteTarget result;
                try
                {
                    if (await workspaces.ReadDiscardAsync(target.WorkspaceId, target.RequestId, userId, ct) is null)
                    {
                        var current = (await workspaces.ListAsync(null, true, ct)).Workspaces.Where(t => t.WorkspaceId == target.WorkspaceId)
                            .Select(DeleteAllocation).Order(StringComparer.Ordinal).ToArray();
                        if (current.Length == 0)
                        {
                            batch = batch with { Targets = batch.Targets.Select(t => t.WorkspaceId == target.WorkspaceId ? t with { State = "removed", Error = null } : t).ToArray() };
                            await JsonStorage.WriteAsync(path, batch, restrictToOwner: true);
                            continue;
                        }
                        else if (target.Allocations is null || !current.SequenceEqual(target.Allocations))
                            throw DevelopmentWorkspaceService.Error("allocation_changed", "The original workspace allocation was replaced; the replacement is preserved.");
                    }
                    var progress = await ApplyDeleteAsync(target.WorkspaceId, userId, caller, new(target.RequestId), ct, target.Allocations ?? []);
                    result = target with { RequestId = progress.RequestId, State = progress.State, Error = progress.Error };
                }
                catch (Exception ex) when (ex is AppLifecycleException or IOException or SandboxException)
                { result = target with { Error = ex.Message }; }
                batch = batch with { Targets = batch.Targets.Select(t => t.WorkspaceId == target.WorkspaceId ? result : t).ToArray() };
                await JsonStorage.WriteAsync(path, batch, restrictToOwner: true);
            }
            return batch;
        }
        finally { gate.Release(); }
    }
}
