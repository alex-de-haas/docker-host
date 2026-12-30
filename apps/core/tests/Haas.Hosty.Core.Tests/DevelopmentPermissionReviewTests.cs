using System.Text.Json.Nodes;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Theory]
    [InlineData("network-access")]
    [InlineData("revision")]
    [InlineData("revocation")]
    public async Task DevelopmentPermissionReview_NativeConsentSurvivesOnlyReviewedAdditions(string change)
    {
        var (f, _, tree, native, selection) = await NativeProviderManifestFixture();
        Assert.Equal("completed", (await f.Service.ExecuteTargetAsync(selection, default)).State);
        const string id = "test.created";
        await EditDevManifest(tree.Path, manifest =>
        {
            manifest["corePermissions"]!.AsArray().Add("apps.install");
            manifest["optionalCorePermissions"]!.AsArray().Add("apps.skills.read");
        });
        await f.Service.ApplyOptionalPermissionsAsync(await f.Service.CreatePermissionPlanAsync(id, default),
            ["apps.logs"], default);
        var service = f.RecreateService(localRuntimeAdapter: native);
        await service.ApplyOptionalPermissionsAsync(await service.CreatePermissionPlanAsync(id, default),
            ["apps.logs", "apps.skills.read"], default);
        // Check the initial change and the next restart with a refreshed execution snapshot.
        for (var restart = 0; restart < 2; restart++)
        {
            await f.RecreateService(localRuntimeAdapter: native).RestartAsync(id);
            Assert.Equal("echo native-provider", native.LastContext!.Manifest.Services[0].Runtime.Command);
            var active = (await f.Apps.GetAppAsync(id))!;
            Assert.Contains("apps.install", active.GrantedCorePermissions!);
            Assert.Contains("apps.skills.read", active.GrantedCorePermissions!);
        }

        switch (change)
        {
            case "network-access":
                await EditDevManifest(tree.Path, manifest => manifest["endpoints"]!.AsArray().Add(new JsonObject {
                    ["key"] = "extra-public", ["service"] = "web", ["port"] = "http", ["protocol"] = "http", ["public"] = true }));
                break;
            case "revision":
                await f.Apps.UpdateAppAsync(id, app => app with { PermissionRevision = "unrelated" });
                break;
            case "revocation":
                await service.ApplyOptionalPermissionsAsync(await service.CreatePermissionPlanAsync(id, default),
                    ["apps.skills.read"], default);
                break;
        }
        var starts = native.StartCount;
        Assert.Equal("dev_review_required", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            f.RecreateService(localRuntimeAdapter: native).RestartAsync(id))).Code);
        Assert.Equal(starts, native.StartCount);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DevelopmentPermissionReview_UsesLiveManifestWithoutRestartAndDropsNewGrantsOnReturn(bool legacy)
    {
        var (f, owner, _, tree, _, _) = await LocalHandoffFixture();
        await AddManifestPackageRuntime(f, tree);
        var package = (await f.Apps.GetAppAsync("test.created"))!;
        // Even a permission known to the package must not become a permanent grant.
        foreach (var root in new[] { Path.GetDirectoryName(package.ManifestPath!)!, tree.Path })
            await EditDevManifest(root, m => m["optionalCorePermissions"] = new JsonArray("apps.logs"));
        var installed = await File.ReadAllTextAsync(package.ManifestPath!);
        if (legacy)
            await ApplyReviewedDev(f.Service, DevRequest("enter", tree.Id), DevActor(owner));
        else
            Assert.Equal("completed", (await SelectManifestTarget(f, owner, tree)).State);
        var starts = f.Adapter.StartCount;
        var stops = f.Adapter.StopCount;
        await EditDevManifest(tree.Path, m =>
        {
            m["corePermissions"] = new JsonArray("apps.read");
            m["optionalCorePermissions"] = new JsonArray("apps.logs", "apps.install");
        });

        var plan = await f.Service.CreatePermissionPlanAsync(package.Id, default);
        Assert.Equal(["apps.read"], plan.Required);
        Assert.Contains("apps.logs", plan.Optional);
        Assert.Empty(plan.Granted);
        await f.Service.ApplyOptionalPermissionsAsync(plan, ["apps.logs"], default);
        var service = f.RecreateService();
        var active = (await f.Apps.GetAppAsync(package.Id))!;
        Assert.Equal(["apps.logs", "apps.read"], active.GrantedCorePermissions);
        Assert.Empty((await service.ObservePermissionsAsync(package.Id, true, default)).MissingRequired);
        Assert.Equal(starts, f.Adapter.StartCount);
        Assert.Equal(stops, f.Adapter.StopCount);
        Assert.Equal(installed, await File.ReadAllTextAsync(package.ManifestPath!));
        Assert.Equal("permission_review_stale", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.ApplyOptionalPermissionsAsync(plan, [], default))).Code);

        if (legacy)
            await ApplyReviewedDev(service, DevRequest("return", accept: true), DevActor(owner));
        else
        {
            await service.RestartAsync(package.Id);
            Assert.Contains("apps.logs", (await f.Apps.GetAppAsync(package.Id))!.GrantedCorePermissions!);
            await ReturnDevelopmentAuthorityToPackage(f, service, owner, tree);
        }
        var restored = (await f.Apps.GetAppAsync(package.Id))!;
        Assert.Empty(restored.GrantedCorePermissions ?? []);
        Assert.Empty(restored.RequiredCorePermissions ?? []);
        Assert.Equal(["apps.logs"], restored.OptionalCorePermissions);
        Assert.Null(restored.DevelopmentPermissions);
    }

    [Fact]
    public async Task DevelopmentPermissionReview_RespectsRevocationAndDoesNotTransferGrantsToAnotherWorkspace()
    {
        var (f, owner, workspaces, tree, _, _) = await LocalHandoffFixture();
        await AddManifestPackageRuntime(f, tree);
        var app = (await f.Apps.GetAppAsync("test.created"))!;
        foreach (var root in new[] { Path.GetDirectoryName(app.ManifestPath!)!, tree.Path })
            await EditDevManifest(root, m => m["optionalCorePermissions"] = new JsonArray("apps.read", "apps.logs"));
        await f.Service.ApplyOptionalPermissionsAsync(await f.Service.CreatePermissionPlanAsync(app.Id, default),
            ["apps.read", "apps.logs"], default);
        var second = await AnotherExecutionTree(f, owner, workspaces, tree);
        Assert.Equal("completed", (await SelectManifestTarget(f, owner, tree)).State);
        await f.Service.ApplyOptionalPermissionsAsync(await f.Service.CreatePermissionPlanAsync(app.Id, default), ["apps.read"], default);
        await f.Service.RestartAsync(app.Id);
        Assert.Equal(["apps.read"], (await f.Apps.GetAppAsync(app.Id))!.GrantedCorePermissions);
        // A later development grant cannot undo the package revocation on Return.
        await f.Service.ApplyOptionalPermissionsAsync(await f.Service.CreatePermissionPlanAsync(app.Id, default),
            ["apps.read", "apps.logs"], default);
        var pending = await f.Service.CreatePermissionPlanAsync(app.Id, default);
        Assert.Equal("completed", (await SelectManifestTarget(f, owner, second)).State);
        Assert.Equal("permission_review_stale", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            f.Service.ApplyOptionalPermissionsAsync(pending, [], default))).Code);
        Assert.Equal(["apps.read"], (await f.Apps.GetAppAsync(app.Id))!.GrantedCorePermissions);
        await ReturnDevelopmentAuthorityToPackage(f, f.RecreateService(), owner, second);
        Assert.Equal(["apps.read"], (await f.Apps.GetAppAsync(app.Id))!.GrantedCorePermissions);
    }

    [Fact]
    public async Task DevelopmentPermissionReview_RejectsChangedSourceInterruptedTransitionAndReentry()
    {
        var (f, owner, _, tree, _, _) = await LocalHandoffFixture();
        await AddManifestPackageRuntime(f, tree);
        await EditDevManifest(tree.Path, m => m["optionalCorePermissions"] = new JsonArray("apps.logs"));
        Assert.Equal("completed", (await SelectManifestTarget(f, owner, tree)).State);
        var app = (await f.Apps.GetAppAsync("test.created"))!;
        var plan = await f.Service.CreatePermissionPlanAsync(app.Id, default);
        var file = Path.Combine(tree.Path, "manifest.json");
        var original = await File.ReadAllTextAsync(file);
        await EditDevManifest(tree.Path, m => m["version"] = "0.9.9");
        Task Apply() => f.Service.ApplyOptionalPermissionsAsync(plan, ["apps.logs"], default);
        Assert.Equal("permission_review_stale", (await Assert.ThrowsAsync<AppLifecycleException>(Apply)).Code);
        await File.WriteAllTextAsync(file, original);
        var op = (await AppDevStore.ReadAsync(f.Paths, app, default))!;
        await AppDevStore.SaveAsync(f.Paths, op with { Phase = "restarting" }, default);
        Assert.Equal("dev_mode_active", (await Assert.ThrowsAsync<AppLifecycleException>(Apply)).Code);
        Assert.Equal("dev_mode_active", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            f.Service.CreatePermissionPlanAsync(app.Id, default))).Code);
        await AppDevStore.SaveAsync(f.Paths, op, default);
        await ReturnDevelopmentAuthorityToPackage(f, f.Service, owner, tree);
        Assert.Equal("permission_review_stale", (await Assert.ThrowsAsync<AppLifecycleException>(Apply)).Code);
        Assert.Equal("completed", (await SelectManifestTarget(f, owner, tree)).State);
        Assert.Equal("permission_review_stale", (await Assert.ThrowsAsync<AppLifecycleException>(Apply)).Code);
        Assert.Empty((await f.Apps.GetAppAsync(app.Id))!.GrantedCorePermissions ?? []);
    }
}
