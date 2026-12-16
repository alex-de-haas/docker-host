using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task UpdatePlan_RejectsChangedBackupCoverageBeforeAdmissionOrStop(bool enqueue)
    {
        const string id = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new AppInstallRequest(await fixture.WriteManifestAsync("1.0.0")));
        await fixture.Service.StartAsync(id);
        var target = await fixture.WriteManifestAsync("2.0.0");
        var plan = await fixture.Service.CreateUpdatePlanAsync(id, new AppUpdatePlanRequest(target));
        Assert.True(plan.WillCreatePreUpdateBackup);
        await fixture.Apps.UpdateAppAsync(id, current => current with
        {
            Backup = new SettingsBackupPolicy(SettingsBackupPolicy.SettingsOnly, ["settings.json"])
        });

        var request = new AppUpdateApplyRequest(plan.PlanDigest, target);
        var failure = await Assert.ThrowsAsync<AppLifecycleException>(() => enqueue
            ? fixture.Service.EnqueueUpdateAsync(id, request)
            : fixture.Service.ApplyUpdateAsync(id, request));

        Assert.Equal("update_plan_stale", failure.Code);
        Assert.Equal(0, fixture.Adapter.StopCount);
        Assert.Null((await fixture.Service.GetPendingUpdatePlanAsync(id)).Plan);
        var app = await fixture.Apps.GetAppAsync(id);
        Assert.Equal("1.0.0", app?.Version);
        Assert.Equal("running", app?.RuntimeState);
        Assert.NotEqual("updating", app?.OperationStatus);
    }

    [Fact]
    public async Task UpdatePlan_WrongDigestAtDeadlineDoesNotRenewOrReplaceApproval()
    {
        const string id = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new AppInstallRequest(await fixture.WriteManifestAsync("1.0.0")));
        var target = await fixture.WriteManifestAsync("2.0.0");
        var plan = await fixture.Service.CreateUpdatePlanAsync(id, new AppUpdatePlanRequest(target));
        fixture.Clock.UtcNow = fixture.Clock.UtcNow.AddHours(1);

        var mismatch = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.ApplyUpdateAsync(id, new AppUpdateApplyRequest("wrong", target)));
        Assert.Equal("update_plan_digest_mismatch", mismatch.Code);
        Assert.Equal(plan.PlanDigest, (await fixture.Service.GetPendingUpdatePlanAsync(id)).Plan?.PlanDigest);

        fixture.Clock.UtcNow = fixture.Clock.UtcNow.AddTicks(1);
        var expired = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.ApplyUpdateAsync(id, new AppUpdateApplyRequest(plan.PlanDigest, target)));
        Assert.Equal("update_plan_expired", expired.Code);
        Assert.Null((await fixture.Service.GetPendingUpdatePlanAsync(id)).Plan);
    }
}
