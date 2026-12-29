using Haas.Hosty.Core;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Haas.Hosty.Core.Tests;

public sealed class CoreEnvironmentTests
{
    [Theory]
    [InlineData("start")]
    [InlineData("restart")]
    public async Task McpLaunch_ReportsPendingAndKeepsOnePostAliveWhileInventoryRemainsReadable(string action)
    {
        using var f = new Fixture();
        await using var child = TestChild();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var posts = 0;
        var path = $"/api/apps/example.widget/{action}";
        child.MapPost(path, async (HttpContext http) =>
        {
            Interlocked.Increment(ref posts);
            started.TrySetResult();
            await finish.Task.WaitAsync(http.RequestAborted);
            return action == "start" ? Results.Text("""{"result":"started"}""", "application/json")
                : Results.Text("""{"code":"launch_failed"}""", "application/json", statusCode: 409);
        });
        child.MapGet("/api/apps", () => Results.Json(new
        {
            apps = new[] { new { id = "example.widget", launchProgress = new
            {
                stage = !finish.Task.IsCompleted ? "building" : action == "start" ? "ready" : "failed"
            } } }
        }));
        var id = await f.ConnectAsync(child);
        var access = new CoreEnvironmentAccess(f.Store, f.Service);
        var gate = f.Service.Gate(id);
        using var caller = new CancellationTokenSource();
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var launch = new CoreEnvironmentApiRequest("POST", path);
        var inventory = new CoreEnvironmentApiRequest("GET", "/api/apps");
        async Task<string?> Stage()
        {
            var result = await access.SendMcpAsync(f.Actor, id, inventory, limit.Token);
            return result.Body!.Value.GetProperty("apps")[0].GetProperty("launchProgress").GetProperty("stage").GetString();
        }
        try
        {
            var pending = await access.SendMcpAsync(f.Actor, id, launch, caller.Token, TimeSpan.Zero).WaitAsync(limit.Token);
            Assert.Equal(202, pending.Status);
            Assert.Equal("pending", pending.Body!.Value.GetProperty("state").GetString());
            caller.Cancel();
            await started.Task.WaitAsync(limit.Token);
            Assert.Equal("building", await Stage());
            await Assert.ThrowsAsync<SandboxException>(() => access.SendMcpAsync(new("other"), id, inventory, limit.Token));
            var duplicate = await Assert.ThrowsAsync<SandboxException>(() => access.SendMcpAsync(f.Actor, id, launch, limit.Token));
            Assert.Equal("environment_busy", duplicate.Code);
            Assert.Equal(0, gate.CurrentCount);
            Assert.Equal(1, posts);
        }
        finally
        {
            finish.TrySetResult();
            await gate.WaitAsync(limit.Token);
            gate.Release();
        }
        Assert.Equal(action == "start" ? "ready" : "failed", await Stage());
        Assert.Equal(1, posts);
    }

    [Fact]
    public async Task McpLaunch_PreservesFastErrorsAndCancelsPendingPostAtShutdown()
    {
        using var f = new Fixture();
        await using var child = TestChild();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var aborted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        child.MapPost("/api/apps/example.missing/start", () =>
            Results.Text("""{"code":"missing"}""", "application/json", statusCode: 404));
        child.MapPost("/api/apps/example.widget/start", async (HttpContext http) =>
        {
            using var registration = http.RequestAborted.Register(() => aborted.TrySetResult());
            started.TrySetResult();
            await aborted.Task;
        });
        var id = await f.ConnectAsync(child);
        var access = new CoreEnvironmentAccess(f.Store, f.Service);
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var error = await access.SendMcpAsync(f.Actor, id, new("POST", "/api/apps/example.missing/start"), limit.Token);
        Assert.Equal(404, error.Status);
        Assert.Equal("missing", error.Body!.Value.GetProperty("code").GetString());
        var pending = await access.SendMcpAsync(f.Actor, id, new("POST", "/api/apps/example.widget/start"), limit.Token, TimeSpan.Zero);
        Assert.Equal(202, pending.Status);
        await started.Task.WaitAsync(limit.Token);
        await f.Service.ShutdownAsync(keep: true, limit.Token);
        await aborted.Task.WaitAsync(limit.Token);
        Assert.Equal(1, f.Service.Gate(id).CurrentCount);
    }

