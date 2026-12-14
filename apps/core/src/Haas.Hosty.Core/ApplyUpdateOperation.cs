namespace Haas.Hosty.Core;

// Owns the pre-install transition for an already reviewed and staged update.
// Storage migration and ordinary runtimes supply different stop confirmations.
internal sealed class ApplyUpdateOperation(
    AppRegistryStore apps,
    AppBackupService backups,
    IClock clock,
    Func<string, CancellationToken, Task> settleTransition,
    Func<string, bool, string, Task<string>> settleBusyBackup,
    Func<string, string, string?, CancellationToken, Task> progress)
{
    internal async Task<(AppRecord App, AppBackupRecord? Backup)> CheckpointAsync(
        AppRecord app, AppUpdatePlan plan, bool verifyIdleStorage,
        Func<AppRecord, CancellationToken, Task> confirmStopped, CancellationToken cancellationToken)
    {
        var appId = app.Id;
        var wasRunning = AppRuntimeStates.IsUp(app.RuntimeState);
        if (wasRunning)
        {
            try
            {
                // Publish the lifecycle and update phase together before teardown, as an ordinary
                // stop does. Every client sees Stopping while the runtime may still hold its ports.
                app = (await apps.UpdateAppAsync(appId, current => current with
                {
                    RuntimeState = AppRuntimeStates.Stopping,
                    OperationStatus = "updating",
                    LastOperation = "update",
                    UpdateProgress = new AppUpdateProgress("stopping", clock.UtcNow),
                }, cancellationToken)).App;
                await confirmStopped(app, cancellationToken);
                // The old process no longer owns these paths. Carry this stopped snapshot into the target
                // record as well, including when incomplete configuration intentionally prevents restart.
                app = (await apps.UpdateAppAsync(appId, current => current with
                {
                    RuntimeState = AppRuntimeStates.Stopped,
                    Health = null,
                    ActiveMountPaths = null,
                    ActiveSourcePaths = null,
                }, cancellationToken)).App;
            }
            catch
            {
                // A failed or cancelled stop cannot leave a permanent transition. Retain path
                // authority while its result is unknown; the outer update flow settles its outcome.
                await settleTransition(appId, CancellationToken.None);
                throw;
            }
        }
        else if (verifyIdleStorage)
        {
            await confirmStopped(app, cancellationToken);
        }

        AppBackupRecord? backup = null;
        if (plan.WillCreatePreUpdateBackup)
        {
            await progress(appId, "backing-up", null, cancellationToken);
            try
            {
                backup = await backups.CreateBackupAsync(appId, "pre-update", cancellationToken: cancellationToken);
            }
            catch (AppLifecycleException error) when (error.Code == "backup_source_busy")
            {
                var message = await settleBusyBackup(appId, wasRunning, error.Message);
                if (message != error.Message)
                    throw new AppLifecycleException(error.Code, message);
                throw;
            }
        }
        return (app, backup);
    }
}
