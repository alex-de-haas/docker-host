using Haas.Hosty.Launch;

namespace Haas.Hosty.Core;

internal sealed record CoreWorkspacePrepare(string RequestId, string TaskId, string LeaseId,
    string SourceRevision, string? TargetBranch = null, string? Label = null);

internal sealed partial class DevelopmentWorkspaceService
{
    internal async Task RequireCoreSourceAsync(DevelopmentWorkspace tree, string userId, CancellationToken ct, UserProviderConnection? heldConnection = null, bool localOnly = false)
    {
        if (tree.Core is null || coreDevelopment is null) return;
        var source = await coreDevelopment.SourceSettingsAsync(ct);
        if (source.ConnectionId is not null && source.RepositoryUrl is not null
            && LogicalRepositoryIdentity(tree.Repository) == LogicalRepositoryIdentity(source.RepositoryUrl))
            _ = await coreDevelopment.SourceGrantAsync(source, userId, ct, heldConnection, localOnly);
    }

    internal void ValidateHeldSourceGrant(SourceReadGrant grant, UserProviderConnection connection)
        => (privateSources ?? throw PrivateSourceService.Denied()).ValidateWithConnection(new(Git: grant), connection);

    private async Task ValidateSourceGrantAsync(SourceReadGrant grant, CancellationToken ct, UserProviderConnection? heldConnection, bool localOnly = false)
    {
        var access = privateSources ?? throw PrivateSourceService.Denied();
        if (heldConnection is null && localOnly) await access.ValidateLocalAsync(new(Git: grant), ct);
        else if (heldConnection is null) await access.ValidateAsync(new(Git: grant), ct);
        else access.ValidateWithConnection(new(Git: grant), heldConnection);
    }

    // The administrative route keeps its original owner identity and request fingerprint.
    internal async Task<DevelopmentWorkspace> PrepareCoreSourceAsync(WorkspaceOwner owner, CoreWorkspacePrepare input,
        CancellationToken ct)
    {
        using var sourceLock = CoreLaunchFiles.Lock(paths.DataRoot);
        var source = await ConfiguredCoreSourceAsync(input.SourceRevision ??
            throw Error("core_source_changed", "A current source revision is required."), ct);
        return await PrepareCoreAsync(owner,
            new(input.RequestId, input.TaskId, "", null, input.TargetBranch, input.LeaseId, input.Label), ct, source);
    }

    private FileStream AcquireCoreSourceLock()
    {
        try { return CoreLaunchFiles.Lock(paths.DataRoot); }
        catch (IOException) { throw Error("core_source_busy", "Core source is busy. Retry with the same request ID."); }
    }

    private async Task<CoreSourceSettings> ConfiguredCoreSourceAsync(string? revision, CancellationToken ct)
    {
        var development = coreDevelopment ?? throw Error("core_unavailable", "Core source management is unavailable.");
        try { CoreLaunchFiles.AssertNoPendingOperations(paths.DataRoot); }
        catch (InvalidOperationException ex) { throw Error("core_source_busy", ex.Message); }
        var source = await development.SourceSettingsAsync(ct);
        if (revision is not null && source.Revision != revision) throw Error("core_source_changed", "Core source changed; refresh before preparing.");
        if (source.RepositoryUrl is null) throw Error("core_source_missing", "Configure Core's repository URL first.");
        _ = CoreDevelopmentService.Project(paths.DataRoot, source.ProjectPath);
        // PrepareCoreAsync validates the current source connection for the initiating user,
        // including on exact replays and when the repository already has a worktree.
        return source;
    }

    internal Task<WorkspacePreparationResult> PrepareTargetAsync(WorkspaceOwner owner, WorkspacePrepare input,
        CancellationToken ct, WorkspaceChatOrigin? origin = null, bool nativeExecution = false,
        Func<string, string, Task>? recordLeaseIntent = null)
    {
        input = input.NormalizeTarget();
        return input.Target?.Kind == "core"
            ? PrepareCoreComponentAsync(owner, input, ct, origin, nativeExecution, recordLeaseIntent)
            : PrepareApplicationAsync(owner, input, ct, origin, nativeExecution, recordLeaseIntent);
    }

