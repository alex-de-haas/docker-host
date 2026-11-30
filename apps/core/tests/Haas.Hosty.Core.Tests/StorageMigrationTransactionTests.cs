using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed class StorageMigrationTransactionTests
{
    private const string AppId = "org.independent.reader";
    private const string Digest = "reviewed-target-manifest";
    private static readonly DateTimeOffset Installation = DateTimeOffset.Parse("2026-11-27T06:00:00Z");
    private static readonly StoragePathTransition Transition = new("move-indexes", 0, "indexes",
        "data/old-indexes", "cache/indexes", "web", "APP_INDEXES");

    [Fact]
    public async Task VerifiedCopyIsPublishedBeforeCommitAndReplayKeepsNewRuntimeWrites()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        var transaction = fixture.Transaction;
        var review = Assert.Single(transaction.Preview(AppId, [Transition], default));
        Assert.Equal("copy", review.State);
        Assert.Equal(8, review.LogicalBytes);
        Assert.Equal(8, review.TemporaryBytes);

        await fixture.Begin();
        Assert.Equal("original", File.ReadAllText(fixture.TargetFile));
        Assert.Equal("original", File.ReadAllText(fixture.SourceFile));
        Assert.True(Directory.Exists(Path.Combine(fixture.Target, "empty")));
        Assert.Equal(File.GetLastWriteTimeUtc(fixture.SourceFile), File.GetLastWriteTimeUtc(fixture.TargetFile));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(File.GetUnixFileMode(fixture.SourceFile), File.GetUnixFileMode(fixture.TargetFile));
        Assert.Equal("published", (await new StorageMigrationTransaction(fixture.Paths).GetPendingAsync(AppId, Installation, default))?.Phase);
        Assert.Equal(["data/old-indexes"], await transaction.RetainedBackupPathsAsync(AppId, Installation, default));
        Assert.Equal("storage_migration_pending", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            transaction.CommitAsync(AppId, Installation.AddSeconds(1), Digest, default))).Code);
        Assert.Equal("storage_migration_pending", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            transaction.CommitAsync(AppId, Installation, "other-manifest", default))).Code);

        File.WriteAllText(fixture.TargetFile, "running target updated its data");
        await fixture.Commit();
        await fixture.Commit();
        await fixture.Begin();
        Assert.False(Directory.Exists(fixture.Source));
        Assert.Equal("running target updated its data", File.ReadAllText(fixture.TargetFile));
        Assert.Null(await transaction.GetPendingAsync(AppId, Installation, default));
        Assert.Empty(await transaction.RetainedBackupPathsAsync(AppId, Installation, default));
    }

    [Fact]
    public async Task FailedWriterPreservesOriginalAndParksDivergentTarget()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        await fixture.Begin();

        File.Delete(fixture.TargetFile);
        File.WriteAllText(Path.Combine(fixture.Target, "partial"), "new runtime's unique write");
        await new StorageMigrationTransaction(fixture.Paths).RollbackAsync(AppId, Installation, Digest, default);
        await new StorageMigrationTransaction(fixture.Paths).RollbackAsync(AppId, Installation, Digest, default);

        Assert.Equal("original", File.ReadAllText(fixture.SourceFile));
        Assert.False(Directory.Exists(fixture.Target));
        var parked = Assert.Single(Directory.GetDirectories(fixture.Cache, ".hosty-storage-rollback-*"));
        Assert.Equal("new runtime's unique write", File.ReadAllText(Path.Combine(parked, "partial")));
        Assert.Null(await fixture.Transaction.GetPendingAsync(AppId, Installation, default));

        await fixture.Begin();
        Assert.Equal("original", File.ReadAllText(fixture.TargetFile));
        Assert.True(Directory.Exists(parked));
        Assert.Contains("cache/" + Path.GetFileName(parked),
            await fixture.Transaction.RetainedBackupPathsAsync(AppId, Installation, default));
    }

    [Fact]
    public async Task UnchangedFailedTargetIsRemovedAfterRollback()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        await fixture.Begin();
        await fixture.Transaction.RollbackAsync(AppId, Installation, Digest, default);

        Assert.Equal("original", File.ReadAllText(fixture.SourceFile));
        Assert.Empty(Directory.GetFileSystemEntries(fixture.Cache));
        Assert.Null(await fixture.Transaction.GetPendingAsync(AppId, Installation, default));
    }

    [Fact]
    public async Task BothExistingBindingsBlockBeforeAnEarlierItemIsPublished()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        Directory.CreateDirectory(Path.Combine(fixture.Data, "another"));
        Directory.CreateDirectory(Path.Combine(fixture.Cache, "another"));
        var conflict = Transition with { Id = "another-index", From = "data/another", To = "cache/another" };
        var review = fixture.Transaction.Preview(AppId, [Transition, conflict], default);
        Assert.Equal("blocked", review[1].State);
        Assert.Equal("storage_migration_conflict", review[1].Reason);
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Begin([Transition, conflict]));
        Assert.Equal("storage_migration_conflict", error.Code);
        Assert.Equal("original", File.ReadAllText(fixture.SourceFile));
        Assert.False(Directory.Exists(fixture.Target));
        Assert.Null(await fixture.Transaction.GetPendingAsync(AppId, Installation, default));
    }

    [Fact]
    public async Task FreshAndAlreadyAdoptedLayoutsAreIdempotentWithoutCreatingData()
    {
        using var fixture = new Fixture();
        var review = Assert.Single(fixture.Transaction.Preview(AppId, [Transition], default));
        Assert.Equal("fresh", review.State);
        await fixture.Begin();
        await fixture.Commit();
        Assert.False(Directory.Exists(fixture.Target));

        Directory.CreateDirectory(fixture.Target);
        File.WriteAllText(fixture.TargetFile, "already adopted");
        var second = "another-target";
        review = Assert.Single(fixture.Transaction.Preview(AppId, [Transition], default));
        Assert.Equal("adopted", review.State);
        await fixture.Transaction.BeginAsync(AppId, Installation, second, [Transition], default);
        await fixture.Transaction.CommitAsync(AppId, Installation, second, default);
        Assert.Equal("already adopted", File.ReadAllText(fixture.TargetFile));
        Assert.False(Directory.Exists(fixture.Source));
    }

    [Fact]
    public async Task AChangedOldFileBlocksCommitAndPreservesBothVersions()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        await fixture.Begin();
        File.WriteAllText(fixture.SourceFile, "different original");

        var error = await Assert.ThrowsAsync<AppLifecycleException>(fixture.Commit);
        Assert.Equal("storage_migration_conflict", error.Code);
        Assert.Equal("different original", File.ReadAllText(fixture.SourceFile));
        Assert.Equal("original", File.ReadAllText(fixture.TargetFile));
    }

    [Fact]
    public async Task RestartRecognizesTheIdenticalCandidatePublishedBeforeTheJournalWasUpdated()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        await fixture.Begin();
        var journal = fixture.ReadJournal();
        var item = Assert.Single(journal.Items);
        var tag = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("indexes")))[..16];
        fixture.WriteJournal(journal with
        {
            Phase = "preparing",
            Items = [item with { State = "staged", Stage = $".hosty-storage-stage-{Guid.NewGuid():N}-{tag}" }],
        });

        await fixture.Begin();
        Assert.Equal("published", (await fixture.Transaction.GetPendingAsync(AppId, Installation, default))?.Phase);
        Assert.Equal(item.Target!.Inode, StorageFileSystem.ReadManagedEntry(fixture.Cache, "indexes")!.Inode);
        Assert.Equal("original", File.ReadAllText(fixture.SourceFile));
        Assert.Equal("original", File.ReadAllText(fixture.TargetFile));
        await fixture.Commit();
        Assert.False(Directory.Exists(fixture.Source));
    }

    [Fact]
    public async Task RestartCompletesAnInterruptedRetirementWithoutDeletingAnUnreviewedFile()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        await fixture.Begin();
        var journal = fixture.ReadJournal();
        var item = Assert.Single(journal.Items);
        var tag = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("old-indexes")))[..16];
        var previous = $".hosty-storage-previous-{journal.Id}-{tag}";
        StorageFileSystem.RenameMigrationEntry(fixture.Data, "old-indexes", previous, item.Source!);
        var retired = Path.Combine(fixture.Data, previous);
        var recordedRoot = StorageFileSystem.ReadManagedEntry(fixture.Data, previous)! with { RelativePath = "" };
        var knownFile = StorageFileSystem.ReadManagedEntry(fixture.Data, previous + "/asset")! with { RelativePath = "asset" };
        var knownDirectory = StorageFileSystem.ReadManagedEntry(fixture.Data, previous + "/empty")! with { RelativePath = "empty" };
        fixture.WriteJournal(journal with
        {
            Phase = "committing",
            Items = [item with { State = "retiring" }],
            Reaping = new("data", previous, [recordedRoot, knownFile, knownDirectory]),
        });
        Directory.Delete(Path.Combine(retired, "empty")); // One entry was deleted before the crash.
        Assert.Equal("storage_migration_pending", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Transaction.RetainedBackupPathsAsync(AppId, Installation, default))).Code);
        var offPath = Path.Combine(fixture.Cache, "unmounted-target");
        Directory.Move(fixture.Target, offPath);
        var restart = new StorageMigrationTransaction(fixture.Paths);
        Assert.Equal("storage_migration_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            restart.CommitAsync(AppId, Installation, Digest, default))).Code);
        Assert.Equal("original", File.ReadAllText(Path.Combine(retired, "asset")));
        Directory.Move(offPath, fixture.Target);
        var unrelated = Path.Combine(retired, "unreviewed");
        File.WriteAllText(unrelated, "external");

        var renewed = new StorageMigrationTransaction(fixture.Paths);
        var conflict = await Assert.ThrowsAsync<AppLifecycleException>(() => renewed.CommitAsync(AppId, Installation, Digest, default));
        Assert.Equal("storage_migration_conflict", conflict.Code);
        Assert.Equal("external", File.ReadAllText(unrelated));
        Assert.Equal("original", File.ReadAllText(Path.Combine(retired, "asset")));

        File.Delete(unrelated);
        await renewed.CommitAsync(AppId, Installation, Digest, default);
        Assert.False(Directory.Exists(retired));
        Assert.Equal("original", File.ReadAllText(fixture.TargetFile));
        Assert.Null(await renewed.GetPendingAsync(AppId, Installation, default));
    }

    [Fact]
    public async Task LargeContentsMatchAcrossTheAvailableStorageVolumes()
    {
        // The Linux integration runs this same assertion with cache on a second filesystem.
        var mountedFixture = Environment.GetEnvironmentVariable("HOSTY_TEST_STORAGE_MIGRATION_ROOT");
        using var fixture = mountedFixture is null ? new Fixture() : new Fixture(mountedFixture, ownsRoot: false);
        fixture.Seed();
        var bytes = new byte[8 * 1024 * 1024];
        new Random(471).NextBytes(bytes);
        await File.WriteAllBytesAsync(fixture.SourceFile, bytes);
        if (mountedFixture is not null)
            Assert.NotEqual(StorageFileSystem.ReadMigrationRoot(fixture.Data)!.Device,
                StorageFileSystem.ReadMigrationRoot(fixture.Cache)!.Device);
        await fixture.Begin();
        Assert.Equal(SHA256.HashData(bytes), SHA256.HashData(await File.ReadAllBytesAsync(fixture.TargetFile)));
        Assert.Equal(SHA256.HashData(bytes), SHA256.HashData(await File.ReadAllBytesAsync(fixture.SourceFile)));
        await fixture.Commit();
        Assert.False(Directory.Exists(fixture.Source));
        Assert.Equal(SHA256.HashData(bytes), SHA256.HashData(await File.ReadAllBytesAsync(fixture.TargetFile)));

        if (mountedFixture is null) return;
        Directory.CreateDirectory(Path.Combine(fixture.Data, "excess"));
        var oversized = Path.Combine(fixture.Data, "excess", "big");
        using (var stream = File.Create(oversized)) stream.SetLength(64 * 1024 * 1024);
        var transition = Transition with { From = "data/excess", To = "cache/excess" };
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Transaction.BeginAsync(AppId, Installation, "next-manifest", [transition], default));
        Assert.Equal("storage_migration_space", error.Code);
        Assert.Equal(64 * 1024 * 1024, new FileInfo(oversized).Length);
        Assert.False(Directory.Exists(Path.Combine(fixture.Cache, "excess")));
    }

    [Fact]
    public async Task PublishedBindingReplacementBlocksAdmissionAndKeepsTheOldCopy()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        await fixture.Begin();
        await fixture.Transaction.VerifyPublishedAsync(AppId, Installation, Digest, default);
        Directory.Move(fixture.Target, Path.Combine(fixture.Cache, "previous-target"));
        Directory.CreateDirectory(fixture.Target);
        File.WriteAllText(fixture.TargetFile, "independent");

        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Transaction.VerifyPublishedAsync(AppId, Installation, Digest, default));
        Assert.Equal("storage_migration_conflict", error.Code);
        Assert.Equal("storage_migration_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(fixture.Commit)).Code);
        await fixture.Transaction.RollbackAsync(AppId, Installation, Digest, default);
        Assert.Equal("independent", File.ReadAllText(fixture.TargetFile));
        Assert.Equal("original", File.ReadAllText(fixture.SourceFile));
    }

    [Fact]
    public async Task LinkedChildAndLinkedTierAreProtected()
    {
        if (OperatingSystem.IsWindows()) return; // Junction privileges vary on Windows test hosts.
        using var fixture = new Fixture();
        fixture.Seed();
        var external = Path.Combine(fixture.Root, "external");
        Directory.CreateDirectory(external);
        var sentinel = Path.Combine(external, "sentinel");
        File.WriteAllText(sentinel, "outside");
        Directory.CreateSymbolicLink(Path.Combine(fixture.Source, "linked"), external);
        var review = Assert.Single(fixture.Transaction.Preview(AppId, [Transition], default));
        Assert.Equal("blocked", review.State);
        Assert.Equal("storage_migration_unsafe", (await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Begin())).Code);
        Assert.False(Directory.Exists(fixture.Target));
        Directory.Delete(Path.Combine(fixture.Source, "linked"));

        Directory.Delete(fixture.Cache);
        Directory.CreateSymbolicLink(fixture.Cache, external);
        Assert.Equal("storage_migration_unsafe", (await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Begin())).Code);
        Assert.Equal("outside", File.ReadAllText(sentinel));
        Assert.Empty(Directory.GetDirectories(external));
    }

    [Fact]
    public void AnchoredRenameRefusesReplacingAnUnrelatedFileOrDirectory()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        Directory.CreateDirectory(Path.Combine(fixture.Data, "other"));
        var existing = StorageFileSystem.ReadManagedEntry(fixture.Data, "old-indexes")!;
        Assert.Throws<IOException>(() => StorageFileSystem.RenameMigrationEntry(fixture.Data, "old-indexes", "other", existing));
        Assert.True(Directory.Exists(fixture.Source));
        var file = StorageFileSystem.ReadManagedEntry(fixture.Data, "old-indexes/asset")!;
        File.WriteAllText(Path.Combine(fixture.Data, "other", "existing"), "keep");
        Assert.Throws<IOException>(() => StorageFileSystem.RenameMigrationEntry(fixture.Data, "old-indexes/asset", "other/existing", file));
        Assert.Equal("keep", File.ReadAllText(Path.Combine(fixture.Data, "other", "existing")));
        StorageFileSystem.RenameMigrationEntry(fixture.Data, "old-indexes/asset", "other/renamed", file);
        Assert.Equal("original", File.ReadAllText(Path.Combine(fixture.Data, "other", "renamed")));
    }

    [Fact]
    public void AnchoredStagingFileIsPrivateAndNeverReplacesExistingFile()
    {
        using var fixture = new Fixture();
        using (var stream = StorageFileSystem.CreateMigrationFile(fixture.Data, "stage"))
            stream.WriteByte(42);
        var file = Path.Combine(fixture.Data, "stage");
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file));
        Assert.ThrowsAny<IOException>(() => StorageFileSystem.CreateMigrationFile(fixture.Data, "stage"));
        Assert.Equal(new byte[] { 42 }, File.ReadAllBytes(file));
        Assert.Single(Directory.GetFileSystemEntries(fixture.Data));
    }

    [Fact]
    public void MetadataUsesExactPhysicalFileIdentityWithoutDependingOnAllocation()
    {
        using var fixture = new Fixture();
        fixture.Seed();
        var path = "old-indexes/asset";
        var entry = StorageFileSystem.ReadManagedEntry(fixture.Data, path)!;
        var access = StorageFileSystem.ReadMigrationAccess(fixture.Data, path, entry);
        StorageFileSystem.SetMigrationAccess(fixture.Data, path, entry with { AllocatedBytes = entry.AllocatedBytes + 4096 }, access);
        Assert.Throws<IOException>(() => StorageFileSystem.SetMigrationAccess(fixture.Data, path,
            entry with { Inode = entry.Inode + 1 }, access));
    }

    private sealed class Fixture : IDisposable
    {
        public Fixture()
            : this(Path.Combine(Path.GetTempPath(), "hosty-migration-" + Guid.NewGuid().ToString("N"))) { }

        private readonly bool ownsRoot;

        public Fixture(string root, bool ownsRoot = true)
        {
            Root = root;
            this.ownsRoot = ownsRoot;
            var core = Path.Combine(Root, "core");
            var apps = Path.Combine(Root, "apps");
            Paths = new(Root, core, apps, Path.Combine(Root, "backups"), Path.Combine(Root, "sources"),
                Path.Combine(core, "auth"), Path.Combine(core, "audit.ndjson"));
            Directory.CreateDirectory(core);
            Directory.CreateDirectory(Data);
            Directory.CreateDirectory(Cache);
        }
        public string Root { get; }
        public CoreDataPaths Paths { get; }
        public string Data => Path.Combine(Paths.AppsRoot, AppId, "data");
        public string Cache => Path.Combine(Paths.AppsRoot, AppId, "cache");
        public string Source => Path.Combine(Data, "old-indexes");
        public string Target => Path.Combine(Cache, "indexes");
        public string SourceFile => Path.Combine(Source, "asset");
        public string TargetFile => Path.Combine(Target, "asset");
        private string Journal => Path.Combine(Paths.CoreRoot, "storage-migrations", AppId, "filesystem.json");
        public StorageMigrationTransaction Transaction => new(Paths);
        public void Seed()
        {
            Directory.CreateDirectory(Path.Combine(Source, "empty"));
            File.WriteAllText(SourceFile, "original");
            File.SetLastWriteTimeUtc(SourceFile, Installation.UtcDateTime);
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(SourceFile, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
        public Task Begin(StoragePathTransition[]? transitions = null)
            => Transaction.BeginAsync(AppId, Installation, Digest, transitions ?? [Transition], default);
        public Task Commit() => Transaction.CommitAsync(AppId, Installation, Digest, default);
        public StorageMigrationJournal ReadJournal()
            => JsonSerializer.Deserialize(File.ReadAllBytes(Journal), StorageMigrationJson.Default.StorageMigrationJournal)!;
        public void WriteJournal(StorageMigrationJournal journal)
            => File.WriteAllBytes(Journal, JsonSerializer.SerializeToUtf8Bytes(journal, StorageMigrationJson.Default.StorageMigrationJournal));
        public void Dispose()
        {
            if (ownsRoot) Directory.Delete(Root, recursive: true);
        }
    }
}
