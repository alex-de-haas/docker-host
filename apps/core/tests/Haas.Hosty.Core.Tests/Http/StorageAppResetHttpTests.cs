using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class StorageAppResetHttpTests
{
    private const string AppId = "example.independent.private-state";
    private const string OtherAppId = "example.independent.other-state";
    private const string Route = $"/api/storage/apps/{AppId}/reset";

    [Fact]
    public async Task Reset_RequiresSeparateApplicationGrantAndExplicitOperatorCsrf()
    {
        if (!OperatingSystem.IsMacOS() && !OperatingSystem.IsLinux()) return;
        await using var host = await CoreHttpHarness.StartAsync();
        using var management = await AppManagementHttpTests.CreateAppClient(host, "example.independent.management",
            [CoreAppPermissions.ReadStorage, CoreAppPermissions.ConfigureApps, CoreAppPermissions.AppLifecycle, CoreAppPermissions.CleanupStorage]);
        var app = await AddOwner(host, AppId);
        var installationId = PanelIdentity.Installation(app);
        var request = new { installationId, checkpoint = true };
        using var anonymous = host.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(Route)).StatusCode);
        using var deniedStatus = await management.GetAsync(Route);
        Assert.Equal(HttpStatusCode.Forbidden, deniedStatus.StatusCode);
        Assert.Contains("apps.reset", await deniedStatus.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.Forbidden, (await management.PostAsJsonAsync(Route + "/preview", request)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await management.PostAsJsonAsync(Route + "/apply", new
            { installationId, requestId = Guid.NewGuid(), confirmation = AppId })).StatusCode);

        using var operatorClient = host.CreateClient();
        operatorClient.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=operator");
        Assert.Equal(HttpStatusCode.Forbidden, (await operatorClient.PostAsJsonAsync(Route + "/preview", request)).StatusCode);
        operatorClient.DefaultRequestHeaders.Remove("Cookie");
        SignOperator(operatorClient);
        Assert.Equal(JsonValueKind.Null, (await operatorClient.GetFromJsonAsync<JsonElement>(Route)).ValueKind);
        using var preview = await operatorClient.PostAsJsonAsync(Route + "/preview", request);
        Assert.True(preview.IsSuccessStatusCode, await preview.Content.ReadAsStringAsync());
        Assert.Equal(installationId, (await preview.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("installationId").GetString());
    }

    [Fact]
    public async Task Reset_InstallsEmptyPrivateStateWithCheckpointAndReplayPreservesNewFiles()
    {
        if (!OperatingSystem.IsMacOS() && !OperatingSystem.IsLinux()) return;
        await using var host = await CoreHttpHarness.StartAsync();
        using var management = await AppManagementHttpTests.CreateAppClient(host, "example.independent.management",
            [CoreAppPermissions.ReadStorage, CoreAppPermissions.ConfigureApps, CoreAppPermissions.AppLifecycle, "apps.reset"]);
        var target = await AddOwner(host, AppId);
        await AddOwner(host, OtherAppId, optedIn: false);
        var installationId = PanelIdentity.Installation(target);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var archives = host.Services.GetRequiredService<AppBackupService>();
        var secrets = host.Services.GetRequiredService<AppSecretsStore>();
        Assert.Equal(AppSecretsStatus.Ok, await secrets.SetAsync(AppId, "fixture", "target-credential"));
        Assert.Equal(AppSecretsStatus.Ok, await secrets.SetAsync(OtherAppId, "fixture", "unrelated-credential"));
        var history = PrivateFile(paths, AppId, "data", "history.txt");
        var cache = PrivateFile(paths, AppId, "cache", "compiled.bin");
        var neighbor = PrivateFile(paths, OtherAppId, "data", "shared-note.txt");
        var external = Path.Combine(paths.DataRoot, "external-note.txt");
        await File.WriteAllTextAsync(history, "Private history before reset.");
        await File.WriteAllTextAsync(cache, "Regenerable output.");
        await File.WriteAllTextAsync(neighbor, "Other application.");
        await File.WriteAllTextAsync(external, "External content.");
        var existing = await archives.CreateBackupAsync(AppId, "manual");
        Assert.NotNull(existing);

        using var preview = await management.PostAsJsonAsync(Route + "/preview", new { installationId, checkpoint = true });
        Assert.True(preview.IsSuccessStatusCode, await preview.Content.ReadAsStringAsync());
        var review = await preview.Content.ReadFromJsonAsync<JsonElement>();
        var requestId = review.GetProperty("requestId").GetString();
        Assert.True(Guid.TryParse(requestId, out var id) && id != Guid.Empty);
        Assert.Equal(AppId, review.GetProperty("appId").GetString());
        Assert.False(review.GetProperty("wasRunning").GetBoolean());
        Assert.True(review.GetProperty("checkpoint").GetBoolean());
        Assert.Equal("groups", review.GetProperty("coverage").GetProperty("mode").GetString());
        Assert.Equal(1, review.GetProperty("secretCount").GetInt32());
        using var current = await management.GetAsync(Route);
        Assert.True(current.IsSuccessStatusCode, await current.Content.ReadAsStringAsync());
        Assert.Equal(JsonValueKind.Null, (await current.Content.ReadFromJsonAsync<JsonElement>()).ValueKind);

        var apply = new { installationId, requestId, confirmation = AppId };
        using var wrongConfirmation = await management.PostAsJsonAsync(Route + "/apply", apply with { confirmation = AppId + " " });
        Assert.Equal(HttpStatusCode.Conflict, wrongConfirmation.StatusCode);
        using var wrongInstallation = await management.PostAsJsonAsync(Route + "/apply", apply with { installationId = "reinstalled" });
        Assert.Equal(HttpStatusCode.Conflict, wrongInstallation.StatusCode);
        var manager = (await registry.GetAppAsync("example.independent.management"))!;
        await registry.UpsertAppAsync(manager with { GrantedCorePermissions =
            manager.GrantedCorePermissions!.Where(permission => permission != "apps.reset").ToArray() });
        using var revoked = await management.PostAsJsonAsync(Route + "/apply", apply);
        Assert.Equal(HttpStatusCode.Forbidden, revoked.StatusCode);
        await registry.UpsertAppAsync(manager);
        Assert.True(File.Exists(history));
        Assert.True(File.Exists(cache));
        Assert.Single(await archives.ListBackupsAsync(AppId));

        using var complete = await management.PostAsJsonAsync(Route + "/apply", apply);
        Assert.True(complete.IsSuccessStatusCode, await complete.Content.ReadAsStringAsync());
        var result = await complete.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("completed", result.GetProperty("phase").GetString());
        Assert.Equal(requestId, result.GetProperty("requestId").GetString());
        Assert.False(File.Exists(history));
        Assert.False(File.Exists(cache));
        Assert.Equal("Other application.", await File.ReadAllTextAsync(neighbor));
        Assert.Equal("External content.", await File.ReadAllTextAsync(external));
        Assert.Equal(AppSecretsStatus.KeyNotFound, (await secrets.GetAsync(AppId, "fixture")).Status);
        Assert.Equal("unrelated-credential", (await secrets.GetAsync(OtherAppId, "fixture")).Value);
        var record = (await registry.GetAppAsync(AppId))!;
        Assert.Equal(installationId, PanelIdentity.Installation(record));
        Assert.Equal("stopped", record.RuntimeState);
        Assert.Equal(target.Version, record.Version);
        var backups = await archives.ListBackupsAsync(AppId);
        Assert.Equal(2, backups.Count);
        Assert.Contains(backups, backup => backup.BackupId == existing.BackupId);
        Assert.Contains(backups, backup => backup.Reason == "pre-reset" && backup.Coverage?.Mode == "groups");
        Assert.True(AppBackupService.IsReservedReason("pre-reset"));
        Assert.False(AppBackupService.IsAutomaticReason("pre-reset"));

        Directory.CreateDirectory(Path.GetDirectoryName(history)!);
        await File.WriteAllTextAsync(history, "New state after reset.");
        using var newerReview = await management.PostAsJsonAsync(Route + "/preview", new { installationId, checkpoint = false });
        Assert.True(newerReview.IsSuccessStatusCode, await newerReview.Content.ReadAsStringAsync());
        Assert.NotEqual(requestId, (await newerReview.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("requestId").GetString());
        using var replayed = await management.PostAsJsonAsync(Route + "/apply", apply);
        Assert.True(replayed.IsSuccessStatusCode, await replayed.Content.ReadAsStringAsync());
        Assert.Equal(await complete.Content.ReadAsStringAsync(), await replayed.Content.ReadAsStringAsync());
        Assert.Equal("New state after reset.", await File.ReadAllTextAsync(history));
        Assert.Equal(2, (await archives.ListBackupsAsync(AppId)).Count);

        using var unsupported = await management.PostAsJsonAsync($"/api/storage/apps/{OtherAppId}/reset/preview",
            new { installationId = PanelIdentity.Installation((await registry.GetAppAsync(OtherAppId))!), checkpoint = false });
        Assert.False(unsupported.IsSuccessStatusCode);
        Assert.Equal("Other application.", await File.ReadAllTextAsync(neighbor));
    }

    [Fact]
    public async Task Reset_RejectsAReviewedRequestAfterReinstallation()
    {
        if (!OperatingSystem.IsMacOS() && !OperatingSystem.IsLinux()) return;
        await using var host = await CoreHttpHarness.StartAsync();
        using var administrator = await AppManagementHttpTests.CreateAppClient(host, "example.independent.management",
            [CoreAppPermissions.ReadStorage, CoreAppPermissions.ConfigureApps, CoreAppPermissions.AppLifecycle, "apps.reset"]);
        var owner = await AddOwner(host, AppId);
        var installationId = PanelIdentity.Installation(owner);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var note = PrivateFile(paths, AppId, "data", "prior-note.txt");
        await File.WriteAllTextAsync(note, "replacement installation's state");
        using var preview = await administrator.PostAsJsonAsync(Route + "/preview", new { installationId, checkpoint = false });
        Assert.True(preview.IsSuccessStatusCode, await preview.Content.ReadAsStringAsync());
        var requestId = (await preview.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("requestId").GetString();
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(owner with { InstalledAt = owner.InstalledAt.AddSeconds(1) });

        using var apply = await administrator.PostAsJsonAsync(Route + "/apply", new { installationId, requestId, confirmation = AppId });
        Assert.Equal(HttpStatusCode.Conflict, apply.StatusCode);
        Assert.Equal("replacement installation's state", await File.ReadAllTextAsync(note));
    }

    private static void SignOperator(HttpClient client)
    {
        client.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=operator; {CoreSessionAuthorization.CsrfCookieName}=csrf");
        client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, "csrf");
    }

    private static async Task<AppRecord> AddOwner(CoreHttpHarness host, string id, bool optedIn = true)
    {
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var manifest = Path.Combine(paths.AppsRoot, id, "manifest.json");
        var groups = new StorageGroupLayout(2, [
            new("primary", "Private app state", "essential", "Settings and notes.", ["data"], Backup: "include"),
            new("derived", "Compiled cache", "cache", "Disposable output.", ["cache"], Backup: "exclude"),
        ], Revision: 1, Reset: optedIn ? "private-state-v1" : null);
        var app = new AppRecord(id, "Independent reset owner", null, "1.0.0", "runtime", false, "manifest", manifest, null,
            "local", "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now,
            PermissionRevision: "accepted", StorageGroups: groups);
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(app);
        await File.WriteAllTextAsync(manifest, JsonSerializer.Serialize(new
        {
            schemaVersion = "app.0.3", id, name = app.DisplayName, version = app.Version, description = "Independent reset owner.",
            source = new { type = "git", repository = "https://example.invalid/private", branch = "main", commit = new string('a', 40) },
            runtimeProfiles = new[] { new { key = "local", type = "localCommand", @default = true } },
            defaultRuntime = "local",
            services = new[] { new { key = "worker", runtimes = new { local = new { type = "localCommand", workingDirectory = ".", command = "node --version" } } } },
            data = new { enabled = true, targets = new[] { new { runtime = "local", service = "worker", environment = "HOSTY_APP_DATA_DIR" } } },
            cache = new { enabled = true, targets = new[] { new { runtime = "local", service = "worker", environment = "HOSTY_APP_CACHE_DIR" } } },
            storageGroups = groups,
        }, JsonSerializerOptions.Web));
        return app;
    }

    private static string PrivateFile(CoreDataPaths paths, string app, string tier, string name)
        => Path.Combine(Directory.CreateDirectory(Path.Combine(paths.AppsRoot, app, tier)).FullName, name);
}
