using Haas.Hosty.Core;
using Microsoft.Extensions.Configuration;
using System.Text.Json;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public void WorkspaceNavigationSummary_EarliestOutstandingCodeWinsAcrossWorktrees()
    {
        var merged = NavigationPr("https://example.test/1", "merged");
        var open = NavigationPr("https://example.test/2", "open", ["IN_PROGRESS"]);
        var now = merged.Observation!.At;
        var source = new WorkspaceObservation(now, "ok", "head", "base", 1,
            Local: new("tree", "clean", null, "branch", "head", [], false, now));
        var other = source with { Head = "next", Local = source.Local! with { Head = "next" } };
        WorkspaceSummary Summary(WorkspaceObservation? extra, params InspectionPullRequest[] refs)
            => WorkspaceSummary.From(null, [(source, [merged]), (extra, refs)], now);

        Assert.Equal("merged", Summary(source, merged).CodeStatus);
        Assert.Equal(1, Summary(source, merged).Merged);
        Assert.Equal("changes", Summary(other with { Local = other.Local! with { State = "changes" } }, open).CodeStatus);
        Assert.Equal("branch", Summary(other, open).CodeStatus);
        Assert.Equal("branch", Summary(other).CodeStatus);
        Assert.Equal("unknown", Summary(null).CodeStatus);
        Assert.Equal("unknown", Summary(source, open with { Unavailable = "revoked" }).CodeStatus);
        Assert.Equal("draft", Summary(source, NavigationPr("2", "open", draft: true)).CodeStatus);
        Assert.Equal("closed", Summary(source, NavigationPr("2", "closed")).CodeStatus);
        Assert.Equal("failed", Summary(source, NavigationPr("2", "open", ["FAILURE"])).CodeStatus);
        Assert.Equal("failed", Summary(source, open with { Observation = open.Observation! with { ReviewDecision = "CHANGES_REQUESTED" } }).CodeStatus);
        Assert.Equal("open", Summary(source, open).CodeStatus);
        Assert.Equal("open", Summary(source, open, NavigationPr("3", "open", ["SUCCESS"])).CodeStatus);
        Assert.Equal("ready", Summary(source, NavigationPr("2", "open", ["SUCCESS"])).CodeStatus);
        Assert.Equal("unknown", WorkspaceSummary.From(null, [(source, [open])], now.AddHours(1)).CodeStatus);
        Assert.Null(WorkspaceSummary.From(null, [(source with { Ahead = 0 }, [])], now).CodeStatus);
    }

    [Fact]
    public void WorkspaceNavigationSummary_CountsConflictingDraftsOnceAndExcludesInvalidObservations()
    {
        var pull = NavigationPr("https://example.test/1", "open", draft: true);
        var now = pull.Observation!.At;
        var conflict = pull with { Observation = pull.Observation with { MergeState = "DIRTY" } };
        var result = WorkspaceSummary.From(null, [(null, [conflict, conflict])], now);
        Assert.Equal("failed", result.CodeStatus);
        Assert.Equal(1, result.Open);
        Assert.Equal(1, result.Drafts);
        Assert.Equal(0, WorkspaceSummary.From(null, [(null, [conflict])], now.AddHours(1)).Drafts);
        Assert.Equal(0, WorkspaceSummary.From(null, [(null, [conflict with { Unavailable = "revoked" }])], now).Drafts);
        Assert.Equal(0, WorkspaceSummary.From(null, [(null, [conflict with { PublishedHead = "different" }])], now).Drafts);
        Assert.Equal(0, WorkspaceSummary.From(null, [(null, [conflict, conflict with { Unavailable = "revoked" }])], now).Drafts);
        var ready = conflict with { Observation = pull.Observation with { At = now.AddSeconds(1), Draft = false } };
        Assert.Equal(0, WorkspaceSummary.From(null, [(null, [ready, conflict])], now.AddSeconds(1)).Drafts);
    }

    [Fact]
    public async Task WorkspaceNavigationSummary_DoesNotRescanOrIncludePrivateFields()
    {
        var (f, _) = await SourceFixtureAsync();
        var state = new WorkspaceObservationState(new CoreEventHub());
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock, observationState: state);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        state.SetHealth(tree.Id, "watching");
        var inspection = new WorkspaceInspectionService(service, f.Apps, f.Clock, observationState: state);
        var stream = new WorkspaceSummaryStream(service, inspection, owner.UserId, [tree.WorkspaceId], new(f.Paths));
        var scans = state.ScanCount(tree.Id);
        var first = await stream.RefreshAsync(["*"], f.Clock.UtcNow, default);
        Assert.Null(first[tree.WorkspaceId]!.Progress);
        var allocation = (await service.GetProgressAsync(owner, default)).Allocation;
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressCreate(Guid.NewGuid().ToString(),
            allocation, "Private goal", [new("D1", "Private title")]), default);
        var update = await stream.RefreshAsync([tree.Id], f.Clock.UtcNow, default);
        Assert.Equal(new WorkspaceStepCounts(0, 0, 1), update[tree.WorkspaceId]!.Progress);
        Assert.DoesNotContain("Private", CoreJson.Text(update));
        Assert.DoesNotContain(tree.Id, CoreJson.Text(update));
        Assert.Empty(await stream.RefreshAsync([tree.Id], f.Clock.UtcNow, default));
        for (var i = 0; i < 100; i++) Assert.Empty(await stream.RefreshAsync([], f.Clock.UtcNow, default));
        Assert.Equal(scans, state.ScanCount(tree.Id));
    }

    [Fact]
    public async Task WorkspaceNavigationSummary_HundredFoldersUseRetainedRecordsAndOnlyEmitChanges()
    {
        var (f, _) = await SourceFixtureAsync();
        var state = new WorkspaceObservationState(new CoreEventHub());
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock, observationState: state);
        var owner = WorkspaceTestOwner(f);
        var template = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var root = Path.Combine(f.Paths.CoreRoot, "development");
        var scope = new HashSet<string>();
        var ids = new List<string>();
        // Only retained metadata exists for these folders. No checkout or provider is needed.
        for (var i = 0; i < 100; i++)
        {
            var user = owner with { SessionId = $"sidebar-{i}" };
            var id = DevelopmentWorkspaceService.Hash(DevelopmentWorkspaceService.OwnerIdentity(user) + "\n" + template.RepositoryId);
            var tree = template with { Owner = user, Id = id, Path = Path.Combine(root, "trees", id),
                Branch = "hosty/session/" + id, BranchNaming = null, AllocationGeneration = null };
            await JsonStorage.WriteAsync(Path.Combine(root, "workspaces", id + ".json"), tree);
            state.SetHealth(id, "watching");
            state.Observed(id, state.Generation(id));
            scope.Add(tree.WorkspaceId);
            ids.Add(id);
        }
        var inspection = new WorkspaceInspectionService(service, f.Apps, f.Clock, observationState: state);
        var scans = ids.ToDictionary(id => id, state.ScanCount);
        var stream = new WorkspaceSummaryStream(service, inspection, owner.UserId, scope, new(f.Paths));
        var first = await stream.RefreshAsync(["*"], f.Clock.UtcNow, default);
        Assert.Equal(100, first.Count);
        Assert.All(first.Values, value => Assert.NotNull(value));
        Assert.Empty(await stream.RefreshAsync([], f.Clock.UtcNow, default));
        Assert.Empty(await stream.RefreshAsync([ids[42]], f.Clock.UtcNow, default));
        File.Delete(Path.Combine(root, "workspaces", ids[42] + ".json"));
        Assert.Null(Assert.Single(await stream.RefreshAsync([ids[42]], f.Clock.UtcNow, default)).Value);
        Assert.All(ids, id => Assert.Equal(scans[id], state.ScanCount(id)));
    }

    private static InspectionPullRequest NavigationPr(string url, string state, string[]? checks = null, bool draft = false)
        => new(url, "head", new(DateTimeOffset.Parse("2026-11-04T10:00:00Z"), state, "head", Draft: draft,
            Checks: checks?.Select(c => new PublicationCheck("CI", c)).ToArray()), null);

    [Fact]
    public void WorkspaceNavigationSummary_AllMergedRequiresEveryDistinctReference()
    {
        var merged = NavigationPr("https://example.test/1", "merged");
        Assert.Null(WorkspacePullRequestSummary.From([]));
        var summary = WorkspacePullRequestSummary.From([merged, merged])!;
        Assert.Equal(1, summary.Count); Assert.Equal("merged", summary.State); Assert.False(summary.Partial);
        Assert.Equal(0, summary.OpenCount); Assert.Equal(0, summary.DraftCount);
        Assert.Equal("closed", WorkspacePullRequestSummary.From([merged, NavigationPr("https://example.test/2", "closed")])!.State);
        Assert.Equal("unknown", WorkspacePullRequestSummary.From([merged, new("https://example.test/2", null, null, "Unavailable")])!.State);
        Assert.Equal("unknown", WorkspacePullRequestSummary.From([merged, merged with { Unavailable = "Revoked" }])!.State);
    }

    [Fact]
    public void WorkspaceNavigationSummary_CountsOpenAndDraftReferencesIndependentlyOfHistory()
    {
        var open = NavigationPr("https://example.test/1", "open", ["SUCCESS"]);
        var draft = NavigationPr("https://example.test/2", "open", draft: true);
        var result = WorkspacePullRequestSummary.From([open, draft, NavigationPr("https://example.test/3", "merged"),
            NavigationPr("https://example.test/4", "closed"), open with { Url = open.Url.ToUpperInvariant() }])!;

        Assert.Equal(4, result.Count);
        Assert.Equal(2, result.OpenCount);
        Assert.Equal(1, result.DraftCount);
        Assert.Equal("open", result.State);
        Assert.False(result.Partial);
        var draftsOnly = WorkspacePullRequestSummary.From([draft])!;
        Assert.Equal(1, draftsOnly.OpenCount);
        Assert.Equal(1, draftsOnly.DraftCount);
    }

    [Fact]
    public void WorkspaceNavigationSummary_UnavailableReferencesKeepOpenCountsConservative()
    {
        var open = NavigationPr("https://example.test/1", "open", ["SUCCESS"]);
        var draft = NavigationPr("https://example.test/2", "open", draft: true);
        var unknown = new InspectionPullRequest("https://example.test/3", null, null, "Unavailable");
        var partial = WorkspacePullRequestSummary.From([open, draft, unknown])!;
        Assert.Equal(3, partial.Count);
        Assert.Equal(2, partial.OpenCount);
        Assert.Equal(1, partial.DraftCount);
        Assert.True(partial.Partial);

        var duplicateUnavailable = WorkspacePullRequestSummary.From([open, draft, unknown,
            open with { Url = open.Url.ToUpperInvariant(), Unavailable = "Revoked" }])!;
        Assert.Equal(3, duplicateUnavailable.Count);
        Assert.Equal(1, duplicateUnavailable.OpenCount);
        Assert.Equal(1, duplicateUnavailable.DraftCount);
        Assert.Equal("draft", duplicateUnavailable.State);
        Assert.True(duplicateUnavailable.Partial);
    }

    [Theory]
    [InlineData("SUCCESS", "IN_PROGRESS", "running")]
    [InlineData("FAILURE", "IN_PROGRESS", "failed")]
    [InlineData("CANCELLED", "SUCCESS", "failed")]
    [InlineData("SUCCESS", "UNRECOGNIZED", "unknown")]
    [InlineData("SUCCESS", "NEUTRAL", "passed")]
    [InlineData("SKIPPED", "NEUTRAL", "none")]
    public void WorkspaceNavigationSummary_AggregatesOpenCiAcrossRepositories(string first, string second, string expected)
    {
        var current = NavigationPr("https://example.test/1", "open", [first, second]);
        var history = NavigationPr("https://example.test/2", "merged", ["FAILURE"]);
        history = history with { Observation = history.Observation! with { At = DateTimeOffset.Parse("2025-01-01T00:00:00Z") } };
        var result = WorkspacePullRequestSummary.From([current, history])!;
        Assert.Equal("open", result.State); Assert.Equal(expected, result.Checks);
        Assert.Equal(current.Observation!.At, result.ObservedAt);
        Assert.NotEqual("passed", WorkspacePullRequestSummary.From([current, NavigationPr("https://example.test/3", "open")])!.Checks);
    }

    [Fact]
    public void WorkspaceNavigationSummary_DraftAndMissingChecksDoNotImplyReadiness()
    {
        var draft = NavigationPr("https://example.test/1", "open", draft: true);
        var result = WorkspacePullRequestSummary.From([draft])!;
        Assert.Equal("draft", result.State); Assert.Equal("unknown", result.Checks);
        Assert.Equal("open", WorkspacePullRequestSummary.From([draft, NavigationPr("https://example.test/2", "open", ["SUCCESS"])])!.State);
    }

    [Theory]
    [InlineData("merged")]
    [InlineData("closed")]
    public async Task WorkspaceNavigationSummary_IdleStreamRechecksConnectionExpiryAndDisconnect(string state)
    {
        var f = await ExternalPublicationFixture();
        f.Provider.State = state;
        await f.Service.RefreshExternalReferencesAsync(default);
        var observed = f.Provider.Observed;
        var connection = Assert.Single((await f.Users.ReadAsync(default)).ProviderConnections!);
        await f.Users.UpdateAsync(s => s with {
            ProviderConnections = [connection with { ExpiresAt = f.F.Clock.UtcNow.AddSeconds(20) }] });
        var inspection = new WorkspaceInspectionService(f.Workspaces, f.F.Apps, f.F.Clock, f.Service, f.Users, f.Connections);
        var stream = new WorkspaceSummaryStream(f.Workspaces, inspection, "admin", [f.W.WorkspaceId], f.Users);
        async Task<WorkspaceSummary> Refresh(params string[] hints)
            => Assert.Single(await stream.RefreshAsync([.. hints], f.F.Clock.UtcNow, default)).Value!;
        var initial = await Refresh("*");
        Assert.Equal(1, initial.Merged + initial.Closed);
        Assert.Empty(await stream.RefreshAsync([], f.F.Clock.UtcNow, default));
        f.F.Clock.UtcNow += TimeSpan.FromSeconds(20);
        var expired = await Refresh();
        Assert.Equal(0, expired.Merged + expired.Closed);
        Assert.Equal("unknown", expired.CodeStatus);
        await f.Users.UpdateAsync(s => s with { ProviderConnections = [connection] });
        Assert.Equal(initial, await Refresh());
        await f.Users.UpdateAsync(s => s with { ProviderConnections = [] });
        Assert.Equal(expired, await Refresh());
        Assert.Empty(await stream.RefreshAsync([], f.F.Clock.UtcNow, default));
        Assert.Equal(observed, f.Provider.Observed);
    }

    [Fact]
    public async Task WorkspaceNavigationSummary_InventoryUsesRetainedExternalFactsAndRechecksAccessWithoutProviderReads()
    {
        var f = await ExternalPublicationFixture();
        await f.Service.RefreshExternalReferencesAsync(default);
        var observed = f.Provider.Observed;
        var inspection = new WorkspaceInspectionService(f.Workspaces, f.F.Apps, f.F.Clock, f.Service);
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "README.md"), "Not yet observed locally");
        var before = (await f.Workspaces.Read(f.W.Id, null, default)).Observation;
        var row = Assert.Single((await inspection.ListAsync("admin", default)).Workspaces);
        Assert.Equal("open", row.PullRequestSummary!.State); Assert.Equal("passed", row.PullRequestSummary.Checks);
        Assert.Equal(1, row.PullRequestSummary.OpenCount); Assert.Equal(0, row.PullRequestSummary.DraftCount);
        using (var json = JsonDocument.Parse(CoreJson.Text(row)))
        {
            var summary = json.RootElement.GetProperty("pullRequestSummary");
            Assert.Equal(1, summary.GetProperty("openCount").GetInt32());
            Assert.Equal(0, summary.GetProperty("draftCount").GetInt32());
            Assert.False(summary.GetProperty("partial").GetBoolean());
        }
        Assert.Equal(CoreJson.Text(before), CoreJson.Text(row.Worktrees[0].Observation));
        Assert.Equal(observed, f.Provider.Observed);
        Assert.DoesNotContain("fixture-secret", CoreJson.Text(row));
        Assert.DoesNotContain("private review body", CoreJson.Text(row));
        f.Provider.State = "merged";
        await f.Service.RefreshExternalReferencesAsync(default);
        observed = f.Provider.Observed;
        var merged = Assert.Single((await inspection.ListAsync("admin", default)).Workspaces).PullRequestSummary!;
        Assert.Equal("merged", merged.State); Assert.Equal(0, merged.OpenCount); Assert.Equal(0, merged.DraftCount);
        await f.Users.UpdateAsync(s => s with { ProviderConnections = [] });
        var unavailable = Assert.Single((await inspection.ListAsync("admin", default)).Workspaces);
        Assert.Equal("unknown", unavailable.PullRequestSummary!.State);
        Assert.True(unavailable.PullRequestSummary.Partial);
        using (var json = JsonDocument.Parse(CoreJson.Text(unavailable)))
        {
            var summary = json.RootElement.GetProperty("pullRequestSummary");
            Assert.Equal(0, summary.GetProperty("openCount").GetInt32());
            Assert.Equal(0, summary.GetProperty("draftCount").GetInt32());
            Assert.True(summary.GetProperty("partial").GetBoolean());
        }
        Assert.Equal(observed, f.Provider.Observed);
        Assert.Equal(0, f.Provider.Created); Assert.Equal(0, f.Provider.Merged);
    }

    [Fact]
    public async Task WorkspaceNavigationSummary_InternalCacheInvalidatesAndDoesNotShareOwnerProviderFacts()
    {
        var f = await PublicationFixture();
        f.Provider.RepositoryOverride = "owner/repo";
        var connections = new UserConnectionService(f.Users, new SourceProviderRegistry([new GitHubSourceProvider(new HttpClient(),
            new ConfigurationBuilder().Build(), f.F.Clock, f.Provider)]), f.F.Clock, new AuditStore(f.F.Paths), f.F.CoreSettings);
        var inspection = new WorkspaceInspectionService(f.Workspaces, f.F.Apps, f.F.Clock, f.Service, f.Users, connections);
        var record = Assert.Single((await f.Service.ListAsync(null, default)).Publications) with {
            Url = "https://github.com/owner/repo/pull/2", PublishedHead = f.W.Observation!.Head,
            Observation = new(f.F.Clock.UtcNow, "open", f.W.Observation.Head, Checks: [new("CI", "SUCCESS")]) };
        var path = Path.Combine(f.F.Paths.CoreRoot, "development/publications", f.W.Id + ".json");
        await JsonStorage.WriteAsync(path, record);
        var observed = f.Provider.Observed;
        Assert.Equal("passed", Assert.Single((await inspection.ListAsync("admin", default)).Workspaces).PullRequestSummary!.Checks);
        Assert.Null(Assert.Single((await inspection.ListAsync("another-admin", default)).Workspaces).PullRequestSummary);
        await JsonStorage.WriteAsync(path, record with { Observation = record.Observation! with { Checks = [new("CI", "FAILURE")] } });
        Assert.Equal("failed", Assert.Single((await inspection.ListAsync("admin", default)).Workspaces).PullRequestSummary!.Checks);
        await JsonStorage.WriteAsync(path, record with { PublishedHead = "different-head" });
        Assert.Equal("unknown", Assert.Single((await inspection.ListAsync("admin", default)).Workspaces).PullRequestSummary!.State);
        await JsonStorage.WriteAsync(path, record);
        await f.Users.UpdateAsync(s => s with { ProviderConnections = [] });
        Assert.Equal("unknown", Assert.Single((await inspection.ListAsync("admin", default)).Workspaces).PullRequestSummary!.State);
        Assert.Equal(observed, f.Provider.Observed);
        await File.WriteAllTextAsync(path, "invalid json");
        Assert.Null(Assert.Single((await inspection.ListAsync("admin", default)).Workspaces).PullRequestSummary);
    }
    private sealed class NavigationLocalSourceAccess : ISourceGitAccess
    {
        public int LocalReads;
        public string NormalizeRepository(string value) => value;
        public Task ValidateLocalAsync(PrivateSourceAccess? access, CancellationToken ct) { LocalReads++; return Task.CompletedTask; }
        public Task ValidateAsync(PrivateSourceAccess? access, CancellationToken ct) => throw new InvalidOperationException("Inventory must not refresh credentials");
        public Task<T> WithConnectionAsync<T>(SourceReadGrant grant, Func<UserProviderConnection, Task<T>> action, CancellationToken ct) => throw new NotSupportedException();
        public Task<SourceReadGrant> BindAsync(string owner, string id, string url, bool manifest, CancellationToken ct) => throw new NotSupportedException();
        public Task<string> GitAsync(SourceReadGrant grant, string repository, string? directory, IReadOnlyList<string> args, CancellationToken ct) => throw new NotSupportedException();
        public Task<string> GitWithConnectionAsync(SourceReadGrant grant, string repository, string? directory, IReadOnlyList<string> args, UserProviderConnection connection, CancellationToken ct) => throw new NotSupportedException();
    }

    [Fact]
    public async Task WorkspaceNavigationSummary_PrivateSourceInventoryUsesOnlyLocalGrantChecks()
    {
        var f = await ExternalPublicationFixture();
        await f.Service.RefreshExternalReferencesAsync(default);
        var grant = new SourceReadGrant("admin", "connection", "github", "owner", "GitHub", f.W.Repository);
        foreach (var app in f.W.Apps) await f.F.Apps.UpdateAppAsync(app.AppId, a => a with { PrivateSources = new(Git: grant) });
        var access = new NavigationLocalSourceAccess();
        var workspaces = new DevelopmentWorkspaceService(f.F.Paths, f.F.Apps, f.F.Clock, privateSources: access);
        var connections = new UserConnectionService(f.Users, new SourceProviderRegistry([new GitHubSourceProvider(new HttpClient(),
            new ConfigurationBuilder().Build(), f.F.Clock, f.Provider)]), f.F.Clock, new AuditStore(f.F.Paths), f.F.CoreSettings);
        var publications = new PublicationService(f.F.Paths, workspaces, connections, f.F.Apps, f.Users, f.F.Clock, new(f.F.Paths));
        var inspection = new WorkspaceInspectionService(workspaces, f.F.Apps, f.F.Clock, publications);
        var observed = f.Provider.Observed;
        var row = Assert.Single((await inspection.ListAsync("admin", default)).Workspaces);
        Assert.Equal("open", row.PullRequestSummary!.State);
        Assert.True(access.LocalReads > 0);
        Assert.Equal(observed, f.Provider.Observed);
    }

}
