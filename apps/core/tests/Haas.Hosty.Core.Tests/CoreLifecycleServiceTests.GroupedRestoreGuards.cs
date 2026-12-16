using System.IO.Compression;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    private const string RestoreGuardApp = "com.example.notes";

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task GroupedRestore_LegacyCaseAliasBlocksBeforeReplacingAnyLiveData(bool archiveContainsAlias)
    {
        var fixture = await CreateRestoreGuardFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, RestoreGuardApp);
        if (archiveContainsAlias) WriteRestoreGuardFile(root, "data/Private/value", "archived private bytes");
        WriteRestoreGuardFile(root, "data/public", "archived public bytes");
        var legacy = (await fixture.Backups.CreateBackupAsync(RestoreGuardApp, "manual"))!;
        Assert.Null(legacy.Coverage);

        var target = CheckpointLayout();
        target = target with
        {
            Groups = [.. target.Groups, new("private", "Private", "cache", "Retained private asset", ["data/private"], Backup: "exclude")],
        };
        await fixture.Apps.UpdateAppAsync(RestoreGuardApp, app => app with { StorageGroups = target });
        WriteRestoreGuardFile(root, "data/Private/value", "current private bytes");
        WriteRestoreGuardFile(root, "data/public", "current public bytes");

        await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Backups.RestoreBackupAsync(RestoreGuardApp, legacy.BackupId, false));

        Assert.Equal("current private bytes", File.ReadAllText(Path.Combine(root, "data/Private/value")));
        Assert.Equal("current public bytes", File.ReadAllText(Path.Combine(root, "data/public")));
        Assert.False(GroupedRestore.IsPending(fixture.Paths, RestoreGuardApp));
    }

    [Fact]
    public async Task GroupedRestore_OlderArchiveCannotOverwriteAReusedSlotWithoutADirectTransition()
    {
        var fixture = await CreateRestoreGuardFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, RestoreGuardApp);
        static StorageGroupLayout Layout(int revision, params string[] bindings)
            => new(2, [new("library", "Library", "essential", "User documents", bindings, Backup: "include")], revision);

        var old = Layout(1, "data/catalog", "data/letters");
        var intermediate = Layout(2, "data/catalog");
        var latest = Layout(3, "data/catalog", "cache/exports");
        Assert.Empty(intermediate.TransitionsFrom(old));
        Assert.Empty(latest.TransitionsFrom(intermediate));
        await fixture.Apps.UpdateAppAsync(RestoreGuardApp, app => app with { StorageGroups = old });
        WriteRestoreGuardFile(root, "data/catalog/record", "archived record");
        WriteRestoreGuardFile(root, "data/letters/value", "archived letters");
        var backup = (await fixture.Backups.CreateBackupAsync(RestoreGuardApp, "manual"))!;
        using (var zip = ZipFile.OpenRead(backup.ArchivePath))
            Assert.NotNull(zip.GetEntry("groups/library/1/value"));

        await fixture.Apps.UpdateAppAsync(RestoreGuardApp, app => app with { StorageGroups = intermediate });
        await fixture.Apps.UpdateAppAsync(RestoreGuardApp, app => app with { StorageGroups = latest });
        WriteRestoreGuardFile(root, "data/catalog/record", "current record");
        WriteRestoreGuardFile(root, "cache/exports/value", "current exports");

        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Backups.RestoreBackupAsync(RestoreGuardApp, backup.BackupId, false));
        Assert.Equal("backup_layout_incompatible", error.Code);
        Assert.Equal("current exports", File.ReadAllText(Path.Combine(root, "cache/exports/value")));
        Assert.Equal("current record", File.ReadAllText(Path.Combine(root, "data/catalog/record")));
    }

    [Fact]
    public async Task GroupedRestore_InterruptedCommitRetainsEveryOriginalUntilAllLiveIdentitiesMatch()
    {
        var fixture = await CreateRestoreGuardFixtureAsync();
        var installed = (await fixture.Apps.UpdateAppAsync(RestoreGuardApp, app => app with { StorageGroups = CheckpointLayout() })).App;
        var fs = new GroupedStorageFiles(fixture.Paths, RestoreGuardApp);
        var token = Guid.NewGuid().ToString("N");
        var stages = new List<GroupedRestoreStage>();
        var swaps = new List<GroupedRestoreSwap>();
        foreach (var (tier, folder) in new[] { ("data", "db"), ("cache", "portable") })
        {
            var stage = tier + "/.hosty-restore-" + token;
            var live = tier + "/" + folder;
            var incoming = stage + "/new/" + folder;
            var old = stage + "/old/" + stages.Count;
            Directory.CreateDirectory(fs.Resolve(stage + "/old"));
            WriteRestoreGuardFile(fs.AppRoot, live + "/value", "original " + tier);
            WriteRestoreGuardFile(fs.AppRoot, incoming + "/value", "restored " + tier);
            var swap = new GroupedRestoreSwap(live, RestoreIdentity.Of(fs.Inspect(live)), RestoreIdentity.Of(fs.Inspect(incoming)));
            stages.Add(new(tier, RestoreIdentity.Of(fs.Inspect(stage))!));
            swaps.Add(swap);
            fs.Move(live, old, swap.Original!);
            fs.Move(incoming, live, swap.Incoming!);
        }
        var journal = new GroupedRestoreJournal(RestoreGuardApp, installed.InstalledAt, token, "committed", stages.ToArray(), swaps.ToArray());
        await JsonStorage.WriteAsync(Path.Combine(fixture.Paths.CoreRoot, "group-restores", RestoreGuardApp, "transaction.json"), journal, true);

        var cache = swaps[1];
        fs.Move(cache.Path, "cache/displaced", cache.Incoming!);
        var restarted = new AppBackupService(fixture.Paths, fixture.Clock);
        await Assert.ThrowsAsync<AppLifecycleException>(() => restarted.RecoverGroupedRestoreAsync(RestoreGuardApp, CancellationToken.None));
        AssertOriginalsAreRetained();

        WriteRestoreGuardFile(fs.AppRoot, cache.Path + "/value", "independent replacement");
        await Assert.ThrowsAsync<AppLifecycleException>(() => restarted.RecoverGroupedRestoreAsync(RestoreGuardApp, CancellationToken.None));
        AssertOriginalsAreRetained();
        Assert.Equal("independent replacement", File.ReadAllText(fs.Resolve(cache.Path + "/value")));

        Directory.Delete(fs.Resolve(cache.Path), recursive: true);
        fs.Move("cache/displaced", cache.Path, cache.Incoming!);
        await restarted.RecoverGroupedRestoreAsync(RestoreGuardApp, CancellationToken.None);
        Assert.False(GroupedRestore.IsPending(fixture.Paths, RestoreGuardApp));
        Assert.Equal("restored data", File.ReadAllText(fs.Resolve(swaps[0].Path + "/value")));
        Assert.Equal("restored cache", File.ReadAllText(fs.Resolve(cache.Path + "/value")));

        void AssertOriginalsAreRetained()
        {
            Assert.Equal("original data", File.ReadAllText(fs.Resolve($"data/.hosty-restore-{token}/old/0/value")));
            Assert.Equal("original cache", File.ReadAllText(fs.Resolve($"cache/.hosty-restore-{token}/old/1/value")));
            Assert.True(GroupedRestore.IsPending(fixture.Paths, RestoreGuardApp));
        }
    }

    [Fact]
    public async Task GroupedRestore_ColdRestoreRehydratesPreviouslyUnclassifiedDataAdoptedByAnIncludedGroup()
    {
        var fixture = await CreateRestoreGuardFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, RestoreGuardApp);
        var old = CheckpointLayout();
        await fixture.Apps.UpdateAppAsync(RestoreGuardApp, app => app with { StorageGroups = old });
        WriteRestoreGuardFile(root, "data/profile/calendar.json", "retained calendar");
        var backup = (await fixture.Backups.CreateBackupAsync(RestoreGuardApp, "manual"))!;
        using (var zip = ZipFile.OpenRead(backup.ArchivePath))
            Assert.NotNull(zip.GetEntry("unclassified/profile/calendar.json"));

        var adopted = CheckpointLayout(revision: 2);
        adopted = adopted with
        {
            Groups = [.. adopted.Groups, new("profile", "Profile", "essential", "User calendar", ["data/profile"], Backup: "include")],
        };
        Assert.Empty(adopted.TransitionsFrom(old));
        await fixture.Apps.UpdateAppAsync(RestoreGuardApp, app => app with { StorageGroups = adopted });
        Directory.Delete(Path.Combine(root, "data"), recursive: true);
        var cache = Path.Combine(root, "cache");
        if (Directory.Exists(cache)) Directory.Delete(cache, recursive: true);

        var restored = await fixture.Backups.RestoreBackupAsync(RestoreGuardApp, backup.BackupId, false);

        Assert.Equal(backup.BackupId, restored!.BackupId);
        Assert.Equal("retained calendar", File.ReadAllText(Path.Combine(root, "data/profile/calendar.json")));
        var current = (await fixture.Backups.CreateBackupAsync(RestoreGuardApp, "manual"))!;
        using var currentZip = ZipFile.OpenRead(current.ArchivePath);
        Assert.NotNull(currentZip.GetEntry("groups/profile/0/calendar.json"));
        Assert.Null(currentZip.GetEntry("unclassified/profile/calendar.json"));
    }

    [Fact]
    public async Task GroupedRestore_VerifiedNativeArchiveCanSeekAfterHashingTheSameHandle()
    {
        var fixture = await CreateRestoreGuardFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, RestoreGuardApp);
        WriteRestoreGuardFile(root, "data/value", "archived original");
        var backup = (await fixture.Backups.CreateBackupAsync(RestoreGuardApp, "manual"))!;
        var relative = RestoreGuardApp + "/" + Path.GetFileName(backup.ArchivePath);
        var witness = StorageFileSystem.ReadManagedEntry(fixture.Paths.BackupsRoot, relative)!;
        await using var pinned = StorageFileSystem.OpenManagedFile(fixture.Paths.BackupsRoot, relative, witness)!;

        if (!OperatingSystem.IsWindows())
        {
            // Replace the name while preserving the old descriptor. The validated payload stays
            // bound to the original inode even when the visible path now has independent bytes.
            File.Move(backup.ArchivePath, backup.ArchivePath + ".previous");
            File.WriteAllText(backup.ArchivePath, "replacement");
        }
        var checksum = Convert.ToHexString(await System.Security.Cryptography.SHA256.HashDataAsync(pinned));
        Assert.Equal(backup.ArchiveSha256, checksum, ignoreCase: true);
        pinned.Position = 0;
        using var archive = new ZipArchive(pinned, ZipArchiveMode.Read, leaveOpen: true);
        using var stream = new StreamReader(Assert.Single(archive.Entries).Open());
        Assert.Equal("archived original", await stream.ReadToEndAsync());
    }

    private static async Task<LifecycleFixture> CreateRestoreGuardFixtureAsync()
    {
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new(await fixture.WriteManifestAsync("1.0.0")));
        return fixture;
    }

    private static void WriteRestoreGuardFile(string root, string relative, string content)
    {
        var path = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }
}
