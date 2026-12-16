using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed class SingleAppResetFilesTests
{
    private const string AppId = "test.operator.reset-files";
    private static bool Supported => OperatingSystem.IsMacOS() || OperatingSystem.IsLinux();

    [Fact]
    public void Clear_RemovesOnlyPrivateTiers_AndReplayPreservesNewWrites()
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        fixture.Write("data/state/original", "application data");
        fixture.Write("cache/rebuildable", "cache");
        fixture.Write("source/owner", "source");
        fixture.Write("logs/host", "log");
        fixture.Write("run/internal", "platform lease");
        var sibling = Directory.CreateDirectory(Path.Combine(fixture.Paths.AppsRoot, "test.other", "data"));
        File.WriteAllText(Path.Combine(sibling.FullName, "settings"), "other app");
        Directory.CreateDirectory(fixture.Paths.BackupsRoot);
        File.WriteAllText(Path.Combine(fixture.Paths.BackupsRoot, "retained.zip"), "backup");
        var plan = fixture.RoundTrip(fixture.Collect());

        fixture.Reset.Clear(fixture.Request, plan, default);

        Assert.False(Directory.Exists(fixture.PathInApp("data")));
        Assert.False(Directory.Exists(fixture.PathInApp("cache")));
        Assert.Equal("source", File.ReadAllText(fixture.PathInApp("source/owner")));
        Assert.Equal("log", File.ReadAllText(fixture.PathInApp("logs/host")));
        Assert.Equal("platform lease", File.ReadAllText(fixture.PathInApp("run/internal")));
        Assert.Equal("other app", File.ReadAllText(Path.Combine(sibling.FullName, "settings")));
        Assert.Equal("backup", File.ReadAllText(Path.Combine(fixture.Paths.BackupsRoot, "retained.zip")));

        fixture.Write("data/state/original", "new first-run data");
        fixture.Write("cache/rebuildable", "new cache");
        new SingleAppResetFiles(fixture.Paths, AppId).Clear(fixture.Request, fixture.RoundTrip(plan), default);
        Assert.Equal("new first-run data", File.ReadAllText(fixture.PathInApp("data/state/original")));
        Assert.Equal("new cache", File.ReadAllText(fixture.PathInApp("cache/rebuildable")));
        Assert.Equal("sealed", Path.GetFileName(Assert.Single(Directory.EnumerateFileSystemEntries(fixture.Stage))));
    }

    [Fact]
    public async Task ReceiptLimit_EvictsTheOldestCompletionAndKeepsTheNewReview()
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        var template = new AppResetReview(fixture.Request, AppId, "one-installation", false, false,
            DateTimeOffset.UnixEpoch, [], null, "completed", 0, []);
        var receipts = Enumerable.Range(0, 32).Select(index => template with
        {
            RequestId = Guid.NewGuid().ToString("D"), ExpiresAt = template.ExpiresAt.AddMinutes(index)
        }).ToArray();
        foreach (var receipt in receipts)
            await SingleAppReset.Write(fixture.Paths, new(receipt, "operator", "review"), false, default, completed: true);
        await SingleAppReset.Write(fixture.Paths, new(template with { Phase = "reviewed" }, "operator", "review"), false, default);
        await SingleAppReset.ReserveReceiptAsync(fixture.Paths, AppId, default);
        Assert.Null(await SingleAppReset.Read(fixture.Paths, AppId, false, default, receipts[0].RequestId));
        Assert.NotNull(await SingleAppReset.Read(fixture.Paths, AppId, false, default, receipts[^1].RequestId));
        Assert.Equal("reviewed", (await SingleAppReset.Read(fixture.Paths, AppId, false, default))!.Review.Phase);
    }

    [Fact]
    public void FirstRun_RecreatesOnlyEnabledRootsAndRetiresThePrivateStage()
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        fixture.Write("data/old", "previous state");
        var plan = fixture.RoundTrip(fixture.Collect());
        fixture.Reset.Clear(fixture.Request, plan, default);
        fixture.Reset.PrepareFirstRun(fixture.Request, plan, true, false, default);
        Assert.Empty(Directory.EnumerateFileSystemEntries(fixture.PathInApp("data")));
        Assert.False(Directory.Exists(fixture.PathInApp("cache")));
        Assert.False(Directory.Exists(fixture.Stage));
        fixture.Write("data/new", "first launch");
        fixture.Reset.PrepareFirstRun(fixture.Request, plan, true, false, default);
        Assert.Equal("first launch", File.ReadAllText(fixture.PathInApp("data/new")));
    }

    [Fact]
    public void Clear_PreflightsBothTiersBeforeChangingEitherOne()
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        fixture.Write("data/keep", "data");
        var original = fixture.Write("cache/original", "before");
        var plan = fixture.Collect();
        File.Move(original, fixture.PathInApp("cache/renamed"));
        fixture.Write("cache/original", "afters");

        var conflict = Assert.Throws<AppLifecycleException>(() => fixture.Reset.Clear(fixture.Request, plan, default));

        Assert.Equal("storage_reset_files_conflict", conflict.Code);
        Assert.Equal("data", File.ReadAllText(fixture.PathInApp("data/keep")));
        Assert.Equal("afters", File.ReadAllText(original));
        Assert.Equal("before", File.ReadAllText(fixture.PathInApp("cache/renamed")));
        Assert.False(Directory.Exists(fixture.Stage));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Collect_BlocksLinksInPrivateStorage_AndLeavesOriginalBytes(bool hardLink)
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        fixture.Write("data/ordinary", "inside");
        var external = fixture.Write("source/saved", "outside");
        var alias = fixture.PathInApp("data/alias");
        if (hardLink) Assert.Equal(0, CreateHardLink(external, alias));
        else Directory.CreateSymbolicLink(alias, fixture.PathInApp("source"));

        var conflict = Assert.Throws<AppLifecycleException>(() => fixture.Collect());

        Assert.Equal("storage_reset_files_conflict", conflict.Code);
        Assert.Equal("inside", File.ReadAllText(fixture.PathInApp("data/ordinary")));
        Assert.Equal("outside", File.ReadAllText(external));
        Assert.True(Path.Exists(alias));
        Assert.False(Directory.Exists(fixture.Stage));
    }

    [Fact]
    public void Clear_RecoversAnInterruptedDetachAndShortSeal_WithAnAbsentCache()
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        fixture.Write("data/nested/file", "remove after replay");
        var plan = fixture.Collect();
        fixture.CreateStage();
        fixture.Detach("data", plan);
        File.WriteAllText(Path.Combine(fixture.Stage, "sealing"), fixture.Seal(plan)[..5]);

        fixture.Reset.Clear(fixture.Request, plan, default);

        Assert.False(Directory.Exists(fixture.PathInApp("cache")));
        Assert.False(Directory.Exists(fixture.PathInApp("data")));
        Assert.Equal(fixture.Seal(plan), File.ReadAllText(Path.Combine(fixture.Stage, "sealed")));
        Assert.False(File.Exists(Path.Combine(fixture.Stage, "sealing")));
    }

    [Fact]
    public void Clear_ResumesPrivateReapingAfterSeal_AndPreservesReplacementLivePaths()
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        fixture.Write("data/nested/first", "old first");
        fixture.Write("data/nested/second", "old second");
        fixture.Write("cache/index", "index");
        var plan = fixture.Collect();
        fixture.CreateStage();
        fixture.Detach("data", plan);
        fixture.Detach("cache", plan);
        File.WriteAllText(Path.Combine(fixture.Stage, "sealed"), fixture.Seal(plan));
        File.Delete(Path.Combine(fixture.Stage, "data", "nested", "first"));
        var replacement = fixture.Write("data/nested/second", "new same relative name");

        fixture.Reset.Clear(fixture.Request, fixture.RoundTrip(plan), default);

        Assert.Equal("new same relative name", File.ReadAllText(replacement));
        Assert.Equal("sealed", Path.GetFileName(Assert.Single(Directory.EnumerateFileSystemEntries(fixture.Stage))));
    }

    [Fact]
    public void Clear_RefusesUnexpectedStagedChildren_WithoutDeletingEitherTree()
    {
        if (!Supported) return;
        using var fixture = new Fixture();
        fixture.Write("data/old", "old data");
        fixture.Write("cache/old", "old cache");
        var plan = fixture.Collect();
        fixture.CreateStage();
        fixture.Detach("data", plan);
        fixture.Detach("cache", plan);
        File.WriteAllText(Path.Combine(fixture.Stage, "sealed"), fixture.Seal(plan));
        File.WriteAllText(Path.Combine(fixture.Stage, "cache", "unknown"), "unreviewed content");

        var conflict = Assert.Throws<AppLifecycleException>(() => fixture.Reset.Clear(fixture.Request, plan, default));

        Assert.Equal("storage_reset_files_conflict", conflict.Code);
        Assert.Equal("old data", File.ReadAllText(Path.Combine(fixture.Stage, "data", "old")));
        Assert.Equal("old cache", File.ReadAllText(Path.Combine(fixture.Stage, "cache", "old")));
        Assert.Equal("unreviewed content", File.ReadAllText(Path.Combine(fixture.Stage, "cache", "unknown")));
    }

    [Fact]
    public void Clear_RefusesAnUnrestrictedPrivateStageName_AndKeepsLiveData()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return;
        using var fixture = new Fixture();
        var original = fixture.Write("data/keep", "live");
        var plan = fixture.Collect();
        fixture.CreateStage();
        File.SetUnixFileMode(fixture.Stage, UnixFileMode.UserRead | UnixFileMode.UserWrite |
            UnixFileMode.UserExecute | UnixFileMode.OtherExecute);

        var conflict = Assert.Throws<AppLifecycleException>(() => fixture.Reset.Clear(fixture.Request, plan, default));

        Assert.Equal("storage_reset_files_conflict", conflict.Code);
        Assert.Equal("live", File.ReadAllText(original));
        Assert.Empty(Directory.EnumerateFileSystemEntries(fixture.Stage));
    }

    [DllImport("libc", EntryPoint = "link", SetLastError = true)]
    private static extern int CreateHardLink([MarshalAs(UnmanagedType.LPUTF8Str)] string existing,
        [MarshalAs(UnmanagedType.LPUTF8Str)] string link);

    private sealed class Fixture : IDisposable
    {
        private readonly DirectoryInfo root = Directory.CreateTempSubdirectory("hosty-reset-files-");
        internal CoreDataPaths Paths { get; }
        internal string Request { get; } = Guid.NewGuid().ToString("N");
        private string App => PathInApp("");
        private string StageName => ".hosty-reset-" + Request;
        internal string Stage => PathInApp(StageName);
        internal SingleAppResetFiles Reset => new(Paths, AppId);

        internal Fixture()
        {
            var data = root.FullName;
            var core = Path.Combine(data, "core");
            Paths = new(data, core, Path.Combine(data, "apps"), Path.Combine(data, "backups"),
                Path.Combine(data, "sources"), Path.Combine(core, "auth"), Path.Combine(core, "audit.ndjson"));
            Directory.CreateDirectory(App);
        }

        internal string PathInApp(string relative) => Path.Combine(Paths.AppsRoot, AppId, relative);

        internal AppResetFilePlan Collect() => Reset.Collect(Request, default);

        internal AppResetFilePlan RoundTrip(AppResetFilePlan plan)
        {
            var type = SingleAppResetJson.Default.AppResetFilePlan;
            return JsonSerializer.Deserialize(JsonSerializer.SerializeToUtf8Bytes(plan, type), type)!;
        }

        internal string Write(string relative, string content)
        {
            var name = PathInApp(relative);
            Directory.CreateDirectory(Path.GetDirectoryName(name)!);
            File.WriteAllText(name, content);
            return name;
        }

        internal string Seal(AppResetFilePlan plan) => Convert.ToHexStringLower(
            SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(plan, SingleAppResetJson.Default.AppResetFilePlan)));

        internal void CreateStage() => StorageFileSystem.CreateMigrationDirectory(Paths.DataRoot, "apps/" + AppId + "/" + StageName);

        internal void Detach(string tier, AppResetFilePlan plan)
        {
            var prefix = "apps/" + AppId + "/";
            var current = plan.Tiers.Single(item => item.Name == tier).Root!;
            StorageFileSystem.RenameMigrationEntry(Paths.DataRoot, prefix + tier, prefix + StageName + "/" + tier, current);
        }

        public void Dispose() => root.Delete(recursive: true);
    }
}
