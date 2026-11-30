using System.IO.Compression;
using System.Text.Json.Nodes;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public async Task SettingsOnlyBackup_ReviewAndRestoresAcrossLegacyAndNewCoverage()
    {
        const string appId = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new AppInstallRequest(await fixture.WriteManifestAsync("1.0.0")));
        var data = Path.Combine(fixture.Paths.AppsRoot, appId, "data");
        var settings = Path.Combine(data, "connections.json");
        var native = Path.Combine(Directory.CreateDirectory(Path.Combine(data, "native-sessions")).FullName, "thread.jsonl");
        await File.WriteAllTextAsync(settings, "{\"account\":\"old\"}");
        await File.WriteAllTextAsync(native, "legacy thread");

        var introduction = await WriteSettingsOnlyManifestAsync(fixture, "1.1.0");
        var change = await fixture.Service.CreateUpdatePlanAsync(appId, new AppUpdatePlanRequest(introduction));
        Assert.True(change.RequiresReview);
        Assert.Null(change.BackupCoverage);
        Assert.Equal("connections.json", Assert.Single(change.TargetBackupCoverage!.Files));
        Assert.Contains(change.Changes, item => item.Contains("Backup coverage changed", StringComparison.Ordinal));
        var first = await fixture.Service.ApplyUpdateAsync(appId, new AppUpdateApplyRequest(change.PlanDigest));
        var legacy = Assert.IsType<AppBackupRecord>(first.Backup);
        Assert.Null(legacy.Coverage);
        Assert.Equal(".zip", Path.GetExtension(legacy.ArchivePath));
        using (var archive = ZipFile.OpenRead(legacy.ArchivePath))
            Assert.Contains(archive.Entries, entry => entry.FullName == "native-sessions/thread.jsonl");

        await File.WriteAllTextAsync(settings, "{\"account\":\"checkpoint\"}");
        await File.WriteAllTextAsync(native, "new thread");
        var untouched = Path.Combine(data, "other.json");
        await File.WriteAllTextAsync(untouched, "{\"history\":true}");
        var next = await WriteSettingsOnlyManifestAsync(fixture, "1.2.0");
        var reviewed = await fixture.Service.CreateUpdatePlanAsync(appId, new AppUpdatePlanRequest(next));
        Assert.Equal("connections.json", Assert.Single(reviewed.BackupCoverage!.Files));

        AppBackupRecord archiveRecord;
        using (File.Open(native, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            var applied = await fixture.Service.ApplyUpdateAsync(appId, new AppUpdateApplyRequest(reviewed.PlanDigest));
            archiveRecord = Assert.IsType<AppBackupRecord>(applied.Backup);
            var manual = await fixture.Service.CreateManualBackupAsync(appId, new AppManualBackupRequest());
            Assert.Equal("settings-only", manual.Backup!.Coverage!.Mode);
            var operation = Guid.NewGuid().ToString("D");
            var dev = await fixture.Backups.CreateBackupAsync(appId, "pre-development-mode", operationId: operation);
            Assert.Equal("settings-only", dev!.Coverage!.Mode);
            await fixture.Backups.VerifyWorkspaceBackupAsync(appId, dev.BackupId, CancellationToken.None);
            await fixture.Backups.SetWorkspaceReturnBackupAsync(appId, dev.BackupId,
                (await fixture.Apps.GetAppAsync(appId))!.InstalledAt, CancellationToken.None);
            Assert.Contains(await fixture.Backups.ListBackupsAsync(appId), item =>
                item.BackupId == dev.BackupId && item.IsWorkspaceReturnBackup);
        }

        Assert.Equal(1, archiveRecord.Coverage!.Version);
        Assert.Equal("settings-only", archiveRecord.Coverage.Mode);
        Assert.Equal(".settings-zip", Path.GetExtension(archiveRecord.ArchivePath));
        Assert.False(File.Exists(Path.Combine(fixture.Paths.BackupsRoot, appId, archiveRecord.BackupId + ".json")));
        using (var archive = ZipFile.OpenRead(archiveRecord.ArchivePath))
            Assert.Equal("connections.json", Assert.Single(archive.Entries).FullName);

        await File.WriteAllTextAsync(settings, "{\"account\":\"changed\"}");
        await fixture.Service.RestoreBackupAsync(appId, archiveRecord.BackupId, new AppRestoreBackupRequest(CreatePreRestoreBackup: true));
        Assert.Equal("{\"account\":\"checkpoint\"}", await File.ReadAllTextAsync(settings));
        Assert.Equal("new thread", await File.ReadAllTextAsync(native));
        Assert.Equal("{\"history\":true}", await File.ReadAllTextAsync(untouched));
        Assert.Contains(await fixture.Backups.ListBackupsAsync(appId), item => item.Reason == "pre-restore" && item.Coverage is not null);

        await fixture.Service.RestoreBackupAsync(appId, legacy.BackupId, new AppRestoreBackupRequest());
        Assert.Equal("legacy thread", await File.ReadAllTextAsync(native));
        Assert.Equal("{\"account\":\"old\"}", await File.ReadAllTextAsync(settings));
        Assert.False(File.Exists(untouched));
        Assert.Equal("1.2.0", (await fixture.Apps.GetAppAsync(appId))!.Version);
    }

    [Fact]
    public async Task SettingsOnlyBackup_LiveSourceCannotRewriteInstalledCoverageWithoutReview()
    {
        const string appId = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        var folder = Directory.CreateDirectory(Path.Combine(fixture.Root, "live-app")).FullName;
        var source = Path.Combine(folder, "manifest.json");
        const string data = ""","data":{"enabled":true,"targets":[{"runtime":"dev","service":"app","environment":"HOSTY_APP_DATA_DIR"}]}""";
        await File.WriteAllTextAsync(source, CreateLocalCommandFolderManifestJson("1.0.0", data));
        await fixture.Service.InstallAsync(new AppInstallRequest(source));

        await File.WriteAllTextAsync(source, CreateLocalCommandFolderManifestJson("1.0.1",
            data + ""","backup":{"mode":"settings-only","files":["connections.json"]}"""));
        var app = (await fixture.Apps.GetAppAsync(appId))!;
        var load = await fixture.Service.LoadSelectionWithStatusAsync(app, CancellationToken.None);
        Assert.False(load.LiveReconciled);
        Assert.Contains("Backup coverage changed", load.ManifestError);
        Assert.Null(load.Selection.Manifest.Backup);
        Assert.Null((await fixture.Manifests.LoadAsync(app.ManifestPath!)).Manifest.Backup);

        var plan = await fixture.Service.CreateUpdatePlanAsync(appId, new AppUpdatePlanRequest(source));
        Assert.True(plan.RequiresReview);
        Assert.Null(plan.BackupCoverage);
        Assert.Equal("connections.json", Assert.Single(plan.TargetBackupCoverage!.Files));
    }

    [Fact]
    public async Task SettingsOnlyBackup_TracksAbsenceWithoutDeletingUncoveredFiles()
    {
        const string appId = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new AppInstallRequest(await WriteSettingsOnlyManifestAsync(fixture, "1.0.0")));
        var data = Path.Combine(fixture.Paths.AppsRoot, appId, "data");
        var setting = Path.Combine(data, "connections.json");
        var backup = (await fixture.Service.CreateManualBackupAsync(appId, new AppManualBackupRequest())).Backup!;
        Assert.Equal(0, backup.FileCount);
        Assert.Equal("connections.json", Assert.Single(backup.Coverage!.Files));
        var retained = Path.Combine(data, "thread.jsonl");
        await File.WriteAllTextAsync(retained, "retained");
        await File.WriteAllTextAsync(setting, "{}");
        await fixture.Service.RestoreBackupAsync(appId, backup.BackupId, new AppRestoreBackupRequest());
        Assert.False(File.Exists(setting));
        Assert.Equal("retained", await File.ReadAllTextAsync(retained));
    }

    [Fact]
    public async Task SettingsOnlyBackup_RejectsASettingsFileHeldExclusiveOrRedirected()
    {
        const string appId = "com.example.notes";
        var fixture = await LifecycleFixture.CreateAsync();
        await fixture.Service.InstallAsync(new AppInstallRequest(await WriteSettingsOnlyManifestAsync(fixture, "1.0.0")));
        var data = Path.Combine(fixture.Paths.AppsRoot, appId, "data");
        var settings = Path.Combine(data, "connections.json");
        await File.WriteAllTextAsync(settings, "{}");
        using (File.Open(settings, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
                fixture.Service.CreateManualBackupAsync(appId, new AppManualBackupRequest()));
            Assert.Equal("backup_source_busy", error.Code);
        }
        var archive = (await fixture.Service.CreateManualBackupAsync(appId, new AppManualBackupRequest())).Backup!;
        if (OperatingSystem.IsWindows()) return;
        var external = Path.Combine(fixture.Root, "outside.json");
        await File.WriteAllTextAsync(external, """{"untouched":true}""");
        File.Delete(settings);
        File.CreateSymbolicLink(settings, external);
        var readError = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.CreateManualBackupAsync(appId, new AppManualBackupRequest()));
        Assert.Equal("backup_settings_path_invalid", readError.Code);
        var writeError = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.RestoreBackupAsync(appId, archive.BackupId, new AppRestoreBackupRequest()));
        Assert.Equal("backup_settings_path_invalid", writeError.Code);
        Assert.Equal("""{"untouched":true}""", await File.ReadAllTextAsync(external));
    }

    [Theory]
    [InlineData("../connections.json")]
    [InlineData("nested/connections.json")]
    [InlineData("connections*.json")]
    [InlineData("nul.json")]
    public async Task SettingsOnlyBackup_RejectsUndeclaredPathShapes(string file)
    {
        var fixture = await LifecycleFixture.CreateAsync();
        var manifest = await WriteSettingsOnlyManifestAsync(fixture, "1.0.0", file);
        var error = await Assert.ThrowsAsync<AppManifestException>(() => fixture.Service.InstallAsync(new AppInstallRequest(manifest)));
        Assert.Contains(error.Errors, reason => reason.Code == "app_manifest_backup_invalid");
    }

    private static async Task<string> WriteSettingsOnlyManifestAsync(LifecycleFixture fixture, string version, string file = "connections.json")
    {
        var path = await fixture.WriteManifestAsync(version);
        var manifest = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        manifest["backup"] = new JsonObject { ["mode"] = "settings-only", ["files"] = new JsonArray(JsonValue.Create(file)) };
        await File.WriteAllTextAsync(path, manifest.ToJsonString());
        return path;
    }
}
