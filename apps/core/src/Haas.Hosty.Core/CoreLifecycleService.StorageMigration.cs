using System.Text.Json;
using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

internal sealed record AppStorageLayoutReceipt(
    string AppId, DateTimeOffset InstalledAt, string TargetManifestDigest, string TargetPermissionRevision,
    bool PreviousWasRunning, AppRecord? Previous, string? PreviousManifest,
    string Phase = "prepared", string? RestoredPermissionRevision = null, bool SourceRollbackHeld = false);

[JsonSerializable(typeof(AppStorageLayoutReceipt))]
internal sealed partial class CoreJsonSerializerContext;

internal sealed partial class CoreLifecycleService
{
    private readonly StorageMigrationTransaction storageMigration = new(paths);

    private const string StorageMigrationInterrupted = "The application storage transition was interrupted. Retry the reviewed update after the previous layout is recovered.";

    private static string StorageLayoutReceiptRelative(string appId)
        => CoreDataPaths.IsSafePathSegment(appId)
            ? $"core/storage-layout/{appId}/lifecycle.json"
            : throw StorageMigrationRecoveryRequired();

    private static bool StorageLayoutRevisionChanged(StorageGroupLayout? previous, StorageGroupLayout? target)
        => (previous?.Revision ?? 0) != (target?.Revision ?? 0) || target is { Version: 2 }
            && previous is not { Version: 2 };

    private static bool StorageLayoutRequiresReview(StorageGroupLayout? previous, StorageGroupLayout? target)
        => previous?.Reset != target?.Reset || StorageLayoutRevisionChanged(previous, target)
           || StorageGroupLayout.PhysicalSignature(previous) != StorageGroupLayout.PhysicalSignature(target);

    private static bool StorageMigrationReviewed(StorageMigrationPreview[]? preview)
        => preview is { Length: > 0 } && preview.All(item => item.State != "blocked");

    private static StoragePathTransition[] ResolveStorageTransitions(StorageGroupLayout? previous, StorageGroupLayout? target)
        => target is not null ? target.TransitionsFrom(previous)
            : previous is not { Version: 2 } ? []
            : throw new AppLifecycleException("storage_migration_incompatible", "An update cannot remove the adopted storage layout.");

