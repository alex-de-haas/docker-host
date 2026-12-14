using System.Buffers.Binary;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed class AppBackupServiceTests
{
    [Theory]
    [InlineData(0, false)]
    [InlineData(1, false)]
    [InlineData(2, false)]
    [InlineData(2, true)]
    public async Task PrimaryRestore_RecoversInterruptedMovesAndChecksInstallation(int moves, bool committed)
    {
        const string id = "com.example.notes";
        var fixture = BackupFixture.Create();
        var paths = fixture.Paths;
        var now = fixture.Clock.UtcNow;
        var app = new AppRecord(id, "Notes", null, "1.0.0", "runtime", false, "installed", null, null, null,
            "stopped", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now);
        var token = Guid.NewGuid().ToString("N");
        var root = Path.GetDirectoryName(fixture.DataPath)!;
        var stage = $"data.restore-{token}.tmp";
        var old = $"data.replaced-{token}.tmp";
        Directory.CreateDirectory(Path.Combine(root, stage));
        File.WriteAllText(Path.Combine(root, stage, "value"), "new");
        File.WriteAllText(Path.Combine(root, "data", "value"), "old");
        // Windows refuses recursive deletion of a tree containing a read-only file.
        // Both rollback and committed cleanup must retire the journal in that case.
        var discarded = Path.Combine(root, committed ? "data" : stage, "value");
        File.SetAttributes(discarded, File.GetAttributes(discarded) | FileAttributes.ReadOnly);
        var swap = new GroupedRestoreSwap("data", RestoreIdentity.Of(StorageFileSystem.ReadManagedEntry(root, "data")),
            RestoreIdentity.Of(StorageFileSystem.ReadManagedEntry(root, stage)));
        var journal = new GroupedRestoreJournal(id, now, token, committed ? GroupedRestore.PrimaryCommitted : GroupedRestore.PrimarySwitch, [], [swap]);
        await JsonStorage.WriteDurablePrivateAsync(Path.Combine(paths.CoreRoot, "group-restores", id, "transaction.json"), journal, default);
        if (moves >= 1) Directory.Move(fixture.DataPath, Path.Combine(root, old));
        if (moves >= 2) Directory.Move(Path.Combine(root, stage), fixture.DataPath);
        await Assert.ThrowsAsync<AppLifecycleException>(() => GroupedRestore.RecoverAsync(paths, app with { InstalledAt = now.AddDays(1) }, default));
        Assert.True(GroupedRestore.IsPending(paths, id));
        await GroupedRestore.RecoverAsync(paths, app, default);
        await GroupedRestore.RecoverAsync(paths, app, default);
        Assert.Equal(committed ? "new" : "old", File.ReadAllText(Path.Combine(fixture.DataPath, "value")));
        Assert.False(GroupedRestore.IsPending(paths, id));
        Assert.Empty(Directory.GetDirectories(root, "*.tmp"));
    }

    [Fact]
    public async Task PrimaryRestore_CorruptArchiveRollsBackStaging()
    {
        var fixture = BackupFixture.Create();
        File.WriteAllText(Path.Combine(fixture.DataPath, "value"), "old");
        const string id = "com.example.notes";
        using var invalid = new MemoryStream([0, 1, 2]);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            GroupedRestore.RestorePrimaryAsync(fixture.Paths, id, fixture.Clock.UtcNow, invalid, default));
        Assert.False(GroupedRestore.IsPending(fixture.Paths, id));
        Assert.Empty(Directory.GetDirectories(Path.GetDirectoryName(fixture.DataPath)!, "*.tmp"));
        Assert.Equal("old", File.ReadAllText(Path.Combine(fixture.DataPath, "value")));
    }

    [Theory]
    [InlineData("unrelated.json", true)]
    [InlineData("b2.json", false)]
    [InlineData("duplicate.json", true)]
    public async Task ExplicitDelete_RefusesAmbiguousMetadata(string filename, bool hasPath)
    {
        const string id = "com.example.notes";
        var fixture = BackupFixture.Create();
        Directory.CreateDirectory(fixture.BackupRoot);
        var archive = Path.Combine(fixture.BackupRoot, "b2.zip");
        var metadata = Path.Combine(fixture.BackupRoot, filename);
        File.WriteAllText(archive, "archive");
        File.WriteAllText(metadata, MetadataJson(id, "b2", hasPath ? archive : null));
        if (filename == "duplicate.json") File.Copy(metadata, Path.Combine(fixture.BackupRoot, "b2.json"));
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Service.DeleteBackupAsync(id, "b2"));
        Assert.Equal("backup_delete_failed", error.Code);
        Assert.True(File.Exists(archive));
        Assert.True(File.Exists(metadata));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ExplicitDelete_PreservesRetryOnSharingViolation(bool archiveLocked)
    {
        if (!OperatingSystem.IsWindows()) return;
        const string id = "com.example.notes";
        var fixture = BackupFixture.Create();
        File.WriteAllText(Path.Combine(fixture.DataPath, "value"), "content");
        var backup = Assert.IsType<AppBackupRecord>(await fixture.Service.CreateBackupAsync(id, "manual"));
        var metadata = Path.Combine(fixture.BackupRoot, backup.BackupId + ".json");
        using (File.Open(archiveLocked ? backup.ArchivePath : metadata, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            var error = await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Service.DeleteBackupAsync(id, backup.BackupId));
            Assert.Equal("backup_delete_failed", error.Code);
            Assert.Equal(archiveLocked, File.Exists(backup.ArchivePath));
            Assert.True(File.Exists(metadata));
        }
        Assert.True(await fixture.Service.DeleteBackupAsync(id, backup.BackupId));
        Assert.False(File.Exists(metadata));
        Assert.False(File.Exists(backup.ArchivePath));
    }

    [Fact]
    public async Task RestoreBackupAsync_ReplacesDataWithArchiveContent()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        var backup = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(backup);
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "changed");
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "extra.txt"), "extra");

        var restored = await fixture.Service.RestoreBackupAsync("com.example.notes", backup.BackupId, createPreRestoreBackup: false);

        Assert.NotNull(restored);
        Assert.Equal("original", await File.ReadAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt")));
        Assert.False(File.Exists(Path.Combine(fixture.DataPath, "extra.txt")));
        Assert.DoesNotContain(
            Directory.EnumerateFileSystemEntries(Path.GetDirectoryName(fixture.DataPath)!),
            entry => entry.EndsWith(".tmp", StringComparison.Ordinal));
    }

    [Fact]
    public async Task PreResetCheckpoint_ReopensAndReusesTheFirstCompleteArchive()
    {
        const string appId = "com.example.notes";
        var fixture = BackupFixture.Create();
        var file = Path.Combine(fixture.DataPath, "notes.txt");
        await File.WriteAllTextAsync(file, "before reset");
        var request = Guid.NewGuid().ToString("D");
        var created = await fixture.Service.CreateBackupAsync(appId, "pre-reset", operationId: request);
        Assert.NotNull(created);
        await File.WriteAllTextAsync(file, "later state");

        var reopened = new AppBackupService(fixture.Paths, fixture.Clock);
        var replay = await reopened.CreateBackupAsync(appId, "pre-reset", operationId: request);
        Assert.NotNull(replay);
        Assert.Equal(created.BackupId, replay.BackupId);
        Assert.Equal(created.ArchiveSha256, replay.ArchiveSha256);
        Assert.Single(await reopened.ListBackupsAsync(appId));
        await reopened.RestoreBackupAsync(appId, replay.BackupId, createPreRestoreBackup: false);
        Assert.Equal("before reset", await File.ReadAllTextAsync(file));
    }

    [Fact]
    public async Task BackupAndRestore_IgnoreTheCacheSibling()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "kept");
        // The cache directory sits beside data/ and stays outside the archive.
        var cachePath = Path.Combine(Path.GetDirectoryName(fixture.DataPath)!, "cache");
        Directory.CreateDirectory(cachePath);
        await File.WriteAllTextAsync(Path.Combine(cachePath, "entry.idx"), "derived");

        var backup = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");

        Assert.NotNull(backup);
        using (var archive = System.IO.Compression.ZipFile.OpenRead(backup.ArchivePath))
        {
            Assert.Contains(archive.Entries, entry => entry.Name == "notes.txt");
            Assert.DoesNotContain(archive.Entries, entry => entry.FullName.Contains("cache", StringComparison.Ordinal));
        }

        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "changed");
        var restored = await fixture.Service.RestoreBackupAsync("com.example.notes", backup.BackupId, createPreRestoreBackup: false);

        Assert.NotNull(restored);
        Assert.Equal("kept", await File.ReadAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt")));
        Assert.Equal("derived", await File.ReadAllTextAsync(Path.Combine(cachePath, "entry.idx")));
    }

    [Fact]
    public async Task BusySource_PreservesPreviousBackupAndRemovesIncompleteZipBeforeRetry()
    {
        var fixture = BackupFixture.Create();
        var file = Path.Combine(fixture.DataPath, "held.lock");
        await File.WriteAllTextAsync(file, "original");
        var good = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(good);
        using (File.Open(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
                fixture.Service.CreateBackupAsync("com.example.notes", "pre-update"));
            Assert.Equal("backup_source_busy", error.Code);
            Assert.Equal([good.ArchivePath], Directory.GetFiles(fixture.BackupRoot, "*.zip"));
        }
        var retry = await fixture.Service.CreateBackupAsync("com.example.notes", "pre-update");
        Assert.NotNull(retry);
        Assert.Equal("original", await File.ReadAllTextAsync(file));
        Assert.Equal(2, Directory.GetFiles(fixture.BackupRoot, "*.zip").Length);
    }

    [Fact]
    public async Task BackupAndRestore_SkipDirectoryLinksIntoOwnCache()
    {
        var fixture = BackupFixture.Create();
        var appRoot = Path.GetDirectoryName(fixture.DataPath)!;
        var cachePath = Directory.CreateDirectory(Path.Combine(appRoot, "cache", "native")).FullName;
        var durable = Directory.CreateDirectory(Path.Combine(fixture.DataPath, "native")).FullName;
        var ordinary = Directory.CreateDirectory(Path.Combine(appRoot, "other")).FullName;
        await File.WriteAllTextAsync(Path.Combine(cachePath, "discovery.json"), "rebuildable");
        await File.WriteAllTextAsync(Path.Combine(durable, "thread.jsonl"), "retained");
        await File.WriteAllTextAsync(Path.Combine(ordinary, "included.txt"), "otherwise unchanged");
        var link = Path.Combine(durable, "discovery");
        var otherLink = Path.Combine(durable, "other");
        await CreateDirectoryLinkAsync(link, cachePath);
        await CreateDirectoryLinkAsync(otherLink, ordinary);

        var backup = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");

        Assert.NotNull(backup);
        Assert.Equal(2, backup.FileCount);
        using (var archive = System.IO.Compression.ZipFile.OpenRead(backup.ArchivePath))
        {
            Assert.NotNull(archive.GetEntry("native/thread.jsonl"));
            Assert.NotNull(archive.GetEntry("native/other/included.txt"));
            Assert.DoesNotContain(archive.Entries, item => item.FullName.StartsWith("native/discovery", StringComparison.Ordinal));
        }
        Directory.Delete(link);
        Directory.Delete(cachePath, recursive: true);
        await fixture.Service.RestoreBackupAsync("com.example.notes", backup.BackupId, createPreRestoreBackup: false);

        Assert.Equal("retained", await File.ReadAllTextAsync(Path.Combine(durable, "thread.jsonl")));
        Assert.False(Directory.Exists(link));
        Assert.False(Directory.Exists(cachePath));
    }

    private static async Task CreateDirectoryLinkAsync(string link, string target)
    {
        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateSymbolicLink(link, target);
            return;
        }
        var start = new System.Diagnostics.ProcessStartInfo("cmd.exe") { UseShellExecute = false };
        foreach (var argument in new[] { "/d", "/c", "mklink", "/J", link, target }) start.ArgumentList.Add(argument);
        var result = await ProcessRunner.RunAsync(start, TimeSpan.FromSeconds(10), default);
        Assert.Equal(0, result.ExitCode);
    }

    [Fact]
    public async Task CreateBackupAsync_WritesTheArchiveAndMetadataOwnerOnly()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        // An archive is a full copy of the app's data, so it must not inherit the umask default.
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "secret");

        var backup = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");

        Assert.NotNull(backup);
        var ownerOnlyFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        Assert.Equal(ownerOnlyFile, File.GetUnixFileMode(backup.ArchivePath));
        Assert.Equal(ownerOnlyFile, File.GetUnixFileMode(Path.ChangeExtension(backup.ArchivePath, ".json")));
        Assert.Equal(
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
            File.GetUnixFileMode(Path.GetDirectoryName(backup.ArchivePath)!));
    }

    [Fact]
    public async Task CreateBackupAsync_SameInstant_ProducesDistinctBackups()
    {
        // The fixture clock does not advance between calls, so both backups share a timestamp.
        // Without the random id suffix the second create would collide on the archive path.
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "data");

        var first = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        var second = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");

        Assert.NotNull(first);
        Assert.NotNull(second);
        Assert.NotEqual(first.BackupId, second.BackupId);
        Assert.Equal(2, (await fixture.Service.ListBackupsAsync("com.example.notes")).Count);
    }

    [Fact]
    public async Task RestoreBackupAsync_RejectsCorruptArchiveBeforeTouchingData()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        var backup = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(backup);
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "live");
        await File.AppendAllTextAsync(backup.ArchivePath, "corruption");

        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.RestoreBackupAsync("com.example.notes", backup.BackupId, createPreRestoreBackup: false));

        Assert.Equal("backup_archive_corrupt", error.Code);
        Assert.Equal("live", await File.ReadAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt")));
    }

    [Fact]
    public async Task RestoreBackupAsync_LeavesLiveDataWhenArchiveExtractionFails()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        var backup = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(backup);
        var truncated = (await File.ReadAllBytesAsync(backup.ArchivePath))[..16];
        await File.WriteAllBytesAsync(backup.ArchivePath, truncated);
        var metadataPath = Path.Combine(Path.GetDirectoryName(backup.ArchivePath)!, $"{backup.BackupId}.json");
        var record = await JsonStorage.ReadAsync<AppBackupRecord>(metadataPath);
        Assert.NotNull(record);
        await JsonStorage.WriteAsync(metadataPath, record with
        {
            ArchiveSha256 = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(truncated)).ToLowerInvariant(),
        });
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "live");

        await Assert.ThrowsAnyAsync<Exception>(() =>
            fixture.Service.RestoreBackupAsync("com.example.notes", backup.BackupId, createPreRestoreBackup: false));

        Assert.Equal("live", await File.ReadAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt")));
    }

    [Fact]
    public async Task RestoreBackupAsync_LeavesLiveDataAndCleansStagingWhenEntryCrcIsInvalid()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        var backup = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(backup);

        // Keep the ZIP structure and compressed payload intact, but invalidate the entry's CRC.
        // Matching the archive SHA ensures restore reaches .NET's entry integrity validation.
        var archiveBytes = await File.ReadAllBytesAsync(backup.ArchivePath);
        var endOfDirectory = archiveBytes.Length - 22; // This generated ZIP has no comment.
        Assert.Equal(0x06054b50u, BinaryPrimitives.ReadUInt32LittleEndian(archiveBytes.AsSpan(endOfDirectory)));
        var centralDirectory = checked((int)BinaryPrimitives.ReadUInt32LittleEndian(archiveBytes.AsSpan(endOfDirectory + 16)));
        Assert.Equal(0x02014b50u, BinaryPrimitives.ReadUInt32LittleEndian(archiveBytes.AsSpan(centralDirectory)));
        archiveBytes[centralDirectory + 16] ^= 0xff;
        await File.WriteAllBytesAsync(backup.ArchivePath, archiveBytes);
        await JsonStorage.WriteAsync(Path.ChangeExtension(backup.ArchivePath, ".json"), backup with
        {
            ArchiveSha256 = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(archiveBytes)).ToLowerInvariant(),
        });
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "live");

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            fixture.Service.RestoreBackupAsync("com.example.notes", backup.BackupId, createPreRestoreBackup: false));

        Assert.Equal("live", await File.ReadAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt")));
        Assert.DoesNotContain(
            Directory.EnumerateFileSystemEntries(Path.GetDirectoryName(fixture.DataPath)!),
            entry => entry.EndsWith(".tmp", StringComparison.Ordinal));
    }

    // A backup root is a plain directory an operator can edit, so a metadata file may be truncated,
    // hand-written or copied under a second name. None of those may fail a listing or the retention
    // sweep — the sweep runs in a BackgroundService, where an escaping exception stops the host.
    [Fact]
    public async Task MalformedMetadata_DoesNotBreakListingOrScheduledCleanup()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        var good = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(good);

        // No backupId at all: the reported repro, which faulted the plan's ToDictionary on a null key.
        var orphanMetadataPath = Path.Combine(fixture.BackupRoot, "b1.json");
        var orphanArchivePath = Path.Combine(fixture.BackupRoot, "b1.zip");
        await File.WriteAllTextAsync(orphanMetadataPath, "{}");
        await File.WriteAllBytesAsync(orphanArchivePath, [0x50, 0x4b, 0x05, 0x06]);

        // A second file claiming the same backupId, which faulted the same call on a duplicate key.
        var duplicateMetadataPath = Path.Combine(fixture.BackupRoot, "zz-duplicate.json");
        File.Copy(Path.Combine(fixture.BackupRoot, $"{good.BackupId}.json"), duplicateMetadataPath);

        // Not JSON at all: JsonStorage.ReadAsync surfaces a JsonException from the enumeration.
        var unparsableMetadataPath = Path.Combine(fixture.BackupRoot, "zz-unparsable.json");
        await File.WriteAllTextAsync(unparsableMetadataPath, "{ this is not json");

        var listed = await fixture.Service.ListBackupsAsync("com.example.notes");
        Assert.Equal([good.BackupId], listed.Select(record => record.BackupId));

        var plan = await fixture.Service.CreateCleanupPlanAsync("com.example.notes");
        Assert.DoesNotContain(plan.Candidates, candidate => string.IsNullOrWhiteSpace(candidate.BackupId));

        var applied = await fixture.Service.ApplyScheduledCleanupAsync();

        // The unusable files are skipped, not deleted: only an operator-confirmed cleanup removes an
        // archive Core has no metadata for, so nothing here is automatic.
        Assert.Empty(applied.Deleted);
        Assert.True(File.Exists(orphanMetadataPath));
        Assert.True(File.Exists(orphanArchivePath));
        Assert.True(File.Exists(duplicateMetadataPath));
        Assert.True(File.Exists(unparsableMetadataPath));
        Assert.True(File.Exists(good.ArchivePath));
    }

    [Fact]
    public async Task CleanupPlan_ReusesAnOrphanArchiveDigestWhileTheFileIsUnchanged()
    {
        // An orphan is never deleted automatically, yet its hash was recomputed on every plan — and a
        // plan is built on every backups-list request, after every retention-managed backup, and every
        // six hours. Rewriting the bytes while preserving the file's identity (same length, same write
        // time) is the only way to observe the cache from outside: a re-read would change the digest.
        var fixture = BackupFixture.Create();
        var orphanArchivePath = await CreateOrphanArchiveAsync(fixture);
        var stampedAt = File.GetLastWriteTimeUtc(orphanArchivePath);

        var first = OrphanDigest(await fixture.Service.CreateCleanupPlanAsync("com.example.notes"));
        Assert.NotNull(first);

        await File.WriteAllBytesAsync(orphanArchivePath, [0x50, 0x4b, 0x05, 0x07]);
        File.SetLastWriteTimeUtc(orphanArchivePath, stampedAt);

        Assert.Equal(first, OrphanDigest(await fixture.Service.CreateCleanupPlanAsync("com.example.notes")));
    }

    [Fact]
    public async Task CleanupPlan_RehashesAnOrphanArchiveWhoseFileChanged()
    {
        // The cached digest is what the apply path compares against before deleting, so the cache must
        // never outlive the file it describes.
        var fixture = BackupFixture.Create();
        var orphanArchivePath = await CreateOrphanArchiveAsync(fixture);

        var first = OrphanDigest(await fixture.Service.CreateCleanupPlanAsync("com.example.notes"));
        await File.WriteAllBytesAsync(orphanArchivePath, [0x50, 0x4b, 0x05, 0x06, 0x00]);

        var second = OrphanDigest(await fixture.Service.CreateCleanupPlanAsync("com.example.notes"));
        Assert.NotNull(second);
        Assert.NotEqual(first, second);
    }

    [Fact]
    public async Task ListBackupsAsync_StillReportsRetentionAfterSharingItsRecordsWithThePlan()
    {
        // ListBackupsAsync now hands its parsed records to the plan builder instead of letting it
        // re-read them; the annotation it produces must be unchanged.
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        var manual = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(manual);

        var listed = Assert.Single(await fixture.Service.ListBackupsAsync("com.example.notes"));

        Assert.Equal(manual.BackupId, listed.BackupId);
        Assert.False(listed.Retention?.Eligible);
        Assert.Equal("manual-kept", listed.Retention?.Reason);
        Assert.False(listed.Retention?.WouldDeleteInCurrentPlan);
    }

    [Fact]
    public async Task WorkspaceReturnBackup_SurvivesWorkspaceChainAndReturnUntilReplacedOrDeleted()
    {
        const string appId = "com.example.notes";
        var fixture = BackupFixture.Create();
        var data = Path.Combine(fixture.DataPath, "notes.txt");
        async Task<AppBackupRecord> Snapshot(string content)
        {
            fixture.Clock.UtcNow = fixture.Clock.UtcNow.AddMinutes(1);
            await File.WriteAllTextAsync(data, content);
            return Assert.IsType<AppBackupRecord>(await fixture.Service.CreateBackupAsync(appId, "pre-development-mode",
                operationId: Guid.NewGuid().ToString("D")));
        }

        var installation = fixture.Clock.UtcNow;
        var original = await Snapshot("package data");
        await fixture.Service.SetWorkspaceReturnBackupAsync(appId, original.BackupId, installation, default);
        for (var index = 0; index < 7; index++) await Snapshot($"workspace {index}");

        var restarted = new AppBackupService(fixture.Paths, fixture.Clock);
        var listed = await restarted.ListBackupsAsync(appId);
        var recovery = Assert.Single(listed, backup => backup.IsWorkspaceReturnBackup);
        Assert.Equal(original.BackupId, recovery.BackupId);
        var reinstalled = await restarted.ListBackupsAsync(appId, installation: installation.AddDays(1));
        Assert.DoesNotContain(reinstalled, backup => backup.IsWorkspaceReturnBackup);
        Assert.Contains(reinstalled, backup => backup.BackupId == original.BackupId);
        Assert.False(recovery.Retention!.Eligible);
        Assert.Equal(5, listed.Count(backup => !backup.IsWorkspaceReturnBackup));
        await restarted.RestoreBackupAsync(appId, recovery.BackupId, createPreRestoreBackup: true);
        Assert.Equal("package data", await File.ReadAllTextAsync(data));

        // A clock adjustment must not let creation prune the new point before it is marked.
        fixture.Clock.UtcNow = installation.AddDays(-1);
        var nextTrial = await Snapshot("next package data");
        await restarted.SetWorkspaceReturnBackupAsync(appId, nextTrial.BackupId, installation, default);
        Assert.DoesNotContain(await restarted.ListBackupsAsync(appId), backup => backup.BackupId == original.BackupId && backup.IsWorkspaceReturnBackup);

        // Once superseded, the first archive returns to ordinary keep-last-five retention.
        fixture.Clock.UtcNow = installation.AddDays(1);
        await Snapshot("changed again in the new workspace");
        await restarted.ApplyScheduledCleanupAsync();
        Assert.False(File.Exists(original.ArchivePath));
        Assert.Equal(nextTrial.BackupId, Assert.Single(await restarted.ListBackupsAsync(appId), backup => backup.IsWorkspaceReturnBackup).BackupId);
        Assert.True(await restarted.DeleteBackupAsync(appId, nextTrial.BackupId));
        Assert.DoesNotContain(await restarted.ListBackupsAsync(appId), backup => backup.IsWorkspaceReturnBackup);
        var replay = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            restarted.CreateBackupAsync(appId, "pre-development-mode", operationId: nextTrial.BackupId[..36]));
        Assert.Equal("backup_changed", replay.Code);
    }

    // A real backup beside the orphan, because a plan protects everything but a missing archive while
    // the app has only one backup id to its name — an orphan on its own is never a candidate.
    private static async Task<string> CreateOrphanArchiveAsync(BackupFixture fixture)
    {
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        Assert.NotNull(await fixture.Service.CreateBackupAsync("com.example.notes", "manual"));

        var orphanArchivePath = Path.Combine(fixture.BackupRoot, "orphan.zip");
        await File.WriteAllBytesAsync(orphanArchivePath, [0x50, 0x4b, 0x05, 0x06]);
        return orphanArchivePath;
    }

    private static string? OrphanDigest(AppBackupCleanupPlan plan)
        => plan.Candidates
            .Single(candidate => string.Equals(candidate.CleanupReason, "missing-metadata", StringComparison.Ordinal))
            .ArchiveSha256;

    // A metadata file may omit archivePath entirely. Deleting such a backup must still clear the
    // record instead of throwing out of Path.GetFullPath(null) deep inside the containment check.
    [Fact]
    public async Task DeleteBackupAsync_RemovesMetadataWhenArchivePathIsMissing()
    {
        var fixture = BackupFixture.Create();
        Directory.CreateDirectory(fixture.BackupRoot);
        var metadataPath = Path.Combine(fixture.BackupRoot, "b2.json");
        await File.WriteAllTextAsync(metadataPath, MetadataJson("com.example.notes", "b2", archivePath: null));

        var deleted = await fixture.Service.DeleteBackupAsync("com.example.notes", "b2");

        Assert.True(deleted);
        Assert.False(File.Exists(metadataPath));
    }

    // The directory owns the app identity. A record claiming another app must not reach the cleanup
    // plan, where the candidate would resolve against that app's backup root and delete its files.
    [Fact]
    public async Task CleanupPlan_IgnoresMetadataClaimingAnotherApp()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "original");
        var good = await fixture.Service.CreateBackupAsync("com.example.notes", "manual");
        Assert.NotNull(good);

        var otherBackupRoot = Path.Combine(Path.GetDirectoryName(fixture.BackupRoot)!, "com.example.other");
        Directory.CreateDirectory(otherBackupRoot);
        await File.WriteAllTextAsync(
            Path.Combine(fixture.BackupRoot, "impostor.json"),
            MetadataJson("com.example.other", "impostor", Path.Combine(otherBackupRoot, "impostor.zip")));

        var listed = await fixture.Service.ListBackupsAsync("com.example.notes");
        Assert.Equal([good.BackupId], listed.Select(record => record.BackupId));

        var plan = await fixture.Service.CreateCleanupPlanAsync("com.example.notes");
        Assert.All(plan.Candidates, candidate => Assert.Equal("com.example.notes", candidate.AppId));
    }

    // archivePath is operator-editable, so restore must refuse a path outside the app's backup root:
    // otherwise a hand-written record makes Core extract an arbitrary host archive over app data.
    [Fact]
    public async Task RestoreBackupAsync_RefusesArchivePathOutsideBackupRoot()
    {
        var fixture = BackupFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt"), "live");

        // A real, intact archive that simply does not belong to this app's backup root.
        var plantedSource = Path.Combine(fixture.Root, "planted-source");
        Directory.CreateDirectory(plantedSource);
        await File.WriteAllTextAsync(Path.Combine(plantedSource, "pwned.txt"), "planted");
        var plantedArchive = Path.Combine(fixture.Root, "planted.zip");
        System.IO.Compression.ZipFile.CreateFromDirectory(plantedSource, plantedArchive);
        var plantedSha256 = Convert.ToHexString(
            System.Security.Cryptography.SHA256.HashData(await File.ReadAllBytesAsync(plantedArchive))).ToLowerInvariant();

        Directory.CreateDirectory(fixture.BackupRoot);
        await File.WriteAllTextAsync(
            Path.Combine(fixture.BackupRoot, "escape.json"),
            MetadataJson("com.example.notes", "escape", plantedArchive, plantedSha256));

        var restored = await fixture.Service.RestoreBackupAsync("com.example.notes", "escape", createPreRestoreBackup: false);

        Assert.Null(restored);
        Assert.False(File.Exists(Path.Combine(fixture.DataPath, "pwned.txt")));
        Assert.Equal("live", await File.ReadAllTextAsync(Path.Combine(fixture.DataPath, "notes.txt")));
    }

    // Hand-rolled rather than serialized from AppBackupRecord: these tests need shapes the record
    // cannot express, such as an absent archivePath.
    private static string MetadataJson(string appId, string backupId, string? archivePath, string archiveSha256 = "")
    {
        var archive = archivePath is null
            ? string.Empty
            : $"\"archivePath\":{System.Text.Json.JsonSerializer.Serialize(archivePath)},";
        return $$"""
            {
              "appId": {{System.Text.Json.JsonSerializer.Serialize(appId)}},
              "backupId": {{System.Text.Json.JsonSerializer.Serialize(backupId)}},
              "reason": "manual",
              "createdAt": "2026-06-05T10:00:00+00:00",
              "dataPath": "",
              {{archive}}
              "archiveSha256": {{System.Text.Json.JsonSerializer.Serialize(archiveSha256)}},
              "archiveSize": 0,
              "fileCount": 0
            }
            """;
    }

    private sealed class BackupFixture
    {
        private BackupFixture(AppBackupService service, CoreDataPaths paths, string root, string dataPath, string backupRoot, FakeClock clock)
        {
            Service = service;
            Paths = paths;
            Root = root;
            DataPath = dataPath;
            BackupRoot = backupRoot;
            Clock = clock;
        }

        public AppBackupService Service { get; }

        public CoreDataPaths Paths { get; }

        public string Root { get; }

        public string DataPath { get; }

        public string BackupRoot { get; }

        public FakeClock Clock { get; }

        public static BackupFixture Create()
        {
            var root = Path.Combine(Path.GetTempPath(), $"hosty-core-backup-tests-{Guid.NewGuid():N}");
            var paths = new CoreDataPaths(
                DataRoot: root,
                CoreRoot: Path.Combine(root, "core"),
                AppsRoot: Path.Combine(root, "apps"),
                BackupsRoot: Path.Combine(root, "backups"),
                SourcesRoot: Path.Combine(root, "sources"),
                AuthRoot: Path.Combine(root, "core", "auth"),
                AuditLogPath: Path.Combine(root, "core", "audit", "audit.ndjson"));
            var dataPath = Path.Combine(paths.AppsRoot, "com.example.notes", "data");
            Directory.CreateDirectory(dataPath);
            var clock = new FakeClock(DateTimeOffset.Parse("2026-06-05T10:00:00Z"));
            return new BackupFixture(
                new AppBackupService(paths, clock),
                paths,
                root,
                dataPath,
                Path.Combine(paths.BackupsRoot, "com.example.notes"),
                clock);
        }
    }

    private sealed class FakeClock(DateTimeOffset now) : IClock
    {
        public DateTimeOffset UtcNow { get; set; } = now;
    }
}
