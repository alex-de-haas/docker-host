using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public async Task FullRemoval_LargeFilesAndManyEntriesAllowConfirmation()
    {
        const string id = "com.example.notes";
        var f = await LifecycleFixture.CreateAsync(shortPaths: true);
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0")));
        var source = Directory.CreateDirectory(f.Paths.ResolveManagedCheckoutPath(id)).FullName;
        await RunGitAsync(source, ["init"]);
        try
        {
            // Exceed the previous file count and byte limits, the Git runner's 4 MiB output
            // budget and, on Unix, the storage report's per-directory limit for mount checks.
            var (count, prefix) = OperatingSystem.IsWindows() ? (20_001, 210) : (100_001, 48);
            var many = Directory.CreateDirectory(Path.Combine(source, new string('x', prefix))).FullName;
            for (var i = 0; i < count; i++)
                File.Create(Path.Combine(many, $"{i}.txt")).Dispose();
            var large = Path.Combine(source, "large.bin");
            using (var file = File.Create(large)) file.SetLength(256L * 1024 * 1024 + 1);
            AppRemovalPlan plan;
            using (File.Open(large, FileMode.Open, FileAccess.Read, FileShare.None))
            {
                plan = await f.Service.CreateRemovalPlanAsync(id, AppRemoveRequest.FullRemoval(), default);
                Assert.False(plan.SourceReview!.Unknown);
                Assert.True(plan.SourceReview.GitCheckIncomplete);
            }

            await f.Service.ApplyRemovalAsync(plan, default);
            Assert.False(Directory.Exists(source));
            Assert.Null(await f.Apps.GetAppAsync(id));
        }
        finally { CoreOwnedDirectoryCleanup.Delete(source); }
    }

    [Fact]
    public async Task FullRemoval_DependencyChangesDoNotInvalidateReviewOrRemoveLinkTargets()
    {
        const string id = "com.example.notes";
        var f = await LifecycleFixture.CreateAsync(shortPaths: true);
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0")));
        var source = Directory.CreateDirectory(f.Paths.ResolveManagedCheckoutPath(id)).FullName;
        await RunGitAsync(source, ["init"]);
        await WriteRemovalMarker(Path.Combine(source, "web"));
        await RunGitAsync(source, ["add", "."]);
        await RunGitAsync(source, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial"]);
        var top = await WriteRemovalMarker(Path.Combine(source, "node_modules"));
        var nested = Path.Combine(source, "web", "node_modules");
        await WriteRemovalMarker(nested);
        var outside = Path.Combine(f.Root, "outside");
        var keep = await WriteRemovalMarker(outside);
        await CreateDeleteDirectoryLink(Path.Combine(nested, "linked"), outside);

        var first = await f.Service.CreateRemovalPlanAsync(id, new(), default);
        Assert.DoesNotContain(first.SourceReview!.Details, detail => detail.Contains("uncommitted changes"));
        var plan = await f.Service.SelectRemovalOptionsAsync(first, AppRemoveRequest.FullRemoval(), default);
        Assert.False(plan.SourceReview!.Unknown);
        Assert.False(plan.SourceReview.DeletingUncommittedChanges);
        Assert.False(plan.SourceReview.GitCheckIncomplete);
        await File.WriteAllTextAsync(top, "changed dependency");
        await File.WriteAllTextAsync(Path.Combine(nested, "new.js"), "new dependency");
        await f.Service.ApplyRemovalAsync(plan, default);

        Assert.False(Directory.Exists(source));
        Assert.Equal("original", await File.ReadAllTextAsync(keep));
    }

    [Fact]
    public async Task FullRemoval_DeletesOwnedDirectoriesWithoutFollowingLinksToAnotherApp()
    {
        const string id = "com.example.notes";
        const string other = "com.example.notes.pro";
        var f = await LifecycleFixture.CreateAsync(shortPaths: true);
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0", id: id)));
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0", id: other)));

        var root = Path.Combine(f.Paths.AppsRoot, id);
        var legacy = Path.Combine(f.Paths.SourcesRoot, id);
        var backups = Path.Combine(f.Paths.BackupsRoot, id);
        await WriteRemovalMarker(f.Paths.ResolveManagedCheckoutPath(id));
        await WriteRemovalMarker(legacy);
        await WriteRemovalMarker(backups);
        var outside = Path.Combine(f.Paths.AppsRoot, other, "data");
        var keep = await WriteRemovalMarker(outside);
        var otherBackup = await WriteRemovalMarker(Path.Combine(f.Paths.BackupsRoot, other));
        var otherSource = await WriteRemovalMarker(Path.Combine(f.Paths.SourcesRoot, other));
        string[] readOnly = [keep, await WriteRemovalMarker(Path.Combine(root, "logs")),
            await WriteRemovalMarker(Path.Combine(root, "run")), await WriteRemovalMarker(Path.Combine(root, "vendor"))];
        try
        {
            foreach (var file in readOnly) File.SetAttributes(file, File.GetAttributes(file) | FileAttributes.ReadOnly);
            var original = File.GetAttributes(keep);
            await CreateDeleteDirectoryLink(Path.Combine(root, "vendor", "linked-data"), outside);

            var plan = await f.Service.CreateRemovalPlanAsync(id, AppRemoveRequest.FullRemoval(), default);
            await f.Service.ApplyRemovalAsync(plan, default);

            Assert.Null(await f.Apps.GetAppAsync(id));
            Assert.False(Path.Exists(root));
            Assert.False(Path.Exists(legacy));
            Assert.False(Path.Exists(backups));
            Assert.NotNull(await f.Apps.GetAppAsync(other));
            Assert.Equal(original, File.GetAttributes(keep));
            foreach (var file in new[] { keep, otherBackup, otherSource })
                Assert.Equal("original", await File.ReadAllTextAsync(file));
        }
        finally
        {
            foreach (var file in readOnly)
                if (File.Exists(file)) File.SetAttributes(file, FileAttributes.Normal);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FullRemoval_OrdinaryAndGranularRequestsLeaveUnselectedFiles(bool granular)
    {
        const string id = "com.example.notes";
        var f = await LifecycleFixture.CreateAsync();
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0")));
        var root = Path.Combine(f.Paths.AppsRoot, id);
        var extra = await WriteRemovalMarker(root);
        var data = await WriteRemovalMarker(Path.Combine(root, "data"));
        var source = await WriteRemovalMarker(f.Paths.ResolveManagedCheckoutPath(id));
        var backup = await WriteRemovalMarker(Path.Combine(f.Paths.BackupsRoot, id));
        var options = new AppRemoveRequest(DeleteData: granular, DeleteBackups: granular, DeleteSource: granular);

        var plan = await f.Service.CreateRemovalPlanAsync(id, options, default);
        await f.Service.ApplyRemovalAsync(plan, default);

        Assert.Null(await f.Apps.GetAppAsync(id));
        Assert.Equal("original", await File.ReadAllTextAsync(extra));
        foreach (var file in new[] { data, source, backup, Path.Combine(root, "retained-config.json") })
            Assert.Equal(!granular, File.Exists(file));
    }

    [Theory]
    [InlineData("runtime_remove_failed")]
    [InlineData("removal_source_changed")]
    [InlineData("removal_runtime_unverified")]
    public async Task FullRemoval_RequiresVerifiedRuntimeRemovalAndUnchangedSource(string expected)
    {
        const string id = "com.example.notes";
        var f = await LifecycleFixture.CreateAsync();
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0")));
        var extra = await WriteRemovalMarker(Path.Combine(f.Paths.AppsRoot, id));
        var source = await WriteRemovalMarker(f.Paths.ResolveManagedCheckoutPath(id));
        var backup = await WriteRemovalMarker(Path.Combine(f.Paths.BackupsRoot, id));
        if (expected == "removal_runtime_unverified")
            await f.Apps.UpdateAppAsync(id, app => app with { ManifestPath = null });
        var plan = await f.Service.CreateRemovalPlanAsync(id, AppRemoveRequest.FullRemoval(), default);
        if (expected == "runtime_remove_failed")
            f.Adapter.RemoveProbe = () => throw new AppLifecycleException("runtime_remove_failed", "Runtime failed to stop.");
        if (expected == "removal_source_changed")
            f.Adapter.RemoveProbe = () => File.WriteAllTextAsync(source, "modified");

        var error = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.ApplyRemovalAsync(plan, default));

        Assert.Equal(expected, error.Code);
        Assert.NotNull(await f.Apps.GetAppAsync(id));
        Assert.Equal("original", await File.ReadAllTextAsync(extra));
        Assert.Equal("original", await File.ReadAllTextAsync(backup));
        Assert.Equal(expected == "removal_source_changed" ? "modified" : "original", await File.ReadAllTextAsync(source));
    }

    [Fact]
    public async Task FullRemoval_LinkedBackupRootBlocksDeletionBeforeSourceIsTouched()
    {
        const string id = "com.example.notes";
        var f = await LifecycleFixture.CreateAsync(shortPaths: true);
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0")));
        var outside = Path.Combine(f.Root, "outside");
        var keep = await WriteRemovalMarker(outside);
        var source = await WriteRemovalMarker(f.Paths.ResolveManagedCheckoutPath(id));
        Directory.CreateDirectory(f.Paths.BackupsRoot);
        await CreateDeleteDirectoryLink(Path.Combine(f.Paths.BackupsRoot, id), outside);

        var plan = await f.Service.CreateRemovalPlanAsync(id, AppRemoveRequest.FullRemoval(), default);
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.ApplyRemovalAsync(plan, default));

        Assert.Equal("removal_path_unverified", error.Code);
        Assert.NotNull(await f.Apps.GetAppAsync(id));
        Assert.True(File.Exists(source));
        Assert.True(File.Exists(keep));
    }

    [Theory]
    [InlineData("logs")]
    [InlineData("manifest.json")]
    [InlineData("state.json")]
    [InlineData("root")]
    public async Task FullRemoval_LockedFileOnWindowsReportsFailureAndAllowsRetry(string locked)
    {
        if (!OperatingSystem.IsWindows()) return;
        const string id = "com.example.notes";
        var f = await LifecycleFixture.CreateAsync();
        await f.Service.InstallAsync(new(await f.WriteManifestAsync("1.0.0")));
        var root = Path.Combine(f.Paths.AppsRoot, id);
        var manifest = Path.Combine(root, "manifest.json");
        var original = await File.ReadAllTextAsync(manifest);
        await f.Apps.UpdateAppAsync(id, app => app with { ManifestPath = manifest });
        var log = await WriteRemovalMarker(Path.Combine(root, "logs"));
        var plan = await f.Service.CreateRemovalPlanAsync(id, AppRemoveRequest.FullRemoval(), default);
        // The scanner holds the open directory without delete sharing until enumeration ends.
        using (var scan = new StorageWindowsFileSystem().Walk(root, default).GetEnumerator())
        using (var file = locked == "root" ? null : File.Open(locked == "logs" ? log : Path.Combine(root, locked),
                   FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (locked == "root") Assert.True(scan.MoveNext());
            var error = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.ApplyRemovalAsync(plan, default));
            Assert.Equal("app_cleanup_failed", error.Code);
            Assert.NotNull(await f.Apps.GetAppAsync(id));
            Assert.Equal(original, await File.ReadAllTextAsync(manifest));
        }
        var restarted = f.RecreateService();
        await restarted.ApplyRemovalAsync(await restarted.CreateRemovalPlanAsync(id, AppRemoveRequest.FullRemoval(), default), default);
        Assert.False(Path.Exists(root));
    }

    private static async Task<string> WriteRemovalMarker(string directory)
    {
        Directory.CreateDirectory(directory);
        var path = Path.Combine(directory, "marker.txt");
        await File.WriteAllTextAsync(path, "original");
        return path;
    }
}