    [Theory]
    [InlineData(true, "/api/apps/example.widget/stop")]
    [InlineData(true, "/api/apps/example.widget/other/start")]
    [InlineData(false, "/api/apps/example.widget/start")]
    public async Task OnlyMcpAppLaunchesOutliveTheCallingRequest(bool mcp, string path)
    {
        using var f = new Fixture();
        await using var child = TestChild();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        child.MapPost(path, async (HttpContext http) =>
        {
            started.TrySetResult();
            await finish.Task.WaitAsync(http.RequestAborted);
        });
        var id = await f.ConnectAsync(child);
        var access = new CoreEnvironmentAccess(f.Store, f.Service);
        using var caller = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var input = new CoreEnvironmentApiRequest("POST", path);
        var request = mcp ? access.SendMcpAsync(f.Actor, id, input, caller.Token, TimeSpan.Zero)
            : access.SendAsync(f.Actor, id, input, caller.Token);
        try
        {
            await started.Task.WaitAsync(caller.Token);
            caller.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => request);
            Assert.Equal(1, f.Service.Gate(id).CurrentCount);
        }
        finally { finish.TrySetResult(); }
    }

    private static WebApplication TestChild()
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        return builder.Build();
    }

    [Fact]
    public async Task SupervisorObservation_DetectsExitedCoreWithoutAnyInventoryRead()
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        f.Runtime.ExitAll();
        await f.Service.ObserveResourcesAsync(default);
        var record = await f.Store.ReadAsync(item.Id, default);
        Assert.Equal("stopped", record!.State);
        Assert.Null(record.Process);
        Assert.True(record.Revision > item.Revision);
    }

    [Fact]
    public async Task Create_ReplayAndCrossOwner_KeepIndependentRootsWithoutWorkspace()
    {
        using var f = new Fixture(); var input = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "QA");
        var first = await f.Service.CreateAsync(f.Actor, input, default);
        var replay = await f.Service.CreateAsync(f.Actor, input, default);
        Assert.Equal(first.Id, replay.Id); Assert.Null(first.Context);
        Assert.Equal(first.Id, File.ReadAllText(CoreInstanceId.BuildPath(first.DataRoot!)));
        Assert.Contains("\"apps\":[]", File.ReadAllText(Path.Combine(first.DataRoot!, "core/distribution-apps.json")));
        var other = await f.Service.CreateAsync(new("someone", "qa.client", DateTimeOffset.UnixEpoch), input, default);
        Assert.NotEqual(first.Id, other.Id); Assert.NotEqual(first.Port, other.Port);
        await Assert.ThrowsAsync<SandboxException>(() => f.Service.ReadAsync(new("someone", "qa.client", DateTimeOffset.UnixEpoch), first.Id, default));
        await Assert.ThrowsAsync<SandboxException>(() => f.Service.CreateAsync(f.Actor, input with { Label = "changed" }, default));
    }
    [Fact]
    public async Task Finish_RemovesReadOnlyWorkspaceObjects()
    {
        using var f = new Fixture();
        var item = await f.Create();
        var objects = Directory.CreateDirectory(Path.Combine(item.DataRoot!, "core", "development", "objects", "ab"));
        var path = Path.Combine(objects.FullName, "object");
        File.WriteAllText(path, "fixture");
        File.SetAttributes(path, File.GetAttributes(path) | FileAttributes.ReadOnly);
        var finished = await f.Command(item, "finish");
        Assert.Equal("finished", finished.State);
        Assert.False(Directory.Exists(item.DataRoot));
    }

    [Fact]
    public async Task Lifecycle_StopPreservesData_FinishRemovesOwnedRootAndPreservesBorrowedDirectory()
    {
        using var f = new Fixture(); var item = await f.Create();
        var outside = Path.Combine(f.Root, "borrowed"); Directory.CreateDirectory(outside); File.WriteAllText(Path.Combine(outside, "keep"), "test source");
        Directory.CreateSymbolicLink(Path.Combine(item.DataRoot!, "source"), outside);
        File.WriteAllText(Path.Combine(item.DataRoot!, "fixture"), "synthetic");
        item = await f.Command(item, "start"); Assert.Equal("running", item.State);
        item = await f.Command(item, "stop"); Assert.Equal("stopped", item.State);
        Assert.True(File.Exists(Path.Combine(item.DataRoot!, "fixture")));
        var root = item.DataRoot;
        item = await f.Command(item, "finish"); Assert.Equal("finished", item.State); Assert.Null(item.DataRoot);
        Assert.False(Directory.Exists(root)); Assert.True(File.Exists(Path.Combine(outside, "keep")));
        Assert.Contains(true, f.Runtime.Removals);
    }
    [Fact]
    public async Task Finish_ClearsUsageOnlyAfterCleanup_AndHidesLegacyFinishedSamples()
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        f.Runtime.Usage = new(4096, 1024, 2048, "observed", DateTimeOffset.UtcNow);
        await f.Service.ObserveResourcesAsync(default);
        f.Runtime.FailStop = true;
        item = await f.Command(item, "finish");
        Assert.Equal("cleanup-failed", item.State); Assert.NotNull(item.Usage);
        f.Runtime.FailStop = false;
        item = await f.Command(item, "finish");
        Assert.Equal("finished", item.State); Assert.Null(item.Usage);
        var record = (await f.Store.ReadAsync(item.Id, default))!;
        Assert.Null(record.Usage);
        // Older records retained the last live sample even after their root was removed.
        await f.Store.WriteAsync(record with { Usage = f.Runtime.Usage }, default);
        Assert.Null((await f.Service.ReadAsync(f.Actor, item.Id, default)).Usage);
        Assert.Null(Assert.Single((await f.Service.ListAsync(f.Actor, default)).Environments).Usage);
    }
    [Fact]
    public async Task Lifecycle_ReplayDoesNotRepeatSpawn_RevisionAndArgumentsAreChecked()
    {
        using var f = new Fixture(); var item = await f.Create();
        var input = new CoreEnvironmentCommand(Guid.NewGuid().ToString(), item.Revision);
        item = await f.Service.CommandAsync(f.Actor, item.Id, "start", input, default);
        await f.Service.CommandAsync(f.Actor, item.Id, "start", input, default);
        Assert.Equal(1, f.Runtime.Starts);
        await Assert.ThrowsAsync<SandboxException>(() => f.Service.CommandAsync(f.Actor, item.Id, "stop", input, default));
        await Assert.ThrowsAsync<SandboxException>(() => f.Service.CommandAsync(f.Actor, item.Id, "stop", input with { RequestId = Guid.NewGuid().ToString() }, default));
    }
    [Fact]
    public async Task Finish_FailedCleanup_RetainsDataUntilExplicitRetrySucceeds()
    {
        using var f = new Fixture(); var item = await f.Create(); f.Runtime.FailStop = true;
        item = await f.Command(item, "finish"); Assert.Equal("cleanup-failed", item.State); Assert.True(Directory.Exists(item.DataRoot));
        Assert.Equal("failed", item.Operations.Last().State);
        f.Runtime.FailStop = false; item = await f.Command(item, "finish");
        Assert.Equal("finished", item.State);
    }
    [Fact]
    public async Task Restart_BuildFails_DoesNotStopExistingCore()
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        f.Runtime.FailBuild = true;
        item = await f.Command(item, "restart");
        Assert.Equal("failed", item.State); Assert.Empty(f.Runtime.Removals); Assert.NotNull(item.Process);
        Assert.Equal("running", (await f.Service.ReadAsync(f.Actor, item.Id, default)).State);
    }
    [Fact]
    public async Task Shutdown_KeepAppsAdopts_NormalStopClosesAdmissionAndPreservesRoots()
    {
        using var f = new Fixture(); var first = await f.Command(await f.Create(), "start");
        await f.Service.ShutdownAsync(true, default); Assert.Empty(f.Runtime.Removals);
        var replacement = new CoreEnvironmentService(f.Store, f.Runtime, new Clock()); await replacement.ReconcileAsync(default);
        Assert.Equal("running", (await replacement.ReadAsync(f.Actor, first.Id, default)).State);
        await replacement.ShutdownAsync(false, default); Assert.Equal([false], f.Runtime.Removals);
        Assert.True(Directory.Exists(first.DataRoot));
        await Assert.ThrowsAsync<SandboxException>(() => replacement.CreateAsync(f.Actor, new(Guid.NewGuid().ToString(), "closed"), default));
    }
    [Fact]
    public async Task Recovery_InterruptedOperation_IsVisibleAndCanBeFinished()
    {
        using var f = new Fixture(); var item = await f.Create(); var record = (await f.Store.ReadAsync(item.Id, default))!;
        await f.Store.WriteAsync(record with { State = "starting", Operations = [new("old", "start", "fingerprint", "running")] }, default);
        await f.Service.ReconcileAsync(default); item = await f.Service.ReadAsync(f.Actor, item.Id, default);
        Assert.Equal("failed", item.Operations.Single().State); Assert.NotNull(item.Error);
        item = await f.Command(item, "finish"); Assert.Equal("finished", item.State);
    }
    [Fact]
    public async Task Finish_ChangedRootIdentity_DoesNotDeleteOrStopAnything()
    {
        using var f = new Fixture(); var item = await f.Create(); File.WriteAllText(CoreInstanceId.BuildPath(item.DataRoot!), new string('a', 32));
        item = await f.Command(item, "finish"); Assert.Equal("cleanup-failed", item.State);
        Assert.Empty(f.Runtime.Removals); Assert.True(Directory.Exists(item.DataRoot));
    }
    [Fact]
    public async Task Recovery_BrokenRoot_DoesNotPreventOtherChildrenFromReconciling()
    {
        using var f = new Fixture(); var broken = await f.Create(); var healthy = await f.Create();
        File.WriteAllText(CoreInstanceId.BuildPath(broken.DataRoot!), new string('a', 32));
        var record = (await f.Store.ReadAsync(healthy.Id, default))!;
        await f.Store.WriteAsync(record with { Operations = [new("old", "start", "hash", "running")] }, default);
        await f.Service.ReconcileAsync(default);
        Assert.Equal("failed", (await f.Store.ReadAsync(broken.Id, default))!.State);
        Assert.Equal("failed", (await f.Store.ReadAsync(healthy.Id, default))!.Operations!.Single().State);
    }
    [Fact]
    public async Task Finish_RemainsAvailableWhenOperationJournalIsFull()
    {
        using var f = new Fixture(); var item = await f.Create(); var record = (await f.Store.ReadAsync(item.Id, default))!;
        await f.Store.WriteAsync(record with { Operations = Enumerable.Range(0, 1024)
            .Select(i => new CoreEnvironmentOperation(i.ToString(), "stop", "hash", "succeeded")).ToArray() }, default);
        item = await f.Command(item, "finish");
        Assert.Equal("finished", item.State);
    }
    [Fact]
    public async Task Inventory_ObservesAChildThatExitedWithoutAParentCommand()
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        f.Runtime.ExitAll();
        var observed = (await f.Service.ListAsync(f.Actor, default)).Environments.Single();
        Assert.Equal("stopped", observed.State); Assert.Null(observed.Process);
        Assert.Equal("stopped", (await f.Store.ReadAsync(item.Id, default))!.State);
    }
    [Fact]
    public async Task Inventory_RemainsAvailableDuringALongBuild()
    {
        using var f = new Fixture(); var item = await f.Create();
        f.Runtime.Preparation = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var start = f.Command(item, "start");
        await f.Runtime.PreparationStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        try
        {
            var observed = await f.Service.ReadAsync(f.Actor, item.Id, default).WaitAsync(TimeSpan.FromSeconds(2));
            Assert.Equal("starting", observed.State);
            Assert.Equal("running", observed.Operations.Last().State);
            var list = await f.Service.ListAsync(f.Actor, default).WaitAsync(TimeSpan.FromSeconds(2));
            Assert.Equal("starting", list.Environments.Single().State);
            await Assert.ThrowsAsync<SandboxException>(() => f.Service.ReadAsync(new("other", "qa.client", DateTimeOffset.UnixEpoch), item.Id, default));
        }
        finally { f.Runtime.Preparation.SetResult("prepared"); await start; }
    }
    [Fact]
    public async Task ApplicationInventory_DoesNotWaitForAnAppMutationGate()
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        using var process = System.Diagnostics.Process.GetCurrentProcess();
        var record = (await f.Store.ReadAsync(item.Id, default))!;
        await f.Store.WriteAsync(record with { Process = new(process.Id, process.StartTime.ToUniversalTime()) }, default);
        var gate = f.Service.Gate(item.Id); await gate.WaitAsync();
        try
        {
            var access = new CoreEnvironmentAccess(f.Store, f.Service);
            // No child session exists: reaching this result proves the read did not queue
            // behind a start/build, while still enforcing ordinary setup and ownership.
            var inventory = await access.ApplicationsAsync(f.Actor, item.Id, default).WaitAsync(TimeSpan.FromSeconds(2));
            Assert.Equal("setup-required", inventory.State);
            await Assert.ThrowsAsync<SandboxException>(() => access.ApplicationsAsync(new("other"), item.Id, default));
        }
        finally { gate.Release(); }
    }
    [Fact]
    public void ApplicationPreview_UsesInstallationBoundCoreNavigationAndDoesNotExposeChildPayload()
    {
        using var json = System.Text.Json.JsonDocument.Parse("""
            {"id":"demo.app","displayName":"Demo","runtimeState":"running","health":{"status":"healthy"},
             "embeddedUrl":"http://demo.test/","installationId":"installed","entryEndpoint":"web","entryPath":"/view?one=two",
             "settings":{"password":"never-expose"}}
            """);
        var app = CoreEnvironmentAccess.ProjectApp(json.RootElement, "http://core.test");
        var url = new Uri(app.PreviewUrl!);
        Assert.Equal("/api/apps/demo.app/open", url.AbsolutePath);
        var query = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(url.Query);
        Assert.Equal("installed", query["installationId"]);
        Assert.Equal("web", query["endpoint"]); Assert.Equal("/view?one=two", query["route"]);
        Assert.Equal("healthy", app.Health);
        Assert.DoesNotContain("never-expose", CoreJson.Text(app));
        using var headless = System.Text.Json.JsonDocument.Parse("""{"id":"worker","runtimeState":"running"}""");
        Assert.Null(CoreEnvironmentAccess.ProjectApp(headless.RootElement, "http://core.test").PreviewUrl);
    }
    [Fact]
    public void ApplicationProjection_PreservesObservedBuildRestartAndUnknownLegacyState()
    {
        using var json = System.Text.Json.JsonDocument.Parse("""
          {"id":"demo","runtimeState":"starting","restartRequired":true,
           "launchProgress":{"stage":"building","buildState":"building","changedAt":"2026-10-16T12:00:00Z","service":"web"},
           "development":{"reloadMode":"application-managed","manifestState":"changed","restartRequired":true},
           "manifestError":"Invalid manifest","lastError":"Build failed"}
          """);
        var app = CoreEnvironmentAccess.ProjectApp(json.RootElement, "http://core.test");
        Assert.True(app.RestartRequired); Assert.Equal("building", app.LaunchProgress!.BuildState);
        Assert.Equal("changed", app.Development!.ManifestState); Assert.Equal("Invalid manifest", app.ManifestError);
        using var legacy = System.Text.Json.JsonDocument.Parse("""{"id":"demo","runtimeState":"running"}""");
        Assert.Null(CoreEnvironmentAccess.ProjectApp(legacy.RootElement, "http://core.test").RestartRequired);
    }

    [Fact]
    public void ApplicationProjection_ReportsIndividualServiceHealthWithoutInventingMissingObservations()
    {
        using var json = System.Text.Json.JsonDocument.Parse("""
          {"id":"multi","runtimeState":"running","health":{"status":"degraded","observedAt":"2026-10-17T12:00:00Z",
           "services":[{"service":"frontend","status":"running","health":"healthy"},{"service":"backend","status":"exited","health":null}]}}
          """);
        var result = CoreEnvironmentAccess.ProjectApp(json.RootElement, "http://core.test");
        Assert.Equal("degraded", result.Health);
        Assert.Collection(result.Services!, s => Assert.Equal(new AppServiceHealthSummary("frontend", "running", "healthy"), s),
            s => Assert.Equal(new AppServiceHealthSummary("backend", "exited", null), s));
        using var missing = System.Text.Json.JsonDocument.Parse("""{"id":"multi","health":null}""");
        Assert.Null(CoreEnvironmentAccess.ProjectApp(missing.RootElement, "http://core.test").Services);
    }

    [Fact]
    public void ProcessIdentity_DoesNotAcceptReusedPid()
    {
        using var process = System.Diagnostics.Process.GetCurrentProcess();
        Assert.True(CoreEnvironmentRuntime.Alive(new(process.Id, process.StartTime.ToUniversalTime())));
        Assert.False(CoreEnvironmentRuntime.Alive(new(process.Id, DateTimeOffset.UnixEpoch)));
    }
    [Fact]
    public async Task NestedAdmission_SharesCapacityAcrossServicesAndRestart_FinishReleasesIt()
    {
        using var f = new Fixture();
        var child = await f.Create();
        var config = new HostyCoreRuntimeConfig(child.DataRoot!, child.DataRoot!, "", 7070, "http://localhost:7070", null, "localhost", null, false);
        var childStore = new CoreEnvironmentStore(CoreDataPaths.FromConfig(config));
        var nested = new CoreEnvironmentService(childStore, f.Runtime, new Clock());
        // Independent service/store instances contend on the on-disk root reservation.
        var replacement = new CoreEnvironmentService(f.Store, f.Runtime, new Clock());
        async Task<CoreEnvironmentView?> TryCreate(CoreEnvironmentService service)
        {
            try { return await service.CreateAsync(f.Actor, new(Guid.NewGuid().ToString(), "Concurrent"), default); }
            catch (SandboxException ex) { Assert.Equal("environment_capacity", ex.Code); return null; }
        }
        var results = await Task.WhenAll(TryCreate(nested), TryCreate(replacement));
        var allocated = Assert.Single(results, r => r is not null)!;
        Assert.Single(results, r => r is null);
        var owner = (await childStore.ListAsync(default)).Any(r => r.Id == allocated.Id) ? nested : replacement;
        var restart = new CoreEnvironmentService(childStore, f.Runtime, new Clock());
        Assert.Null(await TryCreate(restart));
        var finished = await owner.CommandAsync(f.Actor, allocated.Id, "finish", new(Guid.NewGuid().ToString(), allocated.Revision), default);
        Assert.Equal("finished", finished.State);
        var grandchild = await restart.CreateAsync(f.Actor, new(Guid.NewGuid().ToString(), "Nested"), default);
        Assert.NotEqual(child.Port, grandchild.Port);
        var deeperConfig = config with { DataRoot = grandchild.DataRoot! };
        var deeper = new CoreEnvironmentService(new(CoreDataPaths.FromConfig(deeperConfig)), f.Runtime, new Clock());
        Assert.Null(await TryCreate(deeper));
        // Parent Finish removes its entire owned subtree and restores the root budget.
        Assert.Equal("finished", (await f.Command(child, "finish")).State);
        Assert.False(Directory.Exists(grandchild.DataRoot));
        Assert.NotNull(await TryCreate(replacement));
        Assert.NotNull(await TryCreate(replacement));
    }
    [Fact]
    public async Task OperatorAccess_AllowsOwnAppsButRejectsAnotherAdministratorsEnvironments()
    {
        using var f = new Fixture(); var item = await f.Create();
        var owner = new SandboxActor(f.Actor.UserId);
        var other = new SandboxActor("another-admin");
        Assert.Equal(item.Id, (await f.Service.ReadAsync(owner, item.Id, default)).Id);
        Assert.Single((await f.Service.ListAsync(owner, default)).Environments);
        Assert.Empty((await f.Service.ListAsync(other, default)).Environments);
        Assert.Equal("environment_forbidden", (await Assert.ThrowsAsync<SandboxException>(
            () => f.Service.ReadAsync(other, item.Id, default))).Code);
        foreach (var kind in new[] { "start", "stop", "restart", "finish" })
            await Assert.ThrowsAsync<SandboxException>(() => f.Service.CommandAsync(other, item.Id, kind,
                new(Guid.NewGuid().ToString(), item.Revision), default));
        var access = new CoreEnvironmentAccess(f.Store, f.Service);
        await Assert.ThrowsAsync<SandboxException>(() => access.SetupAsync(other, item.Id,
            new("other@example.test", "Other", "unused-password"), default));
        await Assert.ThrowsAsync<SandboxException>(() => access.SendAsync(other, item.Id, new("GET", "/api/apps"), default));
        Assert.Empty(f.Runtime.Removals); Assert.True(Directory.Exists(item.DataRoot));
        Assert.Equal("finished", (await f.Service.CommandAsync(owner, item.Id, "finish",
            new(Guid.NewGuid().ToString(), item.Revision), default)).State);
    }
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Reconcile_StopsAnIncompatibleLiveChildAndSurfacesStopFailure(bool stopFails)
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        f.Runtime.Incompatible = true; f.Runtime.FailStop = stopFails;
        await f.Service.ReconcileAsync(default);
        var saved = (await f.Store.ReadAsync(item.Id, default))!;
        Assert.Equal("failed", saved.State);
        if (stopFails)
        {
            Assert.Contains("Stopping the incompatible child also failed", saved.Error);
            Assert.NotNull(saved.Process);
            f.Runtime.FailStop = false;
            await f.Service.ReconcileAsync(default);
            saved = (await f.Store.ReadAsync(item.Id, default))!;
        }
        Assert.Null(saved.Process);
        Assert.Single(f.Runtime.Removals);
        Assert.False(f.Runtime.Removals[0]);
        Assert.True(Directory.Exists(item.DataRoot));
    }

    [Fact]
    public async Task Finish_DockerUnavailable_ReplaysOriginalRequestAfterRestartAndRetainsReservation()
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        var request = new CoreEnvironmentCommand(Guid.NewGuid().ToString(), item.Revision);
        f.Runtime.FailStop = true;
        item = await f.Service.CommandAsync(f.Actor, item.Id, "finish", request, default);
        Assert.Equal("cleanup-failed", item.State);
        Assert.Equal("cleanup-failed", (await f.Service.ReadAsync(f.Actor, item.Id, default)).State);
        var other = await f.Create();
        Assert.Equal("environment_capacity", (await Assert.ThrowsAsync<SandboxException>(() => f.Create())).Code);
        await Assert.ThrowsAsync<SandboxException>(() => f.Command(item, "start"));
        var replacement = new CoreEnvironmentService(f.Store, f.Runtime, new Clock());
        await replacement.ReconcileAsync(default);
        f.Runtime.FailStop = false;
        var finished = await replacement.CommandAsync(f.Actor, item.Id, "finish", request, default);
        Assert.Equal("finished", finished.State); Assert.Equal("succeeded", finished.Operations.Last().State);
        Assert.False(Directory.Exists(item.DataRoot));
        Assert.Equal(finished.Revision, (await replacement.CommandAsync(f.Actor, item.Id, "finish", request, default)).Revision);
        Assert.NotNull(await f.Create());
    }
    [Fact]
    public async Task Finish_PartialRootDeletion_ResumesWithoutIdentityButStillRejectsChangedIdentity()
    {
        using var f = new Fixture(); var item = await f.Create();
        var request = new CoreEnvironmentCommand(Guid.NewGuid().ToString(), item.Revision);
        f.Runtime.FailStop = true;
        item = await f.Service.CommandAsync(f.Actor, item.Id, "finish", request, default);
        var record = (await f.Store.ReadAsync(item.Id, default))!;
        await f.Store.WriteAsync(record with { RootDeletionStarted = true, CleanupOwners = [item.Id] }, default);
        File.WriteAllText(Path.Combine(item.DataRoot!, "remaining-data"), "synthetic");
        File.WriteAllText(CoreInstanceId.BuildPath(item.DataRoot!), new string('a', 32));
        f.Runtime.FailStop = false;
        Assert.Equal("cleanup-failed", (await f.Service.CommandAsync(f.Actor, item.Id, "finish", request, default)).State);
        File.Delete(CoreInstanceId.BuildPath(item.DataRoot!));
        var replacement = new CoreEnvironmentService(f.Store, f.Runtime, new Clock());
        await replacement.ReconcileAsync(default);
        Assert.Equal("finished", (await replacement.CommandAsync(f.Actor, item.Id, "finish", request, default)).State);
        Assert.False(Directory.Exists(item.DataRoot));
    }
    [Fact]
    public async Task Replay_FailedSupersededStart_DoesNotRestartANewerStoppedGeneration()
    {
        using var f = new Fixture(); var item = await f.Create();
        var request = new CoreEnvironmentCommand(Guid.NewGuid().ToString(), item.Revision);
        f.Runtime.FailBuild = true; item = await f.Service.CommandAsync(f.Actor, item.Id, "start", request, default);
        f.Runtime.FailBuild = false; item = await f.Command(item, "start"); item = await f.Command(item, "stop");
        Assert.Equal("stopped", (await f.Service.CommandAsync(f.Actor, item.Id, "start", request, default)).State);
        Assert.Equal(1, f.Runtime.Starts);
    }
    [Fact]
    public async Task Limits_AggregateReservationsSurviveStoppedFailedAndNestedCores()
    {
        using var f = new Fixture();
        var input = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "Large", Limits: new(MemoryBytes: 6442450944));
        var child = await f.Service.CreateAsync(f.Actor, input, default);
        Assert.Equal(6442450944, child.Limits!.MemoryBytes);
        Assert.Equal("environment_resource_capacity", (await Assert.ThrowsAsync<SandboxException>(() => f.Create())).Code);
        var config = new HostyCoreRuntimeConfig(child.DataRoot!, child.DataRoot!, "", 7070, "http://localhost:7070", null, "localhost", null, false);
        var nested = new CoreEnvironmentService(new(CoreDataPaths.FromConfig(config)), f.Runtime, new Clock());
        Assert.Equal("environment_resource_capacity", (await Assert.ThrowsAsync<SandboxException>(() => nested.CreateAsync(f.Actor,
            new(Guid.NewGuid().ToString(), "Nested"), default))).Code);
        Assert.Equal("finished", (await f.Command(child, "finish")).State); Assert.NotNull(await f.Create());
    }
    [Fact]
    public async Task Limits_SoftDiskStopsWithoutDeletingData_UnknownInventoryRetainsState()
    {
        using var f = new Fixture(); var item = await f.Command(await f.Create(), "start");
        f.Runtime.Usage = new(10737418241, 100, 200, "observed", DateTimeOffset.UtcNow);
        await f.Service.ObserveResourcesAsync(default);
        var record = (await f.Store.ReadAsync(item.Id, default))!;
        Assert.Equal("quota-exceeded", record.State); Assert.True(Directory.Exists(item.DataRoot));
        Assert.Equal(10737418241, record.Usage!.OwnedDiskBytes);
        f.Runtime.FailObservation = true; await f.Service.ObserveResourcesAsync(default);
        record = (await f.Store.ReadAsync(item.Id, default))!;
        Assert.Equal("unknown", record.Usage!.State); Assert.Equal("quota-exceeded", record.State);
    }
    [Fact]
    public async Task ClosingManagedRoot_CannotBeStartedByAnotherProcess()
    {
        using var f = new Fixture(); var item = await f.Create(); f.Runtime.FailStop = true; item = await f.Command(item, "finish");
        var config = new HostyCoreRuntimeConfig(item.DataRoot!, item.DataRoot!, "", 7070, "http://localhost:7070", null, "localhost", null, false);
        Assert.Contains("closing", Assert.Throws<CoreRootLockedException>(() => CoreRootLock.Acquire(config)).Message);
    }
    [Fact]
    public async Task Create_InterruptedIdentityWrite_ReplaysWithoutAllocatingAnotherRoot()
    {
        using var f = new Fixture(); var input = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "QA");
        var child = await f.Service.CreateAsync(f.Actor, input, default);
        File.Delete(Path.Combine(child.DataRoot!, "core/distribution-apps.json"));
        var identity = CoreInstanceId.BuildPath(child.DataRoot!); File.Delete(identity);
        File.WriteAllText(identity + "." + Guid.NewGuid().ToString("N") + ".tmp", child.Id[..10]);
        var replay = await f.Service.CreateAsync(f.Actor, input, default);
        Assert.Equal(child.Id, replay.Id); Assert.Equal(child.Id, File.ReadAllText(identity));
        Assert.Single(await f.Store.ListAsync(default));
    }
    [Fact]
    public async Task InitialAutomaticPort_RevalidatesAfterCreate_ThenRemainsStableAfterStart()
    {
        using var f = new Fixture(); var item = await f.Create();
        using var occupied = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, item.Port); occupied.Start();
        var original = item.Port;
        item = await f.Command(item, "start");
        Assert.Equal("running", item.State); Assert.NotEqual(original, item.Port);
        Assert.True((await f.Store.ReadAsync(item.Id, default))!.HasStarted);
        item = await f.Command(item, "stop");
        var stable = item.Port;
        using var occupiedAgain = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, stable); occupiedAgain.Start();
        item = await f.Command(item, "start");
        Assert.Equal(stable, item.Port);
    }
    [Fact]
    public async Task ExplicitInitialization_UsesFreshCatalogIntent_AndRejectsExcessAppCapacity()
    {
        using var f = new Fixture();
        var selection = new Haas.Hosty.Initialization.InitializationRequest(Guid.NewGuid().ToString(), []);
        var item = await f.Service.CreateAsync(f.Actor, new(Guid.NewGuid().ToString(), "Fresh", Initialization: selection), default);
        Assert.True(item.InitializationRequested);
        Assert.True(Haas.Hosty.Initialization.InitializationFiles.Requested(item.DataRoot!));
        Assert.False(File.Exists(Path.Combine(item.DataRoot!, "core/distribution-apps.json")));
        var tooLarge = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "Too large",
            Initialization: selection with { Apps = ["hosty.shell", "hosty.marketplace", "hosty.harness"] });
        var error = await Assert.ThrowsAsync<SandboxException>(() => f.Service.CreateAsync(f.Actor, tooLarge, default));
        Assert.Equal("environment_initialization_capacity", error.Code);
        Assert.Single(await f.Store.ListAsync(default));
    }

    [Fact]
    public async Task VersionFollowsObservedChildAndSurvivesStopWithoutChangingLaunchSelection()
    {
        using var f = new Fixture();
        var item = await f.Create();
        Assert.Null(item.CoreVersion);
        f.Runtime.Version = "0.150.1";
        item = await f.Command(item, "start");
        Assert.Equal("0.150.1", item.CoreVersion);
        f.Runtime.Version = "0.162.0";
        item = await f.Service.ReadAsync(f.Actor, item.Id, default);
        Assert.Equal("0.162.0", item.CoreVersion);
        item = await f.Command(item, "stop");
        Assert.Equal("0.162.0", item.CoreVersion);
        Assert.Equal("current", item.Mode);
        Assert.Null(item.Process);
    }

    private sealed class Clock : IClock { public DateTimeOffset UtcNow => DateTimeOffset.UtcNow; }
    [Theory]
    [InlineData("stop")]
    [InlineData("restart")]
    [InlineData("finish")]
    public async Task NativeConsumerClaimsBlockLifecycleUntilExplicitOwnerRelease(string kind)
    {
        using var f = new Fixture(); var item = await f.Create();
        var actor = new SandboxActor("admin", PrincipalId: "manual:one");
        var input = new CoreEnvironmentConsumerRegister(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), item.Revision);
        var admitted = await f.Service.RegisterConsumerAsync(actor, item.Id, input, default);
        var replay = await f.Service.RegisterConsumerAsync(actor, item.Id, input, default);
        Assert.Equal(admitted, replay);
        var replacement = new CoreEnvironmentService(f.Store, f.Runtime, new Clock());
        var commandId = Guid.NewGuid().ToString();
        var blocked = await Assert.ThrowsAsync<SandboxException>(() => replacement.CommandAsync(actor, item.Id, kind,
            new(commandId, admitted.EnvironmentRevision), default));
        Assert.Equal("resource_in_use", blocked.Code);
        Assert.Empty((await f.Store.ReadAsync(item.Id, default))!.Operations ?? []);
        Assert.Empty(f.Runtime.Removals);
        Assert.Equal(0, f.Runtime.Starts);
        var release = new CoreEnvironmentConsumerRelease(input.ConsumerId, Guid.NewGuid().ToString(), 1,
            new("native-stopped", DateTimeOffset.UtcNow, "The local client and all its processes exited."));
        var other = actor with { PrincipalId = "manual:two" };
        Assert.Equal("environment_consumer_forbidden", (await Assert.ThrowsAsync<SandboxException>(() =>
            replacement.ReleaseConsumerAsync(other, item.Id, release, false, default))).Code);
        var released = await replacement.ReleaseConsumerAsync(actor, item.Id, release, false, default);
        Assert.Equal(released, await replacement.ReleaseConsumerAsync(actor, item.Id, release, false, default));
        var completed = await replacement.CommandAsync(actor, item.Id, kind, new(commandId, released.EnvironmentRevision), default);
        Assert.Equal("succeeded", Assert.Single(completed.Operations).State);
        Assert.Equal("released", Assert.Single(completed.Consumers!).State);
        if (kind == "finish") Assert.False(Directory.Exists(item.DataRoot));
    }

    [Fact]
    public async Task ReconciliationRequiresExplicitEvidenceAndKeepsAnAuditReceipt()
    {
        using var f = new Fixture(); var item = await f.Create();
        var actor = new SandboxActor("admin", PrincipalId: "revoked-principal");
        var register = new CoreEnvironmentConsumerRegister(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), item.Revision);
        var claim = await f.Service.RegisterConsumerAsync(actor, item.Id, register, default);
        var owner = new SandboxActor("admin", PrincipalId: "replacement-principal");
        var input = new CoreEnvironmentConsumerRelease(register.ConsumerId, Guid.NewGuid().ToString(), 1,
            new("native-stopped", DateTimeOffset.UtcNow, "Verified stopped."));
        Assert.Equal("environment_consumer_evidence_invalid", (await Assert.ThrowsAsync<SandboxException>(() =>
            f.Service.ReleaseConsumerAsync(owner, item.Id, input, true, default))).Code);
        input = input with { StopEvidence = input.StopEvidence with { Kind = "operator-confirmed-stop" } };
        await f.Service.ReleaseConsumerAsync(owner, item.Id, input, true, default);
        var record = (await f.Store.ReadAsync(item.Id, default))!;
        var receipt = record.ConsumerOperations!.Last();
        Assert.Equal("reconcile", receipt.Kind);
        Assert.Equal("replacement-principal", receipt.PrincipalId);
        Assert.Equal("revoked-principal", receipt.Result.Consumer.PrincipalId);
        Assert.Equal("operator-confirmed-stop", receipt.Result.Consumer.StopEvidence!.Kind);
        Assert.Equal("environment_replay_conflict", (await Assert.ThrowsAsync<SandboxException>(() =>
            f.Service.ReleaseConsumerAsync(owner, item.Id, input with { StopEvidence = input.StopEvidence with { Reason = "Different" } }, true, default))).Code);
        Assert.Equal("environment_forbidden", (await Assert.ThrowsAsync<SandboxException>(() =>
            f.Service.RegisterConsumerAsync(new("another-user"), item.Id, register, default))).Code);
    }

    [Fact]
    public async Task RegistrationCannotRacePastAnAdmittedFinish()
    {
        using var f = new Fixture(); var item = await f.Create();
        var gate = f.Service.Gate(item.Id); await gate.WaitAsync();
        var finish = f.Command(item, "finish");
        var register = f.Service.RegisterConsumerAsync(new("admin", PrincipalId: "client"), item.Id,
            new(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), item.Revision), default);
        gate.Release();
        Assert.Equal("finished", (await finish).State);
        Assert.Equal("environment_consumer_admission_closed", (await Assert.ThrowsAsync<SandboxException>(() => register)).Code);
        Assert.Empty((await f.Store.ReadAsync(item.Id, default))!.Consumers ?? []);
    }

    private sealed class Fixture : IDisposable
    {
        public string Root { get; } = Path.Combine(Path.GetTempPath(), "hosty-environment-test-" + Guid.NewGuid().ToString("N"));
        public SandboxActor Actor { get; } = new("admin", "qa.client", DateTimeOffset.UnixEpoch);
        public FakeRuntime Runtime { get; } = new();
        public CoreEnvironmentStore Store { get; }
        public CoreEnvironmentService Service { get; }
        public Fixture()
        {
            var config = new HostyCoreRuntimeConfig(Root, Root, "", 7070, "http://localhost:7070", null, "localhost", null, false);
            Store = new(CoreDataPaths.FromConfig(config)); Service = new(Store, Runtime, new Clock());
        }
        public Task<CoreEnvironmentView> Create() => Service.CreateAsync(Actor, new(Guid.NewGuid().ToString(), "QA"), default);
        public async Task<string> ConnectAsync(WebApplication child)
        {
            await child.StartAsync();
            var item = await Command(await Create(), "start");
            using var process = System.Diagnostics.Process.GetCurrentProcess();
            var record = (await Store.ReadAsync(item.Id, default))!;
            await Store.WriteAsync(record with
            {
                Port = new Uri(child.Urls.Single()).Port,
                Process = new(process.Id, process.StartTime.ToUniversalTime())
            }, default);
            await JsonStorage.WriteAsync(Path.Combine(Store.Root(item.Id), "core", "parent-session.json"),
                new CoreEnvironmentSession("hosty_session=test", "test"), true, default);
            return item.Id;
        }
        public Task<CoreEnvironmentView> Command(CoreEnvironmentView item, string kind)
            => Service.CommandAsync(Actor, item.Id, kind, new(Guid.NewGuid().ToString(), item.Revision), default);
        public void Dispose() { if (Directory.Exists(Root)) Directory.Delete(Root, true); }
    }
    private sealed class FakeRuntime : ICoreEnvironmentRuntime
    {
        public string? Version;
        public void ExitAll() => live.Clear();
        public CoreEnvironmentUsage? Usage; public bool FailObservation;
        public Task<CoreEnvironmentUsage?> InspectResourcesAsync(CoreEnvironmentRecord record, string root, CancellationToken ct)
            => FailObservation ? throw new IOException("Docker unavailable") : Task.FromResult(Usage);
        public int Starts; public bool Incompatible; public bool FailStop; public bool FailBuild; public List<bool> Removals = [];
        private readonly Dictionary<string, CoreEnvironmentProcess> live = [];
        public TaskCompletionSource<string>? Preparation;
        public TaskCompletionSource PreparationStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task<string> PrepareAsync(CoreEnvironmentRecord record, string root, CancellationToken ct)
        { PreparationStarted.TrySetResult(); return FailBuild ? throw new IOException("Build failed") : Preparation?.Task ?? Task.FromResult("prepared-core"); }
        public Task<CoreEnvironmentProcess?> ObserveAsync(CoreEnvironmentRecord record, string root, CancellationToken ct)
            => Incompatible && live.ContainsKey(record.Id)
                ? throw new SandboxException("environment_core_version", "Unsupported old child", 409)
                : Task.FromResult(live.GetValueOrDefault(record.Id) is { } process ? process with { Version = Version } : null);
        public async Task StartAsync(CoreEnvironmentRecord record, string root, Func<CoreEnvironmentProcess, Task> save, CancellationToken ct)
        { Starts++; var process = new CoreEnvironmentProcess(1234567, DateTimeOffset.UtcNow, Version); live[record.Id] = process; await save(process); }
        public Task StopAsync(CoreEnvironmentRecord record, string root, bool remove, CancellationToken ct)
        { if (FailStop) throw new IOException("Docker unavailable"); Removals.Add(remove); live.Remove(record.Id); return Task.CompletedTask; }
    }
}
