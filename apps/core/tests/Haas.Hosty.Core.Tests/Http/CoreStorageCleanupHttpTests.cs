using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Haas.Hosty.Launch;
using Haas.Hosty.Releases;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class CoreStorageCleanupHttpTests
{
    private const string PreviewPath = "/api/storage/core-artifacts/cleanup/preview";
    private const string ApplyPath = "/api/storage/core-artifacts/cleanup/apply";
    private const string BatchPreviewPath = "/api/storage/cleanup/preview";
    private const string BatchApplyPath = "/api/storage/cleanup/apply";

    [Fact]
    public async Task ApplyReplaysReceiptAndPreservesLiveUnmarkedAndLinkedGenerations()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var candidate = Generation(paths);
        using var process = Process.GetCurrentProcess();
        var live = Generation(paths, process.Id, process.StartTime.ToUniversalTime());
        var unknown = Directory.CreateDirectory(Path.Combine(paths.CoreRoot, "builds", "unmarked")).FullName;
        var linked = Generation(paths);
        if (!OperatingSystem.IsWindows())
            Directory.CreateSymbolicLink(Path.Combine(linked, "external"), unknown);
        else
        {
            // Unknown generation on a Windows runner without junction creation authority.
            File.Delete(Path.Combine(linked, CoreBuildRetention.Marker));
        }
        using var client = host.CreateClient();
        await Authenticate(host, client, "admin");
        var preview = await Preview(client, "generations");
        Assert.Single(preview.GetProperty("items").EnumerateArray(), item => item.GetProperty("state").GetString() == "candidate");
        Assert.Contains(preview.GetProperty("items").EnumerateArray(), item => item.GetProperty("reason").GetString() == "live-process");

        var request = Request(preview, "generations");
        using var response = await client.PostAsJsonAsync(ApplyPath, request);
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadAsStringAsync();
        Assert.Contains("\"removed\"", result);
        Assert.False(Directory.Exists(candidate));
        Assert.True(Directory.Exists(live));
        Assert.True(Directory.Exists(unknown));
        Assert.True(Directory.Exists(linked));

        using var replay = await client.PostAsJsonAsync(ApplyPath, request);
        Assert.Equal(result, await replay.Content.ReadAsStringAsync());
        using var other = host.CreateClient();
        await Authenticate(host, other, "other-admin");
        using var refused = await other.PostAsJsonAsync(ApplyPath, request);
        Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
    }

    [Fact]
    public async Task ADisappearedCandidateInvalidatesTheWholeInitialPreview()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var first = Generation(paths);
        var second = Generation(paths);
        using var client = host.CreateClient();
        await Authenticate(host, client, "admin");
        var preview = await Preview(client, "generations");
        Directory.Delete(first, recursive: true);

        using var response = await client.PostAsJsonAsync(ApplyPath, Request(preview, "generations"));

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains("storage_cleanup_preview_stale", await response.Content.ReadAsStringAsync());
        Assert.True(Directory.Exists(second));
    }

    [Fact]
    public async Task AnotherRootAndPendingPlatformRecoveryFenceExecutableCleanup()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var (cli, core) = CoreStorageArtifactInspection.ResolveTargets(paths, null);
        foreach (var path in new[] { cli, core })
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, "installed");
        }
        var id = Guid.NewGuid().ToString("N");
        var assets = new[] { Asset("cli"), Asset("core") };
        var selection = new PlatformReleaseSelection(
            new("hosty-platform-update-source.0.1", "index", "selected", "revision"),
            new("selected", "release", assets[0].Sha256),
            new("hosty-platform-release.0.1", assets[0].Sha256, "2.0.0", new string('f', 40), assets),
            assets[0].Sha256, assets[0].Sha256);
        var replacements = new[] { Replacement("cli", cli), Replacement("core", core) };
        var operation = new PlatformUpdateOperation("hosty-platform-update.0.1", id, paths.DataRoot,
            selection, PlatformFeedSource.CurrentRid, "completed", null, replacements, DateTimeOffset.UtcNow);
        var journal = PlatformUpdateTransaction.JournalPath(paths.DataRoot);
        CoreLaunchFiles.Write(journal, operation, PlatformUpdateJson.Default.PlatformUpdateOperation);
        using var client = host.CreateClient();
        await Authenticate(host, client, "admin");
        var preview = await Preview(client, "executables");
        Assert.Equal(2, preview.GetProperty("items").EnumerateArray().Count(item => item.GetProperty("state").GetString() == "candidate"));

        CoreLaunchFiles.Write(PlatformUpdateTransaction.OwnerPath(cli),
            new PlatformUpdateOwner(Path.Combine(paths.DataRoot, "other-root"), id), PlatformUpdateJson.Default.PlatformUpdateOwner);
        using var crossRoot = await client.PostAsJsonAsync(ApplyPath, Request(preview, "executables"));
        Assert.Equal(HttpStatusCode.Conflict, crossRoot.StatusCode);
        Assert.All(replacements, replacement => Assert.True(File.Exists(replacement.Staged)));

        File.Delete(PlatformUpdateTransaction.OwnerPath(cli));
        CoreLaunchFiles.Write(journal, operation with { Phase = "replacing" }, PlatformUpdateJson.Default.PlatformUpdateOperation);
        using var recovery = await client.PostAsJsonAsync(ApplyPath, Request(preview, "executables"));
        Assert.Equal(HttpStatusCode.Conflict, recovery.StatusCode);
        Assert.All(replacements, replacement => Assert.True(File.Exists(replacement.Staged)));

        CoreLaunchFiles.Write(journal, operation, PlatformUpdateJson.Default.PlatformUpdateOperation);
        using var allowed = await client.PostAsJsonAsync(ApplyPath, Request(preview, "executables"));
        allowed.EnsureSuccessStatusCode();
        Assert.All(replacements, replacement => Assert.False(File.Exists(replacement.Staged)));
        Assert.All(replacements, replacement => Assert.Equal("installed", File.ReadAllText(replacement.Target)));

        PlatformReplacement Replacement(string role, string path)
        {
            var asset = assets.Single(asset => asset.Role == role);
            var stage = $"{path}.{id}.next";
            File.WriteAllText(stage, role);
            return new(role, path, stage, $"{path}.{id}.previous", null, asset);
        }

        static PlatformReleaseAsset Asset(string role)
            => new(role, PlatformFeedSource.CurrentRid, role, "local", role.Length,
                PlatformReleaseReader.Hash(System.Text.Encoding.UTF8.GetBytes(role)), new string('a', 64), "source");
    }

    [Fact]
    public async Task DelegatedApplyRequiresSeparateCleanupPermissionAndDirectAdminRequiresCsrf()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var app = await AppManagementHttpTests.CreateAppClient(host, "net.vendor.storage-proof",
            [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage]);
        var preview = await Preview(app, "generations");
        using var apply = await app.PostAsJsonAsync(ApplyPath, Request(preview, "generations"));
        Assert.Equal(HttpStatusCode.Forbidden, apply.StatusCode);

        using var client = host.CreateClient();
        await Authenticate(host, client, "direct-admin", csrf: false);
        using var noCsrf = await client.PostAsJsonAsync(ApplyPath, Request(preview, "generations"));
        Assert.Equal(HttpStatusCode.Forbidden, noCsrf.StatusCode);
    }

    [Fact]
    public async Task HostBatchRejectsInventedPicksAndRemembersTheChosenGroups()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var candidate = Generation(paths);
        using var client = host.CreateClient();
        await Authenticate(host, client, "batch-admin");
        using var previewResponse = await client.PostAsJsonAsync(BatchPreviewPath, new StorageCleanupBatchPreviewInput("cache"));
        previewResponse.EnsureSuccessStatusCode();
        var preview = await previewResponse.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>();
        var group = Assert.Single(preview!.Groups, item => item is { OwnerId: "hosty:core", GroupId: "generations", State: "eligible" });
        Assert.Equal(2, group.EligibleFiles);
        var pick = new StorageCleanupBatchPick(group.OwnerId, group.InstallationId, group.GroupId, group.PlanDigest!);
        var request = new StorageCleanupBatchApplyInput("cache", Guid.NewGuid(), [pick]);

        using var forged = await client.PostAsJsonAsync(BatchApplyPath, request with { Groups = [pick with { GroupId = "executables" }] });
        Assert.Equal(HttpStatusCode.Conflict, forged.StatusCode);
        using var changedMode = await client.PostAsJsonAsync(BatchApplyPath, request with { Mode = "recoverable" });
        Assert.Equal(HttpStatusCode.Conflict, changedMode.StatusCode);
        using var other = host.CreateClient();
        await Authenticate(host, other, "second-batch-admin");
        using var unauthorized = await other.PostAsJsonAsync(BatchApplyPath, request);
        Assert.Equal(HttpStatusCode.Conflict, unauthorized.StatusCode);
        Assert.True(Directory.Exists(candidate));

        using var response = await client.PostAsJsonAsync(BatchApplyPath, request);
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadAsStringAsync();
        Assert.Contains("\"completed\"", result);
        Assert.False(Directory.Exists(candidate));
        using var replay = await client.PostAsJsonAsync(BatchApplyPath, request);
        Assert.Equal(result, await replay.Content.ReadAsStringAsync());

        var nextCandidate = Generation(paths);
        using var nextPreview = await client.PostAsJsonAsync(BatchPreviewPath, new StorageCleanupBatchPreviewInput("cache"));
        nextPreview.EnsureSuccessStatusCode();
        var nextReview = await nextPreview.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>();
        var nextGroup = Assert.Single(nextReview!.Groups, item => item.State == "eligible");
        using var conflict = await client.PostAsJsonAsync(BatchApplyPath,
            request with { Groups = [pick with { PlanDigest = nextGroup.PlanDigest! }] });
        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
        Assert.Contains("storage_cleanup_request_conflict", await conflict.Content.ReadAsStringAsync());
        Assert.True(Directory.Exists(nextCandidate));
    }

    [Fact]
    public async Task HostBatchResumesPendingCoreOwnerWithTheSameRequest()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var candidate = Generation(paths);
        using var client = host.CreateClient();
        await Authenticate(host, client, "batch-admin");
        using var previewResponse = await client.PostAsJsonAsync(BatchPreviewPath, new StorageCleanupBatchPreviewInput("cache"));
        previewResponse.EnsureSuccessStatusCode();
        var preview = await previewResponse.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>();
        var group = Assert.Single(preview!.Groups, item => item.State == "eligible");
        var request = new StorageCleanupBatchApplyInput("cache", Guid.NewGuid(),
            [new(group.OwnerId, group.InstallationId, group.GroupId, group.PlanDigest!)]);
        using (CoreLaunchFiles.Lock(paths.DataRoot))
        {
            using var response = await client.PostAsJsonAsync(BatchApplyPath, request);
            response.EnsureSuccessStatusCode();
            var pending = await response.Content.ReadFromJsonAsync<StorageCleanupBatchResult>();
            Assert.Equal(request.RequestId, pending!.RequestId);
            Assert.Equal("pending", Assert.Single(pending.Results).State);
            Assert.True(Directory.Exists(candidate));
        }

        using var retry = await client.PostAsJsonAsync(BatchApplyPath, request);
        retry.EnsureSuccessStatusCode();
        var completed = await retry.Content.ReadFromJsonAsync<StorageCleanupBatchResult>();
        Assert.Equal(request.RequestId, completed!.RequestId);
        Assert.Equal("completed", Assert.Single(completed.Results).State);
        Assert.False(Directory.Exists(candidate));
    }

    [Fact]
    public async Task HostBatchReportsChangedCandidatesAndKeepsUnsupportedInstallationsProtected()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await AppManagementHttpTests.CreateAppClient(host, "net.vendor.unsupported",
            [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage]);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var old = Generation(paths);
        var keep = Generation(paths);
        using var client = host.CreateClient();
        await Authenticate(host, client, "batch-admin");
        using var previewResponse = await client.PostAsJsonAsync(BatchPreviewPath, new StorageCleanupBatchPreviewInput("recoverable"));
        previewResponse.EnsureSuccessStatusCode();
        var preview = await previewResponse.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>();
        var unsupported = Assert.Single(preview!.Groups, item => item.OwnerId == "net.vendor.unsupported");
        Assert.Equal("protected", unsupported.State);
        Assert.Null(unsupported.PlanDigest);
        var eligible = Assert.Single(preview.Groups, item => item.State == "eligible");
        Directory.Delete(old, recursive: true);

        var pick = new StorageCleanupBatchPick(eligible.OwnerId, eligible.InstallationId, eligible.GroupId, eligible.PlanDigest!);
        using var response = await client.PostAsJsonAsync(BatchApplyPath,
            new StorageCleanupBatchApplyInput("recoverable", Guid.NewGuid(), [pick]));
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<StorageCleanupBatchResult>();
        var item = Assert.Single(result!.Results);
        Assert.Equal("skipped", item.State);
        Assert.Equal("storage_cleanup_preview_stale", item.Reason);
        Assert.True(Directory.Exists(keep));

        using var scoped = await client.PostAsJsonAsync(BatchPreviewPath,
            new StorageCleanupBatchPreviewInput("cache", unsupported.OwnerId, unsupported.InstallationId));
        scoped.EnsureSuccessStatusCode();
        var scopedPreview = await scoped.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>();
        Assert.Equal(unsupported, Assert.Single(scopedPreview!.Groups));
    }

    [Fact]
    public async Task CoreOwnerRechecksAuthorityBetweenPreviewAndRemoval()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var candidate = Generation(paths);
        var cleanup = host.Services.GetRequiredService<CoreStorageCleanup>();
        var preview = cleanup.Preview(["generations"], null, CancellationToken.None);
        var request = new CoreStorageCleanupApplyRequest(Guid.NewGuid(), ["generations"], preview.PlanDigest);
        var checks = 0;
        var denied = await Assert.ThrowsAsync<CoreProviderException>(() => cleanup.ApplyAsync(request, "principal",
            "admin", null, _ => Task.FromResult(++checks == 1), CancellationToken.None));
        Assert.Equal(403, denied.Status);
        Assert.True(Directory.Exists(candidate));

        var result = await cleanup.ApplyAsync(request, "principal", "admin", null, _ => Task.FromResult(true), CancellationToken.None);
        Assert.Equal("removed", Assert.Single(result.Items).State);
        Assert.False(Directory.Exists(candidate));
    }

    private static CoreStorageCleanupApplyRequest Request(JsonElement preview, string group)
        => new(Guid.NewGuid(), [group], preview.GetProperty("planDigest").GetString()!);

    private static string Generation(CoreDataPaths paths, int owner = -1, DateTimeOffset started = default)
    {
        var id = Guid.NewGuid().ToString("N");
        var path = Directory.CreateDirectory(Path.Combine(paths.CoreRoot, "builds", id)).FullName;
        File.WriteAllText(Path.Combine(path, "runner"), "retained binary");
        CoreLaunchFiles.Write(Path.Combine(path, CoreBuildRetention.Marker),
            new CoreBuildGeneration(id, "runner", DateTimeOffset.UtcNow, owner, started),
            CoreLaunchJson.Default.CoreBuildGeneration);
        return path;
    }

    private static async Task<JsonElement> Preview(HttpClient client, string group)
    {
        using var response = await client.PostAsJsonAsync(PreviewPath, new CoreStorageCleanupPreviewRequest([group]));
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static async Task Authenticate(CoreHttpHarness host, HttpClient client, string id, bool csrf = true)
    {
        var store = host.Services.GetRequiredService<UserDirectoryStore>();
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await store.UpdateAsync(state => state with
        {
            Users = [.. state.Users, new HostUserRecord(id, id + "@example.test", id, "host.admin", false, now, now)],
            Sessions = [.. state.Sessions, new AuthSessionRecord(id, id, now, now.AddHours(1), null, now)],
        });
        var cookie = $"{CoreSessionAuthorization.SessionCookieName}={id}";
        if (csrf)
        {
            cookie += $"; {CoreSessionAuthorization.CsrfCookieName}=csrf";
            client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, "csrf");
        }
        client.DefaultRequestHeaders.Add("Cookie", cookie);
    }
}
