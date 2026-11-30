namespace Haas.Hosty.Core;

internal sealed partial class CoreLifecycleService
{
    internal async Task<AppResetReview?> GetAppResetAsync(string id, string actor, CancellationToken ct)
    {
        var app = await RequireAppAsync(id, ct);
        var journal = await SingleAppReset.Read(paths, id, true, ct);
        if (journal is null) return null;
        if (journal.Actor != actor || journal.Review.InstallationId != PanelIdentity.Installation(app)) throw SingleAppReset.Pending();
        return journal.Review;
    }

    private static string ResetRevision(AppRecord app, RuntimeAppManifestSelection selection)
        => DevelopmentWorkspaceService.Hash(PermissionIdentity(app) + "\n" + selection.ManifestDigest + "\n" + app.Version + "\n" + app.SelectedRuntime);

    internal Task<AppResetReview> ReviewAppResetAsync(string id, AppResetPreviewInput input, string actor, CancellationToken ct)
        => WithAppLockAsync(id, async () =>
        {
            var app = await RequireAppAsync(id, ct);
            if (!SingleAppReset.Enabled || app.StorageGroups?.Reset != "private-state-v1" || PanelIdentity.Installation(app) != input.InstallationId)
                throw new AppLifecycleException("app_reset_unavailable", "This installation has no reviewed first-run reset on this platform.");
            await RequireStorageLayoutSettledAsync(id, ct);
            GroupedRestore.RequireSettled(paths, id);
            var selection = await LoadSelectionForAppAsync(app, ct);
            if (selection.Manifest.StorageGroups?.Reset != app.StorageGroups.Reset || app.RuntimeState is not (AppRuntimeStates.Running or AppRuntimeStates.Stopped))
                throw new AppLifecycleException("app_reset_unavailable", "Wait for a settled installation with a reviewed first-run contract.");
            var settings = selection.Manifest.Settings.Where(s => !PublicOriginSettings.IsSettingKey(s.Key) && !IsPreservedCoreSetting(s.Key)).ToArray();
            var wasRunning = AppRuntimeStates.IsUp(app.RuntimeState);
            if (wasRunning && settings.Any(s => s.Required && string.IsNullOrWhiteSpace(s.Default)))
                throw new AppLifecycleException("app_reset_configuration_required", "First run needs administrator configuration. Stop the app before reviewing reset.");
            var review = new AppResetReview(Guid.NewGuid().ToString("D"), id, input.InstallationId, input.Checkpoint, wasRunning,
                clock.UtcNow.AddMinutes(10), settings.Select(s => s.Key).Order(StringComparer.Ordinal).ToArray(), AppBackupScope.For(app.Backup, app.StorageGroups),
                "reviewed", (await appSecrets.ListKeysAsync(id, ct)).Keys.Count, app.StorageGroups.Groups.Select(g => g.Label).ToArray());
            await SingleAppReset.Write(paths, new(review, actor, ResetRevision(app, selection)), false, ct);
            return review;
        }, ct);

