using System.IO.Compression;
using System.Text.Json.Nodes;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    private const string MigrationApp = "com.example.notes";
    private const string MigrationPayload = "legacy cache bytes";

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StorageLayoutUpdate_UsesOldCheckpointAndRetainsOriginalUntilTargetReadiness(bool startBeforeUpdate)
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        var target = Path.Combine(root, "cache", "index-v2", "index.dat");
        if (startBeforeUpdate) await fixture.Service.StartAsync(MigrationApp);

        var manifest = await WriteStorageMigrationManifestAsync(fixture);
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(manifest));
        Assert.True(plan.RequiresReview);
        var review = Assert.Single(plan.StorageMigration!);
        Assert.Equal("copy", review.State);
        Assert.True(review.TemporaryBytes >= MigrationPayload.Length);
        Assert.False(File.Exists(target));

        fixture.Adapter.StartContextProbe = async (context, ct) =>
        {
            if (context.App.Version != "2.0.0") return;
            Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source, ct));
            Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(target, ct));
            Assert.Contains(await fixture.Backups.ListBackupsAsync(MigrationApp, ct), backup => backup.Reason == "pre-update");
        };
        var result = await fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest));
        using (var archive = ZipFile.OpenRead(result.Backup!.ArchivePath))
            Assert.Contains(archive.Entries, entry => entry.FullName == "legacy-indexes/index.dat");

        if (!startBeforeUpdate)
        {
            Assert.Equal(AppRuntimeStates.Stopped, result.App!.RuntimeState);
            Assert.Equal(0, fixture.Adapter.StartCount);
            Assert.True(File.Exists(source));
            await fixture.Service.StartAsync(MigrationApp);
        }
        Assert.False(File.Exists(source));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(target));
        var installed = await fixture.Apps.GetAppAsync(MigrationApp);
        Assert.Equal("2.0.0", installed!.Version);
        Assert.Equal(AppRuntimeStates.Running, installed.RuntimeState);
        Assert.Equal(1, installed.StorageGroups!.Revision);
    }

    [Fact]
    public async Task StorageLayoutUpdate_TargetWriterFails_RestoresAndRestartsPreviousApp()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        var target = Path.Combine(root, "cache", "index-v2", "index.dat");
        await fixture.Service.StartAsync(MigrationApp);
        var prior = (await fixture.Apps.GetAppAsync(MigrationApp))!;
        fixture.Adapter.StartContextProbe = async (context, ct) =>
        {
            if (context.App.Version != "2.0.0") return;
            await File.WriteAllTextAsync(target, "new runtime write", ct);
            throw new AppLifecycleException("test_runtime_failed", "fixture failure while launching target");
        };
        var manifest = await WriteStorageMigrationManifestAsync(fixture);
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(manifest));
        var failed = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest)));

        Assert.Equal("test_runtime_failed", failed.Code);
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
        Assert.False(File.Exists(target));
        var restored = (await fixture.Apps.GetAppAsync(MigrationApp))!;
        Assert.Equal(prior.InstalledAt, restored.InstalledAt);
        Assert.NotEqual(prior.PermissionRevision, restored.PermissionRevision);
        Assert.Equal(prior.Version, restored.Version);
        Assert.Equal("sha256:" + new string('b', 64), restored.ArtifactLocks!["app"].ImageDigest);
        Assert.Equal(AppRuntimeStates.Running, restored.RuntimeState);
        Assert.Equal(prior.Version, (await fixture.Manifests.LoadAsync(restored.ManifestPath!)).Manifest.Version);
        Assert.Equal(3, fixture.Adapter.StartCount);
    }

    [Fact]
    public async Task StorageLayoutUpdate_ContractReplacedDuringTargetReadiness_DoesNotRetireTheOriginal()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        var target = Path.Combine(root, "cache", "index-v2", "index.dat");
        var installedManifest = Path.Combine(root, "manifest.json");
        var previousManifest = await File.ReadAllTextAsync(installedManifest);
        await fixture.Service.StartAsync(MigrationApp);
        fixture.Adapter.StartContextProbe = async (context, ct) =>
        {
            if (context.App.Version == "2.0.0")
                await File.WriteAllTextAsync(installedManifest, previousManifest, ct);
        };
        var manifest = await WriteStorageMigrationManifestAsync(fixture);
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(manifest));

        var blocked = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest)));

        Assert.Equal("storage_migration_pending", blocked.Code);
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(target));
        Assert.Equal(previousManifest, await File.ReadAllTextAsync(installedManifest));
    }

    [Fact]
    public async Task StorageLayoutUpdate_DestinationConflictAfterReview_DoesNotStopOrMutate()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        var destination = Directory.CreateDirectory(Path.Combine(root, "cache", "index-v2")).FullName;
        // Create the conflicting root only after obtaining a clean review.
        Directory.Delete(destination);
        await fixture.Service.StartAsync(MigrationApp);
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(await WriteStorageMigrationManifestAsync(fixture)));
        Directory.CreateDirectory(destination);
        var conflict = Path.Combine(destination, "index.dat");
        await File.WriteAllTextAsync(conflict, "unrelated");
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest)));
        Assert.Equal("storage_migration_conflict", error.Code);
        Assert.Equal(0, fixture.Adapter.StopCount);
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
        Assert.Equal("unrelated", await File.ReadAllTextAsync(conflict));
        Assert.Equal("1.0.0", (await fixture.Apps.GetAppAsync(MigrationApp))!.Version);
    }

    [Fact]
    public async Task StorageLayoutRecovery_UncommittedRegistryRestoresPreviousManifestAndSource()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var prior = (await fixture.Apps.GetAppAsync(MigrationApp))!;
        var old = await fixture.Manifests.LoadAsync(prior.ManifestPath!);
        var next = await fixture.Manifests.LoadAsync(await WriteStorageMigrationManifestAsync(fixture));
        var receipt = new AppStorageLayoutReceipt(MigrationApp, prior.InstalledAt, next.ManifestDigest,
            Guid.NewGuid().ToString("N"), false, prior, old.ManifestJson);
        await JsonStorage.WriteAsync(Path.Combine(fixture.Paths.CoreRoot, "storage-layout", MigrationApp, "lifecycle.json"),
            receipt, restrictToOwner: true);
        var engine = new StorageMigrationTransaction(fixture.Paths);
        await engine.BeginAsync(MigrationApp, prior.InstalledAt, next.ManifestDigest,
            next.Manifest.StorageGroups!.TransitionsFrom(null), CancellationToken.None);
        await fixture.Manifests.SaveManifestCopyAsync(next, root);

        await fixture.Service.RecoverAppStorageMigrationsAsync(CancellationToken.None);
        await fixture.Service.RecoverAppStorageMigrationsAsync(CancellationToken.None);

        Assert.Equal(prior.Version, (await fixture.Manifests.LoadAsync(prior.ManifestPath!)).Manifest.Version);
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(Path.Combine(root, "data", "legacy-indexes", "index.dat")));
        Assert.False(File.Exists(Path.Combine(root, "cache", "index-v2", "index.dat")));
        Assert.Equal(0, fixture.Adapter.StartCount);
    }

    [Fact]
    public async Task StorageLayoutInstall_ReviewedRetainedDataMovesOnFirstHealthyStart()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        var target = Path.Combine(root, "cache", "index-v2", "index.dat");
        await fixture.Service.RemoveAsync(MigrationApp, new AppRemoveRequest());
        var manifest = await WriteStorageMigrationManifestAsync(fixture);
        var plan = await fixture.Service.CreateInstallPlanAsync(new AppInstallPlanRequest(manifest));
        Assert.Equal("copy", Assert.Single(plan.StorageMigration!).State);
        var result = await fixture.Service.InstallAsync(new AppInstallRequest(manifest, PlanId: plan.PlanId));
        Assert.Equal(AppRuntimeStates.Stopped, result.App!.RuntimeState);
        Assert.True(File.Exists(source));

        await fixture.Service.StartAsync(MigrationApp);
        Assert.False(File.Exists(source));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(target));
    }

    [Fact]
    public async Task StorageLayoutRecovery_InstalledTargetRetainsRollbackUntilFirstHealthyStart()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        var target = Path.Combine(root, "cache", "index-v2", "index.dat");
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(await WriteStorageMigrationManifestAsync(fixture)));
        await fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest));

        await fixture.Service.RecoverAppStorageMigrationsAsync(CancellationToken.None);
        Assert.Equal("2.0.0", (await fixture.Apps.GetAppAsync(MigrationApp))!.Version);
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(target));
        Assert.Equal(0, fixture.Adapter.StartCount);

        await fixture.Service.StartAsync(MigrationApp);
        Assert.False(File.Exists(source));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(target));
    }

    [Fact]
    public async Task StorageLayoutUpdate_AlreadyAdoptedDestinationIsPreservedAndCannotDowngrade()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes");
        var target = Path.Combine(Directory.CreateDirectory(Path.Combine(root, "cache")).FullName, "index-v2");
        Directory.Move(source, target);
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(await WriteStorageMigrationManifestAsync(fixture)));
        Assert.Equal("adopted", Assert.Single(plan.StorageMigration!).State);
        await fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest));
        await fixture.Service.StartAsync(MigrationApp);

        var older = await fixture.WriteManifestAsync("1.0.0");
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(older)));
        Assert.Equal("storage_migration_incompatible", error.Code);
        Assert.False(Directory.Exists(source));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(Path.Combine(target, "index.dat")));
    }

    [Fact]
    public async Task StorageLayoutStart_LostDestinationDoesNotAdmitTargetWriter()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        var target = Path.Combine(root, "cache", "index-v2");
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(await WriteStorageMigrationManifestAsync(fixture)));
        await fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest));
        Directory.Move(target, target + "-unreviewed");

        await Assert.ThrowsAsync<AppLifecycleException>(() => fixture.Service.StartAsync(MigrationApp));
        Assert.Equal(0, fixture.Adapter.StartCount);
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(Path.Combine(target + "-unreviewed", "index.dat")));
    }

    [Fact]
    public async Task StorageLayoutInstall_ForcedUninstallDidNotConfirmWriterClosure_BlocksPhysicalCopy()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(root, "data", "legacy-indexes", "index.dat");
        fixture.Adapter.RemoveProbe = () => throw new AppLifecycleException("test_remove_failed", "fixture writer unknown");
        await fixture.Service.RemoveAsync(MigrationApp, new AppRemoveRequest(IgnoreRuntimeErrors: true));
        var manifest = await WriteStorageMigrationManifestAsync(fixture);
        var plan = await fixture.Service.CreateInstallPlanAsync(new AppInstallPlanRequest(manifest));
        var proposed = Assert.Single(plan.StorageMigration!);
        Assert.Equal("blocked", proposed.State);
        Assert.Equal("storage_migration_writer_unknown", proposed.Reason);

        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.InstallAsync(new AppInstallRequest(manifest, PlanId: plan.PlanId)));
        Assert.Equal("storage_migration_conflict", error.Code);
        Assert.Null(await fixture.Apps.GetAppAsync(MigrationApp));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
    }

    [Fact]
    public async Task StorageLayoutSourceEdit_UsesReviewedManifestUntilPhysicalLayoutIsApproved()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync();
        var live = Directory.CreateDirectory(Path.Combine(fixture.Root, "live-source")).FullName;
        File.Copy(await WriteStorageMigrationManifestAsync(fixture), Path.Combine(live, "manifest.json"));
        var prior = (await fixture.Apps.UpdateAppAsync(MigrationApp, current => current with
        {
            RuntimeProfiles = [new("docker", "docker", true, Development: true)],
            SourceState = new("git", null, null, null, null, live, null),
        })).App;

        var resolved = await fixture.Service.LoadSelectionWithStatusAsync(prior, CancellationToken.None, validateDevelopmentContract: true);

        Assert.False(resolved.LiveReconciled);
        Assert.Equal("1.0.0", resolved.Selection.Manifest.Version);
        Assert.Contains("Storage layout or binding changed", resolved.ManifestError);
        var source = Path.Combine(fixture.Paths.AppsRoot, MigrationApp, "data", "legacy-indexes", "index.dat");
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
    }

    [Fact]
    public async Task StorageLayoutUpdate_LocalManifestManagedCheckoutReturnsToPreviousExecutableCommit()
    {
        var local = new RecordingRuntimeAdapter("localCommand")
        {
            Health = _ => new("healthy", [new("app", "running", null, null, null, null, null, Health: "healthy")]),
        };
        var fixture = await LifecycleFixture.CreateAsync(localRuntimeAdapter: local);
        var repository = await CreateLocalCommandGitRepositoryAsync(fixture.Root);
        var oldCommit = await RunGitAsync(repository, ["rev-parse", "HEAD"]);
        var currentManifest = await WriteLocalManifestAsync("1.0.0", oldCommit);
        await fixture.Service.InstallAsync(new AppInstallRequest(currentManifest));
        // A local manifest can select a managed Git checkout after clearing an initial folder
        // override. The URL of the manifest remains absent even while the actual runtime is pinned.
        await fixture.Apps.UpdateAppAsync(MigrationApp, app => app with
        {
            SourceState = app.SourceState! with { LocalOverridePath = null },
        });
        await fixture.Service.StartAsync(MigrationApp);
        var installed = (await fixture.Apps.GetAppAsync(MigrationApp))!;
        Assert.Null(installed.ManifestUrl);
        var checkout = installed.SourceState!.ManagedCheckoutPath!;
        Assert.Equal(oldCommit, await RunGitAsync(checkout, ["rev-parse", "HEAD"]));

        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var source = Path.Combine(Directory.CreateDirectory(Path.Combine(root, "data", "legacy-indexes")).FullName, "index.dat");
        await File.WriteAllTextAsync(source, MigrationPayload);
        await File.WriteAllTextAsync(Path.Combine(repository, "executable-version.txt"), "new source");
        await RunGitAsync(repository, ["add", "executable-version.txt"]);
        await RunGitAsync(repository, ["-c", "user.name=Hosty Test", "-c", "user.email=hosty@example.test", "commit", "-m", "Change fixture executable"]);
        var newCommit = await RunGitAsync(repository, ["rev-parse", "HEAD"]);
        var targetManifest = await WriteLocalManifestAsync("2.0.0", newCommit);
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(targetManifest));
        local.StartContextProbe = async (context, _) =>
        {
            if (context.App.Version != "2.0.0") return;
            Assert.Equal(newCommit, await RunGitAsync(checkout, ["rev-parse", "HEAD"]));
            Assert.Equal(oldCommit, await RunGitAsync(checkout, ["rev-parse", "refs/hosty/storage-rollback"]));
            throw new AppLifecycleException("test_target_stopped", "fixture target cannot become ready");
        };
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest)));

        Assert.Equal("test_target_stopped", error.Code);
        Assert.Equal(oldCommit, await RunGitAsync(checkout, ["rev-parse", "HEAD"]));
        Assert.Equal("", await RunGitAsync(checkout, ["for-each-ref", "--format=%(objectname)", "refs/hosty/storage-rollback"]));
        Assert.Equal(MigrationPayload, await File.ReadAllTextAsync(source));
        Assert.Equal(AppRuntimeStates.Running, (await fixture.Apps.GetAppAsync(MigrationApp))!.RuntimeState);

        async Task<string> WriteLocalManifestAsync(string version, string commit)
        {
            var path = await fixture.WriteLocalCommandManifestAsync(version: version, id: MigrationApp, includeDependency: false);
            var manifest = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
            manifest["source"] = new JsonObject { ["type"] = "git", ["repository"] = repository, ["commit"] = commit };
            if (version == "2.0.0")
            {
                manifest["schemaVersion"] = "app.0.3";
                manifest["cache"] = JsonNode.Parse("""
                    {"enabled":true,"targets":[{"runtime":"dev","service":"app","environment":"HOSTY_APP_CACHE_DIR"}]}
                    """);
                var template = JsonNode.Parse(await File.ReadAllTextAsync(await WriteStorageMigrationManifestAsync(fixture)))!;
                manifest["storageGroups"] = template["storageGroups"]!.DeepClone();
            }
            await File.WriteAllTextAsync(path, manifest.ToJsonString());
            return path;
        }
    }

    [Fact]
    public async Task StorageLayoutUpdate_UnavailableRollbackArtifact_DoesNotStopPreviousRuntime()
    {
        var fixture = await CreateStorageLifecycleFixtureAsync(pinPreviousImage: false);
        await fixture.Service.StartAsync(MigrationApp);
        var plan = await fixture.Service.CreateUpdatePlanAsync(MigrationApp, new AppUpdatePlanRequest(await WriteStorageMigrationManifestAsync(fixture)));
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            fixture.Service.ApplyUpdateAsync(MigrationApp, new AppUpdateApplyRequest(plan.PlanDigest)));
        Assert.Equal("storage_migration_rollback_artifact_unavailable", error.Code);
        Assert.Equal(0, fixture.Adapter.StopCount);
        Assert.Equal(AppRuntimeStates.Running, (await fixture.Apps.GetAppAsync(MigrationApp))!.RuntimeState);
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        Assert.True(File.Exists(Path.Combine(root, "data", "legacy-indexes", "index.dat")));
        Assert.False(Directory.Exists(Path.Combine(root, "cache", "index-v2")));
    }

    private static async Task<LifecycleFixture> CreateStorageLifecycleFixtureAsync(bool pinPreviousImage = true)
    {
        var fixture = await LifecycleFixture.CreateAsync();
        fixture.Adapter.Health = _ => new AppRuntimeHealthResult("healthy", [new("app", "running", null, null, null, null, null, Health: "healthy")]);
        var manifest = await fixture.WriteManifestAsync("1.0.0");
        if (pinPreviousImage)
        {
            var initial = JsonNode.Parse(await File.ReadAllTextAsync(manifest))!.AsObject();
            initial["schemaVersion"] = "app.0.2";
            initial["services"]![0]!["runtimes"]!["docker"]!["image"] = new JsonObject
            {
                ["repository"] = "ghcr.io/example/notes",
                ["digest"] = "sha256:" + new string('b', 64),
            };
            await File.WriteAllTextAsync(manifest, initial.ToJsonString());
        }
        await fixture.Service.InstallAsync(new AppInstallRequest(manifest));
        var root = Path.Combine(fixture.Paths.AppsRoot, MigrationApp);
        var legacy = Directory.CreateDirectory(Path.Combine(root, "data", "legacy-indexes")).FullName;
        await File.WriteAllTextAsync(Path.Combine(legacy, "index.dat"), MigrationPayload);
        return fixture;
    }

    private static async Task<string> WriteStorageMigrationManifestAsync(LifecycleFixture fixture)
    {
        var path = await fixture.WriteManifestAsync("2.0.0");
        var manifest = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        manifest["schemaVersion"] = "app.0.3";
        manifest["services"]![0]!["runtimes"]!["docker"]!["image"] = new JsonObject
        {
            ["repository"] = "ghcr.io/example/notes",
            ["digest"] = "sha256:" + new string('a', 64),
        };
        manifest["cache"] = JsonNode.Parse("""
            {"enabled":true,"targets":[{"runtime":"docker","service":"app","containerPath":"/app/cache",
                "environment":"HOSTY_APP_CACHE_DIR"}]}
            """);
        manifest["storageGroups"] = JsonNode.Parse("""
            {"version":2,"revision":1,"groups":[{
                "id":"indexes","label":"Indexes","kind":"cache","description":"Derived index files",
                "paths":["cache/index-v2"],"backup":"exclude"
            }],"migrations":[{
                "id":"move-indexes","fromRevision":0,"groupId":"indexes","from":"data/legacy-indexes",
                "to":"cache/index-v2","service":"app","environment":"HOSTY_APP_CACHE_DIR"
            }]}
            """);
        await File.WriteAllTextAsync(path, manifest.ToJsonString());
        return path;
    }
}
