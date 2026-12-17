using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public async Task WorkspaceProgress_ParallelClaimsAndRecoveryDoNotLoseAnotherSessionsWork()
    {
        var (f, _) = await SourceFixtureAsync();
        var events = new CoreEventHub();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock,
            observationState: new WorkspaceObservationState(events));
        var owner = WorkspaceTestOwner(f);
        var other = owner with { SessionId = "second-session" };
        var tree = await service.PrepareAsync(owner, WorkspaceRequest(), default);
        var before = await service.GetProgressAsync(owner, default);
        var allocation = before.Allocation;
        Assert.Equal(0, before.Revision);
        Assert.Null(before.Progress);
        using var listener = events.Subscribe(owner.UserId, false, workspaces: true);
        var create = new WorkspaceProgressCreate(Guid.NewGuid().ToString(), allocation, "Deliver the workspace change",
            [new("D1", "Build", "Implementation"), new("D2", "Verify", "Acceptance")]);
        await service.ChangeProgressAsync(owner, owner, create, default);
        Assert.True(listener.Reader.TryRead(out var notification));
        Assert.Equal(tree.Id, notification.Data);
        var first = new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D1", 1, "in_progress");
        var second = new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D2", 1, "in_progress");
        await Task.WhenAll(service.ChangeProgressAsync(owner, owner, first, default),
            service.ChangeProgressAsync(owner, other, second, default));
        var parallel = await service.GetProgressAsync(owner, default);
        Assert.Equal(3, parallel.Revision);
        Assert.Equal(owner.SessionId, parallel.Progress!.Steps[0].Actor!.SessionId);
        Assert.Equal(other.SessionId, parallel.Progress.Steps[1].Actor!.SessionId);
        Assert.All(parallel.Progress.Steps, step => Assert.Equal(2, step.Revision));
        var transfer = new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D1", 2, "in_progress");
        Assert.Equal("workspace_step_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.ChangeProgressAsync(owner, other, transfer, default))).Code);
        await service.ChangeProgressAsync(owner, other, transfer with { TakeOver = true }, default);
        Assert.Equal("workspace_revision_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.ChangeProgressAsync(owner, owner, new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D1",
                2, "completed", "Late result"), default))).Code);
        var done = new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D1", 3, "completed", "Build passed at head A");
        await service.ChangeProgressAsync(owner, other, done, default);
        var blocked = new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D2", 2, "blocked", "Fixture missing", "Rebuild the fixture");
        await service.ChangeProgressAsync(owner, other, blocked, default);

        var restarted = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var replay = await restarted.ChangeProgressAsync(owner, owner, create, default);
        Assert.Equal(6, replay.Revision);
        Assert.Equal("Build passed at head A", replay.Progress!.Steps[0].Result);
        Assert.Equal("Rebuild the fixture", replay.Progress.Steps[1].NextAction);
        Assert.Equal(CoreJson.Text(replay), CoreJson.Text(await restarted.ChangeProgressAsync(owner, other, done, default)));
        Assert.Equal("workspace_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            restarted.ChangeProgressAsync(owner, owner, done, default))).Code);
        Assert.Equal("workspace_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            restarted.ChangeProgressAsync(owner, other, done with { Result = "Modified response" }, default))).Code);

        var resume = owner with { SessionId = "new-session" };
        var resumed = await restarted.ChangeProgressAsync(owner, resume,
            new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D2", 3, "in_progress"), default);
        Assert.Equal("Rebuild the fixture", resumed.Progress!.Steps[1].NextAction);
        var verified = await restarted.ChangeProgressAsync(owner, resume,
            new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "D2", 4, "completed", "Fixture rebuilt and tested"), default);
        var closed = await restarted.ChangeProgressAsync(owner, resume,
            new WorkspaceProgressComplete(Guid.NewGuid().ToString(), allocation, verified.Revision, "All checks passed"), default);
        Assert.NotNull(closed.Progress!.CompletedAt);
        Assert.Null(await restarted.ProgressWarningAsync(owner, default));
        var workflow = await restarted.WorkflowAsync(owner, default);
        Assert.Equal("in-progress", workflow.State);
        Assert.Equal(0, workflow.Revision);
        Assert.Equal(tree.SourceStamp, (await restarted.Read(tree.Id, owner, default)).SourceStamp);
        Assert.Empty((await RunGitAsync(tree.Path, ["status", "--porcelain=v1"])).Trim());
    }

    [Fact]
    public async Task WorkspaceProgress_UpsertsAreAtomicAndValidationPreservesEvidence()
    {
        var (f, _) = await SourceFixtureAsync();
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var owner = ExternalOwner();
        await service.PrepareAsync(owner, ExternalPrepare(), default);
        var allocation = (await service.GetProgressAsync(owner, default)).Allocation;
        static string Id() => Guid.NewGuid().ToString();
        Task<WorkspaceProgressView> Send(WorkspaceProgressCommand command)
            => service.ChangeProgressAsync(owner, owner, command, default);
        async Task Fails(WorkspaceProgressCommand command, string code = "progress_invalid")
            => Assert.Equal("workspace_" + code, (await Assert.ThrowsAsync<AppLifecycleException>(() => Send(command))).Code);

        await Fails(new WorkspaceProgressCreate(Id(), allocation, "Empty", []));
        await Fails(new WorkspaceProgressCreate(Id(), allocation, "Duplicate", [new("X", "Step"), new("X", "Repeat")]));
        await Fails(new WorkspaceProgressCreate(Id(), allocation, "Invalid", [new(" ", "Bad ID")]));
        await Fails(new WorkspaceProgressCreate(Id(), allocation, "Invalid", [null!]));
        await Fails(new WorkspaceProgressCreate(Id(), allocation, "Invalid", [new("X", new string('a', 301))]));
        await Fails(new WorkspaceProgressCreate(Id(), allocation, "Invalid", null!));
        var initial = new WorkspaceProgressCreate(Id(), allocation, "Goal", [new("X", "Prepare")]);
        await Send(initial);
        await Fails(initial with { RequestId = Id() }, "progress_exists");
        await Fails(new WorkspaceProgressStep(Id(), allocation, "X", 1, "completed"));
        await Fails(new WorkspaceProgressStep(Id(), allocation, "X", 1, "skipped"));
        await Fails(new WorkspaceProgressStep(Id(), allocation, "X", 1, "waiting_for_input", "Need confirmation"));
        await Fails(new WorkspaceProgressStep(Id(), allocation, "X", 1, "bogus"));
        await Fails(new WorkspaceProgressComplete(Id(), allocation, 1), "progress_incomplete");
        var first = await Send(new WorkspaceProgressStep(Id(), allocation, "X", 1, "completed", "Verified setup"));
        Assert.Null(first.Progress!.Steps[0].Actor!.SessionId);
        await Fails(new WorkspaceProgressUpdate(Id(), allocation, 1, "Stale edit"), "revision_conflict");
        await Fails(new WorkspaceProgressUpdate(Id(), allocation, 2, "New goal", [new("Y", "Test"), new("X", "Replace")]), "step_conflict");
        Assert.Equal(CoreJson.Text(first), CoreJson.Text(await service.GetProgressAsync(owner, default)));
        var added = await Send(new WorkspaceProgressUpdate(Id(), allocation, 2, "Updated goal", [new("Y", "Verify")]));
        Assert.Equal("Verified setup", added.Progress!.Steps[0].Result);
        Assert.Equal(2, added.Progress.Steps.Length);
        await Send(new WorkspaceProgressUpdate(Id(), allocation, 3, Steps: [new("Y", "Check audio", "Optional")]));
        await Fails(new WorkspaceProgressStep(Id(), allocation, "Y", 1, "completed", "Stale test"), "revision_conflict");
        await Send(new WorkspaceProgressStep(Id(), allocation, "Y", 2, "skipped", "Owner excluded audio from the scope"));
        await Fails(new WorkspaceProgressComplete(Id(), allocation, 4), "revision_conflict");
        await Send(new WorkspaceProgressComplete(Id(), allocation, 5));
        var reopened = await Send(new WorkspaceProgressStep(Id(), allocation, "Y", 3, "pending"));
        Assert.Null(reopened.Progress!.CompletedAt);
        Assert.Equal("pending", reopened.Progress.Steps[1].Status);
        Assert.Equal(1, (await service.ProgressWarningAsync(owner, default))!.RemainingSteps);
    }
}
