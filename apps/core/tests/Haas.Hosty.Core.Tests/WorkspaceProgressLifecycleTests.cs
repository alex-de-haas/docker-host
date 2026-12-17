using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public async Task WorkspaceProgress_UnfinishedStepsWarnWithoutChangingWorkflowOrBlockingCompletion()
    {
        using var f = await DiscardFixtureAsync();
        var service = f.Service;
        var owner = f.Owner;
        var inspection = new WorkspaceInspectionService(service, f.F.Apps, f.F.Clock);
        var initial = await inspection.WorkflowAsync(f.Tree.WorkspaceId, owner.UserId, null, null, default);
        Assert.DoesNotContain("progressWarning", CoreJson.Text(initial));
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressCreate(Guid.NewGuid().ToString(),
            "Deliver a change", [new("D1", "Verify replay"), new("D2", "Update the documentation")]), default);
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressStep(Guid.NewGuid().ToString(),
            "D1", 1, "blocked", "Missing input", "Provide a fixture"), default);

        var observed = await inspection.WorkflowAsync(f.Tree.WorkspaceId, owner.UserId, null, null, default);
        var warning = Assert.IsType<WorkspaceProgressWarning>(observed.ProgressWarning);
        Assert.Equal(2, warning.RemainingSteps);
        Assert.Equal(1, warning.BlockedSteps);
        Assert.Equal(initial.Revision, observed.Revision);
        Assert.Equal(warning, (await service.SessionWorkflowAsync(owner, default)).ProgressWarning);
        Assert.DoesNotContain("Missing input", CoreJson.Text(observed));

        var command = new WorkspaceWorkflowCommand(Guid.NewGuid().ToString(), initial.Revision);
        var result = await inspection.WorkflowAsync(f.Tree.WorkspaceId, owner.UserId, "complete", command, default);
        Assert.Equal("completed", result.State);
        Assert.Equal(warning, result.ProgressWarning);
        Assert.Null((await service.WorkflowAsync(owner, default)).ProgressWarning);
        var restarted = new DevelopmentWorkspaceService(f.F.Paths, f.F.Apps, f.F.Clock);
        Assert.Equal(warning, (await restarted.ObservedWorkflowAsync(owner, default)).ProgressWarning);
        var replay = await restarted.ChangeWorkflowAsync(owner, owner.UserId, "complete", command, new Dictionary<string, string>(), default);
        Assert.Equal(result.Revision, replay.Revision);
        Assert.Equal(warning, replay.ProgressWarning);
    }

    [Fact]
    public async Task WorkspaceProgress_DeletePreviewWarnsAndFinalDeletionClearsOnlyThisAllocation()
    {
        using var f = await DiscardFixtureAsync(external: true);
        var service = f.Service;
        var owner = f.Owner;
        var cleanup = DeleteCleanup(f);
        var id = f.Tree.WorkspaceId;
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressCreate(Guid.NewGuid().ToString(),
            "Deliver a change", [new("D1", "Verify replay")]), default);
        var heads = new Dictionary<string, string>();
        var paused = await service.ChangeWorkflowAsync(owner, owner.UserId, "pause", new(Guid.NewGuid().ToString(), 0), heads, default);
        Assert.Equal("closed", paused.Closure);
        var preview = await cleanup.DeleteDetailsAsync(id, owner.UserId, null, default);
        var warning = Assert.IsType<WorkspaceProgressWarning>(preview.ProgressWarning);
        Assert.Equal(1, warning.RemainingSteps);
        Assert.Equal(warning, paused.ProgressWarning);
        Assert.Contains(warning.Message, preview.Warnings!);
        Assert.Empty(preview.Blockers);
        Assert.Contains("progressWarning", CoreJson.Text(preview));

        var request = new WorkspaceDeleteCommand(Guid.NewGuid().ToString());
        Assert.Equal("removed", (await cleanup.ApplyDeleteAsync(id, owner.UserId, null, request, default)).State);
        Assert.Null(await service.ProgressWarningAsync(owner, default));
        var replacement = await service.PrepareAsync(owner, ExternalPrepare(), default);
        Assert.Equal(id, replacement.WorkspaceId);
        Assert.NotEqual(f.Tree.Id, replacement.Id);
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressCreate(Guid.NewGuid().ToString(),
            "A new goal", [new("D1", "A new task")]), default);
        Assert.Equal("removed", (await cleanup.ApplyDeleteAsync(id, owner.UserId, null, request, default)).State);
        Assert.NotNull(await service.ProgressWarningAsync(owner, default));
    }

    [Fact]
    public async Task WorkspaceProgress_UnreadableMetadataWarnsWithoutPreventingCompletionOrDeletion()
    {
        using var f = await DiscardFixtureAsync();
        var service = f.Service;
        var owner = f.Owner;
        var id = f.Tree.WorkspaceId;
        var cleanup = DeleteCleanup(f);
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressCreate(Guid.NewGuid().ToString(),
            "Deliver a change", [new("D1", "Verify replay")]), default);
        var path = Path.Combine(f.F.Paths.CoreRoot, "development", "progress", id + ".json");
        await File.WriteAllTextAsync(path, "{");
        var status = await service.ObservedWorkflowAsync(owner, default);
        var warning = Assert.IsType<WorkspaceProgressWarning>(status.ProgressWarning);
        Assert.Contains("unavailable", warning.Message);
        var result = await service.ChangeWorkflowAsync(owner, owner.UserId, "complete",
            new(Guid.NewGuid().ToString(), status.Revision), new Dictionary<string, string>(), default);
        Assert.Equal("completed", result.State);
        var preview = await cleanup.DeleteDetailsAsync(id, owner.UserId, null, default);
        Assert.Equal(warning, preview.ProgressWarning);
        Assert.Empty(preview.Blockers);
        var deletion = await cleanup.ApplyDeleteAsync(id, owner.UserId, null, new(Guid.NewGuid().ToString()), default);
        Assert.Equal("removed", deletion.State);
        Assert.False(File.Exists(path));
    }

    [Fact]
    public async Task WorkspaceProgress_ChangingAnAdvisoryDoesNotInvalidateReviewedDiscard()
    {
        using var f = await DiscardFixtureAsync();
        var service = f.Service;
        var owner = f.Owner;
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressCreate(Guid.NewGuid().ToString(),
            "Deliver a change", [new("D1", "Verify replay")]), default);
        var review = await service.PrepareDiscardAsync(owner, owner.UserId, [], default);
        Assert.NotNull(review.ProgressWarning);
        Assert.Empty(review.Blockers);
        await service.ChangeProgressAsync(owner, owner, new WorkspaceProgressStep(Guid.NewGuid().ToString(),
            "D1", 1, "blocked", "Missing input", "Provide a fixture"), default);
        var command = DiscardInput(review);
        await service.AdmitDiscardAsync(owner, owner.UserId, command, [], default);
        Assert.NotNull(await service.ProgressWarningAsync(owner, default));
        await service.FinishDiscardAsync(owner, owner.UserId, command, default);
        Assert.Null(await service.ProgressWarningAsync(owner, default));
    }
}
