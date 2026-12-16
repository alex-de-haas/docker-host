using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    private static WorkspaceOwner WorkspaceTestOwner(LifecycleFixture fixture, string session = "session-one")
        => new("hosty.harness", fixture.Clock.UtcNow, "admin", session);
    private static WorkspacePrepare WorkspaceRequest(string session = "session-one")
        => new(Guid.NewGuid().ToString(), session, SourceTestApp, "/assistant?session=" + session, "main");
    private static WorkspaceCommand WorkspaceCommit(string head, string message, params string[] files)
        => new(Guid.NewGuid().ToString(), head, message, files, "Test Agent", "agent@example.test");

    [Fact]
    public async Task Workspace_SpecificLeaseDoesNotBlockUnrelatedTreeCleanup()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var first = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var other = await service.PrepareAsync(owner with { SessionId = "other" }, WorkspaceRequest("other"), default);
        var lease = Guid.NewGuid().ToString();
        await service.CommandAsync(first.Id, owner, "lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var denied = await Assert.ThrowsAsync<AppLifecycleException>(() => service.CommandAsync(first.Id, owner,
            "cleanup", new(Guid.NewGuid().ToString(), first.Observation!.Head), default));
        Assert.Equal("workspace_in_use", denied.Code);
        var cleaned = await service.CommandAsync(other.Id, null, "cleanup", new(Guid.NewGuid().ToString(), other.Observation!.Head), default);
        Assert.Equal("released", cleaned.State);
        Assert.True(Directory.Exists(first.Path));
    }

    [Fact]
    public async Task Workspace_SandboxConsumerSurvivesOrdinaryLeaseReleaseAndCoreRestart()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var sandbox = Guid.NewGuid().ToString("N");
        await service.SetSandboxConsumerAsync(tree.Id, sandbox, true, default);
        await service.SetSandboxConsumerAsync(tree.Id, sandbox, true, default);
        var released = await service.CommandAsync(tree.Id, owner, "release-lease",
            new(Guid.NewGuid().ToString(), LeaseId: sandbox), default);
        Assert.Equal([sandbox], released.SandboxConsumers);
        service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var denied = await Assert.ThrowsAsync<AppLifecycleException>(() => service.CommandAsync(tree.Id, owner,
            "cleanup", new(Guid.NewGuid().ToString(), released.Observation!.Head), default));
        Assert.Equal("workspace_in_use", denied.Code);
        Assert.True(Directory.Exists(tree.Path));
        // Damaged Git metadata does not prevent releasing a stopped consumer.
        File.Delete(Path.Combine(tree.Path, ".git"));
        await service.SetSandboxConsumerAsync(tree.Id, sandbox, false, default);
        await service.SetSandboxConsumerAsync(tree.Id, sandbox, false, default);
        Assert.Empty((await service.Read(tree.Id, owner, default)).SandboxConsumers);
        Assert.True(Directory.Exists(tree.Path));
    }

    [Fact]
    public async Task Workspace_AllocatesOncePerOwnerAndRepositoryWithoutChangingBaseline()
    {
        var (f, origin) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var repeat = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        Assert.Equal(w.Id, repeat.Id);
        Assert.Equal("active", w.State);
        Assert.Equal("ok", w.Observation!.State);
        Assert.True(File.Exists(Path.Combine(w.Path, ".git")));
        Assert.Equal("source", await File.ReadAllTextAsync(Path.Combine(origin, "README.md")));
        var other = await service.PrepareAsync(owner with { SessionId = "second" }, WorkspaceRequest("second"), default);
        Assert.NotEqual(w.Id, other.Id);
        Assert.Equal(w.RepositoryId, other.RepositoryId);
        Assert.Equal(w.Path, (await service.ObserveAsync(w.Id, owner with { Installation = owner.Installation.AddSeconds(1) }, default)).Path);
        var restart = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        Assert.Equal(w.Id, (await restart.PrepareAsync(owner, WorkspaceRequest(), default)).Id);
    }

    [Theory]
    [InlineData(".", "")]
    [InlineData("../..", "apps/notes")]
    public async Task Workspace_RelativeRepositoryUsesInstalledSourceRoot(string repository, string subpath)
    {
        var f = await LifecycleFixture.CreateAsync();
        var origin = await CreateGitRepositoryAsync(f.Root);
        var manifestDirectory = Path.Combine(origin, subpath);
        Directory.CreateDirectory(manifestDirectory);
        var manifest = Path.Combine(manifestDirectory, "manifest.json");
        File.Copy(await f.WriteManifestAsync("1.0.0", sourceRepository: repository), manifest);
        await f.Service.InstallAsync(new AppInstallRequest(manifest));
        var before = (await f.Apps.GetAppAsync(SourceTestApp))!;
        Assert.Equal(repository, before.SourceState!.Repository);
        Assert.Equal(origin, before.SourceState.LocalOverridePath);
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var w = await service.PrepareAsync(WorkspaceTestOwner(f), WorkspaceRequest(), default);
        Assert.Equal("ok", w.Observation!.State);
        Assert.Equal((await RunGitAsync(origin, ["rev-parse", "HEAD"])).Trim(), w.OriginalBase);
        Assert.Equal("source", await File.ReadAllTextAsync(Path.Combine(w.Path, "README.md")));
        Assert.Equal(before.SourceState, (await f.Apps.GetAppAsync(SourceTestApp))!.SourceState);
        await File.WriteAllTextAsync(Path.Combine(w.Path, "README.md"), "workspace only");
        Assert.Equal("source", await File.ReadAllTextAsync(Path.Combine(origin, "README.md")));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Workspace_FileUrlAndAbsolutePathShareRepositoryBinding(bool fileUrlFirst)
    {
        var f = await LifecycleFixture.CreateAsync();
        var origin = await CreateGitRepositoryAsync(Path.Combine(f.Root, "source with spaces"));
        var fileUrl = new Uri(origin).AbsoluteUri;
        await f.Service.InstallAsync(new AppInstallRequest(await f.WriteManifestAsync("1.0.0", sourceRepository: fileUrlFirst ? fileUrl : origin)));
        var app = (await f.Apps.GetAppAsync(SourceTestApp))!;
        const string sibling = "com.example.sibling";
        await f.Apps.UpsertAppAsync(app with { Id = sibling, SourceState = app.SourceState! with { Repository = fileUrlFirst ? origin : fileUrl } });
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var first = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var second = await service.PrepareAsync(owner, WorkspaceRequest() with { AppId = sibling }, default);
        Assert.Equal(first.Id, second.Id);
        Assert.Equal(first.Path, second.Path);
        Assert.Equal(2, second.Apps.Length);
        Assert.Single((await service.ListAsync(owner, true, default)).Workspaces);
        Assert.Equal("source", await File.ReadAllTextAsync(Path.Combine(first.Path, "README.md")));
    }

    [Fact]
    public async Task Workspace_RelativeRepositoryWithoutResolvedRootFailsClosed()
    {
        var (f, _) = await SourceFixtureAsync();
        await f.Apps.UpdateAppAsync(SourceTestApp, app => app with
        {
            SourceState = app.SourceState! with { Repository = ".", LocalOverridePath = null },
        });
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() => service.PrepareAsync(WorkspaceTestOwner(f), WorkspaceRequest(), default));
        Assert.Equal("workspace_source_missing", error.Code);
        Assert.Empty((await service.ListAsync(null, true, default)).Workspaces);
    }

    [Fact]
    public async Task Workspace_CommitReplayKeepsSessionDiffAndSeesExternalCommits()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await File.WriteAllTextAsync(Path.Combine(w.Path, "README.md"), "changed\n");
        await File.WriteAllTextAsync(Path.Combine(w.Path, "untracked.txt"), "keep\n");
        var request = WorkspaceCommit(w.OriginalBase, "feat: edit\n\nCo-Authored-By: Test Agent <agent@example.test>", "README.md");
        w = await service.CommandAsync(w.Id, owner, "commit", request, default);
        Assert.Equal("succeeded", w.Operations.Last().State);
        Assert.NotEqual(w.OriginalBase, w.Observation!.Head);
        Assert.Equal("untracked.txt", Assert.Single(w.Observation.Local!.Files).Path);
        var diff = await service.DiffAsync(w.Id, owner, new("README.md"), default);
        Assert.Contains("+changed", diff.Combined);
        var repeated = await service.CommandAsync(w.Id, owner, "commit", request, default);
        Assert.Equal(w.Observation.Head, repeated.Observation!.Head);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.CommandAsync(w.Id, owner, "commit", request with { Message = "different" }, default));
        await RunGitAsync(w.Path, ["-c", "user.name=Operator", "-c", "user.email=operator@example.test", "add", "untracked.txt"]);
        await RunGitAsync(w.Path, ["-c", "user.name=Operator", "-c", "user.email=operator@example.test", "commit", "-m", "manual commit"]);
        var observed = await service.ObserveAsync(w.Id, owner, default);
        Assert.NotEqual(w.Observation.Head, observed.Observation!.Head);
        Assert.Equal(w.Operations.Length, observed.Operations.Length);
        Assert.Contains("README.md", observed.Observation.SessionFiles!);
        Assert.Contains("untracked.txt", observed.Observation.SessionFiles!);
    }

    [Fact]
    public async Task Workspace_CleanupProtectsLeasesDirtyAndUnmergedWorkThenReplaysRelease()
    {
        var (f, origin) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var lease = Guid.NewGuid().ToString();
        var w = await service.PrepareAsync(owner, WorkspaceRequest() with { LeaseId = lease }, default);
        Task<DevelopmentWorkspace> Cleanup() => service.CommandAsync(w.Id, owner, "cleanup", new(Guid.NewGuid().ToString(), w.Observation!.Head), default);
        Assert.Equal("workspace_in_use", (await Assert.ThrowsAsync<AppLifecycleException>(Cleanup)).Code);
        await service.CommandAsync(w.Id, owner, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        await File.WriteAllTextAsync(Path.Combine(w.Path, "README.md"), "feature\n");
        Assert.Equal("workspace_dirty", (await Assert.ThrowsAsync<AppLifecycleException>(Cleanup)).Code);
        w = await service.CommandAsync(w.Id, owner, "commit", WorkspaceCommit(w.OriginalBase, "feat: feature", "README.md"), default);
        Assert.Equal("workspace_unmerged", (await Assert.ThrowsAsync<AppLifecycleException>(Cleanup)).Code);
        await RunGitAsync(origin, ["fetch", w.Path, w.Branch]);
        await RunGitAsync(origin, ["merge", "--ff-only", "FETCH_HEAD"]);
        var cleanup = new WorkspaceCommand(Guid.NewGuid().ToString(), w.Observation!.Head);
        var released = await service.CommandAsync(w.Id, owner, "cleanup", cleanup, default);
        Assert.Equal("released", released.State);
        Assert.False(Directory.Exists(w.Path));
        Assert.True(Directory.Exists(origin));
        Assert.Empty((await service.ListAsync(null, false, default)).Workspaces);
        Assert.Equal("released", (await new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock).CommandAsync(w.Id, owner, "cleanup", cleanup, default)).State);
    }

    [Fact]
    public async Task Workspace_FreshBaseAndExistingBaseAreDistinctAndFetchFailureDoesNotFallback()
    {
        var (f, origin) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var first = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await File.WriteAllTextAsync(Path.Combine(origin, "README.md"), "new target\n");
        await RunGitAsync(origin, ["add", "."]);
        await RunGitAsync(origin, ["-c", "user.name=Test Agent", "-c", "user.email=agent@example.test", "commit", "-m", "new target"]);
        var second = await service.PrepareAsync(owner with { SessionId = "second" }, WorkspaceRequest("second"), default);
        Assert.NotEqual(first.OriginalBase, second.OriginalBase);
        Assert.Equal(first.OriginalBase, (await service.PrepareAsync(owner, WorkspaceRequest(), default)).OriginalBase);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.PrepareAsync(owner with { SessionId = "third" }, WorkspaceRequest("third") with { TargetBranch = "missing" }, default));
        Assert.Equal(2, (await service.ListAsync(null, false, default)).Workspaces.Length);
    }

    [Fact]
    public async Task Workspace_ExplicitMergeReportsConflictsAndAbortRestoresHead()
    {
        var (f, origin) = await SourceFixtureAsync(shortPaths: true);
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await File.WriteAllTextAsync(Path.Combine(w.Path, "README.md"), "session\n");
        w = await service.CommandAsync(w.Id, owner, "commit", WorkspaceCommit(w.OriginalBase, "feat: session", "README.md"), default);
        await File.WriteAllTextAsync(Path.Combine(origin, "README.md"), "target\n");
        await RunGitAsync(origin, ["add", "."]); await RunGitAsync(origin, ["-c", "user.name=Test Agent", "-c", "user.email=agent@example.test", "commit", "-m", "target"]);
        var head = w.Observation!.Head;
        w = await service.CommandAsync(w.Id, owner, "merge", WorkspaceCommit(head!, "Merge main"), default);
        var merge = Assert.Single(w.Operations, operation => operation.Kind == "merge");
        Assert.Equal("conflict", merge.State);
        Assert.Equal(new[] { "README.md" }, merge.MergeConflict!.Paths);
        Assert.False(merge.MergeConflict.Truncated);
        Assert.True(w.Observation!.Conflict);
        w = await service.CommandAsync(w.Id, owner, "abort-merge", new(Guid.NewGuid().ToString(), head), default);
        Assert.False(w.Observation!.Conflict);
        Assert.Equal(head, w.Observation.Head);
        Assert.Empty(w.Observation.Local!.Files);
        Assert.DoesNotContain(w.Operations, operation => operation.State is "pending" or "unknown" or "conflict");
        var aborted = Assert.Single(w.Operations, operation => operation.Kind == "merge");
        Assert.Equal(merge.Id, aborted.Id);
        Assert.Equal("failed", aborted.State);
        Assert.Equal(new[] { "README.md" }, aborted.MergeConflict!.Paths);
    }

    [Theory]
    [InlineData(true, null)]
    [InlineData(false, null)]
    [InlineData(true, "pending")]
    [InlineData(true, "conflict")]
    public async Task Workspace_NativeMergeResolutionReconcilesOnlyProvenAncestry(bool complete, string? oldState)
    {
        var (f, origin) = await SourceFixtureAsync(shortPaths: true);
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest() with { SessionPath = null }, default);
        await File.WriteAllTextAsync(Path.Combine(tree.Path, "README.md"), "workspace change\n");
        tree = await service.CommandAsync(tree.Id, owner, "commit", WorkspaceCommit(tree.OriginalBase, "workspace", "README.md"), default);
        await File.WriteAllTextAsync(Path.Combine(origin, "README.md"), "target change\n");
        await RunGitAsync(origin, ["add", "."]);
        await RunGitAsync(origin, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "target"]);
        var input = WorkspaceCommit(tree.Observation!.Head!, "Merge target");
        tree = await service.CommandAsync(tree.Id, owner, "merge", input, default);
        var pending = tree.Operations.Last();
        Assert.Equal("conflict", pending.State);
        Assert.Equal(new[] { "README.md" }, pending.MergeConflict!.Paths);
        if (oldState is not null)
        {
            var retained = tree with { Operations = [.. tree.Operations[..^1], pending with { State = oldState, MergeConflict = null }] };
            await JsonStorage.WriteAsync(Path.Combine(f.Paths.CoreRoot, "development/workspaces", tree.Id + ".json"), retained);
            service = new(f.Paths, f.Apps, f.Clock);
            if (oldState == "pending")
            {
                tree = await service.CommandAsync(tree.Id, owner, "merge", input, default);
                Assert.Equal("conflict", tree.Operations.Last().State);
                Assert.Equal(new[] { "README.md" }, tree.Operations.Last().MergeConflict!.Paths);
            }
        }
        if (complete)
        {
            await File.WriteAllTextAsync(Path.Combine(tree.Path, "README.md"), "resolved change\n");
            await RunGitAsync(tree.Path, ["add", "README.md"]);
            await RunGitAsync(tree.Path, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--no-edit"]);
            // Further uncommitted work must remain untouched by reconciliation.
            await File.WriteAllTextAsync(Path.Combine(tree.Path, "later.txt"), "preserve this\n");
        }
        else await RunGitAsync(tree.Path, ["merge", "--abort"]);
        service = new(f.Paths, f.Apps, f.Clock);
        tree = await service.ObserveAsync(tree.Id, owner, default);
        Assert.False(tree.Observation!.Conflict);
        Assert.Equal(complete ? "succeeded" : "unknown", tree.Operations.Last().State);
        Assert.Equal(complete ? pending.ResultHead : tree.OriginalBase, tree.IntegrationBase);
        var head = tree.Observation.Head;
        tree = await service.CommandAsync(tree.Id, owner, "merge", input, default);
        Assert.Equal(head, tree.Observation!.Head);
        var resolved = Assert.Single(tree.Operations, operation => operation.Id == input.RequestId);
        Assert.Equal(pending.Fingerprint, resolved.Fingerprint);
        Assert.Equal(oldState == "conflict" ? null : new[] { "README.md" }, resolved.MergeConflict!.Paths);
        if (complete) Assert.Equal("preserve this\n", await File.ReadAllTextAsync(Path.Combine(tree.Path, "later.txt")));
    }

    [Fact]
    public async Task Workspace_ConcurrentMonorepoRequestsReuseSourceAndRejectChangedRequest()
    {
        var (f, _) = await SourceFixtureAsync();
        var app = (await f.Apps.GetAppAsync(SourceTestApp))!;
        const string sibling = "com.example.sibling";
        await f.Apps.UpsertAppAsync(app with { Id = sibling, SourceState = app.SourceState! with { ManifestSubpath = "apps/sibling" } });
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var request = WorkspaceRequest();
        var both = await Task.WhenAll(service.PrepareAsync(owner, request, default), service.PrepareAsync(owner, request, default));
        Assert.Equal(both[0].Id, both[1].Id);
        var attached = await service.PrepareAsync(owner, WorkspaceRequest() with { AppId = sibling }, default);
        Assert.Equal(both[0].Id, attached.Id);
        Assert.Equal(2, attached.Apps.Length);
        Assert.Equal("apps/sibling", attached.Apps.Single(a => a.AppId == sibling).Subpath);
        Assert.Equal("workspace_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() => service.PrepareAsync(owner, request with { SessionPath = "/different" }, default))).Code);
        await f.Apps.UpdateAppAsync(SourceTestApp, current => current with { InstalledAt = current.InstalledAt.AddSeconds(1) });
        Assert.Equal("workspace_app_reinstalled", (await Assert.ThrowsAsync<AppLifecycleException>(() => service.PrepareAsync(owner, request, default))).Code);
    }

    [Fact]
    public async Task Workspace_RecoversCommitIntentWithoutReplayingAndFailsClosedOnMissingSource()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await File.WriteAllTextAsync(Path.Combine(w.Path, "README.md"), "persisted change");
        var command = WorkspaceCommit(w.OriginalBase, "feat: persisted", "README.md");
        w = await service.CommandAsync(w.Id, owner, "commit", command, default);
        var committed = w.Observation!.Head;
        var op = w.Operations.Last();
        var record = Path.Combine(f.Paths.CoreRoot, "development", "workspaces", w.Id + ".json");
        await JsonStorage.WriteAsync(record, w with { Operations = w.Operations.Select(o => o.Id == op.Id ? o with { State = "pending" } : o).ToArray() });
        var restarted = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var recovered = await restarted.CommandAsync(w.Id, owner, "commit", command, default);
        Assert.Equal("succeeded", recovered.Operations.Last().State);
        Assert.Equal(committed, recovered.Observation!.Head);
        Assert.Equal("workspace_stale_head", (await Assert.ThrowsAsync<AppLifecycleException>(() => restarted.CommandAsync(w.Id, owner, "commit", command with { RequestId = Guid.NewGuid().ToString() }, default))).Code);
        Directory.Move(w.Path, w.Path + "-temporarily-missing");
        Assert.Equal("unavailable", (await restarted.ObserveAsync(w.Id, owner, default)).Observation!.State);
        Assert.Equal("workspace_unavailable", (await Assert.ThrowsAsync<AppLifecycleException>(() => restarted.CommandAsync(w.Id, owner, "cleanup", new(Guid.NewGuid().ToString(), committed), default))).Code);
    }

    [Fact]
    public async Task Workspace_PartialCleanupRecoversAfterWorktreeRemoval()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var command = new WorkspaceCommand(Guid.NewGuid().ToString(), w.OriginalBase);
        var op = new WorkspaceOperation(command.RequestId, "cleanup", DevelopmentWorkspaceService.Hash(CoreJson.Text(command)), "pending", w.OriginalBase);
        var record = Path.Combine(f.Paths.CoreRoot, "development", "workspaces", w.Id + ".json");
        await JsonStorage.WriteAsync(record, w with { State = "releasing", Operations = [.. w.Operations, op] });
        var repo = Path.Combine(f.Paths.CoreRoot, "development", "repositories", w.RepositoryId + ".git");
        await RunGitAsync(repo, ["worktree", "remove", w.Path]);
        var recovered = await new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock).CommandAsync(w.Id, owner, "cleanup", command, default);
        Assert.Equal("released", recovered.State);
    }

    [Fact]
    public async Task Workspace_CoreManagedAppKeepsItsRuntimeAndRunningConsumersPreventCleanup()
    {
        var f = await LifecycleFixture.CreateAsync();
        var appId = await InstallDevelopmentSourceAppAsync(f, development: true);
        var origin = await CreateGitRepositoryAsync(f.Root);
        File.Copy((await f.Apps.GetAppAsync(appId))!.ManifestPath!, Path.Combine(origin, "manifest.json"));
        await RunGitAsync(origin, ["add", "manifest.json"]);
        await RunGitAsync(origin, ["-c", "user.name=Hosty Test", "-c", "user.email=hosty@example.test", "commit", "-m", "Add runtime contract"]);
        await f.Sources.SetLocalOverrideAsync(appId, new(origin));
        await f.Apps.UpdateAppAsync(appId, app => app with { SourceState = app.SourceState! with { Repository = origin, ManifestSubpath = null } });
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock, f.LocalProcesses);
        var owner = WorkspaceTestOwner(f);
        try
        {
            await f.Service.StartAsync(appId);
            var process = f.LocalProcesses.Get(appId, "app");
            Assert.NotNull(process);
            var pid = process.Process.Id;
            var before = (await f.Apps.GetAppAsync(appId))!;
            var w = await service.PrepareAsync(owner, WorkspaceRequest() with { AppId = appId }, default);
            Assert.Equal(pid, f.LocalProcesses.Get(appId, "app")!.Process.Id);
            var after = (await f.Apps.GetAppAsync(appId))!;
            Assert.Equal(before.SelectedRuntime, after.SelectedRuntime);
            Assert.Equal(before.SourceState, after.SourceState);
            await File.WriteAllTextAsync(Path.Combine(w.Path, "README.md"), "workspace only");
            Assert.Equal("source", await File.ReadAllTextAsync(Path.Combine(origin, "README.md")));
            await RunGitAsync(w.Path, ["restore", "README.md"]);
            // Existing explicit source overrides can select a worktree. They are not a test runtime:
            // the same app/data identity remains, and even a stopped selected override blocks cleanup.
            await f.Service.StopAsync(appId);
            await f.Sources.SetLocalOverrideAsync(appId, new(w.Path));
            await f.Service.StartAsync(appId);
            Assert.True(DevelopmentWorkspaceService.IsUnder(w.Path, f.LocalProcesses.Get(appId, "app")!.WorkingDirectory));
            await f.Sources.SetLocalOverrideAsync(appId, new(origin)); // The old live process still owns its cwd.
            Assert.Equal("workspace_in_use", (await Assert.ThrowsAsync<AppLifecycleException>(() => service.CommandAsync(w.Id, owner, "cleanup", new(Guid.NewGuid().ToString(), w.OriginalBase), default))).Code);
            await f.Service.StopAsync(appId);
            Assert.Equal("released", (await service.CommandAsync(w.Id, owner, "cleanup", new(Guid.NewGuid().ToString(), w.OriginalBase), default)).State);
        }
        finally { await f.Service.StopAsync(appId); }
    }

    [Fact]
    public async Task Workspace_DiffFormatFollowsCurrentGitStateInsteadOfEarlierInventory()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        const string contents = "diff --git a/example b/example\n--- a/example\n+++ b/example\n@@ -1 +1 @@\n-old\n+new\n";
        await File.WriteAllTextAsync(Path.Combine(w.Path, "new.patch"), contents);
        var inventory = await service.ObserveAsync(w.Id, owner, default);
        Assert.Equal("??", Assert.Single(inventory.Observation!.Local!.Files).Status);
        await RunGitAsync(w.Path, ["add", "new.patch"]);
        var staged = await service.DiffAsync(w.Id, owner, new("new.patch", "local"), default);
        Assert.Equal("patch", staged.ContentKind);
        Assert.Contains("+diff --git", staged.Combined);
        inventory = await service.ObserveAsync(w.Id, owner, default);
        Assert.Contains("A", Assert.Single(inventory.Observation!.Local!.Files).Status);
        await RunGitAsync(w.Path, ["reset", "HEAD", "--", "new.patch"]);
        var untracked = await service.DiffAsync(w.Id, owner, new("new.patch", "local"), default);
        Assert.Equal("text", untracked.ContentKind);
        Assert.Equal(contents, untracked.Combined);
        Assert.Equal("patch", (await service.DiffAsync(w.Id, owner, new("new.patch"), default)).ContentKind);
        Assert.Equal(contents, await File.ReadAllTextAsync(Path.Combine(w.Path, "new.patch")));
    }

    [Fact]
    public async Task Workspace_FullDiffHandlesCommittedDeletionThenUntrackedRecreationAndNewFiles()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        File.Delete(Path.Combine(w.Path, "README.md"));
        w = await service.CommandAsync(w.Id, owner, "commit", WorkspaceCommit(w.OriginalBase, "feat: remove", "README.md"), default);
        await File.WriteAllTextAsync(Path.Combine(w.Path, "README.md"), "recreated");
        var diff = await service.DiffAsync(w.Id, owner, new("README.md"), default);
        Assert.Contains("-source", diff.Combined);
        Assert.Contains("+recreated", diff.Combined);
        await File.WriteAllTextAsync(Path.Combine(w.Path, "new.txt"), "new file");
        diff = await service.DiffAsync(w.Id, owner, new("new.txt"), default);
        Assert.Contains("+new file", diff.Combined);
        var status = await service.ObserveAsync(w.Id, owner, default);
        Assert.All(status.Observation!.Local!.Files, file => Assert.Equal("??", file.Status));
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.DiffAsync(w.Id, owner, new("../README.md"), default));
    }

    [Fact]
    public async Task Workspace_CleanupChecksLiveDockerMountsAfterSourceSelectionChanges()
    {
        var (f, _) = await SourceFixtureAsync();
        var docker = new WorkspaceDockerRunner();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock, docker: docker);
        var owner = WorkspaceTestOwner(f);
        var w = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await f.Apps.UpdateAppAsync(SourceTestApp, app => app with { RuntimeState = "running" });
        docker.Source = w.Path;
        Task<DevelopmentWorkspace> Cleanup() => service.CommandAsync(w.Id, owner, "cleanup", new(Guid.NewGuid().ToString(), w.OriginalBase), default);
        Assert.Equal("workspace_in_use", (await Assert.ThrowsAsync<AppLifecycleException>(Cleanup)).Code);
        docker.Unavailable = true;
        Assert.Equal("workspace_consumer_unavailable", (await Assert.ThrowsAsync<AppLifecycleException>(Cleanup)).Code);
        Assert.True(Directory.Exists(w.Path));
        docker.Unavailable = false; docker.Source = null;
        Assert.Equal("released", (await Cleanup()).State);
    }
    [Fact]
    public async Task EnvironmentFromWorkspace_ValidatesSelectionAndRetainsAssistantOwnership()
    {
        var (f, _) = await SourceFixtureAsync();
        var workspaces = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var tree = await workspaces.PrepareAsync(WorkspaceTestOwner(f), WorkspaceRequest(), default);
        var inspection = new WorkspaceInspectionService(workspaces, f.Apps, f.Clock);
        var environments = new CoreEnvironmentService(new(f.Paths), null!, f.Clock, workspaces, inspection);
        var actor = new SandboxActor("admin", null, null);
        var input = new CoreEnvironmentWorkspaceCreate(Guid.NewGuid().ToString(), "Workspace QA", tree.WorkspaceId, [tree.Id]);
        var item = await environments.CreateFromWorkspaceAsync(actor, input, default);
        Assert.Equal(tree.Owner.AppId, (await new CoreEnvironmentStore(f.Paths).ReadAsync(item.Id, default))!.Owner.AppId);
        Assert.Equal(tree.Owner.SessionId, item.Context!.SessionId);
        Assert.Equal(tree.WorkspaceId, item.Context.WorkspaceId);
        Assert.Equal(item.Id, (await environments.CreateFromWorkspaceAsync(actor, input, default)).Id);
        Assert.Contains(item.Id, (await workspaces.Read(tree.Id, null, default)).SandboxConsumers!);
        await Assert.ThrowsAsync<AppLifecycleException>(() => environments.CreateFromWorkspaceAsync(actor,
            input with { RequestId = Guid.NewGuid().ToString(), WorkspaceId = "another" }, default));
        foreach (var project in new[] { "../Core.csproj", "/tmp/Core.csproj", "apps/../Core.csproj" })
            await Assert.ThrowsAsync<SandboxException>(() => environments.CreateFromWorkspaceAsync(actor,
                input with { RequestId = Guid.NewGuid().ToString(), CoreWorktreeId = tree.Id, CoreProject = project }, default));
        await Assert.ThrowsAsync<SandboxException>(() => environments.CreateFromWorkspaceAsync(actor,
            input with { RequestId = Guid.NewGuid().ToString(), CoreWorktreeId = "unselected", CoreProject = "Core.csproj" }, default));
    }
    private sealed class WorkspaceDockerRunner : IDockerCommandRunner
    {
        public string? Source { get; set; }
        public bool Unavailable { get; set; }
        public Task<DockerCommandResult> RunAsync(IReadOnlyList<string> args, IReadOnlyDictionary<string, string>? environment = null, CancellationToken cancellationToken = default)
        {
            if (Unavailable) throw new DockerUnavailableException("offline");
            return Task.FromResult(new DockerCommandResult(0, args[0] == "ps" ? "abc123\t" :
                System.Text.Json.JsonSerializer.Serialize(Source is null ? Array.Empty<object>() : new object[] { new { Source } }), ""));
        }
    }
}