    internal Task<AppResetReview> ApplyAppResetAsync(string id, AppResetApplyInput input, string actor, Func<Task> revalidate, Action storageChanged, CancellationToken ct)
        => WithAppLockAsync(id, async () =>
        {
            var app = await RequireAppAsync(id, ct);
            if (input.Confirmation != id || !Guid.TryParseExact(input.RequestId, "D", out _) || input.InstallationId != PanelIdentity.Installation(app))
                throw new AppLifecycleException("app_reset_confirmation_invalid", "Confirm the exact reviewed application and installation.");
            await revalidate();
            var completed = await SingleAppReset.Read(paths, id, false, ct, input.RequestId);
            if (completed is not null)
            {
                if (completed.Actor != actor || completed.Review.InstallationId != input.InstallationId || completed.Review.Phase != "completed")
                    throw new AppLifecycleException("app_reset_review_changed", "The completed receipt is unavailable to this caller.");
                var finishing = await SingleAppReset.Read(paths, id, true, ct);
                if (finishing?.Review.RequestId == input.RequestId) SingleAppReset.End(paths, id);
                return completed.Review;
            }
            var active = await SingleAppReset.Read(paths, id, true, ct);
            var journal = active ?? await SingleAppReset.Read(paths, id, false, ct);
            if (journal is null || journal.Actor != actor || journal.Review.RequestId != input.RequestId || journal.Review.InstallationId != input.InstallationId)
                throw new AppLifecycleException("app_reset_review_changed", "The reviewed reset is unavailable to this caller. Review this installation again.");
            if (journal.Review.Phase == "completed") return journal.Review;
            var selection = await LoadSelectionForAppAsync(app, ct);
            if (!SingleAppReset.Enabled || app.StorageGroups?.Reset != "private-state-v1" || journal.Revision != ResetRevision(app, selection))
                throw new AppLifecycleException("app_reset_review_changed", "This reset no longer matches the installed contract.");
            async Task Advance(string phase, CancellationToken token)
            {
                journal = journal with { Review = journal.Review with { Phase = phase } };
                await SingleAppReset.Write(paths, journal, true, token);
            }
            if (active is null)
            {
                if (journal.Review.Phase != "reviewed" || journal.Review.ExpiresAt <= clock.UtcNow ||
                    app.RuntimeState != (journal.Review.WasRunning ? AppRuntimeStates.Running : AppRuntimeStates.Stopped))
                    throw new AppLifecycleException("app_reset_review_changed", "Review the current lifecycle state and confirm again.");
                await RequireStorageLayoutSettledAsync(id, ct);
                GroupedRestore.RequireSettled(paths, id);
                await SingleAppReset.ReserveReceiptAsync(paths, id, ct);
                await Advance("stopping", ct);
            }
            var files = new SingleAppResetFiles(paths, id);
            if (journal.Review.Phase == "stopping")
            {
                var stopped = await StopCoreAsync(id, ct);
                if (stopped.App?.RuntimeState != AppRuntimeStates.Stopped || HasUnsettledLocalStorageWriter(app, selection)) throw SingleAppReset.Pending();
                // No data has moved at this phase. A failed inspection or checkpoint can restore the prior lifecycle.
                try
                {
                    var snapshot = files.Collect(input.RequestId, ct);
                    if (journal.Review.Checkpoint)
                    {
                        var backup = await backups.CreateBackupAsync(id, "pre-reset", cancellationToken: ct, operationId: input.RequestId)
                            ?? throw new AppLifecycleException("app_reset_checkpoint_failed", "A checkpoint could not be created. Private data was preserved.");
                        journal = journal with { Review = journal.Review with { BackupId = backup.BackupId } };
                    }
                    journal = journal with { Files = snapshot };
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    if (journal.Review.WasRunning) await StartCoreAsync(id, afterOwnStop: true, ct);
                    await SingleAppReset.Write(paths, journal with { Review = journal.Review with { Phase = "cancelled" }, Files = null }, false, ct);
                    SingleAppReset.End(paths, id);
                    throw;
                }
                await Advance("clearing", ct);
            }
            if (journal.Review.Phase == "clearing")
            {
                if (AppRuntimeStates.IsUp((await RequireAppAsync(id, ct)).RuntimeState) || HasUnsettledLocalStorageWriter(app, selection)) throw SingleAppReset.Pending();
                await revalidate();
                if (active?.Review.Phase == "clearing") await ConfirmStorageRuntimeStoppedAsync(app, selection, ct);
                files.Clear(input.RequestId, journal.Files ?? throw SingleAppReset.Pending(), ct);
                await Advance("defaults", ct);
                storageChanged();
            }
            if (journal.Review.Phase == "defaults")
            {
                await revalidate();
                files.PrepareFirstRun(input.RequestId, journal.Files ?? throw SingleAppReset.Pending(),
                    selection.Manifest.Data?.Enabled == true, selection.Manifest.Cache?.Enabled == true, ct);
                await appSecrets.DeleteAllAsync(id, ct);
                var defaults = selection.Manifest.Settings.Where(s => journal.Review.SettingKeys.Contains(s.Key, StringComparer.Ordinal))
                    .ToDictionary(s => s.Key, s => s.Default, StringComparer.Ordinal);
                // The registry and secrets share a directory. Durably publishing the defaults
                // also commits the earlier secrets unlink before recording the next phase.
                await apps.UpdateDurableAppAsync(id, current => current with { Settings = MergeSettings(current.Settings, defaults) }, ct);
                journal = journal with { Files = null };
                await Advance("starting", ct);
            }
            if (journal.Review.Phase != "starting") throw SingleAppReset.Pending();
            if (journal.Review.WasRunning)
            {
                var current = await RequireAppAsync(id, ct);
                if (!AppRuntimeStates.IsUp(current.RuntimeState)) await StartCoreAsync(id, afterOwnStop: true, ct);
                current = await RequireAppAsync(id, ct);
                if (!AppRuntimeStates.IsUp(current.RuntimeState) || current.Health?.Status != "healthy")
                    throw new AppLifecycleException("app_reset_readiness_pending", "Private state was reset. Resume to verify first-run readiness.");
            }
            else if ((await RequireAppAsync(id, ct)).RuntimeState != AppRuntimeStates.Stopped) throw SingleAppReset.Pending();
            journal = journal with { Review = journal.Review with { Phase = "completed" } };
            await SingleAppReset.Write(paths, journal, false, ct, completed: true);
            SingleAppReset.End(paths, id);
            storageChanged();
            return journal.Review;
        }, ct, resetOperation: true);
}
