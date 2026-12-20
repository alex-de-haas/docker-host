using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class UninstalledAppCleanupHttpTests
{
    private const string PreviewPath = "/api/storage/cleanup/preview";
    private const string ApplyPath = "/api/storage/cleanup/apply";
    private const string Removed = "example.old-provider";
    private const string Other = "example.other";

    [Fact]
    public async Task HostReviewIncludesIncompleteCheckoutsAndOnlyRemovesSelectedFoldersOnce()
    {
        await using var host = await CoreEnvironmentHttpTests.StartHostAsync();
        using var admin = await Admin(host);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var root = Leftovers(paths, Removed);
        var second = Leftovers(paths, Other);
        var unselected = Leftovers(paths, "example.keep");
        var pack = Write(root, "source/.git/objects/pack/pack-abc.pack", "PACK");
        File.SetAttributes(pack, File.GetAttributes(pack) | FileAttributes.ReadOnly);
        var backup = Write(paths.BackupsRoot, Removed + "/keep.zip", "backup");
        var legacy = Write(paths.SourcesRoot, Removed + "/keep.txt", "legacy");
        var storage = await admin.GetFromJsonAsync<JsonElement>("/api/storage");
        Assert.True(storage.GetProperty("supportsUninstalledCleanup").GetBoolean());
        var ordinary = await Preview(admin, new("optional", IncludeBackups: true));
        Assert.DoesNotContain(ordinary.Groups, group => group.Source == "app-folder");

        var review = await Preview(admin);
        Assert.Equal(3, review.Groups.Length);
        var selected = Assert.Single(review.Groups, group => group.OwnerId == Removed);
        Assert.Equal("eligible", selected.State);
        Assert.Equal("app-folder", selected.GroupId);
        Assert.Equal("app-folder", selected.Kind);
        Assert.Equal("app-folder", selected.Source);
        Assert.Null(selected.InstallationId);
        Assert.Equal(3, selected.EligibleFiles);
        Assert.Equal(11, selected.EligibleBytes);
        Assert.Equal(selected.EligibleBytes, selected.Parts!.Sum(part => part.Bytes));
        Assert.False(string.IsNullOrWhiteSpace(selected.Recovery));
        Assert.True(File.Exists(pack));

        var request = Request(selected, Assert.Single(review.Groups, group => group.OwnerId == Other));
        var results = await Apply(admin, request);
        Assert.Equal(2, results.Length);
        Assert.All(results, row => Assert.Equal("completed", row.State));
        var result = Assert.Single(results, row => row.OwnerId == Removed);
        Assert.Equal("app-folder", result.Source);
        Assert.Equal(selected.EligibleBytes, result.RemovedBytes);
        Assert.Equal(selected.EligibleFiles, result.RemovedFiles);
        Assert.False(Directory.Exists(root));
        Assert.False(Directory.Exists(second));
        Assert.True(Directory.Exists(unselected));
        Assert.Equal("backup", File.ReadAllText(backup));
        Assert.Equal("legacy", File.ReadAllText(legacy));

        // Reinstalling at the same path must not turn a network retry into a second deletion.
        var replacement = Write(root, "data/new.txt", "new");
        Assert.Equal(results, await Apply(admin, request));
        Assert.True(File.Exists(replacement));
    }

    [Fact]
    public async Task FolderModeRequiresRemovalAuthorityAndCannotBeMixedWithOtherCleanupScopes()
    {
        await using var host = await CoreEnvironmentHttpTests.StartHostAsync();
        const string appId = "test.storage-client";
        string[] permissions = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage, CoreAppPermissions.CleanupStorage];
        using var client = await AppManagementHttpTests.CreateAppClient(host, appId, [.. permissions, CoreAppPermissions.ConfigureApps]);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var root = Leftovers(paths, Removed);
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var app = (await registry.GetAppAsync(appId))!;
        using var forbidden = await client.PostAsJsonAsync(PreviewPath, new { mode = "uninstalled" });
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        Assert.Contains("apps.install", await forbidden.Content.ReadAsStringAsync());
        await registry.UpsertAppAsync(app with { GrantedCorePermissions = [.. permissions, CoreAppPermissions.Install] });
        using var noConfigure = await client.PostAsJsonAsync(PreviewPath, new { mode = "uninstalled" });
        Assert.Equal(HttpStatusCode.Forbidden, noConfigure.StatusCode);
        Assert.Contains("apps.configure", await noConfigure.Content.ReadAsStringAsync());
        var approved = app with { GrantedCorePermissions = [.. permissions, CoreAppPermissions.Install, CoreAppPermissions.ConfigureApps] };
        await registry.UpsertAppAsync(approved);

        var group = Assert.Single((await Preview(client)).Groups);
        var request = Request(group);
        using var scoped = await client.PostAsJsonAsync(PreviewPath,
            new StorageCleanupBatchPreviewInput("uninstalled", appId, PanelIdentity.Installation(app)));
        Assert.Equal(HttpStatusCode.BadRequest, scoped.StatusCode);
        using var mixed = await client.PostAsJsonAsync(ApplyPath, request with { IncludeBackups = true });
        Assert.Equal(HttpStatusCode.BadRequest, mixed.StatusCode);
        using var ordinary = await client.PostAsJsonAsync(ApplyPath, request with { Mode = "optional" });
        Assert.Equal(HttpStatusCode.Conflict, ordinary.StatusCode);
        using var tampered = await client.PostAsJsonAsync(ApplyPath, request with { Groups = [request.Groups[0] with { OwnerId = Other }] });
        Assert.Equal(HttpStatusCode.Conflict, tampered.StatusCode);
        using var wrongSource = await client.PostAsJsonAsync(ApplyPath, request with { Groups = [request.Groups[0] with { Source = null }] });
        Assert.Equal(HttpStatusCode.Conflict, wrongSource.StatusCode);

        await registry.UpsertAppAsync(app);
        using var revoked = await client.PostAsJsonAsync(ApplyPath, request);
        Assert.Equal(HttpStatusCode.Forbidden, revoked.StatusCode);
        Assert.True(Directory.Exists(root));

        await registry.UpsertAppAsync(approved);
        var applied = Assert.Single(await Apply(client, request));
        Assert.Equal("completed", applied.State);
        Assert.False(Directory.Exists(root));
    }

    [Fact]
    public async Task ReviewProtectsStoppedBrokenUnrecognizedAndReferencedFolders()
    {
        await using var host = await CoreEnvironmentHttpTests.StartHostAsync();
        using var admin = await Admin(host);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        Leftovers(paths, Removed);
        var source = Directory.CreateDirectory(paths.ResolveManagedCheckoutPath(Removed)).FullName;
        Assert.Equal(Removed, Assert.Single((await Preview(admin)).Groups).OwnerId);
        Leftovers(paths, Other);
        await registry.UpsertAppAsync(Stopped(Other) with { SourceState = new("git", null, null, null, null, source, null) });
        Assert.DoesNotContain((await Preview(admin)).Groups, group => group.PlanDigest is not null);
        Write(Leftovers(paths, "example.broken"), "state.json", "{");
        Write(paths.AppsRoot, "example.unknown/data/important.txt", "mine");
        Write(paths.AppsRoot, "example.unverified/assets/unknown.txt", "mine");
        Write(Leftovers(paths, "example.mixed"), "personal-files/content.txt", "mine");
        Write(Leftovers(paths, "example.active"), "run/service.json", "{}");

        var review = await Preview(admin);
        Assert.DoesNotContain(review.Groups, group => group.PlanDigest is not null);
    }

    [Fact]
    public async Task ApplySkipsChangedOrReinstalledFoldersAndProtectsLinkTargets()
    {
        await using var host = await CoreEnvironmentHttpTests.StartHostAsync();
        using var admin = await Admin(host);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var changed = Leftovers(paths, Removed);
        var reinstalled = Leftovers(paths, Other);
        var target = Write(paths.DataRoot, "outside/keep.txt", "kept");
        var linked = Leftovers(paths, "example.link");
        var review = await Preview(admin);
        Assert.Equal(3, review.Groups.Length);
        var newFile = Write(changed, "data/new.txt", "new");
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(Stopped(Other));
        var link = Path.Combine(linked, "data");
        var outside = Path.GetDirectoryName(target)!;
        if (OperatingSystem.IsWindows())
        {
            // Use a junction in the isolated fixture without requiring symlink privileges.
            var start = new System.Diagnostics.ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true };
            foreach (var arg in new[] { "/d", "/c", "mklink", "/J", link, outside }) start.ArgumentList.Add(arg);
            Assert.Equal(0, (await ProcessRunner.RunAsync(start, TimeSpan.FromSeconds(10), default)).ExitCode);
        }
        else Directory.CreateSymbolicLink(link, outside);

        var results = await Apply(admin, Request(review.Groups));
        Assert.Equal(review.Groups.Length, results.Length);
        Assert.All(results, result => Assert.Equal("skipped", result.State));
        Assert.True(File.Exists(newFile));
        Assert.True(File.Exists(Path.Combine(reinstalled, "state.json")));
        Assert.Equal("kept", File.ReadAllText(target));
        Assert.True(Directory.Exists(linked));
    }

    [Fact]
    public async Task OperationInProgressDefersCleanupAndTheSameRequestResumes()
    {
        await using var host = await CoreEnvironmentHttpTests.StartHostAsync();
        using var admin = await Admin(host);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var root = Leftovers(paths, Removed);
        var request = Request(Assert.Single((await Preview(admin)).Groups));
        var gate = host.Services.GetRequiredService<AppRegistryStore>().OperationLock(Removed);
        await gate.WaitAsync();
        try
        {
            var pending = Assert.Single(await Apply(admin, request));
            Assert.Equal("pending", pending.State);
            Assert.True(Directory.Exists(root));
        }
        finally { gate.Release(); }

        Assert.Equal("completed", Assert.Single(await Apply(admin, request)).State);
        Assert.False(Directory.Exists(root));
    }

    [Fact]
    public async Task WindowsScannerHoldingTheRootPreservesEveryFileUntilAReviewedRetry()
    {
        if (!OperatingSystem.IsWindows()) return;
        await using var host = await CoreEnvironmentHttpTests.StartHostAsync();
        using var admin = await Admin(host);
        var root = Leftovers(host.Services.GetRequiredService<CoreDataPaths>(), Removed);
        var data = Write(root, "data/document.txt", "kept");
        var settings = CoreJson.Text(new RetainedAppConfig(1, new Dictionary<string, AppSettingValue>(), [], null,
            RuntimeRemoved: true, VerifiedLocalRemoval: true));
        var config = Write(root, "retained-config.json", settings);
        var request = Request(Assert.Single((await Preview(admin)).Groups));
        using (var scan = new StorageWindowsFileSystem().Walk(root, default).GetEnumerator())
        {
            Assert.True(scan.MoveNext());
            var result = Assert.Single(await Apply(admin, request));
            Assert.Equal("failed", result.State);
            Assert.Equal("storage_folder_failed", result.Reason);
            Assert.Equal("kept", File.ReadAllText(data));
            Assert.Equal(settings, File.ReadAllText(config));
        }

        await host.Services.GetRequiredService<StorageUsageService>().WaitForScanAsync();
        var retry = Request(Assert.Single((await Preview(admin)).Groups));
        Assert.Equal("completed", Assert.Single(await Apply(admin, retry)).State);
        Assert.False(Directory.Exists(root));
    }

    [Fact]
    public async Task RechecksRuntimeOwnershipWhenDockerAvailabilityChanges()
    {
        var docker = new DockerInventory();
        await using var host = await CoreHttpHarness.StartAsync(configure: services =>
        {
            services.AddSingleton<IDockerCommandRunner>(docker);
            var config = Assert.IsType<HostyCoreRuntimeConfig>(services.Single(s => s.ServiceType == typeof(HostyCoreRuntimeConfig)).ImplementationInstance);
            services.AddSingleton(config with { InstanceId = Guid.NewGuid().ToString("N") });
        });
        using var admin = await Admin(host);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var root = Leftovers(paths, Removed);
        var local = new RetainedAppConfig(1, new Dictionary<string, AppSettingValue>(), [], null,
            RuntimeRemoved: true, VerifiedLocalRemoval: true);
        Write(root, "retained-config.json", CoreJson.Text(local));
        var legacy = Leftovers(paths, Other);
        Write(legacy, "retained-config.json", """{"schemaVersion":1,"settings":{},"mounts":[],"runtimeRemoved":true}""");
        Write(Leftovers(paths, "example.incomplete"), "retained-config.json", CoreJson.Text(local with { RuntimeRemoved = false }));
        docker.Response = new(0, "malformed inventory\n", "");
        var partial = await Preview(admin);
        Assert.True(partial.Partial);
        Assert.Empty(partial.Groups);
        docker.Response = new(1, "", "unavailable");
        var review = await Preview(admin);
        var group = Assert.Single(review.Groups, group => group.State == "eligible");
        Assert.Equal(Removed, group.OwnerId);
        Assert.True(review.Partial);

        var instance = host.Services.GetRequiredService<HostyCoreRuntimeConfig>().InstanceId;
        // A missing instance label belongs to the default host, distinct from this named host.
        docker.Response = new(0, $"{Removed}|{instance}\n{Other}|\n", "");
        var result = Assert.Single(await Apply(admin, Request(group)));
        Assert.Equal("skipped", result.State);
        Assert.True(Directory.Exists(root));

        var other = Assert.Single((await Preview(admin)).Groups, item => item.OwnerId == Other);
        Assert.Equal("completed", Assert.Single(await Apply(admin, Request(other))).State);
        Assert.False(Directory.Exists(legacy));
    }

    private sealed class DockerInventory : IDockerCommandRunner
    {
        public DockerCommandResult Response { get; set; } = new(0, "", "");

        public Task<DockerCommandResult> RunAsync(IReadOnlyList<string> args, IReadOnlyDictionary<string, string>? environment, CancellationToken ct)
        {
            Assert.Equal("ps", args[0]);
            return Task.FromResult(Response);
        }
    }

    private static AppRecord Stopped(string id) => new(id, id, null, "1.0.0", "runtime", false, "manifest", null, null, "dev",
        "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], DateTimeOffset.UtcNow, DateTimeOffset.UtcNow);

    private static string Leftovers(CoreDataPaths paths, string id)
    {
        var root = Path.Combine(paths.AppsRoot, id);
        Write(root, "assets/icon.svg", "svg");
        Write(root, "docs/agent.md", "docs");
        return root;
    }

    private static string Write(string root, string relative, string value)
    {
        var path = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, value);
        return path;
    }

    private static async Task<HttpClient> Admin(CoreHttpHarness host)
    {
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [],
            [new("session", "admin", now, now.AddHours(1), null, now)]));
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=session; {CoreSessionAuthorization.CsrfCookieName}=csrf");
        client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, "csrf");
        return client;
    }

    private static async Task<StorageCleanupBatchPreview> Preview(HttpClient client, StorageCleanupBatchPreviewInput? input = null)
    {
        using var response = await client.PostAsJsonAsync(PreviewPath, input ?? new("uninstalled"));
        response.EnsureSuccessStatusCode();
        return Assert.IsType<StorageCleanupBatchPreview>(await response.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>());
    }

    private static StorageCleanupBatchApplyInput Request(params StorageCleanupBatchGroup[] groups)
        => new("uninstalled", Guid.NewGuid(), groups.Select(group => new StorageCleanupBatchPick(group.OwnerId,
            group.InstallationId, group.GroupId, Assert.IsType<string>(group.PlanDigest), group.Source)).ToArray());

    private static async Task<StorageCleanupBatchResultItem[]> Apply(HttpClient client, StorageCleanupBatchApplyInput request)
    {
        using var response = await client.PostAsJsonAsync(ApplyPath, request);
        response.EnsureSuccessStatusCode();
        var result = Assert.IsType<StorageCleanupBatchResult>(await response.Content.ReadFromJsonAsync<StorageCleanupBatchResult>());
        Assert.Equal(request.RequestId, result.RequestId);
        return result.Results;
    }
}
