using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class StorageBackupCleanupHttpTests
{
    private const string PreviewPath = "/api/storage/cleanup/preview";
    private const string ApplyPath = "/api/storage/cleanup/apply";
    private const string Installed = "test.archive-installed";
    private const string Removed = "test.archive-removed";

    [Fact]
    public async Task OptInReviewsInstalledAndOrphanArchivesWithoutDeletingNewOrUnrecognizedFiles()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var installer = await AppManagementHttpTests.CreateAppClient(host, Installed, []);
        using var removedInstaller = await AppManagementHttpTests.CreateAppClient(host, Removed, []);
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var archiveOwner = host.Services.GetRequiredService<AppBackupService>();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var installed = await registry.GetAppAsync(Installed);
        var installation = PanelIdentity.Installation(installed!);
        await registry.UpsertAppAsync(installed! with { StorageGroups = new(1,
            [new("backups", "App documents", "essential", "Documents retained by the app.", ["data/documents"])]) });
        var first = await Backup(paths, archiveOwner, Installed, "first");
        var removedBeforeApply = await Backup(paths, archiveOwner, Installed, "stale");
        var orphan = await Backup(paths, archiveOwner, Removed, "orphan");
        await registry.RemoveAppAsync(Removed);
        var unknown = Path.Combine(paths.BackupsRoot, Removed, "operator.zip");
        await File.WriteAllTextAsync(unknown, "independent archive without Core metadata");
        using var client = host.CreateClient();
        await Authenticate(host, client);

        var storage = await client.GetFromJsonAsync<JsonElement>("/api/storage");
        Assert.True(storage.GetProperty("supportsBackupCleanup").GetBoolean());
        var defaults = await Preview(client, new { mode = "cache" });
        Assert.DoesNotContain(defaults.Groups, group => group.Kind == "backup");
        var scoped = await Preview(client, new StorageCleanupBatchPreviewInput("cache", Installed, installation, true));
        var scopedGroup = Assert.Single(scoped.Groups, group => group.Source == "backup");
        var sameName = Assert.Single(scoped.Groups, group => group.Source is null);
        Assert.Equal(scopedGroup.GroupId, sameName.GroupId);
        Assert.Equal("protected", sameName.State);
        Assert.Null(sameName.PlanDigest);
        Assert.Equal(installation, scopedGroup.InstallationId);
        Assert.Equal(2, scopedGroup.EligibleFiles);
        Assert.Equal(new FileInfo(first.ArchivePath).Length + new FileInfo(removedBeforeApply.ArchivePath).Length, scopedGroup.EligibleBytes);
        var hostReview = await Preview(client, new StorageCleanupBatchPreviewInput("cache", IncludeBackups: true));
        var installedGroup = Assert.Single(hostReview.Groups, group => group.Source == "backup" && group.OwnerId == Installed);
        var orphanGroup = Assert.Single(hostReview.Groups, group => group.Source == "backup" && group.OwnerId == Removed);
        Assert.Null(orphanGroup.InstallationId);
        Assert.Equal("eligible", orphanGroup.State);
        Assert.Equal(1, orphanGroup.EligibleFiles);
        Assert.Equal(new FileInfo(orphan.ArchivePath).Length, orphanGroup.EligibleBytes);
        Assert.True(hostReview.Partial);

        var approved = new[] { Pick(installedGroup), Pick(orphanGroup) };
        var request = new StorageCleanupBatchApplyInput("cache", Guid.NewGuid(), approved, IncludeBackups: true);
        using var uncheckedApply = await client.PostAsJsonAsync(ApplyPath, request with { IncludeBackups = false });
        Assert.Equal(HttpStatusCode.Conflict, uncheckedApply.StatusCode);
        using var wrongSource = await client.PostAsJsonAsync(ApplyPath, request with { Groups = [approved[0] with { Source = null }] });
        Assert.Equal(HttpStatusCode.Conflict, wrongSource.StatusCode);
        using var wrongScope = await client.PostAsJsonAsync(ApplyPath, request with { AppId = Installed, InstallationId = installation });
        Assert.Equal(HttpStatusCode.Conflict, wrongScope.StatusCode);
        Assert.True(File.Exists(orphan.ArchivePath));

        var newArchive = await Backup(paths, archiveOwner, Installed, "after-review");
        Assert.True(await archiveOwner.DeleteBackupAsync(Installed, removedBeforeApply.BackupId));
        using var firstResponse = await client.PostAsJsonAsync(ApplyPath, request);
        firstResponse.EnsureSuccessStatusCode();
        var result = await firstResponse.Content.ReadFromJsonAsync<StorageCleanupBatchResult>();
        var installedResult = Assert.Single(result!.Results, row => row.OwnerId == Installed);
        var orphanResult = Assert.Single(result.Results, row => row.OwnerId == Removed);
        Assert.Equal("backup", installedResult.Source);
        Assert.Equal(installation, installedResult.InstallationId);
        Assert.Equal("skipped", installedResult.State);
        Assert.Equal(1, installedResult.RemovedFiles);
        Assert.Equal("completed", orphanResult.State);
        Assert.Equal(1, orphanResult.RemovedFiles);
        Assert.False(File.Exists(first.ArchivePath));
        Assert.False(File.Exists(orphan.ArchivePath));
        Assert.True(File.Exists(newArchive.ArchivePath));
        Assert.True(File.Exists(unknown));
        using var replay = await client.PostAsJsonAsync(ApplyPath, request);
        Assert.Equal(await firstResponse.Content.ReadAsStringAsync(), await replay.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task BackupOptInRequiresOriginalBackupGrantAndRefusesAnOrphanThatWasReinstalled()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var underprivileged = await AppManagementHttpTests.CreateAppClient(host, "test.storage-client",
            [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage, CoreAppPermissions.CleanupStorage]);
        using var installer = await AppManagementHttpTests.CreateAppClient(host, Removed, []);
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var orphanRecord = await registry.GetAppAsync(Removed);
        var archive = await Backup(host.Services.GetRequiredService<CoreDataPaths>(), host.Services.GetRequiredService<AppBackupService>(), Removed, "orphan");
        await registry.RemoveAppAsync(Removed);
        using var baseline = await underprivileged.PostAsJsonAsync(PreviewPath, new { mode = "cache" });
        baseline.EnsureSuccessStatusCode();
        using var forbidden = await underprivileged.PostAsJsonAsync(PreviewPath, new { mode = "cache", includeBackups = true });
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        Assert.Contains("apps.configure", await forbidden.Content.ReadAsStringAsync());
        using var invalidApply = await underprivileged.PostAsJsonAsync(ApplyPath, new { mode = "cache", includeBackups = true, requestId = Guid.NewGuid(), groups = Array.Empty<string>() });
        Assert.Equal(HttpStatusCode.Forbidden, invalidApply.StatusCode);

        using var admin = host.CreateClient();
        await Authenticate(host, admin);
        var token = await AccessTokenEndpoints.IssueAsync("archive-admin", AccessTokenKinds.Manual, "Scoped storage test",
            host.Services.GetRequiredService<UserDirectoryStore>(), host.Services.GetRequiredService<IClock>(),
            host.Services.GetRequiredService<AuthLifetimes>(), default, audience: AccessTokenScopes.CoreAudience, scopes: [AccessTokenScopes.McpRead]);
        using var scopedClient = host.CreateClient();
        scopedClient.DefaultRequestHeaders.Authorization = new("Bearer", token.Id);
        using var scopedForbidden = await scopedClient.PostAsJsonAsync(PreviewPath, new { mode = "cache", includeBackups = true });
        Assert.Equal(HttpStatusCode.Forbidden, scopedForbidden.StatusCode);

        var review = await Preview(admin, new StorageCleanupBatchPreviewInput("cache", IncludeBackups: true));
        var item = Assert.Single(review.Groups, group => group.Source == "backup" && group.OwnerId == Removed);
        await registry.UpsertAppAsync(orphanRecord! with { InstalledAt = orphanRecord!.InstalledAt.AddSeconds(1) });
        using var applied = await admin.PostAsJsonAsync(ApplyPath, new StorageCleanupBatchApplyInput("cache", Guid.NewGuid(), [Pick(item)], IncludeBackups: true));
        applied.EnsureSuccessStatusCode();
        var result = Assert.Single((await applied.Content.ReadFromJsonAsync<StorageCleanupBatchResult>())!.Results);
        Assert.Equal("skipped", result.State);
        Assert.Equal("storage_backup_installation_changed", result.Reason);
        Assert.True(File.Exists(archive.ArchivePath));

        var replacement = await registry.GetAppAsync(Removed);
        var installation = PanelIdentity.Installation(replacement!);
        var scoped = await Preview(admin, new StorageCleanupBatchPreviewInput("cache", Removed, installation, true));
        var reviewed = Assert.Single(scoped.Groups, group => group.Source == "backup");
        var scopedRequest = new StorageCleanupBatchApplyInput("cache", Guid.NewGuid(), [Pick(reviewed)], Removed, installation, true);
        var responses = await Task.WhenAll(admin.PostAsJsonAsync(ApplyPath, scopedRequest), admin.PostAsJsonAsync(ApplyPath, scopedRequest));
        try
        {
            var successful = Assert.IsType<HttpResponseMessage>(responses.FirstOrDefault(response => response.IsSuccessStatusCode));
            var completed = Assert.Single((await successful.Content.ReadFromJsonAsync<StorageCleanupBatchResult>())!.Results);
            Assert.Equal("completed", completed.State);
            Assert.Equal(1, completed.RemovedFiles);
            foreach (var response in responses.Where(response => !response.IsSuccessStatusCode))
            {
                Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
                Assert.Contains("storage_cleanup_busy", await response.Content.ReadAsStringAsync());
            }
            Assert.False(File.Exists(archive.ArchivePath));
            using var replay = await admin.PostAsJsonAsync(ApplyPath, scopedRequest);
            Assert.Equal(await successful.Content.ReadAsStringAsync(), await replay.Content.ReadAsStringAsync());
        }
        finally { foreach (var response in responses) response.Dispose(); }
    }

    [Fact]
    public async Task LargeHostReviewKeepsPopulatedArchivesVisibleBeyondEmptyInstallations()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var installer = await AppManagementHttpTests.CreateAppClient(host, Installed, []);
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var template = (await registry.GetAppAsync(Installed))!;
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        for (var index = 0; index < 257; index++)
        {
            var id = $"empty.fixture-{index:D3}";
            await registry.UpsertAppAsync(template with { Id = id, DisplayName = id });
            Directory.CreateDirectory(Path.Combine(paths.BackupsRoot, id));
        }
        const string laterApp = "zz.late.archive";
        await registry.UpsertAppAsync(template with { Id = laterApp, DisplayName = "Late archive" });
        var archive = await Backup(paths, host.Services.GetRequiredService<AppBackupService>(), laterApp, "reviewed payload");
        using var admin = host.CreateClient();
        await Authenticate(host, admin);

        var review = await Preview(admin, new StorageCleanupBatchPreviewInput("cache", IncludeBackups: true));
        var group = Assert.Single(review.Groups, item => item.Source == "backup");
        Assert.Equal(laterApp, group.OwnerId);
        Assert.Equal(1, group.EligibleFiles);
        Assert.True(review.Partial);
        using var apply = await admin.PostAsJsonAsync(ApplyPath, new StorageCleanupBatchApplyInput("cache", Guid.NewGuid(), [Pick(group)], IncludeBackups: true));
        apply.EnsureSuccessStatusCode();
        Assert.False(File.Exists(archive.ArchivePath));
        var again = await Preview(admin, new StorageCleanupBatchPreviewInput("cache", IncludeBackups: true));
        Assert.DoesNotContain(again.Groups, item => item.Source == "backup");
    }

    private static StorageCleanupBatchPick Pick(StorageCleanupBatchGroup group)
        => new(group.OwnerId, group.InstallationId, group.GroupId, Assert.IsType<string>(group.PlanDigest), group.Source);

    private static async Task<StorageCleanupBatchPreview> Preview(HttpClient client, object input)
    {
        using var response = await client.PostAsJsonAsync(PreviewPath, input);
        response.EnsureSuccessStatusCode();
        return Assert.IsType<StorageCleanupBatchPreview>(await response.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>());
    }

    private static async Task<AppBackupRecord> Backup(CoreDataPaths paths, AppBackupService service, string appId, string content)
    {
        var data = Directory.CreateDirectory(Path.Combine(paths.AppsRoot, appId, "data")).FullName;
        await File.WriteAllTextAsync(Path.Combine(data, "settings.txt"), content);
        return Assert.IsType<AppBackupRecord>(await service.CreateBackupAsync(appId, "manual"));
    }

    private static async Task Authenticate(CoreHttpHarness host, HttpClient client)
    {
        var store = host.Services.GetRequiredService<UserDirectoryStore>();
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await store.UpdateAsync(state => state with
        {
            Users = [.. state.Users, new HostUserRecord("archive-admin", "archive-admin@example.test", "Archive admin", "host.admin", false, now, now)],
            Sessions = [.. state.Sessions, new AuthSessionRecord("archive-session", "archive-admin", now, now.AddHours(1), null, now)],
        });
        client.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=archive-session; {CoreSessionAuthorization.CsrfCookieName}=archive-csrf");
        client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, "archive-csrf");
    }
}
