using Haas.Hosty.Core;
using Haas.Hosty.Core.Tests.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging.Abstractions;

namespace Haas.Hosty.Core.Tests;

public sealed class StorageUsageScheduleTests
{
    [Fact]
    public async Task StartupSchedulesFirstScanAndFreshPersistedSnapshotIsImmediatelyReusable()
    {
        var fs = new MeasurementFiles { Partial = true };
        var clock = new Clock();
        await using var host = await Host(clock, fs);
        using var service = NewService(host);
        await service.StartAsync(default);
        await service.WaitForScanAsync();
        var first = service.GetState().Snapshot!;
        Assert.True(first.Partial);
        Assert.False(service.GetState().IsStale);
        await service.StopAsync(default);

        using var resumed = NewService(host);
        await resumed.StartAsync(default);
        Assert.Equal(first.Id, resumed.GetState().Snapshot?.Id);
        Assert.Equal(first.MeasuredAt, resumed.GetState().Snapshot?.MeasuredAt);
        Assert.Equal(1, fs.Scans);
        clock.UtcNow += TimeSpan.FromMinutes(59);
        resumed.ScheduleIfDue();
        await resumed.WaitForScanAsync();
        Assert.Equal(1, fs.Scans);
        clock.UtcNow += TimeSpan.FromDays(2);
        resumed.ScheduleIfDue();
        await resumed.WaitForScanAsync();
        Assert.Equal(2, fs.Scans);
        Assert.Equal(clock.UtcNow, resumed.GetState().Snapshot!.MeasuredAt);
        clock.UtcNow -= TimeSpan.FromHours(4);
        resumed.ScheduleIfDue();
        await resumed.WaitForScanAsync();
        Assert.Equal(3, fs.Scans);
        Assert.Equal(clock.UtcNow, resumed.GetState().Snapshot!.MeasuredAt);
        await resumed.StopAsync(default);
    }

    [Fact]
    public async Task StaleStartupSharesManualTriggerAndCoalescesChangesDuringActiveScan()
    {
        var fs = new MeasurementFiles();
        var clock = new Clock();
        await using var host = await Host(clock, fs);
        using var first = NewService(host);
        first.Refresh(Guid.NewGuid());
        await first.WaitForScanAsync();
        var saved = first.GetState().Snapshot!.Id;

        clock.UtcNow += TimeSpan.FromHours(1);
        fs.Block = true;
        using var resumed = NewService(host);
        await resumed.StartAsync(default);
        try
        {
            await fs.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var state = resumed.Refresh(Guid.NewGuid());
            Assert.Equal(saved, state.Snapshot?.Id);
            Assert.True(state.IsStale);
            Assert.True(state.IsScanning);
            resumed.StorageChanged();
            resumed.StorageChanged();
        }
        finally { fs.Release.Set(); }
        await resumed.WaitForScanAsync();
        Assert.Equal(3, fs.Scans);
        Assert.False(resumed.GetState().IsStale);
        await resumed.StopAsync(default);
    }

    [Fact]
    public async Task FailedRecountRetainsSnapshotAndBacksOffBeforeRetry()
    {
        var fs = new MeasurementFiles();
        var clock = new Clock();
        await using var host = await Host(clock, fs);
        using var service = NewService(host);
        service.ScheduleIfDue();
        await service.WaitForScanAsync();
        var saved = service.GetState().Snapshot!.Id;
        clock.UtcNow += TimeSpan.FromHours(1);
        fs.Fail = true;
        service.ScheduleIfDue();
        await service.WaitForScanAsync();
        Assert.Equal("storage_scan_failed", service.GetState().LastError);
        Assert.True(service.GetState().IsStale);
        Assert.Equal(saved, service.GetState().Snapshot!.Id);
        service.StorageChanged();
        service.ScheduleIfDue();
        Assert.False(service.GetState().IsScanning);
        Assert.Equal(2, fs.Scans);
        fs.Fail = false;
        clock.UtcNow += TimeSpan.FromMinutes(5);
        service.ScheduleIfDue();
        await service.WaitForScanAsync();
        Assert.Equal(3, fs.Scans);
        Assert.False(service.GetState().IsStale);
        Assert.Null(service.GetState().LastError);
    }

