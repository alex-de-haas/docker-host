using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Theory]
    [InlineData("pending")]
    [InlineData("unknown")]
    public async Task PreviewChecks_RefuseUnreconciledGitOperationAfterRestart(string state)
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var record = Path.Combine(f.Paths.CoreRoot, "development", "workspaces", tree.Id + ".json");
        var saved = await File.ReadAllTextAsync(record);
        await JsonStorage.WriteAsync(record, tree with { Operations = [new(Guid.NewGuid().ToString(), "commit", "args", state, tree.OriginalBase)] });
        var restarted = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var invoked = false;
        Assert.Equal("workspace_busy", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            restarted.WithIdleSourceAsync(owner, () => { invoked = true; return Task.FromResult(true); }, default))).Code);
        Assert.False(invoked);
        await File.WriteAllTextAsync(record, saved);
        Assert.True(await restarted.WithIdleSourceAsync(owner, () => Task.FromResult(true), default));
    }

    [Fact]
    public async Task PreviewChecks_SerializeWithNativeWritersAndRefuseActiveLeases()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var lease = Guid.NewGuid().ToString();
        await service.CommandAsync(tree.Id, owner, "lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        Assert.Equal("workspace_busy", (await Assert.ThrowsAsync<AppLifecycleException>(() => service.WithIdleSourceAsync(owner, () => Task.FromResult(true), default))).Code);
        await service.CommandAsync(tree.Id, owner, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        var entered = new TaskCompletionSource(); var release = new TaskCompletionSource();
        var check = service.WithIdleSourceAsync(owner, async () => { entered.SetResult(); await release.Task; return true; }, default);
        await entered.Task;
        var writer = service.CommandAsync(tree.Id, owner, "lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        Assert.False(writer.IsCompleted);
        release.SetResult(); Assert.True(await check); await writer;
        Assert.Contains(lease, (await service.Read(tree.Id, owner, default)).Leases);
    }
    [Fact]
    public async Task WorkspaceWorkflow_RequiresExplicitCompletionAndSupportsResumeWithoutDeletingPreview()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        Assert.Equal("in-progress", (await service.WorkflowAsync(owner, default)).State);
        var sandbox = Guid.NewGuid().ToString("N");
        await service.SetSandboxConsumerAsync(tree.Id, sandbox, true, default);
        var command = new WorkspaceWorkflowCommand(Guid.NewGuid().ToString(), 0);
        var completed = await service.ChangeWorkflowAsync(owner, "admin", "complete", command, new Dictionary<string, string>(), default);
        Assert.Equal("completed", completed.State);
        Assert.NotNull(completed.CompletedAt);
        Assert.True(Directory.Exists(tree.Path));
        Assert.Contains(sandbox, (await service.Read(tree.Id, owner, default)).SandboxConsumers);
        service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        Assert.Equal(completed.Revision, (await service.ChangeWorkflowAsync(owner, "admin", "complete", command, new Dictionary<string, string>(), default)).Revision);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.PrepareAsync(owner, WorkspaceRequest(), default));
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.CommandAsync(tree.Id, owner, "lease", new(Guid.NewGuid().ToString(), LeaseId: Guid.NewGuid().ToString()), default));
        var resumed = await service.ChangeWorkflowAsync(owner, "admin", "resume", new(Guid.NewGuid().ToString(), 1), new Dictionary<string, string>(), default);
        Assert.Equal("in-progress", resumed.State);
        Assert.Null(resumed.CompletedAt);
        Assert.True(Directory.Exists(tree.Path));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task WorkspaceWorkflow_StopsAndRetainsPreviewsUntilManualResume(bool source)
    {
        using var f = await DiscardFixtureAsync();
        var store = new CoreEnvironmentStore(f.F.Paths);
        var runtime = new ResourceControlRuntime();
        CoreEnvironmentService environments = null!;
        var service = new DevelopmentWorkspaceService(f.F.Paths, f.F.Apps, f.F.Clock, environmentService: () => environments);
        environments = new(store, runtime, f.F.Clock, service);
        var actor = new SandboxActor(f.Owner.UserId);
        var request = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "Retained preview",
            Context: source ? null : new(WorkspaceId: f.Tree.WorkspaceId), WorktreeIds: source ? [f.Tree.Id] : null);
        var child = await environments.CreateAsync(actor, request, default);
        var file = Path.Combine(child.DataRoot!, "fixture.txt");
        await File.WriteAllTextAsync(file, "saved");
        await environments.CommandAsync(actor, child.Id, "start", new(Guid.NewGuid().ToString(), child.Revision), default);
        var command = new WorkspaceWorkflowCommand(Guid.NewGuid().ToString(), 0);
        Task<WorkspaceWorkflow> Complete() => service.ChangeWorkflowAsync(f.Owner, actor.UserId, "complete", command, new Dictionary<string, string>(), default);
        runtime.FailStop = true;
        Assert.Equal("workspace_environment_stop_failed", (await Assert.ThrowsAsync<AppLifecycleException>(Complete)).Code);
        Assert.Equal("in-progress", (await service.WorkflowAsync(f.Owner, default)).State);
        runtime.FailStop = false;
        var completed = await Complete();
        Assert.Equal("completed", completed.State);
        Assert.Equal(1, runtime.Stops);
        var saved = (await store.ReadAsync(child.Id, default))!;
        Assert.Equal("stopped", saved.State);
        Assert.Equal("saved", await File.ReadAllTextAsync(file));
        if (source) Assert.True((await environments.ReadAsync(actor, child.Id, default)).WorkspaceCompleted);
        foreach (var kind in new[] { "start", "restart" })
            await Assert.ThrowsAsync<SandboxException>(() => environments.CommandAsync(actor, child.Id, kind, new(Guid.NewGuid().ToString(), saved.Revision), default));
        var another = request with { RequestId = Guid.NewGuid().ToString() };
        if (source) await Assert.ThrowsAsync<SandboxException>(() => environments.CreateAsync(actor, another, default));
        else await Assert.ThrowsAsync<AppLifecycleException>(() => environments.CreateAsync(actor, another, default));
        Assert.Single(await store.ListAsync(default));
        await service.ChangeWorkflowAsync(f.Owner, actor.UserId, "resume", new(Guid.NewGuid().ToString(), completed.Revision), new Dictionary<string, string>(), default);
        Assert.Equal(1, runtime.Starts);
        await environments.CommandAsync(actor, child.Id, "start", new(Guid.NewGuid().ToString(), saved.Revision), default);
        Assert.Equal(2, runtime.Starts);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WorkspaceWorkflow_StopsParticipantPreviewAndFencesLaunch(bool legacy)
    {
        using var f = await DiscardFixtureAsync();
        var store = new CoreEnvironmentStore(f.F.Paths);
        CoreEnvironmentService environments = null!;
        var service = new DevelopmentWorkspaceService(f.F.Paths, f.F.Apps, f.F.Clock, environmentService: () => environments);
        environments = new(store, new ResourceControlRuntime(), f.F.Clock, service);
        var participant = f.Owner with { SessionId = "review-session" };
        var state = await service.ParticipationAsync(f.Tree.WorkspaceId, f.Owner.UserId, default);
        state = await service.ChangeSessionAsync(state.Id, participant, "attach",
            new(Guid.NewGuid().ToString(), state.Revision, "Review", "/chat/review-session"), default);
        var actor = new SandboxActor(participant.UserId, participant.AppId, participant.Installation);
        var request = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "Participant preview",
            Context: new(SessionId: participant.SessionId));
        var child = await environments.CreateAsync(actor, request, default, operatorApproved: true);
        Assert.Equal(state.Id, child.Context?.WorkspaceId);
        Assert.Equal(child.Id, (await environments.CreateAsync(actor, request, default, operatorApproved: true)).Id);
        if (legacy)
        {
            var old = (await store.ReadAsync(child.Id, default))!;
            Assert.Equal(request.Context, old.Request.Context);
            await store.WriteAsync(old with { SessionWorkspaceId = null }, default);
        }
        else
            await service.ChangeSessionAsync(state.Id, participant, "detach",
                new(Guid.NewGuid().ToString(), state.Revision), default);

        await environments.CommandAsync(actor, child.Id, "start", new(Guid.NewGuid().ToString(), child.Revision), default);
        var completed = await service.ChangeWorkflowAsync(f.Owner, actor.UserId, "complete",
            new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        Assert.Equal("completed", completed.State);
        var saved = (await store.ReadAsync(child.Id, default))!;
        Assert.Equal("stopped", saved.State);
        foreach (var kind in new[] { "start", "restart" })
            Assert.Equal("environment_workspace_closed", (await Assert.ThrowsAsync<SandboxException>(() =>
                environments.CommandAsync(actor, child.Id, kind, new(Guid.NewGuid().ToString(), saved.Revision), default))).Code);
    }

    [Fact]
    public async Task WorkspacePause_RetainedContextOnlyEnvironmentAllowsManualStart()
    {
        using var f = await DiscardFixtureAsync();
        var environments = new CoreEnvironmentService(new(f.F.Paths), new ResourceControlRuntime(), f.F.Clock, f.Service);
        var actor = new SandboxActor(f.Owner.UserId);
        var child = await environments.CreateAsync(actor, new(Guid.NewGuid().ToString(), "Paused preview",
            Context: new(WorkspaceId: f.Tree.WorkspaceId)), default);
        var paused = await f.Service.ChangeWorkflowAsync(f.Owner, actor.UserId, "pause",
            new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        Assert.Equal("closed", paused.Closure);
        var started = await environments.CommandAsync(actor, child.Id, "start",
            new(Guid.NewGuid().ToString(), child.Revision), default);
        Assert.Equal("running", started.State);
    }

    [Fact]
    public async Task WorkspaceWorkflow_RequiresReturningActiveSource()
    {
        using var f = await DiscardFixtureAsync();
        await f.F.Apps.UpdateAppAsync(SourceTestApp, app => app with { SourceState = app.SourceState! with { LocalOverridePath = f.Tree.Path } });
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.ChangeWorkflowAsync(f.Owner, f.Owner.UserId,
            "complete", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default));
        Assert.Equal("workspace_in_use", error.Code);
        Assert.Equal("in-progress", (await f.Service.WorkflowAsync(f.Owner, default)).State);
    }

    [Fact]
    public async Task WorkspaceWorkflow_PreservesDirtyUnmergedAndLeasedWorkAcrossAllRepositories()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var app = (await f.Apps.GetAppAsync(SourceTestApp))!;
        var other = await CreateGitRepositoryAsync(Path.Combine(f.Root, "workflow-other"));
        await f.Apps.UpsertAppAsync(app with { Id = "example.other", SourceState = app.SourceState! with { Repository = other, LocalOverridePath = other } });
        var second = await service.PrepareAsync(owner, WorkspaceRequest() with { AppId = "example.other" }, default);
        Task<WorkspaceWorkflow> Complete() => service.ChangeWorkflowAsync(owner, "admin", "complete", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        await File.WriteAllTextAsync(Path.Combine(second.Path, "README.md"), "unfinished");
        Assert.Equal("workspace_dirty", (await Assert.ThrowsAsync<AppLifecycleException>(Complete)).Code);
        await service.CommandAsync(second.Id, owner, "commit", WorkspaceCommit(second.Observation!.Head!, "unmerged", "README.md"), default);
        Assert.Equal("workspace_unmerged", (await Assert.ThrowsAsync<AppLifecycleException>(Complete)).Code);
        var lease = Guid.NewGuid().ToString();
        await service.CommandAsync(tree.Id, owner, "lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        Assert.Equal("workspace_in_use", (await Assert.ThrowsAsync<AppLifecycleException>(Complete)).Code);
        Assert.True(Directory.Exists(second.Path));
        var expected = await File.ReadAllTextAsync(Path.Combine(second.Path, "README.md"));
        service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        Assert.Equal("in-progress", (await service.WorkflowAsync(owner, default)).State);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ChangeWorkflowAsync(owner, "admin", "delete",
            new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default));
        Assert.True(Directory.Exists(tree.Path));
        Assert.Equal(expected, await File.ReadAllTextAsync(Path.Combine(second.Path, "README.md")));
        Assert.Contains(lease, (await service.Read(tree.Id, owner, default)).Leases);
    }

    [Fact]
    public async Task WorkspaceWorkflow_NewEditsKeepCompletionFencedAndPreventDeletion()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await service.ChangeWorkflowAsync(owner, "admin", "complete", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        await File.WriteAllTextAsync(Path.Combine(tree.Path, "README.md"), "new work");
        await service.ObserveAsync(tree.Id, owner, default);
        var state = await service.WorkflowAsync(owner, default);
        Assert.Equal("completed", state.State);
        Assert.NotNull(state.CompletedAt);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.CommandAsync(tree.Id, owner, "lease",
            new(Guid.NewGuid().ToString(), LeaseId: Guid.NewGuid().ToString()), default));
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ChangeWorkflowAsync(owner, "admin", "delete", new(Guid.NewGuid().ToString(), state.Revision), new Dictionary<string, string>(), default));
        Assert.True(File.Exists(Path.Combine(tree.Path, "README.md")));
    }

    [Fact]
    public async Task WorkspaceWorkflow_InterruptedDeleteRetainsIdentityAndRecoversAfterConsumerRelease()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = WorkspaceTestOwner(f);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var sandbox = Guid.NewGuid().ToString("N");
        await service.SetSandboxConsumerAsync(tree.Id, sandbox, true, default);
        await service.ChangeWorkflowAsync(owner, "admin", "complete", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        var delete = new WorkspaceWorkflowCommand(Guid.NewGuid().ToString(), 1);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ChangeWorkflowAsync(owner, "admin", "delete", delete, new Dictionary<string, string>(), default));
        Assert.True(Directory.Exists(tree.Path));
        service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        Assert.Equal("deleting", (await service.WorkflowAsync(owner, default)).State);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ChangeWorkflowAsync(owner, "admin", "resume", new(Guid.NewGuid().ToString(), 1), new Dictionary<string, string>(), default));
        await service.SetSandboxConsumerAsync(tree.Id, sandbox, false, default);
        var done = await service.ChangeWorkflowAsync(owner, "admin", "delete", delete, new Dictionary<string, string>(), default);
        Assert.Equal("deleted", done.State);
        Assert.False(Directory.Exists(tree.Path));
        Assert.Equal("released", (await service.Read(tree.Id, owner, default)).State);
        Assert.Equal(CoreJson.Text(done), CoreJson.Text(await service.ChangeWorkflowAsync(owner, "admin", "delete", delete, new Dictionary<string, string>(), default)));
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ChangeWorkflowAsync(owner, "admin", "resume", delete, new Dictionary<string, string>(), default));
    }

    [Fact]
    public async Task WorkspaceWorkflow_LegacyReleasedMergedSourceCanBeExplicitlyCompletedAndDeleted()
    {
        var (f, _) = await SourceFixtureAsync(); var owner = WorkspaceTestOwner(f);
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await service.CommandAsync(tree.Id, owner, "cleanup", new(Guid.NewGuid().ToString(), ExpectedHead: tree.Observation!.Head), default);
        Assert.Equal("in-progress", (await service.WorkflowAsync(owner, default)).State);
        var done = await service.ChangeWorkflowAsync(owner, "admin", "complete", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        Assert.Equal("completed", done.State);
        Assert.Equal("deleted", (await service.ChangeWorkflowAsync(owner, "admin", "delete", new(Guid.NewGuid().ToString(), done.Revision), new Dictionary<string, string>(), default)).State);
    }

    [Fact]
    public async Task WorkspaceWorkflow_DeletingFencesContextOnlyResourcesAndRequiresOriginalRequest()
    {
        var (f, _) = await SourceFixtureAsync(); var owner = WorkspaceTestOwner(f);
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        await service.ChangeWorkflowAsync(owner, "admin", "complete", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        var request = new WorkspaceWorkflowCommand(Guid.NewGuid().ToString(), 1);
        await service.ChangeWorkflowAsync(owner, "admin", "delete", request, new Dictionary<string, string>(), default, prepareOnly: true);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ChangeWorkflowAsync(owner, "admin", "delete", new(Guid.NewGuid().ToString(), 1), new Dictionary<string, string>(), default));
        var calls = 0;
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.WithResourceContextAsync(new(owner.UserId), new(WorkspaceId: tree.WorkspaceId), () => Task.FromResult(++calls), default));
        Assert.Equal(0, calls);
        Assert.Equal(1, await service.WithResourceContextAsync(new(owner.UserId), null, () => Task.FromResult(++calls), default));
        await service.ChangeWorkflowAsync(owner, "admin", "delete", request, new Dictionary<string, string>(), default);
    }
}
