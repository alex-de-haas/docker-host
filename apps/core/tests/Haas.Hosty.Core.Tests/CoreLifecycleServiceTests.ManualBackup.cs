using System.Text.Json;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public async Task CreateManualBackupAsync_RestartFailureIdentifiesSavedArchive()
    {
        var fixture = await LifecycleFixture.CreateAsync();
        var manifest = await fixture.WriteManifestAsync("1.0.0");
        await fixture.Service.InstallAsync(new AppInstallRequest(manifest));
        await File.WriteAllTextAsync(
            Path.Combine(fixture.Paths.AppsRoot, "com.example.notes", "data", "notes.db"),
            "local-data");
        await fixture.Service.StartAsync("com.example.notes");

        fixture.Adapter.FailOnStartCount = 2;

        var failure = await Assert.ThrowsAsync<ManualBackupRecoveryException>(() =>
            fixture.Service.CreateManualBackupAsync("com.example.notes", new AppManualBackupRequest()));
        var saved = Assert.Single((await fixture.Service.ListBackupsAsync("com.example.notes")).Backups);
        var json = JsonSerializer.SerializeToElement(failure.Response, CoreJson.TypeInfo<ManualBackupErrorResponse>());
        Assert.Equal("runtime_start_failed", json.GetProperty("code").GetString());
        Assert.Equal("created", json.GetProperty("backupOutcome").GetString());
        Assert.Equal(saved.BackupId, json.GetProperty("backupId").GetString());
        Assert.Equal("failed", json.GetProperty("runtimeRecovery").GetString());
        Assert.DoesNotContain(saved.ArchivePath, json.ToString());
        Assert.Equal(2, fixture.Adapter.StartCount);
    }

    [Theory]
    [InlineData(true, "not_started", "stop_failure")]
    [InlineData(false, "failed", "backup_source_busy")]
    public async Task ManualBackup_RestartFailurePreservesBothCauses(bool failStop, string outcome, string code)
    {
        var starts = 0;
        var failure = await Assert.ThrowsAsync<ManualBackupRecoveryException>(() =>
            ManualBackupOperation.RunAsync(true,
                _ => failStop ? throw new AppLifecycleException("stop_failure", "private stop detail") : Task.CompletedTask,
                _ => throw new AppLifecycleException("backup_source_busy", "private copy detail"),
                _ => { starts++; throw new IOException("private restart detail"); }, default));
        Assert.Equal(1, starts);
        Assert.Equal(2, Assert.IsType<AggregateException>(failure.InnerException).InnerExceptions.Count);
        Assert.Equal(code, failure.Response.BackupErrorCode);
        Assert.Null(failure.Response.BackupId);
        Assert.Equal(outcome, failure.Response.BackupOutcome);
        Assert.DoesNotContain("private", CoreJson.Text(failure.Response));
    }

    [Fact]
    public async Task ManualBackup_CancellationRestartsOnceWithIndependentToken()
    {
        using var source = new CancellationTokenSource();
        var starts = 0;
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => ManualBackupOperation.RunAsync(true,
            _ => Task.CompletedTask,
            ct => { source.Cancel(); return Task.FromCanceled<AppBackupRecord?>(ct); },
            ct =>
            {
                starts++;
                Assert.False(ct.CanBeCanceled);
                return Task.FromResult(new AppLifecycleResponse(null, null, "started"));
            }, source.Token));
        Assert.Equal(1, starts);
    }

    [Fact]
    public async Task ManualBackup_EmptyArchiveAndPendingStartRemainDistinct()
    {
        var result = await ManualBackupOperation.RunAsync(true, _ => Task.CompletedTask,
            _ => Task.FromResult<AppBackupRecord?>(null),
            _ => Task.FromResult(new AppLifecycleResponse(null, null, "waiting")), default);
        Assert.Null(result.Backup);
        Assert.Equal("waiting", result.RuntimeRecovery);
    }
}