    private async Task<WorkspacePreparationResult> PrepareCoreComponentAsync(WorkspaceOwner actor, WorkspacePrepare input,
        CancellationToken ct, WorkspaceChatOrigin? origin, bool nativeExecution, Func<string, string, Task>? recordLeaseIntent)
    {
        await RequireWorkspaceUserAsync(actor.UserId, ct);
        RequestId(input.RequestId);
        if (actor.SessionId != input.SessionId || string.IsNullOrWhiteSpace(input.SessionId) || input.SessionId.Length > 200 ||
            input.SessionId != input.SessionId.Trim() || input.SessionId.Any(char.IsControl) ||
            origin is not null && (actor.IsExternal || origin.Owner.IsExternal || actor.UserId != origin.Owner.UserId))
            throw Error("session_invalid", "Preparation must use the authenticated session.");
        if ((input.LeaseId is not null || actor.IsExternal || recordLeaseIntent is not null) && !Guid.TryParse(input.LeaseId, out _))
            throw Error("lease_invalid", "Use a stable activity lease UUID.");
        if (input.Name is not null) ValidateWorkspaceName(input.Name);
        if (input.WorkspaceId is not null) Id(input.WorkspaceId);
        using var sourceLock = AcquireCoreSourceLock();
        var source = await ConfiguredCoreSourceAsync(input.Target!.SourceRevision, ct);
        if (recordLeaseIntent is not null) await recordLeaseIntent(input.RequestId, input.LeaseId!);
        return await Locked("workspace-participation", async () =>
        {
            // Share the metadata snapshot required for repository alias resolution. Neither
            // workspace selection nor request collision checks need Git observations.
            var records = await ListRecordsAsync(null, false, ct);
            var allocation = await CoreAllocationAsync(actor, input.WorkspaceId, origin, records, ct);
            await RequireOpenWorkflow(allocation, ct);
            await PinCorePreparationAsync(actor, allocation, input, source, records, ct);

            // The worktree stays with the allocation. The receipt and lease belong to the
            // authenticated caller even when another session created the workspace.
            var tree = await PrepareCoreAsync(allocation, input, ct, source, actor, records: records);
            if (!actor.IsExternal)
            {
                if (allocation.SameIdentity(actor)) await ActivatePreparedParticipationAsync(tree, input, ct);
                if (origin is not null) await BindPreparationAsync(tree, actor, origin, input.RequestId, null, null, ct);
                else if (nativeExecution) await MarkExecutionCoreAsync(tree.WorkspaceId, actor, ct);
            }
            // Replaying a released request observes the checkout without re-acquiring a writer.
            var claim = tree.LeaseClaims?.SingleOrDefault(c => c.Id == input.LeaseId && c.Session.SameIdentity(actor));
            return new WorkspacePreparationResult(tree, [new(tree, input.RequestId)], [],
                claim is null ? [] : [new(tree.Id, input.RequestId, claim.Id)], WorkspaceId: tree.WorkspaceId);
        }, ct);
    }

    private async Task<WorkspaceOwner> CoreAllocationAsync(WorkspaceOwner actor, string? workspaceId,
        WorkspaceChatOrigin? origin, WorkspaceList records, CancellationToken ct)
    {
        if (actor.IsExternal)
        {
            if (workspaceId is null) return actor;
            var active = records.Workspaces.FirstOrDefault(t =>
                t.WorkspaceId == workspaceId && t.State == "active" && t.Owner.UserId == actor.UserId);
            return active?.Owner ?? throw Error("not_found", "Select an active workspace owned by the initiating user.");
        }
        var participation = await SelectedPreparationAsync(actor, origin, ct);
        if (workspaceId is not null && participation?.Id != workspaceId)
            throw Error("session_bound", "The requested workspace must match the session's current association.");
        return participation?.AllocationOwner ?? actor;
    }

    // Pin the workspace and configured source before materialization. A retry without an
    // explicit revision must never follow a changed Core URL into a second repository.
    private async Task PinCorePreparationAsync(WorkspaceOwner actor, WorkspaceOwner allocation, WorkspacePrepare input,
        CoreSourceSettings source, WorkspaceList records, CancellationToken ct)
    {
        var path = PreparationReceiptPath(actor, input.RequestId);
        var generation = await JsonStorage.ReadAsync<string>(AllocationGenerationPath(allocation), ct);
        var key = WorkspaceIdFor(allocation);
        var fingerprint = PreparationFingerprint(input, null, source.Revision);
        if (await JsonStorage.ReadAsync<WorkspacePreparationReceipt>(path, ct) is { } receipt)
        {
            if (receipt.WorkspaceId != key || receipt.Fingerprint != fingerprint || receipt.ManifestRevision != source.Revision)
                throw Error("request_conflict", "Reuse the original workspace, source revision and preparation arguments.");
            if (receipt.AllocationGeneration != generation)
                throw Error("released", "The original workspace was removed. Use a new preparation request.");
            return;
        }
        if (records.Workspaces.Any(tree => tree.WorkspaceId == key && tree.State == "active" &&
                tree.Core is not null && LogicalRepositoryIdentity(tree.Repository) != LogicalRepositoryIdentity(source.RepositoryUrl!)))
            throw Error("core_source_changed", "This workspace already has Core from a different repository. Start a new workspace.");
        // Legacy application prepares only recorded their UUID in the worktree. Writing
        // a Core receipt over that UUID would prevent the original app request replay.
        var id = Guid.Parse(input.RequestId);
        if (records.Workspaces.Any(tree => tree.Owner.SameIdentity(allocation) && tree.Operations.Any(op =>
                op.Kind == "prepare" && Guid.TryParse(op.Id, out var previous) && previous == id &&
                (op.Actor ?? tree.Owner).SameIdentity(actor))))
            throw Error("request_conflict", "This request ID already prepared another source.");
        var pin = new WorkspacePreparationReceipt(fingerprint, source.Revision, DateTimeOffset.UnixEpoch, key, [],
            AllocationGeneration: generation);
        await JsonStorage.WriteAsync(path, pin, restrictToOwner: true, ct);
    }
}
