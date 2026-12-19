using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed partial class PublicationService(CoreDataPaths paths, DevelopmentWorkspaceService workspaces,
    UserConnectionService connections, AppRegistryStore apps,
    UserDirectoryStore users, IClock clock, AuditStore audit)
{
    private readonly SemaphoreSlim gate = new(1, 1);
    private string Root => Path.Combine(paths.CoreRoot, "development", "publications");
    private string FilePath(string id)
    {
        if (id.Length != 64 || id.Any(c => !char.IsAsciiHexDigit(c))) throw new PublicationException("not_found", "Publication not found.");
        return Path.Combine(Root, id + ".json");
    }
    private async Task Save(PublicationRecord r)
        => await workspaces.WritePublicationAsync(r.WorkspaceId,
            () => JsonStorage.WriteAsync(FilePath(r.WorkspaceId), r, restrictToOwner: true), default);
    private readonly WorkspaceRecordCache inspectionRecords = new();
    internal async Task<PublicationRecord?> ReadInspectionRecordAsync(string id, CancellationToken ct)
    {
        try { return await inspectionRecords.ReadAsync<PublicationRecord>(FilePath(id), ct); }
        catch (Exception ex) when (ex is JsonException or IOException) { return null; }
    }
    internal async Task<bool> CanInspectRecordAsync(PublicationRecord record, DevelopmentWorkspace tree, string userId, CancellationToken ct)
    {
        if (!record.MatchesWorktree(tree, userId)) return false;
        if (record.PermissionSource is null) return true;
        try { await RequireOwner(record.Owner, ct, record.PermissionSource); }
        catch (PublicationException) { return false; }
        return true;
    }
    private Task<PublicationRecord?> Read(string id, CancellationToken ct) => JsonStorage.ReadAsync<PublicationRecord>(FilePath(id), ct);
    private async Task<T> Locked<T>(Func<Task<T>> action, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try { return await action(); } finally { gate.Release(); }
    }
    internal async Task RequireOwner(WorkspaceOwner owner, CancellationToken ct, CoreAppPermissionSource? permissionSource = null)
    {
        var user = (await users.ReadAsync(ct)).Users.FirstOrDefault(u => u.Id == owner.UserId && !u.Disabled);
        if (user is null || !AppAccessPolicy.IsAdmin(user))
            throw new PublicationException("forbidden", "Publication requires a current administrator.");
        if (owner.IsExternal) return;
        var app = await apps.GetAppAsync(owner.AppId, ct);
        if (app is null || app.InstalledAt != owner.Installation)
            throw new PublicationException("forbidden", "The session's application installation changed.");
        if (permissionSource is not null)
        {
            app = await apps.GetAppAsync(permissionSource.AppId, ct);
            if (app is null || app.InstalledAt != permissionSource.Installation || !AppManagementAuthorization.HasPermission(app, CoreAppPermissions.AgentProviders))
                throw new PublicationException("forbidden", "The originating consumer installation or its reviewed agent access changed.");
        }
        if (!AppManagementAuthorization.HasPermission(app, CoreAppPermissions.Sources))
            throw new PublicationException("forbidden", "The application providing publication authority requires reviewed apps.sources.full access.");
    }
    public async Task<PublicationConnections> ConnectionsAsync(WorkspaceOwner owner, CancellationToken ct, CoreAppPermissionSource? permissionSource = null)
    {
        await RequireOwner(owner, ct, permissionSource);
        return new((await connections.ProfileAsync(owner.UserId, ct)).Connections.Where(c => connections.Providers.Contains(c.Provider) && connections.Providers.Resolve(c.Provider).Publication is not null).ToArray());
    }
    public Task<PublicationList> ListAsync(WorkspaceOwner? owner, CancellationToken ct, bool canonical = false, CoreAppPermissionSource? permissionSource = null) => Locked(async () =>
    {
        if (owner is not null) await RequireOwner(owner, ct, permissionSource);
        var list = new List<PublicationRecord>();
        if (Directory.Exists(Root)) foreach (var file in Directory.EnumerateFiles(Root, "*.json"))
        {
            try
            {
                var record = await Read(Path.GetFileNameWithoutExtension(file), ct);
                if (record is not null && (owner is null || record.Owner.UserId == owner.UserId && (canonical || record.Owner.AppId == owner.AppId && record.Owner.Installation == owner.Installation)))
                {
                    if (owner is not null)
                    {
                        try { await workspaces.Read(record.WorkspaceId, owner, ct); }
                        catch (AppLifecycleException) { continue; }
                    }
                    list.Add(owner is null ? record : ProjectSession(record, owner));
                }
            }
            catch (JsonException) { /* A damaged record does not hide other operations. */ }
        }
        return new PublicationList(list.ToArray());
    }, ct);
    internal async Task ObserveInBackgroundAsync(string id, CancellationToken ct)
    {
        await Locked(async () =>
        {
            if (!await workspaces.CanObserveInBackgroundAsync(id, ct)) return false;
            var record = await Read(id, ct);
            if (record is not null) await Observe(record, ct);
            return true;
        }, ct);
        // A pause may have been admitted during the provider request.
        await CleanupAsync(id, ct, background: true);
    }
    public async Task<PublicationRecord> ObserveAsync(string id, WorkspaceOwner? owner, CancellationToken ct, bool canonical = false, CoreAppPermissionSource? permissionSource = null) =>
        await ObserveIfConfiguredAsync(id, owner, ct, canonical, permissionSource) ?? throw new PublicationException("not_found", "Publication not found.");
    internal Task<PublicationRecord?> ObserveIfConfiguredAsync(string id, WorkspaceOwner? owner, CancellationToken ct, bool canonical = false, CoreAppPermissionSource? permissionSource = null) => Locked<PublicationRecord?>(async () =>
    {
        if (owner is not null) await workspaces.Read(id, owner, ct);
        var r = await Read(id, ct);
        if (r is null)
        {
            if (owner is not null) await RequireOwner(owner, ct, permissionSource);
            return null;
        }
        if (owner is not null)
        {
            if (r.Owner.UserId != owner.UserId || !canonical && (r.Owner.AppId != owner.AppId || r.Owner.Installation != owner.Installation))
                throw new PublicationException("connection_required", "This publication uses another user's private connection.");
        }
        var result = await Observe(r, ct, canonical ? owner : null, permissionSource);
        return owner is null ? result : ProjectSession(result, owner);
    }, ct);
    private static PublicationRecord ProjectSession(PublicationRecord record, WorkspaceOwner actor)
        => record with { Operations = record.Operations.Where(o => o.Actor?.SameIdentity(actor) == true || o.Actor is null && record.Owner.SameIdentity(actor)).ToArray() };

    private async Task<PublicationRecord> Observe(PublicationRecord r, CancellationToken ct, WorkspaceOwner? actor = null, CoreAppPermissionSource? permissionSource = null)
    {
        if (!await workspaces.CanObservePublicationAsync(r.WorkspaceId, ct)) return r;
        try
        {
            await RequireOwner(actor ?? r.Owner, ct, actor is null ? r.PermissionSource : permissionSource);
            await workspaces.RequireParticipationSourceAsync(await workspaces.Read(r.WorkspaceId, null, ct), r.Owner.UserId, ct);
            r = await connections.UseForSourceAsync(r.Owner.UserId, r.ConnectionId, async c =>
            {
                var provider = Publication(c.Provider);
                if (r.Provider != c.Provider) throw new PublicationException("provider_mismatch", "The publication belongs to a different provider.");
                if (r.Number is null)
                {
                    var found = await provider.FindAsync(c, r, ct);
                    if (found is null) return r with { Observation = new(clock.UtcNow, "unpublished") };
                    r = Link(r, found);
                }
                return r with { Observation = await provider.ObserveAsync(c, r, ct) };
            }, ct);
        }
        catch (Exception ex) when (ex is PublicationException or UserConnectionException or HttpRequestException or JsonException)
        {
            r = r with { Observation = new(clock.UtcNow, "unavailable", Error: "Provider state is unavailable. Check the connection and permissions, then refresh.") };
        }
        await Save(r); return r;
    }
    private IPublicationProvider Publication(string id) => connections.Providers.Resolve(id).Publication
        ?? throw new PublicationException("provider_unsupported", "This source provider does not support pull requests.");
    private PublicationRecord Link(PublicationRecord r, PublicationReference p)
    {
        var expected = Publication(r.Provider).PullRequestUrl(r.Repository, p.Number);
        if (p.Number <= 0 || !string.Equals(p.Url, expected, StringComparison.OrdinalIgnoreCase)) throw new PublicationException("pr_mismatch", "Provider returned an unexpected PR identity.");
        return r with { Number = p.Number, Url = expected };
    }
    internal static void ValidatePolicy(PublicationPolicy p)
    {
        if (p.RequiredChecks is null || p.RequiredWorkflows is null || p.Artifacts is null || p.RequiredChecks.Length > 30 || p.RequiredWorkflows.Length > 20 || p.Artifacts.Length > 20 ||
            p.RequiredChecks.Any(n => string.IsNullOrWhiteSpace(n) || n.Length > 200 || n.Any(char.IsControl)) || p.RequiredWorkflows.Any(n => n <= 0) ||
            p.Artifacts.Any(a => a is null))
            throw new PublicationException("policy_invalid", "Supply bounded explicit check names, workflow IDs and exact artifact selectors.");
        foreach (var artifact in p.Artifacts) PublicationArtifacts.Validate(artifact);
    }
    internal static void RequireMerge(PublicationObservation? o, string head)
    {
        if (o is null || o.State != "open" || o.Head != head || o.Draft || o.MergeState != "CLEAN" || o.UnresolvedThreads != 0 || o.ReviewDecision is "CHANGES_REQUESTED" or "REVIEW_REQUIRED" ||
            o.Checks is null || o.Checks.Any(c => c.State is not ("SUCCESS" or "NEUTRAL" or "SKIPPED")))
            throw new PublicationException("merge_blocked", "The current PR head is not ready: inspect CI, required reviews, unresolved threads, draft state and repository protection.");
    }
    private async Task Dependencies(PublicationRecord r, CancellationToken ct, bool requireComplete)
    {
        var visited = new HashSet<string>(); var active = new HashSet<string> { r.WorkspaceId };
        async Task Visit(string id)
        {
            if (active.Contains(id)) throw new PublicationException("dependency_cycle", "Publication dependencies contain a cycle.");
            if (!visited.Add(id)) return;
            var d = await Read(id, ct) ?? throw new PublicationException("dependency_missing", "A publication dependency is missing.");
            if (d.Owner != r.Owner) throw new PublicationException("dependency_forbidden", "Dependencies must belong to the same user, assistant and session.");
            active.Add(id); foreach (var next in d.Dependencies) await Visit(next); active.Remove(id);
            if (requireComplete)
            {
                d = await Observe(d, ct);
                if (d.Observation is not { State: "merged", Complete: true }) throw new PublicationException("dependency_pending", "A dependency has not merged and satisfied its configured release evidence.");
            }
        }
        foreach (var id in r.Dependencies) await Visit(id);
    }
    private async Task RequireSessionCompletion(PublicationRecord current, PublicationCommand input, CancellationToken ct)
    {
        var allocation = (await workspaces.Read(current.WorkspaceId, null, ct)).Owner;
        foreach (var workspace in (await workspaces.ListAsync(null, true, ct)).Workspaces.Where(w => w.Owner.SameIdentity(allocation)))
        {
            if (workspace.Id == current.WorkspaceId) continue;
            var other = await Read(workspace.Id, ct);
            if (other?.Outcome == "abandoned" || other is null && workspace.State == "released") continue;
            if (other is null) throw new PublicationException("session_unpublished", "Another session workspace has no published disposition.");
            other = await Observe(other, ct);
            if (other.Observation?.Head != other.PublishedHead || other.PublishedHead is null ||
                other.Outcome != "submitted" && other.Observation is not { State: "merged", Complete: true } &&
                !(input.Outcome == "submitted" && other.Observation is { State: "open" }))
                throw new PublicationException("session_pending", "Another session publication has not met its completion requirements.");
            if (workspace.State != "released") RequireHead(await workspaces.ObserveAsync(workspace.Id, current.Owner, ct), input with { ExpectedHead = other.PublishedHead });
        }
        await Dependencies(current, ct, input.Outcome == "merged");
    }
    public Task<PublicationRecord> CommandAsync(string id, WorkspaceOwner owner, string kind, PublicationCommand input, CancellationToken ct, bool canonical = false, Func<CancellationToken, Task>? validateCaller = null, CoreAppPermissionSource? permissionSource = null)
        => Locked(async () =>
    {
        if (!Guid.TryParse(input.RequestId, out _) || kind is not ("resolve-review" or "commit" or "configure" or "push" or "publish" or "link" or "ready" or "merge" or "complete" or "corrective"))
            throw new PublicationException("request_invalid", "Supply a UUID requestId and a supported publication operation.");
        if (input.PolicyAmendment is not null && kind != "configure")
            throw new PublicationException("policy_amendment_invalid", "Policy amendments belong to configure only.");
        await RequireOwner(owner, ct, permissionSource);
        var w = await workspaces.ObserveAsync(id, owner, ct);
        var remote = await workspaces.PublicationRemoteAsync(w, ct, validateGrant: owner.UserId == w.Owner.UserId);
        var r = await Read(id, ct);
        if (input.Cleanup && await workspaces.ReadParticipationAsync(w.WorkspaceId, ct) is { } shared && (shared.Members.Length > 1 || shared.Sessions.Length > 1))
            throw new PublicationException("workspace_cleanup_required", "Complete publication without source cleanup. Delete the shared workspace explicitly after all participants finish.");
        if (r is not null && (r.Owner.UserId != owner.UserId || !canonical && (r.Owner.AppId != owner.AppId || r.Owner.Installation != owner.Installation)))
            throw new PublicationException("connection_required", "This publication uses another user's connection. Its credential and operation receipts are private.");
        if (remote is not null && r is not null && (Publication(r.Provider).NormalizeRepository(remote.Repository) != r.Repository ||
            remote.TargetBranch != r.TargetBranch || remote.Grant.ConnectionId != r.ConnectionId))
            throw new PublicationException("remote_changed", "The publication no longer matches the reviewed local source remote.");
        var fingerprint = DevelopmentWorkspaceService.Hash(CoreJson.Text(input));
        var previous = r?.Operations.FirstOrDefault(o => o.Id == input.RequestId);
        if (previous is not null && (previous.Kind != kind || previous.Fingerprint != fingerprint || previous.Actor is not null && !previous.Actor.SameIdentity(owner))) throw new PublicationException("request_conflict", "The request ID belongs to different arguments.");
        if (previous is { State: "succeeded" })
        {
            if (r!.Url is not null) await workspaces.AddPublicationReferenceAsync(id, owner, r.Url, ct);
            return ProjectSession(r, owner);
        }
        if (r is not null)
        {
            // An older Core may have journaled the commit failure only in the workspace.
            var failedCommit = r.Operations.FirstOrDefault(o =>
                o is { Kind: "commit", State: "pending" } && HasFailedWorkspaceCommit(w, r.Owner, o));
            if (failedCommit is not null)
            {
                if (validateCaller is not null) await validateCaller(ct);
                var diagnostic = CommitFailed();
                var settled = failedCommit with { State = "failed", Error = diagnostic.Message, ErrorCode = diagnostic.Code };
                r = r with { Operations = r.Operations.Select(o => o.Id == settled.Id ? settled : o).ToArray() };
                await Save(r);
                if (previous?.Id == settled.Id) previous = settled;
            }
            if (previous is { Kind: "commit", State: "failed" } && HasFailedWorkspaceCommit(w, r.Owner, previous))
                throw CommitFailed();
        }
        if (r?.Operations.Any(o => o.Id != input.RequestId && o.State == "pending") == true) throw new PublicationException("operation_pending", "Recover the previous operation with its original request ID first.");
        if (r is null)
        {
            if (kind != "configure" || string.IsNullOrWhiteSpace(input.ConnectionId)) throw new PublicationException("connection_required", "Configure a concrete user source connection before publication.");
            var sourceProvider = connections.Providers.ForUrl(remote?.Repository ?? w.Repository);
            var repository = Publication(sourceProvider.Descriptor.Id).NormalizeRepository(remote?.Repository ?? w.Repository);
            r = new PublicationRecord { Provider = sourceProvider.Descriptor.Id, WorkspaceId = id, Owner = owner, PermissionSource = permissionSource, Repository = repository, HeadRepository = repository,
                ConnectionId = input.ConnectionId, Branch = w.Branch, TargetBranch = remote?.TargetBranch ?? w.TargetBranch };
        }
        if (remote is not null && remote.Grant.ConnectionId != r.ConnectionId)
            throw new PublicationException("connection_conflict", "Use the source connection reviewed when attaching this remote.");
        if (input.ConnectionId is not null && input.ConnectionId != r.ConnectionId) throw new PublicationException("connection_conflict", "This publication is bound to another connection.");
        var record = r;
        var workflow = await workspaces.WorkflowAsync(w.Owner, ct);
        if ((workflow.Closure is not null || workflow.State == "deferred") && previous is null)
            throw new PublicationException("workspace_closed", "Resume retained workspace source before starting a new publication operation.");
        if (kind == "corrective")
        {
            RequireActiveWorkflow(workflow);
            if (record.Outcome is not (null or "merged"))
                throw new PublicationException("completed", "A submitted or abandoned publication cannot start another PR.");
        }
        else if (record.Outcome is not null && previous is null)
            throw new PublicationException("completed", record.Outcome == "merged"
                ? "This publication has completed. Use pr_corrective in an active workspace to prepare the next PR."
                : "This publication already has a final outcome.");
        if (kind == "configure")
        {
            ValidatePolicy(input.Policy ?? new([], [], []));
            await Dependencies(record with { Dependencies = input.PolicyAmendment is null ? input.Dependencies ?? [] : record.Dependencies }, ct, false);
        }
        if (kind is "publish" or "merge") await Dependencies(record, ct, true);
        if (kind == "complete" && input.Outcome != "abandoned") await RequireSessionCompletion(record, input, ct);
        var journaled = previous is not null;
        // Never hold a provider connection while waiting for workspace admission. Source
        // preparation/fetch holds workspace admission before consuming that same connection.
        // Each remote effect revalidates the acting user's connection under its own lease.
        Task<T> UseConnection<T>(Func<UserProviderConnection, Task<T>> action)
            => connections.UseForSourceAsync(owner.UserId, record.ConnectionId, async connection =>
            {
                if (validateCaller is not null) await validateCaller(ct);
                if (connection.Provider != record.Provider)
                    throw new PublicationException("provider_mismatch", "Choose a connection for this repository provider.");
                return await action(connection);
            }, ct);
        async Task UseConnectionAction(Func<UserProviderConnection, Task> action)
            => await UseConnection(async connection => { await action(connection); return true; });
        try
        {
            await UseConnection(_ => Task.FromResult(true));
            var provider = Publication(record.Provider);
            var op = previous is null ? new PublicationOperation(input.RequestId, kind, fingerprint, "pending", input, Actor: owner) : previous with { State = "pending", Error = null, ErrorCode = null };
            record = record with { Operations = [.. record.Operations.Where(o => o.Id != op.Id), op] };
            await workspaces.WithPublicationAdmissionAsync(canonical ? w.Owner : owner, async current =>
            {
                if (validateCaller is not null) await validateCaller(ct);
                if (current.Closure is not null && previous is null)
                    throw new PublicationException("workspace_closed", "Resume retained workspace source before starting a new publication operation.");
                await Save(record);
            }, ct);
            journaled = true;
            if (kind == "configure")
            {
                if (input.PolicyAmendment is { } amendment)
                {
                    ValidatePolicyAmendment(record, input, amendment);
                    RequireHead(w, input);
                    var observation = await UseConnection(c => provider.ObserveAsync(c, record, ct));
                    if (observation.State != "merged" || observation.Head != input.ExpectedHead ||
                        observation.Base != record.TargetBranch || string.IsNullOrWhiteSpace(observation.MergeCommit))
                        throw new PublicationException("policy_amendment_invalid", "Refresh the exact merged PR before amending its policy.");
                    RequireHead(await workspaces.ObserveAsync(id, owner, ct), input);
                    record = record with { Policy = input.Policy!, Observation = null };
                }
                else
                {
                    if (record.Number is not null || record.PublishedHead is not null)
                        throw new PublicationException("policy_locked", "Configure completion policy before publication, or explicitly amend an unfinished merged publication with its previousPolicy, reason and exact expectedHead.");
                    var policy = input.Policy ?? new PublicationPolicy([], [], []); ValidatePolicy(policy);
                    if ((input.Dependencies?.Length ?? 0) > 20) throw new PublicationException("dependency_limit", "At most twenty publication dependencies are supported.");
                    record = record with { Policy = policy, Dependencies = input.Dependencies ?? [] };
                    record = record with { HeadRepository = await UseConnection(c => provider.DestinationAsync(c, record.Repository, input.Fork, ct)) };
                }
            }
            else if (kind == "commit")
            {
                var user = (await users.ReadAsync(ct)).Users.Single(u => u.Id == owner.UserId && !u.Disabled);
                var identity = previous?.Author ?? user.GitIdentity ?? await UseConnection(c => provider.IdentityAsync(c, ct));
                var contributors = input.Contributors ?? [];
                if (contributors.Length > 20 || contributors.Any(v => string.IsNullOrWhiteSpace(v) || v.Length > 300 || v.Any(char.IsControl) || !v.Contains('<') || !v.EndsWith('>')))
                    throw new PublicationException("attribution_invalid", "Supply recorded contributor names and no-reply emails.");
                op = op with { Author = identity };
                record = record with { Contributors = record.Contributors.Concat(contributors).Distinct().ToArray(),
                    Operations = record.Operations.Select(o => o.Id == input.RequestId ? op : o).ToArray() };
                await Save(record);
                var committed = await workspaces.CommandAsync(id, owner, "commit", CommitCommand(input, identity), ct);
                if (committed.Operations.LastOrDefault(o => o.Id == input.RequestId)?.State != "succeeded")
                    throw HasFailedWorkspaceCommit(committed, record.Owner, op)
                        ? CommitFailed()
                        : new PublicationException("commit_uncertain", "Inspect the workspace commit operation before retrying.");
            }
            else if (kind == "push")
            {
                RequireHead(w, input);
                await workspaces.WithPublicationAsync(id, owner, input.ExpectedHead!, async current =>
                {
                    await UseConnectionAction(async c =>
                    {
                        await workspaces.RequireRemotePublicationAsync(current, record.Repository, record.TargetBranch, record.ConnectionId, provider.NormalizeRepository, ct, c);
                        await provider.PushAsync(c, current, record.HeadRepository, record.Branch, input.ExpectedHead!, ct);
                    });
                    return true;
                }, ct);
                record = record with { PublishedHead = input.ExpectedHead }; await Save(record);
            }
            else if (kind == "publish")
            {
                RequireHead(w, input);
                if (record.Outcome is not null) throw new PublicationException("completed", "This publication already has a final outcome.");
                if (string.IsNullOrWhiteSpace(input.Title) || input.Title.Length > 250 || (input.Body?.Length ?? 0) > 60000) throw new PublicationException("description_invalid", "Provide a title and a bounded PR description.");
                if (record.Number is not null)
                {
                    var existing = await UseConnection(c => provider.ObserveAsync(c, record, ct));
                    if (existing.State != "open") throw new PublicationException("pr_closed", "Use a corrective operation for a merged PR; do not modify a closed contribution.");
                }
                // Workspace serialization fences managed commit/cleanup while credentials are in use.
                await workspaces.WithPublicationAsync(id, owner, input.ExpectedHead!, async current =>
                {
                    await UseConnectionAction(async c =>
                    {
                        await workspaces.RequireRemotePublicationAsync(current, record.Repository, record.TargetBranch, record.ConnectionId, provider.NormalizeRepository, ct, c);
                        await provider.PushAsync(c, current, record.HeadRepository, record.Branch, input.ExpectedHead!, ct);
                    });
                    return true;
                }, ct);
                record = record with { PublishedHead = input.ExpectedHead }; await Save(record);
                var found = record.Number is null ? await UseConnection(c => provider.FindAsync(c, record, ct)) : null;
                if (found is not null) record = Link(record, found);
                record = Link(record, await UseConnection(c => provider.PublishAsync(c, record, input, ct)));
                if (!input.Draft) await UseConnectionAction(c => provider.ReadyAsync(c, record, ct));
            }
            else if (kind == "link")
            {
                if (input.Number is not > 0) throw new PublicationException("pr_required", "A concrete PR number is required.");
                var candidate = Link(record, new(input.Number.Value, provider.PullRequestUrl(record.Repository, input.Number.Value), null, null));
                candidate = candidate with { Observation = await UseConnection(c => provider.ObserveAsync(c, candidate, ct)) };
                if (candidate.Observation.Head != w.Observation?.Head) throw new PublicationException("head_mismatch", "The linked PR head differs from the workspace HEAD.");
                record = candidate with { PublishedHead = candidate.Observation.Head };
            }
            else if (kind == "complete" && input.Outcome == "abandoned" && record.Number is null)
            {
                RequireHead(w, input);
                if (input.Cleanup) throw new PublicationException("unpublished_cleanup", "Unpublished work has no remote recovery reference. Record abandonment without cleanup and use explicit workspace cleanup separately.");
                record = record with { Outcome = "abandoned", CompletedAt = clock.UtcNow };
            }
            else
            {
                if (record.Number is null) throw new PublicationException("pr_required", "Publish or link a PR first.");
                record = record with { Observation = await UseConnection(c => provider.ObserveAsync(c, record, ct)) };
                if (kind == "resolve-review")
                {
                    RequireHead(w, input);
                    if (string.IsNullOrWhiteSpace(input.ThreadId) || input.ThreadId.Length > 200) throw new PublicationException("review_required", "Select a concrete addressed review thread.");
                    await UseConnectionAction(c => provider.ResolveReviewAsync(c, record, input.ThreadId, input.ExpectedHead!, ct));
                }
                else if (kind == "ready")
                {
                    RequireHead(w, input);
                    if (record.Observation.State != "open" || record.Observation.Head != input.ExpectedHead) throw new PublicationException("stale_head", "Refresh the current open PR head.");
                    await UseConnectionAction(c => provider.ReadyAsync(c, record, ct));
                }
                else if (kind == "merge")
                {
                    if (previous is not null && record.Observation is { State: "merged" } && record.Observation.Head == input.ExpectedHead) { /* Recovered remote merge. */ }
                    else
                    {
                        RequireHead(w, input);
                        RequireMerge(record.Observation, input.ExpectedHead!);
                        await UseConnectionAction(c => provider.MergeAsync(c, record, input.ExpectedHead!, input.MergeMethod ?? "merge", ct));
                    }
                }
                else if (kind == "corrective")
                {
                    if (record.Observation.State != "merged")
                        throw new PublicationException("corrective_invalid", "The previous PR must be merged before preparing the next PR.");
                    // Only the remote branch selection changes. The local branch and index stay intact.
                    RequireHead(await workspaces.ObserveAsync(id, owner, ct), input, allowLocalChanges: true);
                    var merged = new PublicationReference(record.Number.Value, record.Url!, record.Observation.Head,
                        record.Observation.MergeCommit, record.Observation with { Reviews = null });
                    record = record with
                    {
                        History = [.. record.History, merged], Branch = w.Branch + "-corrective-" + input.RequestId,
                        Number = null, Url = null, PublishedHead = null, Observation = null,
                        Outcome = null, CompletedAt = null, CleanupRequested = false
                    };
                }
                else if (kind == "complete")
                {
                    RequireHead(w, input);
                    if (record.Observation.Head != input.ExpectedHead || record.PublishedHead != input.ExpectedHead) throw new PublicationException("unpublished", "The current workspace head is not the published PR head.");
                    if (input.Outcome == "merged" && record.Observation is not { State: "merged", Complete: true } ||
                        input.Outcome == "submitted" && record.Observation.State != "open" || input.Outcome is not ("merged" or "submitted" or "abandoned"))
                        throw new PublicationException("completion_blocked", record.Observation.Error ?? "Choose an outcome supported by current PR and configured release evidence.");
                    record = record with { Outcome = input.Outcome, CompletedAt = clock.UtcNow, CleanupRequested = input.Cleanup };
                }
            }
            record = record with { Operations = record.Operations.Select(o => o.Id == input.RequestId ? o with { State = "succeeded", Error = null, ErrorCode = null } : o).ToArray() };
            if (input.PolicyAmendment is not null || kind == "corrective")
                await workspaces.WithPublicationAdmissionAsync(canonical ? w.Owner : owner, async current =>
                {
                    if (kind == "corrective") RequireActiveWorkflow(current);
                    if (current.Closure is not null || current.State is "deferred" or "deleting" or "deleted" ||
                        !await workspaces.CanObservePublicationAsync(id, ct))
                        throw new PublicationException("workspace_closed", "Resume retained workspace source before changing the publication.");
                    if (validateCaller is not null) await validateCaller(ct);
                    await RequireOwner(owner, ct, permissionSource);
                    await Save(record);
                }, ct);
            else await Save(record);
        }
        catch (Exception ex) when (ex is PublicationException or UserConnectionException or HttpRequestException or IOException or OperationCanceledException or AppLifecycleException)
        {
            // Rejected admission must not create a receipt through error recovery.
            if (!journaled) throw;
            // These operations have no remote side effects. Keep the prior publication if the final write fails.
            if (input.PolicyAmendment is not null || kind == "corrective") record = r with { Operations = record.Operations };
            // Preserve pending intent: an HTTP error may follow a successful push, fork or PR mutation.
            var definiteFailure = ex is PublicationException pe && pe.Code is not ("publication_provider_unavailable" or "publication_push_uncertain" or "publication_merge_uncertain" or "publication_fork_unavailable" or "publication_commit_uncertain");
            var diagnostic = ex as PublicationException;
            if (kind == "commit" && ex is AppLifecycleException &&
                await HasFailedWorkspaceCommitAsync(id, owner, record, input.RequestId))
            {
                definiteFailure = true;
                diagnostic = CommitFailed();
            }
            record = record with { Operations = record.Operations.Select(o => o.Id == input.RequestId ? o with {
                State = definiteFailure ? "failed" : "pending",
                ErrorCode = diagnostic?.SafeDiagnostic == true ? diagnostic.Code : null,
                Error = diagnostic?.SafeDiagnostic == true ? diagnostic.Message : "Operation did not complete. Inspect state before retrying; retain the request ID for an uncertain outcome."
            } : o).ToArray() };
            await Save(record); throw;
        }
        if (record.Url is not null) await workspaces.AddPublicationReferenceAsync(id, owner, record.Url, ct);
        await audit.AppendAsync(new("audit_" + Guid.NewGuid().ToString("N"), "development.publication." + kind, "workspace", id, "succeeded", owner.UserId, clock.UtcNow,
            new Dictionary<string, string> { ["requestId"] = input.RequestId }), ct);
        var observed = await Observe(record, ct, canonical ? owner : null, permissionSource);
        if (validateCaller is not null) await validateCaller(ct);
        return ProjectSession(observed, owner);
    }, ct);
    private static WorkspaceCommand CommitCommand(PublicationCommand input, PublicationIdentity identity)
    {
        var message = input.Message ?? "";
        foreach (var contributor in input.Contributors ?? [])
            if (!message.Split('\n').Any(line => line.Trim().Equals("Co-Authored-By: " + contributor, StringComparison.OrdinalIgnoreCase)))
                message += "\n\nCo-Authored-By: " + contributor;
        return new(input.RequestId, input.ExpectedHead, message, input.Paths, identity.Name, identity.Email, ReviewId: input.ReviewId);
    }

    private static bool HasFailedWorkspaceCommit(DevelopmentWorkspace workspace, WorkspaceOwner publicationOwner, PublicationOperation operation)
    {
        var receipt = workspace.Operations.FirstOrDefault(o => o.Id == operation.Id);
        return receipt is { Kind: "commit", State: "failed", ResultHead: null, Actor: { } actor } &&
            actor.SameIdentity(operation.Actor ?? publicationOwner) &&
            operation.Author is { } author &&
            receipt.Fingerprint == DevelopmentWorkspaceService.Hash(CoreJson.Text(CommitCommand(operation.Input, author)));
    }

    private async Task<bool> HasFailedWorkspaceCommitAsync(string id, WorkspaceOwner actor, PublicationRecord record, string requestId)
    {
        try
        {
            var operation = record.Operations.First(o => o.Id == requestId);
            return HasFailedWorkspaceCommit(await workspaces.Read(id, actor, CancellationToken.None), record.Owner, operation);
        }
        catch (Exception ex) when (ex is AppLifecycleException or IOException or UnauthorizedAccessException or JsonException)
        {
            // Unavailable evidence cannot settle an operation or replace its original error.
            return false;
        }
    }

    private static PublicationException CommitFailed() => new("commit_failed",
        "The workspace commit failed. Inspect its receipt and use a new request ID after addressing the failure.", safeDiagnostic: true);

    private static void RequireActiveWorkflow(WorkspaceWorkflow workflow)
    {
        if (workflow.State == "completed")
            throw new PublicationException("completed", "Resume the completed workspace before preparing the next PR.");
        if (workflow.State != "in-progress" || workflow.Closure is not null)
            throw new PublicationException("workspace_closed", "An active workspace is required to prepare the next PR.");
    }

    private static void RequireHead(DevelopmentWorkspace w, PublicationCommand input, bool allowLocalChanges = false)
    {
        if (w.State != "active" || w.Observation is not { State: "ok", Conflict: false, Local: { Truncated: false } local }
            || string.IsNullOrEmpty(input.ExpectedHead) || w.Observation.Head != input.ExpectedHead
            || (allowLocalChanges ? local.Files.Any(f => f.Status.Contains('U') || f.Status is "AA" or "DD") : local.Files.Count != 0))
            throw new PublicationException("workspace_changed", allowLocalChanges
                ? "An active worktree without conflicts and its current expectedHead are required."
                : "A clean active worktree and its current expectedHead are required.");
    }
    public async Task CleanupAsync(string id, CancellationToken ct, bool background = false)
    {
        await Locked(async () =>
        {
            if (background && !await workspaces.CanObserveInBackgroundAsync(id, ct)) return false;
            var r = await Read(id, ct);
            if (r is null || !r.CleanupRequested || r.Outcome is null || !await workspaces.CanObservePublicationAsync(id, ct)) return false;
            await RequireOwner(r.Owner, ct, r.PermissionSource);
            r = await Observe(r, ct);
            if (r.Observation is { State: "unavailable" }) return false;
            if (r.Observation?.Head != r.PublishedHead) return false;
            if (r.Outcome == "merged" && r.Observation is not { State: "merged", Complete: true }) return false;
            if (background && !await workspaces.CanObserveInBackgroundAsync(id, ct)) return false;
            var w = await workspaces.ObserveAsync(id, r.Owner, ct, background);
            if (w.State != "released") await workspaces.ReleasePublishedAsync(id, r.Owner, r.PublishedHead!, ct);
            await Save(r with { CleanupRequested = false }); return true;
        }, ct);
    }
}
