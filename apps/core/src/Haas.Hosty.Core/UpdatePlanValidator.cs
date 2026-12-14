namespace Haas.Hosty.Core;

// Local rules only. The caller owns the snapshot store and the per-application lock.
internal static class UpdatePlanValidator
{
    internal static bool IsExpired(CachedUpdatePlan plan, DateTimeOffset now) =>
        now - plan.CreatedAt > TimeSpan.FromHours(1);

    internal static CachedUpdatePlan RequireConfirmed(CachedUpdatePlan? cached, string digest, DateTimeOffset now)
    {
        if (cached is null)
            throw new AppLifecycleException("update_plan_expired",
                "No reviewed update plan is pending for this app. Reopen the update to review it, then apply.");
        if (IsExpired(cached, now))
            throw new AppLifecycleException("update_plan_expired",
                "The reviewed update plan has expired. Reopen the update to review the current plan, then apply.");
        if (!string.Equals(cached.Plan.PlanDigest, digest, StringComparison.Ordinal))
            throw new AppLifecycleException("update_plan_digest_mismatch",
                "Update plan digest does not match the current update plan. Reopen the update to review it, then apply.");
        return cached;
    }

    internal static bool MatchesBase(CachedUpdatePlan reviewed, AppRecord app, string manifestDigest)
    {
        var plan = reviewed.Plan;
        return app.Id == plan.AppId && app.PermissionRevision == reviewed.PreviousPermissionRevision
            && app.PrivateSources == reviewed.PreviousPrivateSources
            && app.Version == plan.CurrentVersion && app.SelectedRuntime == plan.CurrentRuntime
            && manifestDigest == reviewed.CurrentManifestDigest
            && (!plan.WillCreatePreUpdateBackup ||
                AppBackupScope.Same(plan.BackupCoverage, AppBackupScope.For(app.Backup, app.StorageGroups)));
    }
}
