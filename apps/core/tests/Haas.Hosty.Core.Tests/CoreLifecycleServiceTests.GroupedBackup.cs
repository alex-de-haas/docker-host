using System.IO.Compression;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    private static StorageGroupLayout CheckpointLayout(string durable = "cache/portable", int revision = 1)
        => new(2, [new("library", "Library", "essential", "Catalog", ["data/db"], Backup: "include"),
            new("portable", "Second directory", "essential", "Portable records", [durable], Backup: "include"),
            new("images", "Images", "cache", "Generated images", ["data/derived/images"], Backup: "exclude")], revision);

    [Fact]
    public async Task GroupedCheckpoint_RestoresRenamedGroupAndUnclassifiedRecordsWhilePreservingExcludedData()
    {
        const string id = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new(await fixture.WriteManifestAsync("1.0.0")));
        await fixture.Apps.UpdateAppAsync(id, app => app with { StorageGroups = CheckpointLayout() });
        var root = Path.Combine(fixture.Paths.AppsRoot, id);
        void Write(string path, string body)
        {
            var file = Path.Combine(root, path);
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.WriteAllText(file, body);
        }
        Write("data/notes.txt", "one");
        Write("data/db/index", "two");
        Write("cache/portable/asset", "three");
        Write("data/derived/images/skip", "four");
        Write("cache/other/skip", "five");
        var archive = (await fixture.Backups.CreateBackupAsync(id, AppBackupService.AppInitiatedReason))!;
        Assert.Equal(3, archive.FileCount);
        Assert.Equal(11, archive.LogicalBytes);
        Assert.Equal(".groups-zip", Path.GetExtension(archive.ArchivePath));
        using (var zip = ZipFile.OpenRead(archive.ArchivePath))
        {
            Assert.NotNull(zip.GetEntry("groups/portable/0/asset"));
            Assert.NotNull(zip.GetEntry("unclassified/notes.txt"));
            Assert.DoesNotContain(zip.Entries, e => e.Name == "skip");
        }
        await fixture.Apps.UpdateAppAsync(id, app => app with { StorageGroups = CheckpointLayout("cache/rebound", 2) with {
            Migrations = [new("portable-v2", 1, "portable", "cache/portable", "cache/rebound", "service", "ASSET_DIR")] } });
        Write("data/derived/images/skip", "retained");
        Write("data/derived/post-checkpoint", "discard");
        Write("data/notes.txt", "changed");
        Write("cache/rebound/later", "discard");
        var restored = await fixture.Backups.RestoreBackupAsync(id, archive.BackupId, true);
        Assert.Equal(archive.BackupId, restored!.BackupId);
        Assert.Equal("one", File.ReadAllText(Path.Combine(root, "data/notes.txt")));
        Assert.Equal("retained", File.ReadAllText(Path.Combine(root, "data/derived/images/skip")));
        Assert.Equal("three", File.ReadAllText(Path.Combine(root, "cache/rebound/asset")));
        Assert.False(File.Exists(Path.Combine(root, "cache/rebound/later")));
        Assert.False(File.Exists(Path.Combine(root, "data/derived/post-checkpoint")));
        Assert.Equal("five", File.ReadAllText(Path.Combine(root, "cache/other/skip")));
        Assert.Contains(await fixture.Backups.ListBackupsAsync(id), b => b.Reason == "pre-restore" && b.Coverage?.LayoutRevision == 2);
    }

    [Fact]
    public async Task GroupedCheckpoint_RefusesLinkedInputAndKeepsAPreviousRecoveryPoint()
    {
        const string id = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new(await fixture.WriteManifestAsync("1.0.0")));
        await fixture.Apps.UpdateAppAsync(id, app => app with { StorageGroups = CheckpointLayout() });
        var appRoot = Path.Combine(fixture.Paths.AppsRoot, id);
        Directory.CreateDirectory(Path.Combine(appRoot, "data", "db"));
        var backup = (await fixture.Backups.CreateBackupAsync(id, "manual"))!;
        var outside = Directory.CreateDirectory(Path.Combine(fixture.Root, "unmanaged")).FullName;
        await File.WriteAllTextAsync(Path.Combine(outside, "untouched"), "external");
        var link = Path.Combine(appRoot, "data", "db", "unexpected");
        if (OperatingSystem.IsWindows())
        {
            var command = new System.Diagnostics.ProcessStartInfo("cmd.exe") { UseShellExecute = false };
            foreach (var arg in new[] { "/d", "/c", "mklink", "/J", link, outside }) command.ArgumentList.Add(arg);
            using var process = System.Diagnostics.Process.Start(command)!;
            await process.WaitForExitAsync();
            Assert.Equal(0, process.ExitCode);
        }
        else Directory.CreateSymbolicLink(link, outside);
        await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Backups.CreateBackupAsync(id, "manual"));
        await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Backups.RestoreBackupAsync(id, backup.BackupId, false));
        Assert.Single(await fixture.Backups.ListBackupsAsync(id));
        Assert.Equal("external", File.ReadAllText(Path.Combine(outside, "untouched")));
    }

    [Fact]
    public void GroupedLayout_StableSlotsRequireADirectMoveForPhysicalRenames()
    {
        var old = CheckpointLayout();
        var next = CheckpointLayout("cache/rebound", revision: 2);
        Assert.Throws<AppLifecycleException>(() => next.TransitionsFrom(old));
        var move = new StoragePathTransition("portable-v2", 1, "portable", "cache/portable", "cache/rebound", "service", "ASSET_DIR");
        next = next with { Migrations = [move] };
        Assert.Null(next.ValidationError());
        Assert.Equal(move, Assert.Single(next.TransitionsFrom(old)));
        Assert.Empty(next.TransitionsFrom(next));
        Assert.Throws<AppLifecycleException>(() => old.TransitionsFrom(next));
        Assert.NotNull((next with { Migrations = [move with { From = "../private" }] }).ValidationError());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task GroupedRestore_RecoveryDropsPartialCandidateOrFinishesDurableCommit(bool committed)
    {
        const string id = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new(await fixture.WriteManifestAsync("1.0.0")));
        var installed = (await fixture.Apps.UpdateAppAsync(id, app => app with { StorageGroups = CheckpointLayout() })).App;
        var fs = new GroupedStorageFiles(fixture.Paths, id);
        var token = Guid.NewGuid().ToString("N");
        var stages = new List<GroupedRestoreStage>();
        var swaps = new List<GroupedRestoreSwap>();
        foreach (var (root, target) in new[] { ("data", "db"), ("cache", "portable") })
        {
            var stage = root + "/.hosty-restore-" + token;
            var name = root + "/" + target;
            Directory.CreateDirectory(fs.Resolve(stage + "/old"));
            Directory.CreateDirectory(fs.Resolve(stage + "/new/" + target));
            Directory.CreateDirectory(fs.Resolve(name));
            File.WriteAllText(fs.Resolve(name + "/value"), "old");
            File.WriteAllText(fs.Resolve(stage + "/new/" + target + "/value"), "new");
            stages.Add(new(root, RestoreIdentity.Of(fs.Inspect(stage))!));
            swaps.Add(new(name, RestoreIdentity.Of(fs.Inspect(name)), RestoreIdentity.Of(fs.Inspect(stage + "/new/" + target))));
        }
        var journal = new GroupedRestoreJournal(id, installed.InstalledAt, token, committed ? "committed" : "switching", stages.ToArray(), swaps.ToArray());
        await JsonStorage.WriteAsync(Path.Combine(fixture.Paths.CoreRoot, "group-restores", id, "transaction.json"), journal, true);
        for (var i = 0; i < swaps.Count; i++)
        {
            var swap = swaps[i];
            var root = stages[i].Root;
            var stage = root + "/.hosty-restore-" + token;
            var incoming = stage + "/new/" + swap.Path.Split('/')[1];
            fs.Move(swap.Path, stage + "/old/" + i, swap.Original!);
            if (committed || i == 0) fs.Move(incoming, swap.Path, swap.Incoming!);
        }
        var restarted = new AppBackupService(fixture.Paths, fixture.Clock);
        await restarted.RecoverGroupedRestoreAsync(id, CancellationToken.None);
        await restarted.RecoverGroupedRestoreAsync(id, CancellationToken.None);
        foreach (var swap in swaps) Assert.Equal(committed ? "new" : "old", File.ReadAllText(fs.Resolve(swap.Path + "/value")));
        Assert.False(GroupedRestore.IsPending(fixture.Paths, id));
    }
}
