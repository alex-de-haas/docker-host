namespace Haas.Hosty.Core;

// Called with the application lock held. A failed restart must never erase the
// archive identity or the original stop/copy exception.
internal static class ManualBackupOperation
{
    internal static async Task<AppBackupResponse> RunAsync(
        bool wasRunning,
        Func<CancellationToken, Task> stop,
        Func<CancellationToken, Task<AppBackupRecord?>> copy,
        Func<CancellationToken, Task<AppLifecycleResponse>> restart,
        CancellationToken cancellationToken)
    {
        if (!wasRunning)
            return new(await copy(cancellationToken), "not_required");

        AppBackupRecord? saved = null;
        Exception? primary = null;
        var copyStarted = false;
        string recovery;
        try
        {
            // Even a failed stop may have stopped the process before persisting its state.
            await stop(cancellationToken);
            copyStarted = true;
            saved = await copy(cancellationToken);
        }
        catch (Exception error)
        {
            primary = error;
            throw;
        }
        finally
        {
            try
            {
                // A disconnected caller must not leave the application stopped.
                var result = await restart(CancellationToken.None);
                recovery = result.Status == "waiting" ? "waiting" : "restored";
            }
            catch (Exception error)
            {
                throw new ManualBackupRecoveryException(saved?.BackupId, copyStarted, primary, error);
            }
        }
        return new(saved, recovery);
    }
}

internal sealed class ManualBackupRecoveryException(
    string? backupId, bool copyStarted, Exception? primary, Exception restart)
    : Exception("The application could not be restarted after a manual backup.",
        primary is null ? restart : new AggregateException(primary, restart))
{
    public Exception RestartError => restart;

    // Only expose stable codes and the saved ID. Paths and exception details stay server-side.
    internal ManualBackupErrorResponse Response => new(
        Code(restart, "backup_restart_failed"),
        backupId is not null ? "Backup saved. The app could not be restarted."
            : "No backup was created. The app could not be restarted.",
        backupId,
        !copyStarted ? "not_started" : primary is OperationCanceledException ? "cancelled"
            : primary is not null ? "failed" : backupId is null ? "no_data" : "created",
        primary is null ? null : Code(primary, copyStarted ? "backup_failed" : "backup_stop_failed"),
        "failed");

    private static string Code(Exception error, string fallback) => error switch
    {
        AppLifecycleException lifecycle => lifecycle.Code,
        AppManifestException manifest => manifest.Code,
        SandboxException sandbox => sandbox.Code,
        InvalidOperationException => "lifecycle_operation_failed",
        OperationCanceledException => "operation_cancelled",
        _ => fallback
    };
}

internal sealed record ManualBackupErrorResponse(string Code, string Message, string? BackupId,
    string BackupOutcome, string? BackupErrorCode, string RuntimeRecovery);
