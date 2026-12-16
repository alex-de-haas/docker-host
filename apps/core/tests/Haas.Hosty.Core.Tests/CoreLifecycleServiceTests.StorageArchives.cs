namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public async Task StorageArchives_IncludesExplicitlyDeletableRecoveryAndManualPairsButPreservesNewArchives()
    {
        const string appId = "com.example.notes";
        var (fixture, backups, installation) = await StorageArchiveFixtureAsync();
        var legacy = (await backups.CreateBackupAsync(appId, "manual"))!;
        var recovery = (await backups.CreateBackupAsync(appId, "pre-development-mode", operationId: Guid.NewGuid().ToString("D")))!;
        await backups.SetWorkspaceReturnBackupAsync(appId, recovery.BackupId, installation.InstalledAt, default);
        await fixture.Apps.UpsertAppAsync(installation with { Backup = new("settings-only", ["connections.json"]) });
        var settings = (await backups.CreateBackupAsync(appId, "pre-update"))!;
        var preview = await backups.PreviewStorageArchivesAsync(appId, PanelIdentity.Installation(installation), default);
        Assert.False(preview.Partial);
        Assert.Equal(3, preview.EligibleFiles);
        Assert.Equal(legacy.ArchiveSize + recovery.ArchiveSize + settings.ArchiveSize, preview.EligibleBytes);
        var newer = (await backups.CreateBackupAsync(appId, "manual"))!;

        var request = Guid.NewGuid();
        var result = await ApplyStorageArchiveAsync(backups, installation, preview, request);
        Assert.Equal(new AppBackupStorageApplyResult("completed", preview.EligibleBytes, 3), result);
        Assert.All(new[] { legacy, recovery, settings }, archive => Assert.False(File.Exists(archive.ArchivePath)));
        Assert.Equal(newer.BackupId, Assert.Single(await backups.ListBackupsAsync(appId)).BackupId);
        Assert.True(File.Exists(newer.ArchivePath));
        Assert.Equal(result, await ApplyStorageArchiveAsync(backups, installation, preview, request));
        Assert.Equal("backup_changed", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            backups.CreateBackupAsync(appId, "pre-development-mode", operationId: recovery.BackupId[..36]))).Code);
    }

    [Fact]
    public async Task StorageArchives_SkipsReplacedAndEditedPairsButRemovesUnchangedReviewedArchive()
    {
        const string appId = "com.example.notes";
        var (_, backups, installation) = await StorageArchiveFixtureAsync();
        var unchanged = (await backups.CreateBackupAsync(appId, "manual"))!;
        var replaced = (await backups.CreateBackupAsync(appId, "manual"))!;
        var edited = (await backups.CreateBackupAsync(appId, "pre-update"))!;
        var preview = await backups.PreviewStorageArchivesAsync(appId, PanelIdentity.Installation(installation), default);
        var old = replaced.ArchivePath + ".previous";
        File.Move(replaced.ArchivePath, old);
        File.Copy(old, replaced.ArchivePath);
        var originalModified = File.GetLastWriteTimeUtc(edited.ArchivePath);
        var changed = await File.ReadAllBytesAsync(edited.ArchivePath);
        changed[0] ^= 0x10;
        await File.WriteAllBytesAsync(edited.ArchivePath, changed);
        File.SetLastWriteTimeUtc(edited.ArchivePath, originalModified);

        var result = await ApplyStorageArchiveAsync(backups, installation, preview, Guid.NewGuid());
        Assert.Equal(new AppBackupStorageApplyResult("skipped", unchanged.ArchiveSize, 1, "storage_backup_eligibility_changed"), result);
        Assert.False(File.Exists(unchanged.ArchivePath));
        Assert.True(File.Exists(replaced.ArchivePath));
        Assert.True(File.Exists(old));
        Assert.Equal(changed, await File.ReadAllBytesAsync(edited.ArchivePath));
    }

    [Fact]
    public async Task StorageArchives_ResumesAfterDetachingThePairAndRetryDoesNotTouchANewBackup()
    {
        const string appId = "com.example.notes";
        var (fixture, backups, installation) = await StorageArchiveFixtureAsync();
        var backup = (await backups.CreateBackupAsync(appId, "manual"))!;
        var preview = await backups.PreviewStorageArchivesAsync(appId, PanelIdentity.Installation(installation), default);
        var requestId = Guid.NewGuid();
        var calls = 0;
        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            backups.ApplyStorageArchivesAsync(appId, PanelIdentity.Installation(installation), preview.PlanDigest!, requestId,
                _ => ++calls == 3 ? throw new OperationCanceledException() : Task.CompletedTask, default));
        Assert.False(File.Exists(backup.ArchivePath));
        var root = Path.GetDirectoryName(backup.ArchivePath)!;
        Assert.Equal(2, Directory.GetFiles(root, $".storage-cleanup-{requestId:N}-*").Length);
        var newBackup = (await backups.CreateBackupAsync(appId, "manual"))!;

        var restarted = new AppBackupService(fixture.Paths, fixture.Clock, apps: fixture.Apps);
        var receiptPath = Path.Combine(fixture.Paths.CoreRoot, "storage-backup-archives", appId, $"apply-{requestId:N}.json");
        var originalReceipt = await File.ReadAllTextAsync(receiptPath);
        await File.WriteAllTextAsync(receiptPath, originalReceipt.Replace(backup.BackupId, "substituted", StringComparison.Ordinal));
        Assert.Equal("storage_backup_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            ApplyStorageArchiveAsync(restarted, installation, preview, requestId))).Code);
        Assert.Equal(2, Directory.GetFiles(root, $".storage-cleanup-{requestId:N}-*").Length);
        await File.WriteAllTextAsync(receiptPath, originalReceipt);

        var result = await ApplyStorageArchiveAsync(restarted, installation, preview, requestId);
        Assert.Equal(new AppBackupStorageApplyResult("completed", backup.ArchiveSize, 1), result);
        Assert.Empty(Directory.GetFiles(root, $".storage-cleanup-{requestId:N}-*"));
        Assert.True(File.Exists(newBackup.ArchivePath));
    }

    [Fact]
    public async Task StorageArchives_RecoversThePendingPairWhenOnlyMetadataWasStaged()
    {
        const string appId = "com.example.notes";
        var (fixture, backups, installation) = await StorageArchiveFixtureAsync();
        var backup = (await backups.CreateBackupAsync(appId, "manual"))!;
        var preview = await backups.PreviewStorageArchivesAsync(appId, PanelIdentity.Installation(installation), default);
        var requestId = Guid.NewGuid();
        var root = Path.GetDirectoryName(backup.ArchivePath)!;
        var metadata = Path.ChangeExtension(backup.ArchivePath, ".json");
        var staged = Path.Combine(root, $".storage-cleanup-{requestId:N}-0-metadata");
        var calls = 0;
        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            backups.ApplyStorageArchivesAsync(appId, PanelIdentity.Installation(installation), preview.PlanDigest!, requestId, _ =>
            {
                if (++calls != 2) return Task.CompletedTask;
                File.Move(metadata, staged);
                throw new OperationCanceledException();
            }, default));
        Assert.False(File.Exists(metadata));
        Assert.True(File.Exists(backup.ArchivePath));

        await backups.ApplyScheduledCleanupAsync();
        Assert.True(File.Exists(backup.ArchivePath));
        var restarted = new AppBackupService(fixture.Paths, fixture.Clock, apps: fixture.Apps);
        Assert.Equal(new AppBackupStorageApplyResult("completed", backup.ArchiveSize, 1),
            await ApplyStorageArchiveAsync(restarted, installation, preview, requestId));
        Assert.False(File.Exists(staged));
        Assert.False(File.Exists(backup.ArchivePath));
    }

    [Fact]
    public async Task StorageArchives_EmptyOwnerRootsDoNotConsumeTheListingBudget()
    {
        const string appId = "com.example.notes";
        var (fixture, backups, _) = await StorageArchiveFixtureAsync();
        for (var index = 0; index < 300; index++)
        {
            var empty = Directory.CreateDirectory(Path.Combine(fixture.Paths.BackupsRoot, $"app-{index}")).FullName;
            await File.WriteAllTextAsync(Path.Combine(empty, "workspace-return"), "marker only");
        }
        await backups.CreateBackupAsync(appId, "manual");
        var owners = await backups.ListStorageArchiveOwnersAsync(default);
        Assert.Equal(appId, Assert.Single(owners.AppIds));
        Assert.False(owners.Partial);
    }

    [Fact]
    public async Task StorageArchives_UsesTheLifecycleLockAndRefusesAnOrphanReviewAfterReinstallation()
    {
        const string appId = "com.example.notes";
        var (fixture, backups, installation) = await StorageArchiveFixtureAsync();
        var kept = (await backups.CreateBackupAsync(appId, "manual"))!;
        var root = Path.GetDirectoryName(kept.ArchivePath)!;
        var unknown = Path.Combine(root, "standalone.zip");
        await File.WriteAllTextAsync(unknown, "Unclaimed archive");
        var malformed = Path.Combine(root, "malformed.json");
        await File.WriteAllTextAsync(malformed, "Not JSON");
        await fixture.Apps.RemoveAppAsync(appId);
        var uninstalled = await backups.ListStorageArchiveOwnersAsync(default);
        Assert.Equal(appId, Assert.Single(uninstalled.AppIds));
        Assert.False(uninstalled.Partial);
        var preview = await backups.PreviewStorageArchivesAsync(appId, null, default);
        Assert.True(preview.Partial);
        Assert.Equal(1, preview.EligibleFiles);

        var gate = fixture.Apps.OperationLock(appId);
        await gate.WaitAsync();
        try
        {
            var result = await backups.ApplyStorageArchivesAsync(appId, null, preview.PlanDigest!, Guid.NewGuid(),
                _ => Task.CompletedTask, default);
            Assert.Equal("pending", result.State);
            Assert.True(File.Exists(kept.ArchivePath));
        }
        finally { gate.Release(); }

        await fixture.Apps.UpsertAppAsync(installation with { InstalledAt = installation.InstalledAt.AddSeconds(1) });
        Assert.Equal("storage_backup_installation_changed", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            backups.ApplyStorageArchivesAsync(appId, null, preview.PlanDigest!, Guid.NewGuid(), _ => Task.CompletedTask, default))).Code);

        await fixture.Apps.RemoveAppAsync(appId);
        var applied = await backups.ApplyStorageArchivesAsync(appId, null, preview.PlanDigest!, Guid.NewGuid(),
            _ => Task.CompletedTask, default);
        Assert.Equal(new AppBackupStorageApplyResult("completed", kept.ArchiveSize, 1), applied);
        Assert.True(File.Exists(unknown));
        Assert.True(File.Exists(malformed));
    }

    [Fact]
    public async Task StorageArchives_RejectsLinkedEntriesAndFilesystemScopeRedirects()
    {
        if (OperatingSystem.IsWindows()) return; // Creating a file link requires Developer Mode or additional privileges.
        const string appId = "com.example.notes";
        var (fixture, backups, installation) = await StorageArchiveFixtureAsync();
        var archive = (await backups.CreateBackupAsync(appId, "manual"))!;
        var actual = Path.Combine(fixture.Root, "existing-archive.zip");
        File.Move(archive.ArchivePath, actual);
        File.CreateSymbolicLink(archive.ArchivePath, actual);
        var preview = await backups.PreviewStorageArchivesAsync(appId, PanelIdentity.Installation(installation), default);
        Assert.Equal(new AppBackupStoragePreview(null, 0, 0, true), preview);
        Assert.True(File.Exists(actual));

        var originalRoot = Path.GetDirectoryName(archive.ArchivePath)!;
        var redirectedRoot = Path.Combine(fixture.Root, "backup-outside");
        Directory.Move(originalRoot, redirectedRoot);
        Directory.CreateSymbolicLink(originalRoot, redirectedRoot);
        Assert.Equal("storage_backup_scope_unavailable", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            backups.PreviewStorageArchivesAsync(appId, PanelIdentity.Installation(installation), default))).Code);
    }

    private static async Task<(LifecycleFixture Fixture, AppBackupService Backups, AppRecord Installation)> StorageArchiveFixtureAsync()
    {
        const string appId = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new AppInstallRequest(await fixture.WriteManifestAsync("1.0.0")));
        Directory.CreateDirectory(fixture.Paths.CoreRoot);
        var data = Path.Combine(fixture.Paths.AppsRoot, appId, "data");
        await File.WriteAllTextAsync(Path.Combine(data, "connections.json"), "{}");
        return (fixture, new AppBackupService(fixture.Paths, fixture.Clock, apps: fixture.Apps), (await fixture.Apps.GetAppAsync(appId))!);
    }

    private static Task<AppBackupStorageApplyResult> ApplyStorageArchiveAsync(AppBackupService backups, AppRecord app,
        AppBackupStoragePreview preview, Guid request)
        => backups.ApplyStorageArchivesAsync(app.Id, PanelIdentity.Installation(app), preview.PlanDigest!, request,
            _ => Task.CompletedTask, default);
}
