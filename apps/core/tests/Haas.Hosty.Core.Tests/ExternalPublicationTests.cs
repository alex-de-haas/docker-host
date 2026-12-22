using Haas.Hosty.Core;
using Microsoft.Extensions.Configuration;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    private static async Task<(LifecycleFixture F, DevelopmentWorkspaceService Workspaces, PublicationService Service,
        PublicationProviderFixture Provider, DevelopmentWorkspace W, UserDirectoryStore Users, UserConnectionService Connections)> ExternalPublicationFixture(WorkspaceOwner? workspaceOwner = null)
    {
        var (f, _) = await SourceFixtureAsync();
        var owner = workspaceOwner ?? WorkspaceOwner.ForExternal("admin", "oauth:external", "external-pr", "Codex");
        var workspaces = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var w = await workspaces.PrepareAsync(owner, WorkspaceRequest(owner.SessionId) with { SessionPath = null, LeaseId = Guid.NewGuid().ToString() }, default);
        const string repository = "https://github.com/owner/repo.git";
        // Keep the disposable Git ownership valid when projecting its provider URL. Explicit
        // lifecycle evidence now observes this real worktree even while background work is off.
        var repositories = Path.Combine(f.Paths.CoreRoot, "development/repositories");
        var providerRepo = Path.Combine(repositories, DevelopmentWorkspaceService.Hash(repository) + ".git");
        Directory.Move(Path.Combine(repositories, w.RepositoryId + ".git"), providerRepo);
        await RunGitAsync(providerRepo, ["worktree", "repair", w.Path]);
        var repositoryId = DevelopmentWorkspaceService.Hash(repository);
        var id = DevelopmentWorkspaceService.Hash(DevelopmentWorkspaceService.OwnerIdentity(owner) + "\n" + repositoryId);
        var path = Path.Combine(Path.GetDirectoryName(w.Path)!, id);
        var branch = "hosty/session/" + id;
        await RunGitAsync(w.Path, ["branch", "-m", branch]);
        await RunGitAsync(providerRepo, ["update-ref", "-d", DevelopmentWorkspaceService.BranchAllocationRef(w)]);
        await RunGitAsync(providerRepo, ["worktree", "move", w.Path, path]);
        File.Delete(Path.Combine(f.Paths.CoreRoot, "development/workspaces", w.Id + ".json"));
        w = w with { Id = id, Path = path, Branch = branch, BranchNaming = null, Repository = repository, RepositoryId = repositoryId,
            PullRequests = ["https://github.com/owner/repo/pull/42"] };
        await JsonStorage.WriteAsync(Path.Combine(f.Paths.CoreRoot, "development/workspaces", w.Id + ".json"), w);
        var users = new UserDirectoryStore(f.Paths);
        await users.WriteAsync(new(1, [new(owner.UserId, "admin@example.test", "Admin", "host.admin", false, f.Clock.UtcNow, f.Clock.UtcNow)], [], [], [],
            ProviderConnections: [new("connection", owner.UserId, "GitHub", "github", "", "", "42", "owner", "pat", "fixture-secret", null, null, null, f.Clock.UtcNow, null, "connected", "r1")]));
        var provider = new PublicationProviderFixture { Head = w.Observation!.Head! };
        var connections = new UserConnectionService(users, new SourceProviderRegistry([new GitHubSourceProvider(new HttpClient(), new ConfigurationBuilder().Build(), f.Clock, provider)]), f.Clock, new AuditStore(f.Paths), f.CoreSettings);
        return (f, workspaces, new(f.Paths, workspaces, connections, f.Apps, users, f.Clock, new(f.Paths)), provider, w, users, connections);
    }

    [Fact]
    public async Task ExternalPublication_CompletionDoesNotBorrowAnotherOperatorsProviderConnection()
    {
        var f = await ExternalPublicationFixture();
        Assert.Empty(await f.Service.MergedWorkspaceHeadsAsync(f.W.Owner, default, "another-admin"));
        Assert.Equal(0, f.Provider.Observed);
    }

    [Theory]
    [InlineData("open")]
    [InlineData("closed")]
    [InlineData("unavailable")]
    public async Task ExternalPublication_CompletionRequiresEveryLinkedPullRequestToBeMerged(string state)
    {
        var f = await ExternalPublicationFixture();
        f.Provider.State = state;
        var busy = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.CompleteWorkspaceAsync(f.W.Owner, "admin",
            new(Guid.NewGuid().ToString(), 0), default));
        Assert.Equal("workspace_in_use", busy.Code);
        Assert.Equal(0, f.Provider.Observed);
        await f.Workspaces.CommandAsync(f.W.Id, f.W.Owner, "release-lease",
            new(Guid.NewGuid().ToString(), LeaseId: Assert.Single(f.W.Leases)), default);
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.CompleteWorkspaceAsync(f.W.Owner, "admin",
            new(Guid.NewGuid().ToString(), 0), default));
        Assert.Equal("workspace_pr_unverified", error.Code);
        Assert.Equal("in-progress", (await f.Workspaces.WorkflowAsync(f.W.Owner, default)).State);
    }

    [Fact]
    public async Task ExternalPublication_MergedEvidenceAcceptsCanonicalUrlCasingWithoutAcceptingOtherRepositories()
    {
        var f = await ExternalPublicationFixture();
        var w = f.W with { PullRequests = ["https://GITHUB.COM/OWNER/REPO/pull/42"] };
        await JsonStorage.WriteAsync(Path.Combine(f.F.Paths.CoreRoot, "development/workspaces", w.Id + ".json"), w);
        f.Provider.State = "merged"; f.Provider.Complete = true;
        var heads = await f.Service.MergedWorkspaceHeadsAsync(w.Owner, default);
        Assert.Equal(w.Observation!.Head, heads[w.Id]);
        w = w with { PullRequests = ["https://github.com/another/repo/pull/42"] };
        await JsonStorage.WriteAsync(Path.Combine(f.F.Paths.CoreRoot, "development/workspaces", w.Id + ".json"), w);
        Assert.Empty(await f.Service.MergedWorkspaceHeadsAsync(w.Owner, default));
    }

    [Fact]
    public async Task ExternalPublication_RefreshesPersistsAndTracksRemoteHeadWithoutMutations()
    {
        var f = await ExternalPublicationFixture();
        Assert.Null(Assert.Single(await f.Service.ReadExternalReferencesAsync(f.W, "admin", default)).Observation);
        await f.Service.RefreshExternalReferencesAsync(default);
        var result = Assert.Single(await f.Service.ReadExternalReferencesAsync(f.W, "admin", default));
        Assert.Equal("open", result.Observation!.State);
        Assert.Equal("APPROVED", result.Observation.ReviewDecision);
        Assert.Equal("SUCCESS", Assert.Single(result.Observation.Checks!).State);
        Assert.Null(result.Observation.Reviews);
        Assert.Equal(f.Provider.Head, result.PublishedHead);
        var snapshot = await JsonStorage.ReadAsync<ExternalPublicationSnapshot>(Path.Combine(f.F.Paths.CoreRoot, "development/publications/external", f.W.Id + ".json"));
        Assert.Equal(CoreJson.Text(result), CoreJson.Text(Assert.Single(snapshot!.PullRequests)));
        Assert.DoesNotContain("fixture-secret", CoreJson.Text(snapshot));
        Assert.DoesNotContain("private review body", CoreJson.Text(snapshot));
        f.Provider.Head = "new-remote-head";
        f.Provider.State = "merged";
        await f.Service.RefreshExternalReferencesAsync(default);
        result = Assert.Single(await f.Service.ReadExternalReferencesAsync(f.W, "admin", default));
        Assert.Equal("new-remote-head", result.PublishedHead);
        Assert.Equal("merged", result.Observation!.State);
        Assert.Equal(f.W.Observation!.Head, (await f.Workspaces.Read(f.W.Id, f.W.Owner, default)).Observation!.Head);
        Assert.Empty((await f.Service.ListAsync(null, default)).Publications);
        Assert.Equal(0, f.Provider.Created); Assert.Equal(0, f.Provider.Merged);
        await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "merge", new(Guid.NewGuid().ToString()), default));
    }

    [Fact]
    public async Task ExternalPublication_DifferentBranchMetadataNeverBecomesWorkspaceCompletionEvidence()
    {
        var f = await ExternalPublicationFixture();
        f.Provider.ExpectedBranch = "hosty/session/another-task";
        f.Provider.State = "merged";
        f.Provider.Complete = true;
        await f.Service.RefreshExternalReferencesAsync(default);

        var result = Assert.Single(await f.Service.ReadExternalReferencesAsync(f.W, "admin", default));
        Assert.Equal("merged", result.Observation!.State);
        Assert.Equal("SUCCESS", Assert.Single(result.Observation.Checks!).State);
        Assert.False(result.Observation.Complete);
        Assert.Null(result.Observation.Reviews);
        Assert.Empty(await f.Service.MergedWorkspaceHeadsAsync(f.W.Owner, default));
        Assert.Empty((await f.Service.ListAsync(null, default)).Publications);
        Assert.Equal(f.W.Observation!.Head, (await f.Workspaces.Read(f.W.Id, f.W.Owner, default)).Observation!.Head);
        Assert.Equal(0, f.Provider.Created);
        Assert.Equal(0, f.Provider.Merged);
    }

    [Fact]
    public async Task ExternalPublication_LegacySnapshotNeverProjectsCompletionOrPrivateReviewEvidence()
    {
        var f = await ExternalPublicationFixture();
        await f.Service.RefreshExternalReferencesAsync(default);
        var path = Path.Combine(f.F.Paths.CoreRoot, "development/publications/external", f.W.Id + ".json");
        var snapshot = (await JsonStorage.ReadAsync<ExternalPublicationSnapshot>(path))!;
        var previous = Assert.Single(snapshot.PullRequests);
        await JsonStorage.WriteAsync(path, snapshot with { PullRequests = [previous with { Observation = previous.Observation! with {
            Complete = true, Reviews = [new("private-thread", "file.cs", 1, false, ["Private legacy review body"])] } }] });

        var result = Assert.Single(await f.Service.ReadExternalReferencesAsync(f.W, "admin", default));
        Assert.NotNull(result.Observation);
        Assert.False(result.Observation.Complete);
        Assert.Null(result.Observation.Reviews);
        Assert.DoesNotContain("Private legacy review body", CoreJson.Text(result));
    }

    [Theory]
    [InlineData("disconnect")]
    [InlineData("disabled")]
    [InlineData("expired")]
    [InlineData("ambiguous")]
    [InlineData("unavailable")]
    public async Task ExternalPublication_ConnectionOrOwnerLossHidesCachedFacts(string reason)
    {
        var f = await ExternalPublicationFixture();
        await f.Service.RefreshExternalReferencesAsync(default);
        await f.Users.UpdateAsync(s => reason switch {
            "disconnect" => s with { ProviderConnections = [] },
            "disabled" => s with { Users = s.Users.Select(u => u with { Disabled = true }).ToArray() },
            "expired" => s with { ProviderConnections = s.ProviderConnections!.Select(c => c with { ExpiresAt = f.F.Clock.UtcNow.AddMinutes(-1) }).ToArray() },
            "ambiguous" => s with { ProviderConnections = [s.ProviderConnections![0], s.ProviderConnections[0] with { Id = "second" }] },
            _ => s with { ProviderConnections = s.ProviderConnections!.Select(c => c with { Status = "reconnect-required" }).ToArray() }
        });
        Assert.Null(Assert.Single(await f.Service.ReadExternalReferencesAsync(f.W, "admin", default)).Observation);
        Assert.Null(Assert.Single(await f.Service.ReadExternalReferencesAsync(f.W, "another-admin", default)).Observation);
        await f.Service.RefreshExternalReferencesAsync(default);
        Assert.Equal(1, f.Provider.Observed);
    }

    [Fact]
    public async Task ExternalPublication_MultipleReferencesRejectForeignUrlsAndIsolateProviderFailures()
    {
        var f = await ExternalPublicationFixture();
        var w = f.W with { PullRequests = [.. f.W.PullRequests, "https://github.com/owner/repo/pull/43", "https://github.com/foreign/repo/pull/44", "https://evil.test/owner/repo/pull/45", "https://github.com/owner/repo/pull/46?query=1"] };
        await JsonStorage.WriteAsync(Path.Combine(f.F.Paths.CoreRoot, "development/workspaces", w.Id + ".json"), w);
        f.Provider.FailedNumber = 43;
        await f.Service.RefreshExternalReferencesAsync(default);
        var results = await f.Service.ReadExternalReferencesAsync(w, "admin", default);
        Assert.Equal(5, results.Length);
        Assert.Single(results, p => p.Observation is not null);
        Assert.Equal(2, f.Provider.Observed);
        Assert.All(results.Skip(1), p => Assert.NotNull(p.Unavailable));
        // This fixture timestamps provider observations with the wall clock; align the failure attempt.
        f.F.Clock.UtcNow = DateTimeOffset.UtcNow.AddSeconds(1);
        f.Provider.FailedNumber = 42;
        await f.Service.RefreshExternalReferencesAsync(default);
        results = await f.Service.ReadExternalReferencesAsync(w, "admin", default);
        Assert.Null(results[0].Observation);
        Assert.NotNull(results[1].Observation);
    }
    [Fact]
    public async Task ExternalPublication_BoundsEachBatchAndRotatesWithoutDroppingPreviousObservations()
    {
        var f = await ExternalPublicationFixture();
        var w = f.W with { PullRequests = Enumerable.Range(1, 25).Select(n => $"https://github.com/owner/repo/pull/{n}").ToArray() };
        await JsonStorage.WriteAsync(Path.Combine(f.F.Paths.CoreRoot, "development/workspaces", w.Id + ".json"), w);
        await f.Service.RefreshExternalReferencesAsync(default);
        Assert.Equal(10, f.Provider.Observed);
        Assert.Equal(10, (await f.Service.ReadExternalReferencesAsync(w, "admin", default)).Count(p => p.Observation is not null));
        await f.Service.RefreshExternalReferencesAsync(default);
        Assert.Equal(20, f.Provider.ObservedNumbers.Distinct().Count());
        Assert.Equal(20, (await f.Service.ReadExternalReferencesAsync(w, "admin", default)).Count(p => p.Observation is not null));
        await f.Service.RefreshExternalReferencesAsync(default);
        Assert.Equal(30, f.Provider.Observed); Assert.Equal(25, f.Provider.ObservedNumbers.Distinct().Count());
        Assert.All(await f.Service.ReadExternalReferencesAsync(w, "admin", default), p => Assert.NotNull(p.Observation));
    }

    [Fact]
    public async Task ExternalPublication_OverallDeadlineCancelsSlowProviderAndNextCycleAdvances()
    {
        var f = await ExternalPublicationFixture();
        var w = f.W with { PullRequests = ["https://github.com/owner/repo/pull/1", "https://github.com/owner/repo/pull/2"] };
        await JsonStorage.WriteAsync(Path.Combine(f.F.Paths.CoreRoot, "development/workspaces", w.Id + ".json"), w);
        f.Provider.DelayedNumber = 1; f.Provider.ObservationDelay = Timeout.InfiniteTimeSpan;
        await f.Service.RefreshExternalReferencesAsync(default, TimeSpan.FromMilliseconds(250)).WaitAsync(TimeSpan.FromSeconds(3));
        Assert.Equal([1], f.Provider.ObservedNumbers);
        var first = (await f.Service.ReadExternalReferencesAsync(w, "admin", default))[0];
        Assert.Null(first.Observation); Assert.Contains("timed out", first.Unavailable);
        await f.Service.RefreshExternalReferencesAsync(default, TimeSpan.FromMilliseconds(250)).WaitAsync(TimeSpan.FromSeconds(3));
        Assert.Equal(2, f.Provider.ObservedNumbers[1]);
        Assert.NotNull((await f.Service.ReadExternalReferencesAsync(w, "admin", default))[1].Observation);
        using var canceled = new CancellationTokenSource(); canceled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => f.Service.RefreshExternalReferencesAsync(canceled.Token));
    }

    [Theory]
    [InlineData("deleting")]
    [InlineData("deleted")]
    public async Task ExternalPublication_ClosedWorkspaceNeverContactsProvider(string state)
    {
        var f = await ExternalPublicationFixture();
        var workflow = Path.Combine(f.F.Paths.CoreRoot, "development", "workflows", DevelopmentWorkspaceService.Hash(DevelopmentWorkspaceService.OwnerIdentity(f.W.Owner)) + ".json");
        await JsonStorage.WriteAsync(workflow, new WorkspaceWorkflow(state));
        await f.Service.RefreshExternalReferencesAsync(default);
        Assert.Equal(0, f.Provider.Observed);
    }

    [Fact]
    public async Task ExternalPublication_LateProviderResponseDoesNotRecreateDeletedCache()
    {
        var f = await ExternalPublicationFixture();
        var entered = new TaskCompletionSource(); var release = new TaskCompletionSource();
        f.Provider.BeforeObserve = async (_, _) => { entered.SetResult(); await release.Task; };
        var observing = f.Service.RefreshExternalReferencesAsync(default);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
        // Reproduce the final deletion boundary while the provider response is outstanding.
        File.Delete(Path.Combine(f.F.Paths.CoreRoot, "development", "workspaces", f.W.Id + ".json"));
        release.SetResult(); await observing;
        Assert.False(File.Exists(Path.Combine(f.F.Paths.CoreRoot, "development", "publications", "external", f.W.Id + ".json")));
        await f.Service.RefreshExternalReferencesAsync(default);
        Assert.Equal(1, f.Provider.Observed);
    }

    [Fact]
    public async Task ExternalPublication_DeleteDuringBatchSkipsItsRemainingRequests()
    {
        var f = await ExternalPublicationFixture();
        var tree = f.W with { PullRequests = ["https://github.com/owner/repo/pull/41", "https://github.com/owner/repo/pull/42"] };
        await JsonStorage.WriteAsync(Path.Combine(f.F.Paths.CoreRoot, "development", "workspaces", tree.Id + ".json"), tree);
        f.Provider.BeforeObserve = (_, _) => JsonStorage.WriteAsync(Path.Combine(f.F.Paths.CoreRoot, "development", "workflows",
            DevelopmentWorkspaceService.Hash(DevelopmentWorkspaceService.OwnerIdentity(tree.Owner)) + ".json"), new WorkspaceWorkflow("deleted"));
        await f.Service.RefreshExternalReferencesAsync(default);
        Assert.Equal(1, f.Provider.Observed);
        Assert.False(File.Exists(Path.Combine(f.F.Paths.CoreRoot, "development", "publications", "external", tree.Id + ".json")));
    }

}
