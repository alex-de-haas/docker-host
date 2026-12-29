using System.Diagnostics;
using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

// Core owns these repositories independently of app source/cache retention. Native agent access
// remains cooperative; every managed operation still validates ownership and actual Git state.
internal sealed partial class DevelopmentWorkspaceService(CoreDataPaths paths, AppRegistryStore apps, IClock clock,
    LocalCommandProcessRegistry? processes = null, ILogger<DevelopmentWorkspaceService>? logger = null,
    IDockerCommandRunner? docker = null, ISourceGitAccess? privateSources = null,
    SourceRepositoryFetchCoordinator? fetches = null, CoreDevelopmentService? coreDevelopment = null,
    WorkspaceObservationState? observationState = null, UserDirectoryStore? participantUsers = null,
    HostyCoreRuntimeConfig? runtimeConfig = null, Func<CoreEnvironmentService>? environmentService = null)
{
    private readonly ConcurrentDictionary<string, SemaphoreSlim> gates = new(StringComparer.Ordinal);
    private readonly string instanceId = runtimeConfig?.InstanceId ?? "";
    internal SourceRepositoryFetchCoordinator Fetches { get; } = fetches ?? new(clock);
    private readonly WorkspaceRecordCache recordCache = new();
    private readonly AsyncLocal<string?> readRoot = new();
    private string Root => readRoot.Value ?? MountPathPolicy.ResolveRealPath(System.IO.Path.Combine(paths.CoreRoot, "development"));
    // Resolve the trusted root once within a read operation, never retain a resolved path across
    // requests or lifecycle actions. Nested inventory/authority reads share that same root.
    internal IDisposable ReadScope()
    {
        var previous = readRoot.Value;
        readRoot.Value = Root;
        return new ReadRootScope(readRoot, previous);
    }
    private sealed class ReadRootScope(AsyncLocal<string?> slot, string? previous) : IDisposable
    {
        public void Dispose() => slot.Value = previous;
    }
    internal (int Reads, int Hits, int Entries, long Bytes) RecordCacheStatistics => recordCache.Statistics;
    internal string? StableObservationKey(DevelopmentWorkspace tree)
        => observationState is not null && observationState.Health(tree.Id) == "watching"
            && !observationState.NeedsObservation(tree.Id)
            ? tree.SourceStamp + ":" + observationState.Generation(tree.Id) + ":" + observationState.DocumentGeneration(tree.Id) : null;
    private string Records => System.IO.Path.Combine(Root, "workspaces");
    private string RepoPath(string id) => System.IO.Path.Combine(Root, "repositories", id + ".git");
    internal string RepositoryPath(string repository) => RepoPath(Hash(repository));
    private string AllocationGenerationPath(WorkspaceOwner owner)
    {
        var path = System.IO.Path.Combine(Root, "allocation-generations", WorkspaceIdFor(owner) + ".json");
        RequireDiscardStorage(path);
        return path;
    }
    private static string AllocatedTreeId(WorkspaceOwner owner, string repositoryId, string? generation)
    {
        if (generation is not null) Id(generation);
        return Hash(OwnerIdentity(owner) + "\n" + repositoryId + (generation is null ? "" : "\n" + generation));
    }
    private string WorkPath(string id) => System.IO.Path.Combine(Root, "trees", id);
    private string RecordPath(string id) => System.IO.Path.Combine(Records, id + ".json");
    internal static AppLifecycleException Error(string code, string message) => new("workspace_" + code, message);
    internal static string Hash(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    internal static string OwnerIdentity(WorkspaceOwner owner)
        => owner.External is { } external
            ? "external\n" + Hash(owner.UserId) + "\n" + Hash(external.PrincipalId) + "\n" + Hash(owner.SessionId)
            : CoreJson.Text(owner);

    internal static void Id(string id)
    {
        if (id is null || id.Length != 64 || id.Any(c => !char.IsAsciiHexDigit(c))) throw Error("not_found", "Workspace not found.");
    }
    private static void RequestId(string id)
    {
        if (!Guid.TryParse(id, out _)) throw Error("request_invalid", "A UUID requestId is required. Reuse it after an uncertain response.");
    }
    private async Task<DevelopmentWorkspace> Save(DevelopmentWorkspace value, bool baselineSource = false)
    {
        value = value with { Name = null };
        var previous = await JsonStorage.ReadAsync<DevelopmentWorkspace>(RecordPath(value.Id));
        previous = previous is null ? null : previous with { Name = null };
        var changed = previous is null || ActivityState(baselineSource ? previous with { SourceStamp = value.SourceStamp } : previous) != ActivityState(value);
        value = value with { UpdatedAt = changed ? clock.UtcNow : previous!.UpdatedAt ?? previous.Observation?.At };
        if (previous?.Observation is { } old && value.Observation is { } current)
        {
            var comparable = current with { At = old.At, Local = current.Local is { } local && old.Local is { } prior
                ? local with { ObservedAt = prior.ObservedAt } : current.Local };
            if (CoreJson.Text(comparable) == CoreJson.Text(old)) value = value with { Observation = old };
        }
        if (previous is not null && CoreJson.Text(previous) == CoreJson.Text(value)) return await WithNameAsync(previous, default);
        await JsonStorage.WriteAsync(RecordPath(value.Id), value, restrictToOwner: true);
        observationState?.CatalogChanged(value.Id);
        return await WithNameAsync(value, default);
    }

    // Observation timestamps/errors and remote probes describe reads, not operator activity.
    private static string ActivityState(DevelopmentWorkspace value)
        => CoreJson.Text(value with { UpdatedAt = null, Observation = null, RemoteObservation = null, Name = null });
    private async Task<T> Locked<T>(string key, Func<Task<T>> action, CancellationToken ct)
    {
        var gate = gates.GetOrAdd(key, _ => new(1, 1));
        await gate.WaitAsync(ct);
        try
        {
            if (!key.StartsWith("repository-admission:", StringComparison.Ordinal)) return await action();
            var sourceGate = apps.SourceActivityGate(key["repository-admission:".Length..]);
            await sourceGate.WaitAsync(ct);
            try { return await action(); } finally { sourceGate.Release(); }
        }
        finally { gate.Release(); }
    }
    internal async Task<DevelopmentWorkspace> Read(string id, WorkspaceOwner? owner, CancellationToken ct)
    {
        using var scope = ReadScope();
        Id(id);
        var w = await recordCache.ReadAsync<DevelopmentWorkspace>(RecordPath(id), ct) ?? throw Error("not_found", "Workspace not found.");
        if (w.Owner is null || w.Apps is null || w.Leases is null || w.Operations is null
            || w.Apps.Any(a => a is null) || w.Operations.Any(o => o is null))
            throw Error("ownership_invalid", "Workspace activity metadata is incomplete.");
        // Records predating persistent sandbox consumers can contain an omitted or null field.
        // Normalize only that optional addition; unknown lease/operation activity must still fail.
        w = w with { SandboxConsumers = w.SandboxConsumers ?? [] };
        if (owner is not null) await RequireSessionAccessAsync(w, owner, ct);
        if (w.Id != id || w.Id != AllocatedTreeId(w.Owner, w.RepositoryId, w.AllocationGeneration) ||
            w.Path != WorkPath(id) || w.RepositoryId != Hash(w.Repository) || !ValidWorkspaceBranch(w))
            throw Error("ownership_invalid", "Workspace ownership metadata is inconsistent.");
        return await WithNameAsync(w, ct);
    }
    public Task<WorkspaceList> ListAsync(WorkspaceOwner? owner, bool includeReleased, CancellationToken ct)
        => ListRecordsAsync(owner, includeReleased, ct);
    private async Task<WorkspaceList> ListRecordsAsync(WorkspaceOwner? owner, bool includeReleased, CancellationToken ct)
        => new(await EnumerateRecordsAsync(owner, includeReleased, ct).ToArrayAsync(ct));

    internal async IAsyncEnumerable<DevelopmentWorkspace> EnumerateRecordsAsync(WorkspaceOwner? owner, bool includeReleased,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct, WorkspaceListPage? page = null)
    {
        using var scope = ReadScope();
        var records = Records;
        if (!Directory.Exists(records)) yield break;
        var ids = Directory.EnumerateFiles(records, "*.json").Select(file => System.IO.Path.GetFileNameWithoutExtension(file));
        // Seek by immutable ID before opening records. The cursor is never used as a path.
        if (page is not null)
            ids = ids.Where(id => string.CompareOrdinal(id, page.Cursor) > 0).Order(StringComparer.Ordinal);
        foreach (var id in ids)
        {
            ct.ThrowIfCancellationRequested();
            DevelopmentWorkspace tree;
            try
            {
                tree = await Read(id, null, ct);
                if (!includeReleased && tree.State == "released") continue;
                if (owner is not null && !await IsSessionWorkspaceAsync(tree, owner, ct)) continue;
            }
            catch (Exception ex) when (ex is JsonException or AppLifecycleException or IOException)
            {
                // One damaged record must not stop observation of every other repository.
                logger?.LogError(ex, "Cannot read workspace record {Id}", id);
                continue;
            }
            yield return tree;
        }
    }

    public Task<DevelopmentWorkspace> PrepareAsync(WorkspaceOwner owner, WorkspacePrepare input, CancellationToken ct,
        WorkspaceChatOrigin? origin = null, bool nativeExecution = false)
        => WithPreparationAppLockAsync(input, () => PrepareApplicationWorktreeAsync(owner, input, ct, origin, nativeExecution), ct);

    private async Task<T> WithPreparationAppLockAsync<T>(WorkspacePrepare input, Func<Task<T>> prepare, CancellationToken ct)
    {
        // Match source selection and local acceptance lock order: app, owner, repository.
        var gate = apps.OperationLock(input.AppId ?? "");
        await gate.WaitAsync(ct);
        try { return await prepare(); }
        finally { gate.Release(); }
    }

    private Task<DevelopmentWorkspace> PrepareApplicationWorktreeAsync(WorkspaceOwner owner, WorkspacePrepare input,
        CancellationToken ct, WorkspaceChatOrigin? origin, bool nativeExecution, WorkspacePreparationRepository? planned = null)
    {
        if (owner.IsExternal) return PrepareCoreAsync(owner, input, ct, planned: planned);
        return Locked("workspace-participation", async () =>
        {
            var target = await SelectedPreparationAsync(owner, origin, ct);
            return await WithParticipationAsync(target?.Id ?? WorkspaceIdFor(owner), async () =>
            {
                var prepared = await PrepareAssociatedAsync(owner, input, ct, target, planned);
                if (prepared is null)
                {
                    prepared = await PrepareCoreAsync(owner, input, ct, planned: planned);
                    await ActivatePreparedParticipationAsync(prepared, input, ct);
                }
                if (origin is not null)
                    await BindPreparationAsync(prepared, owner, origin, input.RequestId, null, null, ct);
                else if (nativeExecution)
                    await MarkExecutionCoreAsync(prepared.WorkspaceId, owner, ct);
                return prepared;
            }, ct);
        }, ct);
    }

    private Task<DevelopmentWorkspace> PrepareCoreAsync(WorkspaceOwner owner, WorkspacePrepare input, CancellationToken ct,
        Haas.Hosty.Launch.CoreSourceSettings? core = null, WorkspaceOwner? actor = null, WorkspacePreparationRepository? planned = null,
        WorkspaceList? records = null, SourceReadGrant? repositoryGrant = null)
        => Locked(Hash(OwnerIdentity(owner)), async () =>
        {
            actor ??= owner;
            await RequireWorkspaceUserAsync(actor.UserId, ct);
            RequestId(input.RequestId);
            if (input.Name is not null) ValidateWorkspaceName(input.Name);
            await RequireOpenWorkflow(owner, ct);
            if (actor.SessionId != input.SessionId || string.IsNullOrWhiteSpace(input.SessionId) || input.SessionId.Length > 200)
                throw Error("session_invalid", "A bounded nonempty session ID is required.");
            if (actor.External is { } external)
            {
                if (actor.AppId.Length != 0 || actor.Installation != DateTimeOffset.UnixEpoch ||
                    string.IsNullOrWhiteSpace(actor.UserId) || string.IsNullOrWhiteSpace(external.PrincipalId) ||
                    external.PrincipalId.Length > 200 || external.PrincipalId.Any(char.IsControl) ||
                    input.SessionId.Any(char.IsControl) || input.SessionId != input.SessionId.Trim())
                    throw Error("owner_invalid", "A current external grant and bounded task ID are required.");
                if (input.SessionPath is not null)
                    throw Error("session_path_invalid", "External workspaces do not declare an assistant session path.");
                if (string.IsNullOrWhiteSpace(external.Label) || external.Label.Length > 80 ||
                    external.Label != external.Label.Trim() || external.Label.Any(char.IsControl) ||
                    input.ExternalLabel is not null && input.ExternalLabel != external.Label)
                    throw Error("label_invalid", "The external display label must be plain text no longer than 80 characters.");
                if (input.LeaseId is null || !Guid.TryParse(input.LeaseId, out _))
                    throw Error("lease_invalid", "External preparation requires an explicit activity lease UUID.");
            }
            else if (input.SessionPath is not null && (string.IsNullOrWhiteSpace(input.SessionPath) || input.SessionPath.Length > 2048 ||
                !input.SessionPath.StartsWith('/') || input.SessionPath.StartsWith("//") || input.SessionPath.Contains('\\') ||
                input.SessionPath.Any(char.IsControl)) || input.ExternalLabel is not null)
                throw Error("session_path_invalid", "Session path must be relative to the assistant origin.");
            var component = core is not null || repositoryGrant is not null;
            var app = component ? null : await apps.GetAppAsync(input.AppId ?? "", ct)
                ?? throw Error("app_missing", "An installed source app is required.");
            var source = planned is { Binding.Primary: false } ? null : app?.SourceState;
            if (!component && planned is null && source is null) throw Error("source_missing", "This app has no source repository.");
            var grant = repositoryGrant is not null ? repositoryGrant
                : planned is { Binding.Primary: false } additional
                ? await BindPreparationGrantAsync(additional, actor.UserId, ct)
                : core is null ? app?.PrivateSources?.Git
                : await (coreDevelopment ?? throw Error("core_unavailable", "Core source management is unavailable.")).SourceGrantAsync(core, actor.UserId, ct);
            if (grant is not null && grant.OwnerId != actor.UserId)
                throw Error("source_forbidden", "This private source belongs to another user.");
            if (component && grant is not null && grant.OwnerId != owner.UserId)
                throw Error("source_forbidden", "A source connection cannot be assigned to another user's workspace.");
            if (grant is not null) await (privateSources ?? throw PrivateSourceService.Denied()).ValidateAsync(new(Git: grant), ct);
            var declaredRepository = repositoryGrant?.Repository ?? planned?.Repository ?? core?.RepositoryUrl ?? source?.Repository;
            if (grant is not null && (declaredRepository is null || (privateSources ?? throw PrivateSourceService.Denied()).NormalizeRepository(declaredRepository) != grant.Repository))
                throw PrivateSourceService.Denied("The Git source changed. Select and review its connection again.");
            var repository = planned?.Repository ?? await CanonicalRepository(declaredRepository, core is null ? source?.LocalOverridePath : null, ct, records);
            // A collaborator can use their exact connection for this fetch without replacing the
            // worktree owner's retained credential reference for future operations.
            var retainedGrant = planned is { Binding.Primary: false } && grant?.OwnerId != owner.UserId ? null : grant;
            var fingerprint = PreparationFingerprint(input, planned, core?.Revision);
            DevelopmentWorkspace Bind(DevelopmentWorkspace tree)
            {
                var bound = app is not null ? BindApplicationSource(tree, app, planned)
                    : core is not null ? tree with { Core = new(core.Revision, core.ProjectPath) }
                    : tree with { StandaloneRepository = input.Target!.Repository!.ToLowerInvariant() };
                return input.LeaseId is null ? bound : ClaimLease(bound, actor, input.LeaseId);
            }
            var repositoryId = Hash(repository);
            return await Locked("repository-admission:" + repositoryId, async () =>
            {
                var generation = await JsonStorage.ReadAsync<string>(AllocationGenerationPath(owner), ct);
                if (planned is not null && planned.AllocationGeneration != generation)
                    throw Error("released", "This preparation belongs to a removed workspace allocation. Start a new preparation request.");
                var id = AllocatedTreeId(owner, repositoryId, generation);
                var existing = await JsonStorage.ReadAsync<DevelopmentWorkspace>(RecordPath(id), ct);
                if (existing is not null)
                {
                    existing = await Read(id, actor, ct);
                    if (existing.State is "released" or "releasing") throw Error("released", "This session's workspace has been released. Start a new session.");
                    if (input.TargetBranch is not null && input.TargetBranch != existing.TargetBranch)
                        throw Error("base_conflict", "The existing workspace has a different target branch.");
                    if (app is not null && (existing.Apps.Any(a => a.AppId == app.Id && a.Installation != app.InstalledAt) ||
                        planned is not null && (existing.ServiceSources ?? []).Any(a => a.AppId == app.Id && a.Installation != app.InstalledAt)))
                        throw Error("app_reinstalled", "This source app was reinstalled; start a new development session.");
                    var prior = existing.Operations.FirstOrDefault(o => o.Id == input.RequestId);
                    if (prior is not null && (prior.Kind != "prepare" || prior.Fingerprint != fingerprint ||
                        component && !(prior.Actor ?? existing.Owner).SameIdentity(actor)))
                        throw Error("request_conflict", "This request ID was used with different preparation arguments.");
                    if (repositoryGrant is not null)
                    {
                        if (existing.SourceGrant is { } held && held.ConnectionId != repositoryGrant.ConnectionId)
                            throw Error("connection_conflict", "This worktree already uses a different Git connection.");
                        // Reuse and replay skip fetch. Check that the selected account still has remote access.
                        await RemoteGit.GitAsync(repositoryGrant, repository, RepoPath(repositoryId),
                            ["ls-remote", "--", repository, "HEAD"], ct);
                    }
                    if (component && prior is null && input.LeaseId is not null)
                        await RequireDevConsumerIdleAsync(existing, ct, writer: true);
                    await EnsureWorkspaceNameAsync(owner, input.Name, ct);
                    existing = existing with { SourceGrant = existing.StandaloneRepository is null && planned is { Binding.Primary: false }
                        ? retainedGrant ?? existing.SourceGrant : existing.SourceGrant ?? retainedGrant };
                    existing = await Materialize(existing, ct);
                    if (prior is not null)
                    {
                        if (app is not null && planned is not null) existing = BindApplicationSource(existing, app, planned);
                        await Save(existing);
                        return await Observe(existing, ct);
                    }
                    if (owner.IsExternal) existing = existing with { Owner = owner };
                    if (core is not null && !File.Exists(CoreDevelopmentService.Project(existing.Path, core.ProjectPath)))
                        throw Error("core_project_missing", "The configured Core project is absent from this worktree.");
                    existing = Bind(existing);
                    existing = existing with { Operations = [.. existing.Operations, new(input.RequestId, "prepare", fingerprint,
                        "succeeded", ResultHead: existing.OriginalBase, Actor: actor)] };
                    await Save(existing);
                    return await Observe(existing, ct);
                }
                await EnsureWorkspaceNameAsync(owner, input.Name, ct);
                if (source?.Type == "local-git")
                {
                    var local = await LocalBuildingSource.ReadAsync(paths, app!, ct);
                    if (local.Unavailable is not null) throw Error("local_source_unavailable", local.Unavailable);
                    if (input.TargetBranch is not null && input.TargetBranch != "main")
                        throw Error("local_target_invalid", "Local building sessions start from accepted main.");
                    if (input.ExpectedLocalHead is not null && input.ExpectedLocalHead != local.AcceptedHead)
                        throw Error("local_head_changed", "Accepted main changed. Refresh the app before starting another session.");
                }
                else if (input.ExpectedLocalHead is not null)
                    throw Error("local_source_required", "This app no longer has its registered local Git source.");
                var repo = RepoPath(repositoryId);
                Directory.CreateDirectory(System.IO.Path.GetDirectoryName(repo)!);
                await Fetches.EnsureRepositoryAsync(repo, async () => { await Git(Root, await RepositoryInitArgumentsAsync(repository, repo, ct), ct);
                    // Existing shared repositories never enter this initialization callback.
                    var gitVersion = (await Git(Root, ["--version"], ct)).StandardOutput;
                    var match = System.Text.RegularExpressions.Regex.Match(gitVersion, @"git version (\d+)\.(\d+)");
                    if (match.Success && (int.Parse(match.Groups[1].Value) > 2 || int.Parse(match.Groups[1].Value) == 2 && int.Parse(match.Groups[2].Value) >= 48))
                        await Git(repo, ["config", "worktree.useRelativePaths", "true"], ct); }, ct);
                var target = input.TargetBranch;
                if (string.IsNullOrWhiteSpace(target) && core?.Ref is { } reference)
                {
                    // A source ref can pin a tag, including one later shadowed by a branch. Only
                    // an unambiguous branch can supply an implicit development target.
                    var args = new[] { "ls-remote", "--refs", "--", repository, "refs/heads/" + reference, "refs/tags/" + reference };
                    string remote;
                    if (grant is null)
                    {
                        await PrivateSourceService.ValidateGitConfigAsync(repo, repository, ct);
                        remote = (await Git(repo, ["-c", "http.extraHeader=", "-c", "http.followRedirects=false", .. args], ct)).StandardOutput;
                    }
                    else remote = await (privateSources ?? throw PrivateSourceService.Denied()).GitAsync(grant, repository, repo, args, ct);
                    var refs = remote.Split('\n').Select(line => line.Split('\t').Last().Trim()).ToHashSet(StringComparer.Ordinal);
                    if (!refs.Contains("refs/heads/" + reference) || refs.Contains("refs/tags/" + reference))
                        throw Error("branch_required", "The configured Core ref is not an unambiguous branch. Select an explicit development target branch.");
                    target = reference;
                }
                if (string.IsNullOrWhiteSpace(target))
                {
                    // A reviewed pin/tag is not the development branch. Only a declared branch is used.
                    if (planned is null && app?.ManifestPath is { } manifestPath)
                        target = (await JsonStorage.ReadAsync<RuntimeAppManifest>(manifestPath, ct))?.Source?.Branch;
                    if (string.IsNullOrWhiteSpace(target))
                    {
                        string remote;
                        if (grant is not null)
                            remote = await (privateSources ?? throw PrivateSourceService.Denied()).GitAsync(grant, repository, repo, ["ls-remote", "--symref", "--", repository, "HEAD"], ct);
                        else if (planned is null)
                            remote = (await Git(repo, ["ls-remote", "--symref", repository, "HEAD"], ct)).StandardOutput;
                        else
                        {
                            await PrivateSourceService.ValidateGitConfigAsync(repo, repository, ct);
                            remote = (await Git(repo, ["-c", "http.extraHeader=", "-c", "http.followRedirects=false", "ls-remote", "--symref", "--", repository, "HEAD"], ct)).StandardOutput;
                        }
                        target = remote.Split('\n').FirstOrDefault(l => l.StartsWith("ref: refs/heads/", StringComparison.Ordinal))?.Split('\t')[0][16..];
                        if (!string.IsNullOrWhiteSpace(target)) await SetDefaultBranchAsync(repository, target, ct);
                    }
                }
                if (string.IsNullOrWhiteSpace(target)) throw Error("branch_required", "The repository default branch is unavailable; select a development branch.");
                await Git(repo, ["check-ref-format", "refs/heads/" + target], ct);
                var baseHead = await Fetch(repo, repository, target, ct, grant);
                if (core is not null)
                    await Git(repo, ["cat-file", "-e", baseHead + ":" + core.ProjectPath], ct);
                if (input.ExpectedLocalHead is not null && baseHead != input.ExpectedLocalHead)
                    throw Error("local_head_changed", "Accepted main changed during preparation. Refresh and review it again.");
                var naming = await AllocateBranchNaming(id, repositoryId, owner, ct);
                var w = new DevelopmentWorkspace { Id = id, AllocationGeneration = generation, Owner = owner, Repository = repository, RepositoryId = repositoryId,
                    Path = WorkPath(id), Branch = BranchFor(id, naming), BranchNaming = naming, TargetBranch = target, OriginalBase = baseHead,
                    IntegrationBase = baseHead, SessionPath = input.SessionPath, SourceGrant = retainedGrant,
                    Operations = [new(input.RequestId, "prepare", fingerprint, "pending", Actor: actor)] };
                w = Bind(w);
                await Save(w); // Allocation identity precedes Git side effects.
                w = await Materialize(w, ct);
                await Save(w);
                return await Observe(w, ct);
            }, ct);
        }, ct);

    private static DevelopmentWorkspace Attach(DevelopmentWorkspace w, AppRecord app, string? lease)
    {
        if (lease is not null && (!Guid.TryParse(lease, out _))) throw Error("lease_invalid", "Lease ID must be a UUID.");
        var binding = new WorkspaceApp(app.Id, app.InstalledAt, app.SourceState?.ManifestSubpath);
        if (w.Apps.Any(a => a.AppId == app.Id && a.Installation != app.InstalledAt)) throw Error("app_reinstalled", "This source app was reinstalled; start a new development session.");
        return w with { Apps = [.. w.Apps.Where(a => a.AppId != app.Id), binding],
            Leases = lease is null ? w.Leases : w.Leases.Append(lease).Distinct().ToArray() };
    }
    private async Task<DevelopmentWorkspace> Materialize(DevelopmentWorkspace w, CancellationToken ct)
    {
        if (w.State != "preparing") { await ValidateTree(w, ct); return w; }
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(w.Path)!);
        if (w.BranchNaming is not null) await EnsureAllocatedBranch(w, ct);
        if (!Directory.Exists(w.Path))
        {
            var branch = await Git(RepoPath(w.RepositoryId), ["show-ref", "--verify", "--quiet", "refs/heads/" + w.Branch], ct, true);
            await Git(RepoPath(w.RepositoryId), w.BranchNaming is not null || branch.ExitCode == 0
                ? ["worktree", "add", w.Path, w.Branch]
                : ["worktree", "add", "-b", w.Branch, w.Path, w.OriginalBase], ct);
        }
        await ValidateTree(w, ct);
        if (w.BranchNaming is not null) await EnsureAllocatedBranch(w, ct);
        return w with { State = "active", Operations = w.Operations.Select(o => o.Kind == "prepare" ? o with { State = "succeeded", ResultHead = w.OriginalBase } : o).ToArray() };
    }
    internal async Task ValidateTree(DevelopmentWorkspace w, CancellationToken ct)
    {
        if (!Directory.Exists(w.Path) || MountPathPolicy.ResolveRealPath(w.Path) != System.IO.Path.GetFullPath(w.Path))
            throw Error("unavailable", "The owned workspace is missing or was replaced with a link.");
        var common = (await Git(w.Path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], ct)).StandardOutput.Trim();
        var branch = (await Git(w.Path, ["symbolic-ref", "HEAD"], ct)).StandardOutput.Trim();
        if (MountPathPolicy.ResolveRealPath(common) != MountPathPolicy.ResolveRealPath(RepoPath(w.RepositoryId)) || branch != "refs/heads/" + w.Branch)
            throw Error("ownership_invalid", "The worktree no longer uses its registered repository and branch.");
    }
    public async Task<DevelopmentWorkspace> ObserveAsync(string id, WorkspaceOwner? owner, CancellationToken ct, bool background = false)
    {
        var workspace = await Read(id, owner, ct);
        return await Locked(Hash(OwnerIdentity(workspace.Owner)), async () =>
        {
            var current = await Read(id, owner, ct);
            if (background && !IsBackgroundActive(await WorkflowAsync(current.Owner, ct))) return current;
            return await Observe(current, ct);
        }, ct);
    }
    internal Task<DevelopmentWorkspace> ReadObservedAsync(string id, CancellationToken ct, bool refresh = false)
        => ReadObservedCoreAsync(id, ct, refresh);
    private async Task<DevelopmentWorkspace> ReadObservedCoreAsync(string id, CancellationToken ct, bool refresh)
    {
        var tree = await Read(id, null, ct);
        return await Locked(Hash(OwnerIdentity(tree.Owner)), async () =>
        {
            var current = await Read(id, null, ct);
            if (refresh || (observationState is null || observationState.CanObserve(id))
                && IsBackgroundActive(await WorkflowAsync(current.Owner, ct)))
                return await Observe(current, ct);
            return current;
        }, ct);
    }
    internal async Task ObserveAvailableAsync(string id, CancellationToken ct)
    {
        var workspace = await Read(id, null, ct);
        var gate = gates.GetOrAdd(Hash(OwnerIdentity(workspace.Owner)), _ => new(1, 1));
        if (!await gate.WaitAsync(0, ct)) return;
        try
        {
            // Recheck under the owner gate: a pause/completion may have won while queued.
            if ((observationState is null || observationState.CanObserve(id)) && IsBackgroundActive(await WorkflowAsync(workspace.Owner, ct)))
                await Observe(await Read(id, null, ct), ct);
        }
        finally { gate.Release(); }
    }

    private async Task<DevelopmentWorkspace> Observe(DevelopmentWorkspace w, CancellationToken ct)
    {
        if (w.State == "released") return w;
        var generation = observationState?.Generation(w.Id) ?? 0;
        try
        {
            await ValidateTree(w, ct);
            var local = await AppSourceService.ReadScopeStatusAsync(w.Id, () => w.Path, null, clock.UtcNow, ct, true);
            if (local.Head is null || local.Truncated || local.State == "unavailable") throw Error("unavailable", "The full workspace status could not be read.");
            var target = (await Git(RepoPath(w.RepositoryId), ["rev-parse", "refs/hosty/targets/" + Hash(w.TargetBranch)], ct)).StandardOutput.Trim();
            var counts = (await Git(w.Path, ["rev-list", "--left-right", "--count", local.Head + "..." + target], ct)).StandardOutput.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            var changed = await Git(w.Path, ["diff", "--name-only", "-z", "--no-renames", w.OriginalBase, "--"], ct);
            var files = changed.StandardOutput.Split('\0', StringSplitOptions.RemoveEmptyEntries).Concat(local.Files.Where(f => f.Status == "??").Select(f => f.Path)).Distinct().Order(StringComparer.Ordinal).ToArray();
            var merge = await Git(w.Path, ["rev-parse", "--verify", "MERGE_HEAD"], ct, true);
            if (merge.ExitCode != 0) w = await ReconcileNativeMergesAsync(w, local.Head, ct);
            var sourceStamp = SourceActivityStamp(w.Path, local, merge.ExitCode == 0);
            // First observation of a legacy record establishes a baseline without making it new.
            if (w.SourceStamp is null && w.Observation is { } previousObservation && previousObservation.Head == local.Head
                && previousObservation.Conflict == (merge.ExitCode == 0) && previousObservation.Local?.Files.SequenceEqual(local.Files) == true)
                w = await Save(w with { SourceStamp = sourceStamp }, baselineSource: true);
            // Retain bounded HEAD-to-worktree line counts in the same shared observation. List
            // clients consume this snapshot without requesting a diff or rescanning each row.
            local = await AppSourceService.AddLineStatisticsAsync(local, ct);
            w = w with { SourceStamp = sourceStamp, Observation = new(clock.UtcNow, "ok", local.Head, target, int.Parse(counts[0]), int.Parse(counts[1]), merge.ExitCode == 0, local, files) };
        }
        catch (Exception ex) when (ex is AppLifecycleException or IOException or UnauthorizedAccessException)
        {
            w = w with { Observation = new(clock.UtcNow, "unavailable", Error: ex.Message) };
        }
        w = await Save(w);
        if (w.Observation?.State == "ok") observationState?.Observed(w.Id, generation);
        else observationState?.ObservationFailed(w.Id);
        return w;
    }
    // A native conflict resolution is a factual completion of the retained request, not a new
    // merge. Require both ancestry proofs and a stable registered HEAD; never replay Git here.
    private async Task<DevelopmentWorkspace> ReconcileNativeMergesAsync(DevelopmentWorkspace tree, string head, CancellationToken ct)
    {
        foreach (var operation in tree.Operations.Where(o => o.Kind is "merge" or "merge-upstream" &&
            o.State is "conflict" or "unknown" or "pending" && o.BeforeHead is not null && o.ResultHead is not null))
        {
            var targetIncluded = (await Git(tree.Path, ["merge-base", "--is-ancestor", operation.ResultHead!, head], ct, true)).ExitCode == 0;
            var beforeIncluded = (await Git(tree.Path, ["merge-base", "--is-ancestor", operation.BeforeHead!, head], ct, true)).ExitCode == 0;
            if ((await Git(tree.Path, ["rev-parse", "HEAD"], ct)).StandardOutput.Trim() != head ||
                (await Git(tree.Path, ["rev-parse", "--verify", "MERGE_HEAD"], ct, true)).ExitCode == 0) continue;
            if (!targetIncluded || !beforeIncluded)
            {
                if (operation.State == "conflict") tree = Put(tree, operation with { State = "unknown",
                    Error = "The pending Git merge ended without proof that both retained heads were integrated. No mutation was replayed.",
                    MergeConflict = operation.MergeConflict ?? new(null) });
                continue;
            }
            tree = Put(tree, operation with { State = "succeeded", Error = null,
                MergeConflict = operation.MergeConflict ?? (operation.State == "conflict" ? new(null) : null) });
            if (operation.Kind == "merge") tree = tree with { IntegrationBase = operation.ResultHead! };
        }
        return tree;
    }

    private static string SourceActivityStamp(string root, AppSourceStatus local, bool conflict)
    {
        var stamp = new StringBuilder().Append(local.Head).Append('|').Append(conflict);
        foreach (var file in local.Files.OrderBy(f => f.Path, StringComparer.Ordinal))
        {
            stamp.Append('|').Append(file.Path).Append('|').Append(file.Status);
            var path = System.IO.Path.GetFullPath(System.IO.Path.Combine(root, file.Path));
            if (!IsUnder(root, path)) continue;
            var info = new FileInfo(path);
            if (info.Exists) stamp.Append('|').Append(info.Length).Append('|').Append(info.LastWriteTimeUtc.Ticks);
        }
        return Hash(stamp.ToString());
    }

    public async Task<AppSourceDiff> DiffAsync(string id, WorkspaceOwner? owner, WorkspaceDiffRequest input, CancellationToken ct)
    {
        var workspace = await Read(id, owner, ct);
        return await Locked(Hash(OwnerIdentity(workspace.Owner)), async () =>
        {
            var w = await Observe(await Read(id, owner, ct), ct);
            if (w.State != "active" || w.Observation is not { State: "ok", Local: { } local }) throw Error("unavailable", "Workspace is unavailable.");
            if (input.View == "local") return await AppSourceService.ReadScopeDiffAsync(local, new(input.Path), ct);
            if (input.View != "session" || w.Observation.SessionFiles?.Contains(input.Path, StringComparer.Ordinal) != true)
                throw Error("diff_invalid", "Choose a changed file and local or session view.");
            if (!AppSourceService.IsRegularSourcePath(w.Path, input.Path)) throw Error("diff_unsupported", "Only regular files inside the worktree can be previewed.");
            await AppSourceService.RequireRegularFileAsync(System.IO.Path.Combine(w.Path, input.Path), ct);
            // Compare the original base to the current files through an isolated index. A file
            // deleted in a commit and recreated as untracked must still get its original before side.
            var index = System.IO.Path.Combine(Root, "indexes", Guid.NewGuid().ToString("N") + ".index");
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(index)!);
            try
            {
                await Git(w.Path, ["read-tree", w.OriginalBase], ct, index: index);
                if (File.Exists(System.IO.Path.Combine(w.Path, input.Path)))
                    await Git(w.Path, ["add", "--intent-to-add", "--force", "--", input.Path], ct, index: index);
                var status = local with { Head = w.OriginalBase, Files = [new(input.Path, " M", false, false)] };
                return await AppSourceService.ReadScopeDiffAsync(status, new(input.Path), ct, index);
            }
            finally { File.Delete(index); }
        }, ct);
    }

    internal async Task SetSandboxConsumerAsync(string id, string sandboxId, bool acquire, CancellationToken ct)
    {
        SandboxValidation.Id(sandboxId);
        var workspace = await Read(id, null, ct);
        await Locked(Hash(OwnerIdentity(workspace.Owner)), () => Locked("repository-admission:" + workspace.RepositoryId, async () =>
        {
            var current = await Read(id, null, ct);
            if (acquire)
            {
                var workflow = await WorkflowAsync(current.Owner, ct);
                if (!IsBackgroundActive(workflow) || await HasPendingDiscardAsync(current.Owner, ct))
                    throw Error("workflow_closed", "Resume the workspace before attaching an environment.");
                if (current.State != "active" || current.Operations.Any(o => o.State == "pending"))
                    throw Error("not_active", "Cannot attach a sandbox while the source is being changed or released.");
                await RequireSourceInstallationAsync(current, ct);
                await ValidateTree(current, ct);
            }
            // Release follows verified sandbox shutdown. It must also work after source grant
            // revocation or Git damage; neither condition authorizes deleting the worktree.
            current = current with { SandboxConsumers = acquire
                ? current.SandboxConsumers.Append(sandboxId).Distinct().ToArray()
                : current.SandboxConsumers.Where(value => value != sandboxId).ToArray() };
            await Save(current);
            return current;
        }, ct), ct);
    }

    public Task<DevelopmentWorkspace> CommandAsync(string id, WorkspaceOwner? owner, string kind, WorkspaceCommand input, CancellationToken ct)
        => CommandCoreAsync(id, owner, kind, input, ct);

    // A separate retained kind prevents recovery through the broader administrative release path.
    internal Task<DevelopmentWorkspace> ReleaseAgentLeaseCommandAsync(string id, WorkspaceOwner actor, WorkspaceCommand input, CancellationToken ct)
        => CommandCoreAsync(id, actor, "release-agent-lease", input, ct);

    private async Task<DevelopmentWorkspace> CommandCoreAsync(string id, WorkspaceOwner? owner, string kind, WorkspaceCommand input, CancellationToken ct)
    {
        var workspace = await Read(id, owner, ct);
        return await WithParticipationAsync(workspace.WorkspaceId, () => Locked(Hash(OwnerIdentity(workspace.Owner)),
            () => Locked("repository-admission:" + workspace.RepositoryId, async () =>
        {
            RequestId(input.RequestId);
            var w = await Read(id, owner, ct);
            var fingerprint = Hash(CoreJson.Text(input));
            var old = w.Operations.FirstOrDefault(o => o.Id == input.RequestId);
            if (old is not null)
            {
                if (old.Kind != kind || old.Fingerprint != fingerprint) throw Error("request_conflict", "This request ID was used for a different operation.");
                if (old.State is "conflict" or "unknown" && old.Kind is "merge" or "merge-upstream") return await Observe(w, ct);
                if (old.State != "pending") return w;
                return await Recover(w, old, ct);
            }
            if (kind == "cleanup") await RequireWorkspaceOwnerAsync(w, owner, ct);
            if (kind is "merge" or "merge-upstream" or "abort-merge" or "cleanup")
            {
                if (w.Leases.Any(id => owner is null || w.LeaseClaims?.Any(c => c.Id == id && c.Session.SameIdentity(owner)) != true))
                    throw Error("other_writers", "Stop other source writers and reconcile unknown leases before changing the working tree.");
                await RequireDevConsumerIdleAsync(w, ct);
            }
            if (kind == "lease") await RequireDevConsumerIdleAsync(w, ct, writer: true);
            if (kind is not ("release-lease" or "release-agent-lease" or "refresh")) await RequireOpenWorkflow(w.Owner, ct);
            if (w.State != "active") throw Error("not_active", "The workspace is not active.");
            if (w.Operations.Any(o => o.State == "pending")) throw Error("operation_pending", "Recover the previous operation with its original request ID first.");
            await ValidateTree(w, ct);
            w = await Observe(w, ct);
            if (w.Observation?.State != "ok") throw Error("unavailable", "Refresh workspace state before retrying.");
            if (input.ExpectedHead is not null && input.ExpectedHead != w.Observation.Head) throw Error("stale_head", "Workspace HEAD changed; review the current state.");
            var op = new WorkspaceOperation(input.RequestId, kind, fingerprint, "pending", w.Observation.Head, Command: input, Actor: owner);
            w = w with { Operations = [.. w.Operations, op] };
            await Save(w);
            try
            {
                switch (kind)
                {
                    case "lease":
                        if (!Guid.TryParse(input.LeaseId, out _)) throw Error("lease_invalid", "Lease ID must be a UUID.");
                        w = ClaimLease(w, owner ?? w.Owner, input.LeaseId!); break;
                    case "release-agent-lease":
                    case "release-lease":
                        if (!Guid.TryParse(input.LeaseId, out _)) throw Error("lease_invalid", "Lease ID must be a UUID.");
                        if (kind == "release-agent-lease" && w.Leases.Contains(input.LeaseId))
                            RequireLeaseOwner(w, owner!, input.LeaseId!);
                        // Ordinary workspace administration can release any lease; admitted agents
                        // release only their exact consumer under these same mutation locks.
                        w = w with { Leases = w.Leases.Where(l => l != input.LeaseId).ToArray(),
                            LeaseClaims = w.LeaseClaims?.Where(c => c.Id != input.LeaseId).ToArray() }; break;
                    case "refresh":
                        await Fetch(RepoPath(w.RepositoryId), w.Repository, w.TargetBranch, ct, await ActingSourceGrantAsync(w, owner, input.ConnectionId, ct)); break;
                    case "references":
                        var urls = input.PullRequests ?? [];
                        if (urls.Length > 100 || urls.Any(u => u is null || u.Length > 2048 || !Uri.TryCreate(u, UriKind.Absolute, out var uri) || uri.Scheme != "https" || !string.IsNullOrEmpty(uri.UserInfo)))
                            throw Error("references_invalid", "Supply bounded HTTPS pull request links without credentials.");
                        w = w with { PullRequests = w.PullRequests.Concat(urls).Distinct().ToArray() }; break;
                    case "commit":
                        RequireHead(input); ValidateAuthor(input);
                        if (w.Observation.Conflict) throw Error("conflict", "Resolve the pending merge with an explicit external workflow or abort it first.");
                        if (input.Paths is not { Length: > 0 and <= 256 } || input.Paths.Any(p => string.IsNullOrWhiteSpace(p) || !CoreDataPaths.TryResolveContainedRelativePath(w.Path, p, out _)))
                            throw Error("paths_invalid", "Select up to 256 repository-relative paths.");
                        if (await ReadParticipationAsync(w.WorkspaceId, ct) is { } participation &&
                            (participation.Members.Length > 1 || participation.Sessions.Length > 1))
                        {
                            foreach (var path in ReviewPaths(w, input.Paths))
                                if (File.Exists(System.IO.Path.Combine(w.Path, path)))
                                    await AppSourceService.RequireRegularFileAsync(System.IO.Path.Combine(w.Path, path), ct);
                        }
                        // Request IDs are scoped to a worktree. Concurrent repositories share this directory.
                        var index = System.IO.Path.Combine(Root, "indexes", Guid.NewGuid().ToString("N") + ".index");
                        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(index)!);
                        try
                        {
                            await Git(w.Path, ["read-tree", op.BeforeHead!], ct, index: index);
                            await Git(w.Path, ["--literal-pathspecs", "add", "--", .. input.Paths], ct, index: index);
                            var tree = (await Git(w.Path, ["write-tree"], ct, index: index)).StandardOutput.Trim();
                            await ValidateCommitReviewAsync(w, owner, input, tree, ct);
                            var parentTree = (await Git(w.Path, ["rev-parse", op.BeforeHead + "^{tree}"], ct)).StandardOutput.Trim();
                            if (tree == parentTree) throw Error("no_changes", "Selected paths have no changes to commit.");
                            var result = await Git(w.Path, ["commit-tree", tree, "-p", op.BeforeHead!, "-m", input.Message!], ct, author: input);
                            op = op with { ResultHead = result.StandardOutput.Trim() };
                            w = Put(w, op); await Save(w); // The exact object is durable before advancing a ref.
                            await Git(w.Path, ["update-ref", "refs/heads/" + w.Branch, op.ResultHead!, op.BeforeHead!], ct);
                            await Git(w.Path, ["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", .. input.Paths], ct);
                        }
                        finally { File.Delete(index); }
                        break;
                    case "merge":
                    case "merge-upstream":
                        RequireHead(input); ValidateAuthor(input);
                        if (w.Observation.Local!.Files.Count > 0 || w.Observation.Conflict) throw Error("dirty", "Commit or explicitly resolve existing changes before integrating target updates.");
                        var target = kind == "merge-upstream" ? await ReviewedUpstreamForActorAsync(w, owner, input, ct) : await Fetch(RepoPath(w.RepositoryId), w.Repository, w.TargetBranch, ct, await ActingSourceGrantAsync(w, owner, input.ConnectionId, ct));
                        op = op with { ResultHead = target }; w = Put(w, op); await Save(w);
                        var merged = await Git(w.Path, ["merge", "--no-edit", "--no-ff", .. (kind == "merge-upstream" && input.AllowUnrelatedHistories == true ? new[] { "--allow-unrelated-histories" } : []), "-m", input.Message!, target], ct, true, author: input);
                        if (merged.ExitCode != 0)
                        {
                            var mergeHead = await Git(w.Path, ["rev-parse", "--verify", "MERGE_HEAD"], ct, true);
                            if (mergeHead.ExitCode != 0) throw Error("git_failed", "Target integration failed before establishing a merge.");
                            op = await ReadMergeConflictAsync(w, op, ct);
                        }
                        else if (kind == "merge") w = w with { IntegrationBase = target };
                        break;
                    case "abort-merge":
                        RequireHead(input);
                        if (!w.Observation.Conflict) throw Error("no_merge", "There is no pending merge to abort.");
                        var abortedTarget = (await Git(w.Path, ["rev-parse", "--verify", "MERGE_HEAD"], ct)).StandardOutput.Trim();
                        await Git(w.Path, ["merge", "--abort"], ct);
                        w = w with { Operations = w.Operations.Select(previous => previous.Kind is "merge" or "merge-upstream" &&
                            previous.State is "conflict" or "pending" or "unknown" && previous.ResultHead == abortedTarget && previous.BeforeHead == op.BeforeHead
                            ? previous with { State = "failed", Error = "Explicitly aborted by workspace request " + input.RequestId + ".",
                                MergeConflict = previous.MergeConflict ?? (previous.State == "conflict" ? new(null) : null) } : previous).ToArray() };
                        break;
                    case "cleanup":
                        RequireHead(input);
                        await CheckCleanup(w, ct);
                        w = w with { State = "releasing" }; await Save(w);
                        return await FinishCleanup(w, op, ct);
                    default: throw Error("operation_invalid", "Unknown workspace operation.");
                }
                if (op.State == "pending") op = op with { State = "succeeded" };
                w = Put(w, op); await Save(w);
                return await Observe(w, ct);
            }
            catch (Exception ex) when (ex is AppLifecycleException or IOException or UnauthorizedAccessException or OperationCanceledException)
            {
                // Cancellation/IO can occur after a Git side effect. Preserve pending intent for recovery.
                if (ex is AppLifecycleException && op.ResultHead is null && w.State != "releasing")
                    w = Put(w, op with { State = "failed", Error = ex.Message });
                await Save(w);
                throw;
            }
        }, ct), ct), ct);
    }
    internal async Task<bool> WithPublicationAdmissionAsync(WorkspaceOwner owner, Func<WorkspaceWorkflow, Task> admit, CancellationToken ct)
    {
        var allocation = await SessionResourceOwnerAsync(owner, ct);
        return await Locked("workspace-participation", () => Locked(Hash(OwnerIdentity(allocation)), async () =>
        {
            // Persist the publication receipt before Close can change admission state.
            await SessionResourceOwnerAsync(owner, ct);
            await admit(await WorkflowAsync(allocation, ct));
            return true;
        }, ct), ct);
    }
    internal async Task<T> WithPublicationAsync<T>(string id, WorkspaceOwner owner, string head, Func<DevelopmentWorkspace, Task<T>> action, CancellationToken ct)
    {
        var tree = await Read(id, owner, ct);
        return await WithParticipationAsync(tree.WorkspaceId, () => Locked(Hash(OwnerIdentity(tree.Owner)),
            () => Locked("repository-admission:" + tree.RepositoryId, async () =>
        {
            await RequireOpenWorkflow(tree.Owner, ct);
            var w = await Observe(await Read(id, owner, ct), ct);
            if (w.StandaloneRepository is null) await RequireSourceInstallationAsync(w, ct);
            else if (w.SourceGrant is null || w.SourceGrant.OwnerId != w.Owner.UserId ||
                w.SourceGrant.Repository != LogicalRepositoryIdentity(w.Repository))
                throw PrivateSourceService.Denied();
            await ValidateTree(w, ct);
            if (w.State != "active" || w.Operations.Any(o => o.State is "pending" or "unknown") ||
                w.Observation is not { State: "ok", Conflict: false, Local: { Files.Count: 0, Truncated: false } } || w.Observation.Head != head)
                throw Error("stale_head", "Publication requires the current clean workspace head and no unresolved operations.");
            return await action(w);
        }, ct), ct), ct);
    }
    internal async Task<bool> AddPublicationReferenceAsync(string id, WorkspaceOwner owner, string url, CancellationToken ct)
    {
        var tree = await Read(id, owner, ct);
        return await WithParticipationAsync(tree.WorkspaceId, () => Locked(Hash(OwnerIdentity(tree.Owner)), async () =>
        {
            var w = await Read(id, owner, ct);
            await Save(w with { PullRequests = w.PullRequests.Append(url).Distinct().ToArray() }); return true;
        }, ct), ct);
    }
    // Only PublicationService calls this after persisting and revalidating the chosen completion outcome.
    internal Task<DevelopmentWorkspace> ReleasePublishedAsync(string id, WorkspaceOwner owner, string publishedHead, CancellationToken ct)
        => Locked(Hash(OwnerIdentity(owner)), async () =>
        {
            var w = await Read(id, owner, ct);
            if (await ReadParticipationAsync(w.WorkspaceId, ct) is { } participation && (participation.Members.Length > 1 || participation.Sessions.Length > 1))
                throw Error("in_use", "Shared workspace source requires explicit workspace cleanup.");
            if (w.State == "released") return w;
            if (w.State == "releasing" && w.Operations.LastOrDefault(o => o.Id == "publication-cleanup") is { } pending)
            {
                if (pending.BeforeHead != publishedHead) throw Error("stale_head", "Publication cleanup head changed.");
                return await FinishCleanup(w, pending, ct, published: true);
            }
            // A queued publication cleanup is not admission to delete retained source. Only a
            // cleanup journal written before Close may recover through the branch above.
            if (!IsBackgroundActive(await WorkflowAsync(owner, ct)))
                throw Error("workflow_closed", "Publication cleanup is suspended while the workspace is paused or completed.");
            w = await Observe(w, ct);
            if (w.Observation is not { State: "ok", Conflict: false, Local: { Files.Count: 0, Truncated: false } } || w.Observation.Head != publishedHead)
                throw Error("dirty", "Published workspace changed; cleanup is unavailable.");
            await CheckConsumers(w, ct);
            var op = new WorkspaceOperation("publication-cleanup", "cleanup", publishedHead, "pending", publishedHead);
            w = w with { State = "releasing", Operations = [.. w.Operations.Where(o => o.Id != op.Id), op] }; await Save(w);
            return await FinishCleanup(w, op, ct, published: true);
        }, ct);

    private static void RequireHead(WorkspaceCommand input)
    {
        if (string.IsNullOrWhiteSpace(input.ExpectedHead)) throw Error("head_required", "Expected HEAD is required for this mutation.");
    }
    private static void ValidateAuthor(WorkspaceCommand input)
    {
        if (string.IsNullOrWhiteSpace(input.Message) || input.Message.Length > 16000 || string.IsNullOrWhiteSpace(input.AuthorName) ||
            string.IsNullOrWhiteSpace(input.AuthorEmail) || input.AuthorName.Any(c => char.IsControl(c) || c is '<' or '>') ||
            input.AuthorEmail.Any(c => char.IsWhiteSpace(c) || c is '<' or '>'))
            throw Error("commit_invalid", "A bounded message and explicit author name/email are required.");
    }
    private static DevelopmentWorkspace Put(DevelopmentWorkspace w, WorkspaceOperation op)
        => w with { Operations = w.Operations.Select(o => o.Id == op.Id ? op : o).ToArray() };

    private static async Task<WorkspaceOperation> ReadMergeConflictAsync(DevelopmentWorkspace tree, WorkspaceOperation operation, CancellationToken ct)
    {
        const int maxPaths = 100;
        WorkspaceMergeConflict conflict = new(null);
        try
        {
            var result = await Git(tree.Path, ["diff", "--name-only", "--diff-filter=U", "--no-renames", "-z", "--"], ct, true);
            if (result.ExitCode == 0)
            {
                var paths = result.StandardOutput.Split('\0', StringSplitOptions.RemoveEmptyEntries);
                conflict = new(paths.Take(maxPaths).ToArray(), paths.Length > maxPaths);
            }
        }
        catch (AppLifecycleException)
        {
            // Path inspection is optional evidence. An established merge still needs resolution.
        }
        return operation with { State = "conflict", Error = "Resolve the conflict in the worktree or request abort-merge.", MergeConflict = conflict };
    }

    private async Task<DevelopmentWorkspace> Recover(DevelopmentWorkspace w, WorkspaceOperation op, CancellationToken ct)
    {
        if (w.State == "releasing" && op.Kind == "cleanup") return await FinishCleanup(w, op, ct);
        await ValidateTree(w, ct);
        var head = (await Git(w.Path, ["rev-parse", "HEAD"], ct)).StandardOutput.Trim();
        if (op.Kind == "commit" && op.ResultHead == head)
            op = op with { State = "succeeded", Error = "Recovered commit; inspect the index before the next commit." };
        else if (op.Kind is "merge" or "merge-upstream" && op.ResultHead is not null)
        {
            var mergeHead = await Git(w.Path, ["rev-parse", "--verify", "MERGE_HEAD"], ct, true);
            if (op.BeforeHead == head && mergeHead.ExitCode == 0 && mergeHead.StandardOutput.Trim() == op.ResultHead)
                op = await ReadMergeConflictAsync(w, op, ct);
            else if ((await Git(w.Path, ["merge-base", "--is-ancestor", op.ResultHead, head], ct, true)).ExitCode == 0)
            {
                if (op.Kind == "merge") w = w with { IntegrationBase = op.ResultHead };
                op = op with { State = "succeeded" };
            }
            else op = InterruptedOperation(op);
        }
        else op = InterruptedOperation(op);
        w = Put(w, op); await Save(w); return await Observe(w, ct);
    }
    private static WorkspaceOperation InterruptedOperation(WorkspaceOperation op)
        => op with { State = "unknown", Error = "Interrupted operation. Inspect Git state before submitting a new request; no mutation was replayed." };

    private async Task CheckCleanup(DevelopmentWorkspace w, CancellationToken ct)
    {
        if (w.Leases.Length > 0 || w.SandboxConsumers.Length > 0) throw Error("in_use", "An activity lease or a persistent sandbox consumer still references this worktree.");
        if (w.Observation is not { State: "ok", Conflict: false, Local: { Files.Count: 0, Truncated: false } })
            throw Error("dirty", "Workspace has changes, conflicts or unavailable status.");
        await CheckConsumers(w, ct);
        var target = await Fetch(RepoPath(w.RepositoryId), w.Repository, w.TargetBranch, ct, await WorkspaceGrantAsync(w, ct));
        if ((await Git(w.Path, ["merge-base", "--is-ancestor", "HEAD", target], ct, true)).ExitCode != 0)
            throw Error("unmerged", "Workspace commits are not contained in the current target branch.");
    }
    private Task CheckConsumers(DevelopmentWorkspace tree, CancellationToken ct) => CheckConsumers([tree], ct);

    private async Task CheckConsumers(DevelopmentWorkspace[] trees, CancellationToken ct)
    {
        if (trees.Length == 0) return;
        foreach (var tree in trees)
        {
            RequireCoreIdle(tree);
            if (tree.Leases.Length > 0 || tree.SandboxConsumers.Length > 0)
                throw Error("in_use", "An activity lease or a persistent sandbox consumer still references this worktree.");
        }
        foreach (var process in processes?.Snapshot() ?? [])
            if (trees.Any(t => IsUnder(t.Path, process.Value.WorkingDirectory)) && !process.Value.Process.HasExited)
                throw Error("in_use", "A Core-managed local service still runs from this workspace.");

        bool Overlaps(string path) => trees.Any(t => DockerMountPaths.Overlaps(path, t.Path));
        foreach (var app in await apps.ListAppRecordsAsync(ct))
        {
            if (await AppDevStore.ReadAsync(paths, app, ct) is { Active: true } op && trees.Any(t => op.WorktreeId == t.Id))
                throw Error("in_use", "An ordinary app development runtime consumes this worktree. Return it before proceeding.");
            if (app.SourceState?.LocalOverridePath is { } source && trees.Any(t => IsUnder(t.Path, source)))
                throw Error("in_use", "An installed app selects this worktree as its source override.");
            if (app.RuntimeState is not ("running" or "degraded" or "starting")) continue;

            // Both lists are recorded after applying the configuration. Missing lists on older
            // installations and transitional runtimes require a live check, even for empty mounts.
            var mounts = app.ActiveMountPaths;
            var sources = app.ActiveSourcePaths;
            static bool Absolute(string path) => !string.IsNullOrWhiteSpace(path) && Path.IsPathFullyQualified(path);
            // CodePaths includes installation directories, not the resolved Docker sourceMount.
            // A parent directory may expose the tree or just a sibling. Inspect that case live.
            var sourcesClear = sources is not null;
            foreach (var sourceRoot in sources ?? [])
            {
                if (!Absolute(sourceRoot)) { sourcesClear = false; continue; }
                foreach (var tree in trees)
                {
                    if (!DockerMountPaths.Overlaps(sourceRoot, tree.Path)) continue;
                    if (IsUnder(tree.Path, sourceRoot))
                        throw Error("in_use", "A running service uses this workspace. Return it before proceeding.");
                    sourcesClear = false;
                }
            }
            if (mounts?.Any(p => Absolute(p) && Overlaps(p) && !ManagedWorkspaceMounts.IsOwnedRoot(paths, app, p)) == true)
                throw Error("in_use", "A running service uses this workspace. Return it before proceeding.");
            if (app.RuntimeState == "running" && mounts?.All(Absolute) == true && sourcesClear)
                continue;
            if (docker is null || app.ManifestPath is null) continue;
            var manifest = await JsonStorage.ReadAsync<RuntimeAppManifest>(app.ManifestPath, ct);
            var profile = manifest?.RuntimeProfiles.FirstOrDefault(p => p.Key == app.SelectedRuntime);
            if (manifest?.Services.Any(s => s.Runtimes.TryGetValue(app.SelectedRuntime ?? "", out var runtime) &&
                (runtime.Type ?? profile?.Type) == "docker") == true)
                await CheckDockerConsumers(trees, app, manifest, ct);
        }
    }
    private async Task CheckDockerConsumers(DevelopmentWorkspace[] trees, AppRecord app, RuntimeAppManifest manifest, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(10));
        try
        {
            var list = await docker!.RunAsync(["ps", "--filter", "label=hosty.app.id=" + app.Id, "--format", "{{.ID}}\t{{.Label \"hosty.instance\"}}"], cancellationToken: deadline.Token);
            if (list.ExitCode != 0) throw Error("consumer_unavailable", "Cannot verify running Docker source consumers.");
            // App IDs can recur in child Cores. Only this instance's ordinary runtimes block
            // deletion; owned children are finished separately. An absent label belongs to the
            // default instance, matching its legacy containers rather than every environment.
            var ids = list.StandardOutput.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(line =>
            {
                var fields = line.TrimEnd('\r').Split('\t');
                if (fields.Length != 2 || fields[0].Length is 0 or > 64 || !fields[0].All(char.IsAsciiHexDigit))
                    throw Error("consumer_unavailable", "Docker returned invalid container identities.");
                return fields[1] == instanceId ? fields[0] : null;
            }).OfType<string>().ToArray();
            if (ids.Length == 0) return;
            if (ids.Length > 256) throw Error("consumer_unavailable", "Docker returned too many source consumers.");
            var hasCollection = manifest.ExternalMounts.Values.Any(mount => mount.Kind is "managed-workspaces" or "agent-skills");
            var mounts = await docker.RunAsync(["inspect", "--format", hasCollection ? "{{json .}}" : "{{json .Mounts}}", .. ids], cancellationToken: deadline.Token);
            if (mounts.ExitCode != 0) throw Error("consumer_unavailable", "Cannot verify running Docker mounts.");
            foreach (var line in mounts.StandardOutput.Split('\n', StringSplitOptions.RemoveEmptyEntries))
            {
                using var json = JsonDocument.Parse(line);
                string? service = null;
                var bindings = json.RootElement;
                if (hasCollection)
                {
                    service = json.RootElement.GetProperty("Config").GetProperty("Labels").GetProperty("hosty.app.service").GetString();
                    bindings = json.RootElement.GetProperty("Mounts");
                }
                foreach (var mount in bindings.EnumerateArray())
                {
                    if (hasCollection && ManagedWorkspaceMounts.IsCollectionAccess(paths, app, manifest, mount, service)) continue;
                    if (mount.TryGetProperty("Source", out var property) && property.GetString() is { Length: > 0 } source &&
                        trees.Any(t => DockerMountPaths.Overlaps(source, t.Path)))
                        throw Error("in_use", "A running Docker service mounts this workspace.");
                }
            }
        }
        catch (Exception ex) when (ex is DockerUnavailableException or JsonException or KeyNotFoundException or InvalidOperationException || ex is OperationCanceledException && !ct.IsCancellationRequested)
        {
            throw Error("consumer_unavailable", "Cannot verify running Docker source consumers; cleanup was refused.");
        }
    }
    private Task<DevelopmentWorkspace> FinishCleanup(DevelopmentWorkspace w, WorkspaceOperation op, CancellationToken ct, bool published = false)
        => Locked("workspace-consumers", async () =>
    {
        await CheckConsumers(w, ct);
        if (Directory.Exists(w.Path))
        {
            await RequireBranchAllocation(w, ct);
            await ValidateTree(w, ct);
            w = await Observe(w, ct);
            if (w.Observation?.Head != op.BeforeHead) throw Error("stale_head", "Workspace HEAD changed during cleanup; source was preserved.");
            if (w.Observation is not { State: "ok", Conflict: false, Local: { Files.Count: 0, Truncated: false } })
                throw Error("dirty", "Workspace changed during cleanup.");
            if (!published) await CheckCleanup(w, ct);
            await Git(RepoPath(w.RepositoryId), ["worktree", "remove", w.Path], ct);
        }
        var branch = await Git(RepoPath(w.RepositoryId), ["show-ref", "--verify", "refs/heads/" + w.Branch], ct, true);
        if (branch.ExitCode == 0)
        {
            await RequireBranchAllocation(w, ct);
            var head = branch.StandardOutput.Split(' ')[0];
            if (head != op.BeforeHead) throw Error("stale_head", "The branch changed during cleanup; it was preserved.");
            if (!published)
            {
                var target = await Fetch(RepoPath(w.RepositoryId), w.Repository, w.TargetBranch, ct, await WorkspaceGrantAsync(w, ct));
                if ((await Git(RepoPath(w.RepositoryId), ["merge-base", "--is-ancestor", head, target], ct, true)).ExitCode != 0)
                    throw Error("unmerged", "The target changed during cleanup; the branch was preserved.");
            }
            var registrations = await Git(RepoPath(w.RepositoryId), ["worktree", "list", "--porcelain"], ct);
            if (registrations.StandardOutput.Split('\n').Contains("branch refs/heads/" + w.Branch, StringComparer.Ordinal))
                throw Error("in_use", "The branch still has a registered worktree; recover its registration before retrying.");
            await Git(RepoPath(w.RepositoryId), ["update-ref", "--no-deref", "-d", "refs/heads/" + w.Branch, head], ct);
        }
        await RemoveBranchAllocation(w, ct);
        w = Put(w with { State = "released", Observation = null }, op with { State = "succeeded" });
        await Save(w); return w;
    }, ct);
    internal static bool IsUnder(string root, string candidate)
    {
        var relative = System.IO.Path.GetRelativePath(MountPathPolicy.ResolveRealPath(root), MountPathPolicy.ResolveRealPath(candidate));
        return relative == "." || (!System.IO.Path.IsPathRooted(relative) && relative != ".." && !relative.StartsWith(".." + System.IO.Path.DirectorySeparatorChar));
    }
    internal Task<string> CanonicalRepositoryAsync(string? repository, string? localSourceRoot, CancellationToken ct)
        => CanonicalRepository(repository, localSourceRoot, ct);
    internal async Task SetDefaultBranchAsync(string repository, string branch, CancellationToken ct)
    {
        await Git(RepositoryPath(repository), ["symbolic-ref", "refs/hosty/default-branch", "refs/heads/" + branch], ct);
        Fetches.SetDefaultBranch(repository, branch);
    }
    internal static async Task<string[]> RepositoryInitArgumentsAsync(string repository, string path, CancellationToken ct)
    {
        if (!System.IO.Path.IsPathFullyQualified(repository)) return ["init", "--bare", path];
        var format = (await Git(repository, ["rev-parse", "--show-object-format"], ct)).StandardOutput.Trim();
        return ["init", "--bare", "--object-format=" + format, path];
    }
    // Provider identities name a resource, not an access decision. This performs no connection use
    // or network operation; unknown public providers retain their literal transport identity.
    internal string LogicalRepositoryIdentity(string repository)
    {
        if (!Uri.TryCreate(repository, UriKind.Absolute, out var uri) || uri.Scheme != "https") return repository;
        if (privateSources is not null)
        {
            try { return privateSources.NormalizeRepository(repository); }
            catch (AppLifecycleException) { }
        }
        return uri.GetLeftPart(UriPartial.Path).TrimEnd('/');
    }

    private string CompatibleRemoteRepository(string repository, WorkspaceList records)
    {
        var logical = LogicalRepositoryIdentity(repository);
        var existing = records.Workspaces
            .Select(workspace => workspace.Repository)
            .Where(value => LogicalRepositoryIdentity(value) == logical)
            .Distinct(StringComparer.Ordinal).ToArray();
        if (existing.Length > 1)
            throw Error("repository_alias_conflict", "Unreleased workspaces use multiple aliases of this repository. Resolve those workspaces before allocating another repository store.");
        // A workspace's registered common directory remains authoritative. Normalizing a URL must
        // never strand its existing branch/object store or mutate its durable allocation identity.
        return existing.SingleOrDefault() ?? logical;
    }

    private async Task<string> CanonicalRepository(string? repository, string? localSourceRoot, CancellationToken ct,
        WorkspaceList? records = null)
    {
        if (string.IsNullOrWhiteSpace(repository)) throw Error("source_missing", "No source repository is declared.");
        repository = repository.Trim();
        AppSourceService.ValidateManagedRepository(repository);
        if (!System.IO.Path.IsPathFullyQualified(repository))
        {
            if (Uri.TryCreate(repository, UriKind.Absolute, out var uri))
            {
                if (!string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)) throw Error("repository_invalid", "Repository URLs cannot contain query strings or fragments.");
                if (!uri.IsFile) return CompatibleRemoteRepository(uri.GetLeftPart(UriPartial.Path).TrimEnd('/'),
                    records ?? await ListRecordsAsync(null, false, ct));
                repository = uri.LocalPath;
            }
            else
            {
                // Installation already resolves manifest-relative sources to a repository root.
                // Never interpret the declaration relative to Core's current working directory.
                if (string.IsNullOrWhiteSpace(localSourceRoot) || !System.IO.Path.IsPathFullyQualified(localSourceRoot))
                    throw Error("source_missing", "The relative source repository has no resolved local source root.");
                repository = localSourceRoot;
            }
        }
        var local = MountPathPolicy.ResolveRealPath(repository);
        return (await Git(local, ["rev-parse", "--path-format=absolute", "--git-common-dir"], ct)).StandardOutput.Trim();
    }

    internal async Task RequireExternalSourceAsync(DevelopmentWorkspace workspace, CancellationToken ct, UserProviderConnection? heldConnection = null, bool localOnly = false)
    {
        if (!workspace.Owner.IsExternal) return;
        await RequireCoreSourceAsync(workspace, workspace.Owner.UserId, ct, heldConnection, localOnly);
        if (workspace.SourceGrant is not null)
        {
            var effective = await WorkspaceGrantAsync(workspace, ct, heldConnection, localOnly);
            if (effective is null || effective.OwnerId != workspace.Owner.UserId ||
                effective.Repository != LogicalRepositoryIdentity(workspace.Repository))
                throw PrivateSourceService.Denied("This workspace's reviewed Git source grant is no longer available.");
        }
        foreach (var binding in workspace.Apps)
        {
            var app = await apps.GetAppAsync(binding.AppId, ct);
            if (app?.InstalledAt != binding.Installation) continue;
            if (app.PrivateSources?.Git is not { } grant) continue;
            if (grant.OwnerId != workspace.Owner.UserId || grant.Repository != LogicalRepositoryIdentity(workspace.Repository))
                throw PrivateSourceService.Denied("This workspace's source belongs to another administrator or repository.");
            await ValidateSourceGrantAsync(grant, ct, heldConnection, localOnly);
        }
    }

    private async Task RequireSourceInstallationAsync(DevelopmentWorkspace tree, CancellationToken ct)
    {
        if (tree.Core is not null && coreDevelopment is not null)
        {
            var core = await coreDevelopment.SourceSettingsAsync(ct);
            if (core.RepositoryUrl is not null && LogicalRepositoryIdentity(tree.Repository) == LogicalRepositoryIdentity(core.RepositoryUrl))
            {
                return; // Retained source is authorized separately from remote credentials.
            }
        }
        foreach (var binding in tree.Apps)
            if ((await apps.GetAppAsync(binding.AppId, ct))?.InstalledAt == binding.Installation) return;
        foreach (var binding in tree.ServiceSources ?? [])
            if ((await apps.GetAppAsync(binding.AppId, ct))?.InstalledAt == binding.Installation) return;
        throw Error("source_app_missing", "The source installation was removed or replaced. Retained files are unchanged; restore the source binding before starting new work.");
    }

    internal async Task<SourceReadGrant?> WorkspaceGrantAsync(DevelopmentWorkspace workspace, CancellationToken ct, UserProviderConnection? heldConnection = null, bool localOnly = false)
    {
        if (workspace.SourceGrant is null) return null;
        if (workspace.StandaloneRepository is not null || await HasCurrentAdditionalSourceAsync(workspace, ct))
        {
            var selected = workspace.SourceGrant;
            if (selected.OwnerId != workspace.Owner.UserId || selected.Repository != LogicalRepositoryIdentity(workspace.Repository))
                throw PrivateSourceService.Denied("The reviewed Git connection does not match this workspace repository.");
            await ValidateSourceGrantAsync(selected, ct, heldConnection, localOnly);
            return selected;
        }
        foreach (var binding in workspace.Apps)
        {
            var app = await apps.GetAppAsync(binding.AppId, ct);
            if (app?.InstalledAt != binding.Installation) continue;
            if (app.PrivateSources?.Git is { } grant)
            {
                if (grant.OwnerId != workspace.Owner.UserId || grant.Repository != LogicalRepositoryIdentity(workspace.Repository))
                    throw PrivateSourceService.Denied("The source app's reviewed Git connection changed; this workspace cannot reuse its former connection.");
                await ValidateSourceGrantAsync(grant, ct, heldConnection, localOnly);
                return grant;
            }
            // A reviewed switch to public access must also stop old workspaces using the grant.
            return null;
        }
        if (workspace.Core is not null && coreDevelopment is not null)
        {
            var source = await coreDevelopment.SourceSettingsAsync(ct);
            if (source.RepositoryUrl is not null && LogicalRepositoryIdentity(source.RepositoryUrl) == LogicalRepositoryIdentity(workspace.Repository))
                return await coreDevelopment.SourceGrantAsync(source, workspace.Owner.UserId, ct, heldConnection, localOnly);
        }
        if (workspace.ServiceSources is { Length: > 0 })
            throw PrivateSourceService.Denied("This worktree retains previous source. Review access to its Git repository before fetching.");
        await ValidateSourceGrantAsync(workspace.SourceGrant, ct, heldConnection, localOnly);
        return workspace.SourceGrant;
    }

    internal Task<string> Fetch(string repo, string repository, string branch, CancellationToken ct,
        SourceReadGrant? grant = null, bool refresh = true)
        => Fetches.FetchAsync(repository, branch, refresh, token => FetchTarget(repo, repository, branch, token, grant), ct,
            anonymous: grant is null);

    private async Task<string> FetchTarget(string repo, string repository, string branch, CancellationToken ct, SourceReadGrant? grant)
    {
        var reference = "refs/hosty/targets/" + Hash(branch);
        if (grant is null)
        {
            await PrivateSourceService.ValidateGitConfigAsync(repo, repository, ct);
            await Git(repo, ["-c", "http.extraHeader=", "-c", "http.followRedirects=false", "fetch", "--no-tags", repository, "+refs/heads/" + branch + ":" + reference],
                ct, timeout: AppSourceService.GitTimeout);
        }
        else await (privateSources ?? throw PrivateSourceService.Denied()).GitAsync(grant, repository, repo,
            ["fetch", "--no-tags", "--", repository, "+refs/heads/" + branch + ":" + reference], ct);
        return (await Git(repo, ["rev-parse", reference], ct)).StandardOutput.Trim();
    }
    internal static async Task<ProcessRunResult> Git(string cwd, string[] args, CancellationToken ct, bool allowFailure = false,
        string? index = null, WorkspaceCommand? author = null, string? standardInput = null, TimeSpan? timeout = null)
    {
        var start = GitStartInfo(cwd, args, index, author);
        ProcessRunResult result;
        try { result = await ProcessRunner.RunAsync(start, timeout ?? TimeSpan.FromSeconds(90), ct, 4 * 1024 * 1024, standardInput); }
        catch (System.ComponentModel.Win32Exception) { throw Error("git_unavailable", "Git is unavailable."); }
        if (result.TimedOut) throw Error("git_timeout", "Git timed out. Recover with the same request ID.");
        if (result.StandardOutput.Length > 4 * 1024 * 1024) throw Error("output_limit", "Git output exceeded the inspection limit.");
        if (result.ExitCode != 0 && !allowFailure) throw Error("git_failed", "Git operation failed. Inspect the workspace before retrying.");
        return result;
    }
    internal static ProcessStartInfo GitStartInfo(string cwd, string[] args, string? index = null, WorkspaceCommand? author = null)
    {
        var start = new ProcessStartInfo("git")
        {
            WorkingDirectory = cwd,
            StandardOutputEncoding = Encoding.UTF8
        };
        foreach (var key in start.Environment.Keys.Where(k => k.StartsWith("GIT_", StringComparison.Ordinal)).ToArray()) start.Environment.Remove(key);
        start.Environment["GIT_TERMINAL_PROMPT"] = "0";
        start.Environment["GIT_CONFIG_NOSYSTEM"] = "1";
        start.Environment["GIT_CONFIG_GLOBAL"] = OperatingSystem.IsWindows() ? "NUL" : "/dev/null";
        start.Environment["GIT_NO_REPLACE_OBJECTS"] = "1";
        start.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        if (index is not null) start.Environment["GIT_INDEX_FILE"] = index;
        if (author is not null)
        {
            start.Environment["GIT_AUTHOR_NAME"] = start.Environment["GIT_COMMITTER_NAME"] = author.AuthorName;
            start.Environment["GIT_AUTHOR_EMAIL"] = start.Environment["GIT_COMMITTER_EMAIL"] = author.AuthorEmail;
        }
        foreach (var arg in new[] { "--literal-pathspecs", "-c", "core.hooksPath=" + (OperatingSystem.IsWindows() ? "NUL" : "/dev/null"),
            "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "-c", "credential.helper=", "-c", "commit.gpgSign=false", "-c", "protocol.ext.allow=never" }.Concat(args)) start.ArgumentList.Add(arg);
        return start;
    }
}