    [Fact]
    public async Task CacheRejectsMovedIncompatibleDamagedAndOversizedMeasurements()
    {
        var fs = new MeasurementFiles();
        var clock = new Clock();
        await using var host = await Host(clock, fs);
        using var service = NewService(host);
        service.Refresh(Guid.NewGuid());
        await service.WaitForScanAsync();
        var cache = host.Services.GetRequiredService<StorageUsageCache>();
        var snapshot = service.GetState().Snapshot!;
        var saved = await File.ReadAllTextAsync(cache.FilePath);
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(cache.FilePath));
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var config = host.Services.GetRequiredService<HostyCoreRuntimeConfig>();
        Assert.Null(await new StorageUsageCache(paths, config with { InstanceId = "other" }, NullLogger<StorageUsageCache>.Instance).ReadAsync(default));
        Assert.Null(await new StorageUsageCache(paths with { DataRoot = Path.GetDirectoryName(paths.DataRoot)! }, config, NullLogger<StorageUsageCache>.Instance).ReadAsync(default));
        var tooLarge = snapshot with { Resources = [snapshot.Resources[0] with { Label = new string('a', StorageUsageCache.MaxBytes) }] };
        Assert.False(await cache.WriteAsync(tooLarge, default));
        Assert.Equal(saved, await File.ReadAllTextAsync(cache.FilePath));
        Assert.False(File.Exists(cache.FilePath + ".tmp"));
        foreach (var invalid in new[] { "{", "{}", saved.Replace("\"version\":1", "\"version\":2", StringComparison.OrdinalIgnoreCase) })
        {
            Assert.NotEqual(saved, invalid);
            await File.WriteAllTextAsync(cache.FilePath, invalid);
            Assert.Null(await cache.ReadAsync(default));
        }
        Assert.True(await cache.WriteAsync(snapshot with { InstallationScoped = false }, default));
        Assert.Null(await cache.ReadAsync(default));
        var group = new StorageGroupDeclaration("assets", "Assets", "cache", "Downloadable assets.", ["cache/assets"]);
        var part = new StorageUsagePart("group:assets", 0, 0, group);
        var grouped = snapshot with { Resources = [snapshot.Resources[0] with { Parts = [part] }] };
        Assert.True(await cache.WriteAsync(grouped, default));
        Assert.Equal(group.Id, (await cache.ReadAsync(default))?.Resources[0].Parts[0].Group?.Id);
        var invalidGroup = System.Text.Json.Nodes.JsonNode.Parse(await File.ReadAllTextAsync(cache.FilePath))!;
        invalidGroup["snapshot"]!["resources"]![0]!["parts"]![0]!["group"]!["paths"] = null;
        await File.WriteAllTextAsync(cache.FilePath, invalidGroup.ToJsonString());
        Assert.Null(await cache.ReadAsync(default));
        using (var file = File.Create(cache.FilePath)) file.SetLength(StorageUsageCache.MaxBytes + 1);
        Assert.Null(await cache.ReadAsync(default));
        using var resumed = NewService(host);
        await resumed.StartAsync(default);
        await resumed.WaitForScanAsync();
        Assert.Equal(2, fs.Scans);
        Assert.NotNull(await cache.ReadAsync(default));
        await resumed.StopAsync(default);
    }

    private static Task<CoreHttpHarness> Host(Clock clock, MeasurementFiles files) =>
        CoreHttpHarness.StartAsync(clock, services =>
        {
            services.RemoveAll<IStorageFileSystem>();
            services.AddSingleton<IStorageFileSystem>(files);
        });

    private static StorageUsageService NewService(CoreHttpHarness host) =>
        ActivatorUtilities.CreateInstance<StorageUsageService>(host.Services);

    private sealed class Clock : IClock
    {
        public DateTimeOffset UtcNow { get; set; } = new(2026, 11, 26, 10, 0, 0, TimeSpan.Zero);
    }

    private sealed class MeasurementFiles : IStorageFileSystem
    {
        public int Scans;
        public bool Block, Fail, Partial;
        public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public ManualResetEventSlim Release { get; } = new();

        public IEnumerable<StorageFileEntry> Walk(string root, CancellationToken ct)
        {
            Interlocked.Increment(ref Scans);
            if (Block) { Entered.TrySetResult(); Release.Wait(ct); }
            if (Fail) throw new IOException("Synthetic measurement failure");
            yield return StorageUsageTests.Entry("apps/third.party/data/example", 1);
            if (Partial) yield return new("unknown", 0, 0, 0, 0, false, false, false, Error: "entry_unreadable");
        }
    }
}