    private StoragePathTransition[] RetainedInstallStorageTransitions(RuntimeAppManifestSelection selection, RetainedAppConfig? retained)
    {
        var appId = selection.Manifest.Id!;
        var target = selection.Manifest.StorageGroups;
        if (retained?.StorageLayout is { } prior) return ResolveStorageTransitions(prior, target);
        if (target is not { Version: 2 }) return [];
        foreach (var root in new[] { GetAppDataPath(appId), GetAppCachePath(appId) })
        {
            if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, root)
                || File.Exists(root)) throw StorageMigrationRecoveryRequired();
            if (Directory.Exists(root) && Directory.EnumerateFileSystemEntries(root).Any())
            {
                if (retained is null && File.Exists(GetRetainedConfigPath(appId))) throw StorageMigrationRecoveryRequired();
                return target.TransitionsFrom(null);
            }
        }
        return [];
    }

    private StorageMigrationPreview[] PreviewRetainedStorage(string appId, StoragePathTransition[] transitions, bool runtimeRemoved, CancellationToken ct)
        => storageMigration.Preview(appId, transitions, ct).Select(item => !runtimeRemoved && item.State == "copy"
            ? item with { State = "blocked", Reason = "storage_migration_writer_unknown" }
            : item).ToArray();

    private async Task RequireStorageLayoutSettledAsync(string appId, CancellationToken ct)
    {
        if (await ReconcileAppStorageMigrationAsync(appId, ct) is not null)
            throw new AppLifecycleException("storage_migration_pending", "Start the installed application to validate its storage layout before applying another layout change.");
    }

    private string StorageLayoutReceiptPath(string appId)
        => Path.Combine(paths.DataRoot, StorageLayoutReceiptRelative(appId));

    private async Task<AppStorageLayoutReceipt?> ReadStorageLayoutReceiptAsync(string appId, CancellationToken ct)
    {
        var relative = StorageLayoutReceiptRelative(appId);
        var file = StorageLayoutReceiptPath(appId);
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, file)) throw StorageMigrationRecoveryRequired();
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, relative) is not { } witness)
        {
            if (Path.Exists(file)) throw StorageMigrationRecoveryRequired();
            return null;
        }
        if (witness.Directory || witness.Version is not { Links: 1 } || witness.LogicalBytes > 16 * 1024 * 1024)
            throw StorageMigrationRecoveryRequired();
        await using var stream = StorageFileSystem.OpenManagedFile(paths.DataRoot, relative, witness)
            ?? throw StorageMigrationRecoveryRequired();
        var receipt = await JsonSerializer.DeserializeAsync(stream, CoreJsonSerializerContext.Default.AppStorageLayoutReceipt, ct);
        if (receipt is null || receipt.AppId != appId || receipt.InstalledAt == default
            || receipt.TargetManifestDigest is not { Length: 64 } || string.IsNullOrEmpty(receipt.TargetPermissionRevision)
            || receipt.Phase is not ("prepared" or "accepted" or "rolling-back")
            || receipt.Previous is { } previous && (previous.Id != appId || previous.InstalledAt != receipt.InstalledAt
                || previous.ManifestPath != Path.Combine(GetAppRoot(appId), "manifest.json")
                || receipt.PreviousManifest is not { Length: > 0 }))
            throw StorageMigrationRecoveryRequired();
        return receipt;
    }

    private async Task WriteStorageLayoutReceiptAsync(AppStorageLayoutReceipt receipt, CancellationToken ct)
    {
        var file = StorageLayoutReceiptPath(receipt.AppId);
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, file)) throw StorageMigrationRecoveryRequired();
        await JsonStorage.WriteDurablePrivateAsync(file, receipt, ct);
        // The first receipt may create both directories. Publish their names before the independent
        // filesystem journal can advance.
        StorageFileSystem.FlushMigrationDirectory(Path.Combine(paths.CoreRoot, "storage-layout"));
        StorageFileSystem.FlushMigrationDirectory(paths.CoreRoot);
    }

    private void DeleteStorageLayoutReceipt(AppStorageLayoutReceipt receipt)
    {
        var file = StorageLayoutReceiptPath(receipt.AppId);
        File.Delete(file);
        StorageFileSystem.FlushMigrationDirectory(Path.GetDirectoryName(file)!);
    }

    private static AppLifecycleException StorageMigrationRecoveryRequired()
        => new("storage_migration_pending", "The current storage transition could not be safely verified. Keep the application stopped and retry recovery under the same installation.");

    private static bool UsesManagedStorageCheckout(AppRecord app, RuntimeAppManifestSelection selection)
        => UsesPinnedSourceCheckout(app, selection)
            || !selection.RuntimeProfile.Development
                && app.SourceState is { LocalOverridePath: null, ManagedCheckoutPath: not null, Commit: not null, Repository: not null }
                && selection.Services.Any(service => service.Artifact is "source" or "prebuilt");

    private static bool IsStorageMigrationTarget(AppRecord current, AppStorageLayoutReceipt receipt)
        => current.InstalledAt == receipt.InstalledAt && current.PermissionRevision == receipt.TargetPermissionRevision;

    // Called under the app operation lock, after the previous runtime is confirmed stopped and its
    // checkpoint has completed. Store the previous contract before the first filesystem mutation.
    private async Task BeginAppStorageMigrationAsync(
        AppRecord next, RuntimeAppManifestSelection selection, StoragePathTransition[] transitions,
        AppRecord? previous, RuntimeAppManifestSelection? previousSelection, bool wasRunning, CancellationToken ct)
    {
        if (previous is not null && previous.ManifestPath != Path.Combine(GetAppRoot(next.Id), "manifest.json")
            || await ReadStorageLayoutReceiptAsync(next.Id, ct) is not null
            || await storageMigration.GetPendingAsync(next.Id, next.InstalledAt, ct) is not null)
            throw StorageMigrationRecoveryRequired();
        var holdCommit = previous is not null && previousSelection is not null && UsesManagedStorageCheckout(previous, previousSelection);
        var receipt = new AppStorageLayoutReceipt(next.Id, next.InstalledAt, selection.ManifestDigest, next.PermissionRevision!,
            wasRunning, previous, previousSelection?.ManifestJson, SourceRollbackHeld: holdCommit);
        await WriteStorageLayoutReceiptAsync(receipt, ct);
        if (holdCommit) await sources.RetainStorageRollbackCommitAsync(previous!, ct);
        await storageMigration.BeginAsync(next.Id, next.InstalledAt, selection.ManifestDigest, transitions, ct);
    }

    private async Task CompleteAppStorageMigrationAsync(AppStorageLayoutReceipt receipt, CancellationToken ct)
    {
        if (receipt.Phase != "accepted")
        {
            // The destination is already in use. Retire the source only after the target
            // manifest and registry binding have durable directory entries.
            var current = await RequireAppAsync(receipt.AppId, ct);
            var selection = await LoadStorageMigrationTargetAsync(current, receipt, ct);
            await manifests.RestoreInstalledManifestAsync(selection.ManifestJson, current.ManifestPath!, ct, durable: true);
            StorageFileSystem.FlushMigrationDirectory(paths.AppsRoot);
            receipt = receipt with { Phase = "accepted" };
            await WriteStorageLayoutReceiptAsync(receipt, ct);
        }
        await storageMigration.CommitAsync(receipt.AppId, receipt.InstalledAt, receipt.TargetManifestDigest, ct);
        if (receipt.Previous is null)
            TryDelete(GetRetainedConfigPath(receipt.AppId));
        else
        {
            if (receipt.SourceRollbackHeld) await sources.ReleaseStorageRollbackCommitAsync(receipt.Previous, ct);
            if (await apps.GetAppAsync(receipt.AppId, ct) is { } current)
                await CleanUpOrphanedPublicationsAsync(receipt.AppId, current, ct);
        }
        DeleteStorageLayoutReceipt(receipt);
    }

    private async Task<RuntimeAppManifestSelection> LoadStorageMigrationTargetAsync(
        AppRecord app, AppStorageLayoutReceipt receipt, CancellationToken ct)
    {
        if (!IsStorageMigrationTarget(app, receipt) || app.ManifestPath != Path.Combine(GetAppRoot(app.Id), "manifest.json")
            || CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, app.ManifestPath))
            throw StorageMigrationRecoveryRequired();
        var selection = await manifests.LoadAsync(app.ManifestPath, app.SelectedRuntime, ct, forceRead: true, allowRetiredContracts: true);
        return selection.ManifestDigest == receipt.TargetManifestDigest ? selection : throw StorageMigrationRecoveryRequired();
    }

    private async Task<IReadOnlyDictionary<string, ArtifactLock>?> PrepareStorageRollbackArtifactsAsync(
        AppRecord app, RuntimeAppManifestSelection previous, RuntimeAppManifestSelection target, CancellationToken ct)
    {
        if (previous.Services.Any(service => service.Runtime.Build is not null || service.Runtime.SourceMount is not null))
            throw StorageRollbackArtifactUnavailable("Core cannot recover an earlier mutable Docker build or source bind.");

        var oldLocks = app.ArtifactLocks;
        if (previous.Services.Any(service => service.Image is not null))
        {
            var images = adapters.OfType<IImageArtifactPreparation>().FirstOrDefault()
                ?? throw StorageRollbackArtifactUnavailable("The runtime cannot prepare the exact previous image.");
            oldLocks = await images.PrepareStorageRollbackImagesAsync(previous, app, ct);
        }

        foreach (var service in previous.Services.Where(service => service.Artifact == "prebuilt"))
            if (!PrebuiltArtifactStore.HasVerifiedRollbackCopy(GetAppRoot(app.Id), previous.RuntimeProfile.Key,
                    oldLocks?.GetValueOrDefault(service.Key), ct))
                throw StorageRollbackArtifactUnavailable($"Core cannot verify the previous build of service '{service.Key}'.");

        var sourceCommands = previous.Services.Where(service => service.Artifact == "source" && service.Image is null).ToArray();
        if (sourceCommands.Length == 0) return oldLocks;
        if (sourceCommands.Any(service => !string.IsNullOrWhiteSpace(service.Runtime.Setup))
            || target.Services.Any(service => service.Artifact == "source" && !string.IsNullOrWhiteSpace(service.Runtime.Setup)))
            throw StorageRollbackArtifactUnavailable("A source setup command may overwrite the previous local build. Install a pinned artifact before moving storage.");

        var targetSource = BuildSourceState(target, app);
        if (UsesManagedStorageCheckout(app, previous))
        {
            if (target.Services.Any(service => service.Artifact is "source" or "prebuilt")
                && (targetSource is null || targetSource.Repository != app.SourceState!.Repository
                    || !UsesPinnedSourceCheckout(app with { SourceState = targetSource }, target)
                        && (targetSource.LocalOverridePath is not null || targetSource.Commit is null)))
                throw StorageRollbackArtifactUnavailable("Core cannot preserve the previous source across an unpinned or different managed repository.");
            await sources.VerifyStorageRollbackCheckoutAsync(app, ct);
        }
        else
        {
            var source = app.SourceState?.LocalOverridePath;
            if (source is null || targetSource?.LocalOverridePath != source
                || sourceCommands.Any(old => !target.Services.Any(service => service.Key == old.Key
                    && service.Artifact == "source" && service.Runtime.Type == old.Runtime.Type
                    && service.Runtime.Command == old.Runtime.Command && service.Runtime.WorkingDirectory == old.Runtime.WorkingDirectory)))
                throw StorageRollbackArtifactUnavailable("Core cannot prove that the previous local source command remains available.");
            await sources.VerifyStorageRollbackCheckoutAsync(app, ct, stableSourceDirectory: source);
        }
        return oldLocks;
    }

    private static AppLifecycleException StorageRollbackArtifactUnavailable(string message)
        => new("storage_migration_rollback_artifact_unavailable", message);

    private async Task ConfirmStorageRuntimeStoppedAsync(
        AppRecord app, RuntimeAppManifestSelection selection, CancellationToken ct)
    {
        var adapter = ResolveAdapter(selection.RuntimeProfile.Type);
        var context = await CreateRuntimeContextAsync(app, selection, ct);
        var stopped = await adapter.StopAsync(context, ct);
        if (stopped.RuntimeState != AppRuntimeStates.Stopped || HasUnsettledLocalStorageWriter(app, selection))
            throw new AppLifecycleException("runtime_stop_failed", "Runtime did not confirm that the application stopped. Storage cannot be moved.");
    }

    private bool HasUnsettledLocalStorageWriter(AppRecord app, RuntimeAppManifestSelection selection)
    {
        if (!selection.Services.Any(service => service.Runtime.Type == "localCommand")) return false;
        var run = Path.Combine(GetAppRoot(app.Id), "run");
        return localProcesses?.HasApp(app.Id) == true || CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, run)
            || Directory.Exists(run) && Directory.EnumerateFileSystemEntries(run, "*.json").Any();
    }

    private async Task RollbackAppStorageMigrationAsync(AppStorageLayoutReceipt receipt, string reason, bool restart, CancellationToken ct)
    {
        if (receipt.Phase == "accepted") throw StorageMigrationRecoveryRequired();

        var current = await apps.GetAppAsync(receipt.AppId, ct);
        var previous = receipt.Previous;
        if (current is null && previous is not null || current is not null && current.InstalledAt != receipt.InstalledAt)
            throw StorageMigrationRecoveryRequired();

        var target = current is not null && IsStorageMigrationTarget(current, receipt);
        if (current is not null && !target && current.PermissionRevision != previous?.PermissionRevision
            && current.PermissionRevision != receipt.RestoredPermissionRevision)
            throw StorageMigrationRecoveryRequired();

        if (target && previous is null) throw StorageMigrationRecoveryRequired();
        if (target && current is not null && receipt.Phase != "rolling-back")
        {
            var selection = await LoadStorageMigrationTargetAsync(current, receipt, ct);
            await ConfirmStorageRuntimeStoppedAsync(current, selection, ct);
        }

        if (receipt.Phase != "rolling-back")
        {
            receipt = receipt with { Phase = "rolling-back", RestoredPermissionRevision = Guid.NewGuid().ToString("N") };
            await WriteStorageLayoutReceiptAsync(receipt, ct);
        }

        await storageMigration.RollbackAsync(receipt.AppId, receipt.InstalledAt, receipt.TargetManifestDigest, ct);
        if (previous is not null)
        {
            if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, previous.ManifestPath!)) throw StorageMigrationRecoveryRequired();
            if (receipt.SourceRollbackHeld) await sources.ActivateStorageManagedCheckoutAsync(previous, ct);
            await manifests.RestoreInstalledManifestAsync(receipt.PreviousManifest!, previous.ManifestPath!, ct, durable: true);
            // Operators may configure the stopped target before its first launch. Keep edits
            // also understood by the previous manifest while restoring its reviewed permissions.
            var settings = previous.Settings.ToDictionary(pair => pair.Key,
                pair => target && current!.Settings.GetValueOrDefault(pair.Key) is { } changed
                    && changed.Type == pair.Value.Type && changed.Secret == pair.Value.Secret
                    ? pair.Value with { Value = changed.Value } : pair.Value, StringComparer.Ordinal);
            var restored = previous with
            {
                Settings = settings,
                Autostart = target ? current!.Autostart : previous.Autostart,
                PermissionRevision = receipt.RestoredPermissionRevision,
                RuntimeState = AppRuntimeStates.Stopped,
                Health = null,
                ActiveMountPaths = null,
                ActiveSourcePaths = null,
                OperationStatus = "failed",
                LastOperation = "update",
                LastError = reason,
                UpdateProgress = new("failed", clock.UtcNow),
            };
            await apps.UpsertDurableAppAsync(restored, ct);
        }
        if (restart && previous is not null && receipt.PreviousWasRunning)
        {
            try
            {
                await StartRuntimeCoreAsync(previous.Id, afterOwnStop: true, ct, preserveOperationStatus: true);
            }
            catch (Exception error) when (IsRecordableLifecycleFailure(error))
            {
                logger.LogWarning(error, "App {AppId} could not restart after recovering its previous storage layout.", previous.Id);
            }
        }
        // If the previous app is still stopped, its managed source may need the retained old
        // commit on a later explicit Start. Keep the verified pin until then.
        if (receipt.SourceRollbackHeld && previous is not null
            && await apps.GetAppAsync(receipt.AppId, ct) is { RuntimeState: AppRuntimeStates.Running })
            await sources.ReleaseStorageRollbackCommitAsync(previous, ct);
        DeleteStorageLayoutReceipt(receipt);
    }

    private async Task<AppStorageLayoutReceipt?> ReconcileAppStorageMigrationAsync(string appId, CancellationToken ct)
    {
        var receipt = await ReadStorageLayoutReceiptAsync(appId, ct);
        var app = await apps.GetAppAsync(appId, ct);
        if (receipt is null)
        {
            if (app is not null && await storageMigration.GetPendingAsync(appId, app.InstalledAt, ct) is not null)
                throw StorageMigrationRecoveryRequired();
            return null;
        }

        if (receipt.Phase == "accepted")
        {
            if (app is null) throw StorageMigrationRecoveryRequired();
            _ = await LoadStorageMigrationTargetAsync(app, receipt, ct);
            await CompleteAppStorageMigrationAsync(receipt, ct);
            return null;
        }

        if (receipt.Phase == "prepared" && app is not null && IsStorageMigrationTarget(app, receipt))
        {
            if (await storageMigration.GetPendingAsync(appId, app.InstalledAt, ct) is not { Phase: "published" } pending
                || pending.TargetManifestDigest != receipt.TargetManifestDigest)
                throw StorageMigrationRecoveryRequired();
            return receipt;
        }

        await RollbackAppStorageMigrationAsync(receipt, StorageMigrationInterrupted, restart: false, ct);
        return null;
    }

    private async Task<AppLifecycleResponse> StartCoreAsync(
        string appId, bool afterOwnStop, CancellationToken ct, bool preserveOperationStatus = false)
    {
        await backups.RecoverGroupedRestoreAsync(appId, ct);
        var receipt = await ReconcileAppStorageMigrationAsync(appId, ct);
        if (receipt is null)
            return await StartRuntimeCoreAsync(appId, afterOwnStop, ct, preserveOperationStatus);

        try
        {
            var current = await RequireAppAsync(appId, ct);
            var target = await LoadStorageMigrationTargetAsync(current, receipt, ct);
            await storageMigration.VerifyPublishedAsync(appId, receipt.InstalledAt, receipt.TargetManifestDigest, ct);
            if (receipt.SourceRollbackHeld && UsesManagedStorageCheckout(current, target)
                && !UsesPinnedSourceCheckout(current, target))
                await sources.ActivateStorageManagedCheckoutAsync(current, ct, mayChangeHead: AppRuntimeStates.IsIdle(current.RuntimeState));
            var result = await StartRuntimeCoreAsync(appId, afterOwnStop, ct, preserveOperationStatus, receipt.TargetManifestDigest);
            var started = await RequireAppAsync(appId, ct);
            if (started.RuntimeState == AppRuntimeStates.Waiting) return result;
            if (!AppRuntimeStates.IsUp(started.RuntimeState) || started.Health?.Status != "healthy"
                || started.AppliedSourceManifestDigest != receipt.TargetManifestDigest)
                throw new AppLifecycleException("storage_migration_unverified", "The updated runtime did not validate the migrated layout.");
            await CompleteAppStorageMigrationAsync(receipt, ct);
            return result;
        }
        catch (Exception error) when (IsRecordableLifecycleFailure(error) && receipt.Previous is not null
            && error is not AppLifecycleException { Code: "app_required_settings_missing" or "app_mount_required" })
        {
            await TryRollbackAppStorageMigrationAsync(appId, error, restart: true);
            throw;
        }
    }

    private async Task TryRollbackAppStorageMigrationAsync(string appId, Exception original, bool restart)
    {
        try
        {
            if (await ReadStorageLayoutReceiptAsync(appId, CancellationToken.None) is { Phase: not "accepted" } receipt)
                await RollbackAppStorageMigrationAsync(receipt, original.Message, restart, CancellationToken.None);
        }
        catch (Exception recovery) when (IsRecordableLifecycleFailure(recovery))
        {
            logger.LogWarning(recovery, "App {AppId} requires recovery of a pending storage transition.", appId);
        }
    }

    internal async Task RecoverAppStorageMigrationsAsync(CancellationToken ct)
    {
        foreach (var app in await apps.ListAppRecordsAsync(ct))
        {
            var gate = apps.OperationLock(app.Id);
            if (!await gate.WaitAsync(0, ct)) continue;
            try
            {
                _ = await ReconcileAppStorageMigrationAsync(app.Id, ct);
            }
            catch (Exception error) when (IsRecordableLifecycleFailure(error))
            {
                logger.LogWarning(error, "App {AppId} has a pending storage transition. Its next start will recheck it.", app.Id);
            }
            finally { gate.Release(); }
        }
    }
}
