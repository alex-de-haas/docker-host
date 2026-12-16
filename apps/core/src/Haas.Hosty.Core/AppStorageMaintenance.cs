using System.Globalization;
using System.Text.Json;
using HostySdk.App;

namespace Haas.Hosty.Core;

internal sealed class AppStorageMaintenance(AppRegistryStore apps, AppIdentityService identity,
    CoreCapabilityAuthorization authorization, CoreProviderMediation mediation, StorageMaintenanceStore store,
    CoreDataPaths paths, StorageUsageService storage, AuditStore audit, IClock clock)
{
    internal static readonly string[] ManagePermissions = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage,
        CoreAppPermissions.CleanupStorage, CoreAppPermissions.ManageStoragePolicies];
    private const string Mode = "cache";
    private static readonly TimeSpan RunTimeout = TimeSpan.FromSeconds(12);
    private const int MaximumSweep = 4;

    internal async Task<StoragePoliciesResponse> ListAsync(CoreCapabilityCaller caller, CancellationToken ct)
    {
        var policies = (await store.ReadAsync(ct)).ToDictionary(entry => (entry.AppId, entry.InstallationId, entry.GroupId));
        var rows = new List<StoragePolicyRow>();
        foreach (var app in await apps.ListAppRecordsAsync(ct))
        {
            if (app.StorageGroups is not { } layout || layout.ValidationError() is not null
                || !layout.Groups.Any(group => group.Maintenance is not null))
                continue;
            try { await identity.RequireAccessibleUserAsync(app.Id, caller.User.Id, ct); }
            catch (AppIdentityException) { continue; }
            var installation = PanelIdentity.Installation(app);
            foreach (var group in layout.Groups.Where(group => group.Maintenance is not null))
            {
                try
                {
                    var (_, stamp) = AppStorageCleanupContract.Select(app, installation, group.Id, Mode, policy: true, requireReady: false);
                    rows.Add(Row(app, group, stamp, policies.GetValueOrDefault((app.Id, installation, group.Id))));
                }
                catch (CoreProviderException) { }
            }
        }
        return new(1, CanManage(caller), rows.ToArray());
    }

    internal async Task<StoragePolicyRow> UpdateAsync(CoreCapabilityCaller caller, string appId, string groupId,
        StoragePolicyInput input, CancellationToken ct)
    {
        if (!CanManage(caller)) throw Denied();
        ValidateIds(appId, groupId, input);
        var lease = apps.OperationLock(appId);
        if (!await lease.WaitAsync(TimeSpan.FromSeconds(3), ct))
            throw new CoreProviderException("storage_owner_busy", "The application is handling another storage or lifecycle operation.", 409, true);
        try
        {
            var (app, group, stamp) = await ResolveAsync(caller, appId, groupId, input.InstallationId, false, ct);
            ValidatePolicy(group, input.Policy);
            var provider = new HostyProviderRef(appId, input.InstallationId, group.CleanupInterface!);
            caller = await authorization.RevalidateAsync(caller.Authority!, caller.User.Id, caller.PrincipalId,
                AppStorageCleanupContract.Kind, provider, "storage_policy_update", ct);
            if (!CanManage(caller)) throw Denied();
            var now = clock.UtcNow;
            var approval = new StoragePolicyApproval(caller.User.Id,
                caller.App is { } origin ? new CoreAppPermissionSource(origin.Id, origin.InstalledAt) : null,
                caller.App?.PermissionRevision);
            var updated = await store.ReplaceAsync(appId, input.InstallationId, groupId, current =>
            {
                VerifyRevision(input.Revision, current);
                if (current?.Pending is not null)
                    throw new CoreProviderException("storage_policy_apply_pending",
                        "Wait for the existing storage cleanup request to finish before changing this policy.", 409);
                var revision = Guid.NewGuid().ToString("N");
                return new(appId, input.InstallationId, groupId, provider.Key, stamp, revision, input.Policy, now,
                    approval, input.Policy is { } enabled ? now.AddMinutes(enabled.IntervalMinutes) : null);
            }, ct);
            await AuditAsync(updated!, "storage.policy.update", input.Policy is null ? "disabled" : "enabled", null, null);
            return Row(app, group, stamp, updated);
        }
        finally { lease.Release(); }
    }

    internal async Task<StoragePolicyPreviewResponse> PreviewAsync(CoreCapabilityCaller caller, string appId, string groupId,
        StoragePolicyInput input, CancellationToken ct)
    {
        ValidateIds(appId, groupId, input);
        var (_, group, stamp) = await ResolveAsync(caller, appId, groupId, input.InstallationId, false, ct);
        VerifyRevision(input.Revision, await store.FindAsync(appId, input.InstallationId, groupId, ct));
        ValidatePolicy(group, input.Policy);
        if (input.Policy is not { } policy) return new("disabled", 0, 0);
        var provider = new HostyProviderRef(appId, input.InstallationId, group.CleanupInterface!);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RunTimeout);
        try { return (await PreviewOwnerAsync(caller, provider, groupId, stamp, Observe(policy), timeout.Token)).Result; }
        catch (CoreProviderException error) when (error.Status is 409 or >= 500)
        { return new("blocked", null, null, Reason(error.Error.Code)); }
    }

    internal async Task RunDueAsync(CancellationToken ct)
    {
        var due = (await store.ReadAsync(ct)).Where(entry => entry.Policy is not null && entry.NextRunAt is { } at && at <= clock.UtcNow)
            .OrderBy(entry => entry.NextRunAt);
        var remaining = MaximumSweep;
        foreach (var entry in due)
        {
            ct.ThrowIfCancellationRequested();
            var lease = apps.OperationLock(entry.AppId);
            if (!await lease.WaitAsync(0, ct)) continue;
            try { await RunAsync(entry, ct); }
            finally { lease.Release(); }
            if (--remaining == 0) break;
        }
    }

    private async Task RunAsync(StoragePolicyEntry entry, CancellationToken ct)
    {
        var current = await store.FindAsync(entry.AppId, entry.InstallationId, entry.GroupId, ct);
        if (current != entry || entry.Policy is not { } policy) return;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RunTimeout);
        var run = timeout.Token;
        try
        {
            var caller = await authorization.StoragePolicyCallerAsync(entry, run);
            var (_, group, stamp) = await ResolveAsync(caller, entry.AppId, entry.GroupId, entry.InstallationId, true, run);
            if (stamp != entry.Stamp) throw Changed();
            ValidatePolicy(group, policy);
            var provider = new HostyProviderRef(entry.AppId, entry.InstallationId, entry.InterfaceKey);
            if (entry.Pending is null)
            {
                var observation = Observe(policy);
                var (preview, digest) = await PreviewOwnerAsync(caller, provider, entry.GroupId, stamp, observation, run);
                if (preview.EligibleFiles is not > 0 || preview.EligibleBytes is null || digest is null)
                {
                    await SettleAsync(entry, new(clock.UtcNow, preview.State, preview.Reason), retry: false, ct);
                    return;
                }
                var pending = new StoragePolicyPending(Guid.NewGuid().ToString("D"), stamp, observation, digest,
                    preview.EligibleFiles.Value, preview.EligibleBytes.Value);
                var prepared = await store.ReplaceAsync(entry.AppId, entry.InstallationId, entry.GroupId,
                    existing => existing == entry ? entry with { Pending = pending } : existing, ct);
                if (prepared?.Pending != pending) return;
                entry = prepared;
            }

            var plan = entry.Pending!;
            var payload = plan.Payload(entry.InstallationId, entry.GroupId);
            var response = await mediation.SendAsync(caller, provider,
                CoreProviderPolicy.For(AppStorageCleanupContract.Kind, AppStorageCleanupContract.PolicyApply),
                "POST", "/policy-apply", payload, [entry.GroupId, Mode, stamp], plan.RequestId, run);
            var result = ApplyResult(response, entry.GroupId, plan);
            if (result.RemovedFiles > 0 || result.RemovedBytes > 0) storage.StorageChanged();
            await SettleAsync(entry, new(clock.UtcNow, result.SkippedFiles > 0 ? "partial" : "completed", null,
                result.RemovedFiles, result.RemovedBytes, result.SkippedFiles), retry: false, ct);
        }
        catch (AppIdentityException)
        {
            await SettleAsync(entry, new(clock.UtcNow, "blocked", "storage_policy_authority_unavailable"), retry: false, ct);
        }
        catch (CoreProviderException error)
        {
            var retry = error.Status >= 500 || error.Error.Retryable || entry.Pending is not null
                && error.Status is not (401 or 403) && error.Error.Code is not ("storage_plan_stale" or "storage_binding_changed"
                    or "storage_installation_changed" or "storage_policy_unsupported" or "storage_group_not_found" or "app_not_found");
            await SettleAsync(entry, new(clock.UtcNow, retry && entry.Pending is not null ? "pending" : "blocked",
                Reason(error.Error.Code)), retry, ct);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            await SettleAsync(entry, new(clock.UtcNow, entry.Pending is null ? "blocked" : "pending",
                "storage_owner_timeout"), retry: true, ct);
        }
    }

    private async Task SettleAsync(StoragePolicyEntry entry, StoragePolicyRun result, bool retry, CancellationToken ct)
    {
        bool retired = result.Reason is "storage_binding_changed" or "storage_installation_changed" or "storage_policy_unsupported"
            or "storage_group_not_found" or "app_not_found" or "storage_policy_authority_unavailable";
        var next = entry with
        {
            LastRun = result,
            Pending = retry ? entry.Pending : null,
            NextRunAt = retired ? null : result.At.AddMinutes(retry ? 15 : entry.Policy!.IntervalMinutes)
        };
        var updated = await store.ReplaceAsync(entry.AppId, entry.InstallationId, entry.GroupId, current => current == entry ? next : current, ct);
        if (updated == next)
            await AuditAsync(entry, "storage.policy.run", result.State, entry.Pending?.RequestId, result);
    }

    private async Task<(AppRecord App, StorageGroupDeclaration Group, string Stamp)> ResolveAsync(CoreCapabilityCaller caller,
        string appId, string groupId, string installation, bool ready, CancellationToken ct)
    {
        var app = await apps.GetAppAsync(appId, ct);
        var (group, stamp) = AppStorageCleanupContract.Select(app, installation, groupId, Mode, policy: true, requireReady: ready);
        await identity.RequireAccessibleUserAsync(appId, caller.User.Id, ct);
        return (app!, group, stamp);
    }

    private StoragePolicyObservation Observe(StorageCleanupPolicy policy)
    {
        long? available = null;
        if (policy.PressureLowBytes is not null)
        {
            // Every reviewed group path must be on Core's managed filesystem. Passing the
            // full data root accommodates a dedicated Linux mount as well as APFS volumes.
            try { available = new DriveInfo(paths.DataRoot).AvailableFreeSpace; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException) { }
        }
        return new(policy, clock.UtcNow, available);
    }

    private async Task<(StoragePolicyPreviewResponse Result, string? Digest)> PreviewOwnerAsync(CoreCapabilityCaller caller,
        HostyProviderRef provider, string groupId, string stamp, StoragePolicyObservation observation, CancellationToken ct)
    {
        var response = await mediation.SendAsync(caller, provider,
            CoreProviderPolicy.For(AppStorageCleanupContract.Kind, AppStorageCleanupContract.PolicyPreview),
            "POST", "/policy-preview", new StorageOwnerPolicyPreview(provider.InstallationId, groupId, Mode, observation.Policy,
                observation.ObservedAt, observation.AvailableBytes), [groupId, Mode, stamp], null, ct);
        if (Text(response, "groupId") != groupId) throw InvalidResponse();
        var state = Text(response, "state");
        var reason = Text(response, "reason");
        var files = Count(response, "eligibleFiles", observation.Policy.MaxFiles);
        var bytes = Count(response, "eligibleBytes", observation.Policy.MaxBytes);
        var digest = Text(response, "planDigest");
        if (state is not ("eligible" or "no_candidates" or "blocked" or "protected")
            || state == "eligible" && (files is not > 0 || bytes is null || !StorageMaintenanceStore.IsDigest(digest))
            || state != "eligible" && (files is > 0 || bytes is > 0 || digest is not null))
            throw InvalidResponse();
        return (new(state, files, bytes, reason is null ? null : Reason(reason),
            Count(response, "protectedFiles", 9_007_199_254_740_991), Count(response, "busyFiles", 9_007_199_254_740_991),
            Count(response, "wantedFiles", 9_007_199_254_740_991), observation.ObservedAt), digest);
    }

    private static AppStorageCleanupResult ApplyResult(JsonElement response, string group, StoragePolicyPending pending)
    {
        if (Text(response, "groupId") != group || Text(response, "requestId") != pending.RequestId
            || Count(response, "removedFiles", pending.EligibleFiles) is not { } removed
            || Count(response, "skippedFiles", pending.EligibleFiles - removed) is not { } skipped
            || skipped != pending.EligibleFiles - removed
            || Count(response, "removedBytes", removed == 0 ? 0 : pending.EligibleBytes) is not { } bytes)
            throw InvalidResponse();
        return new(group, pending.RequestId, bytes, removed, skipped);
    }

    private static long? Count(JsonElement value, string name, long max)
    {
        if (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty(name, out var field) || field.ValueKind == JsonValueKind.Null)
            return null;
        return field.ValueKind == JsonValueKind.Number && field.TryGetInt64(out var count) && count >= 0 && count <= max
            ? count : throw InvalidResponse();
    }

    private static string? Text(JsonElement value, string name)
        => value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var field) && field.ValueKind == JsonValueKind.String
            ? field.GetString() : null;

    private static bool CanManage(CoreCapabilityCaller caller)
        => caller.Authority?.Kind == "operator" || caller.Authority?.Kind == "app" && caller.App is { } app
            && ManagePermissions.All(permission => AppManagementAuthorization.HasPermission(app, permission));

    private static StoragePolicyRow Row(AppRecord app, StorageGroupDeclaration group, string stamp, StoragePolicyEntry? entry)
        => new(app.Id, PanelIdentity.Installation(app), group.Id, app.DisplayName, group.Label, entry?.Revision ?? "0",
            group.Maintenance!.Triggers, entry?.Stamp == stamp ? entry.Policy : null, group.Maintenance.Defaults, entry?.UpdatedAt,
            entry is { Policy: not null } && entry.Stamp != stamp
                ? new(entry.LastRun?.At ?? entry.UpdatedAt, "blocked", "storage_binding_changed") : entry?.LastRun);

    private static void ValidateIds(string appId, string groupId, StoragePolicyInput input)
    {
        CoreProviderMediation.ValidateId(appId);
        CoreProviderMediation.ValidateId(groupId);
        CoreProviderMediation.ValidateId(input.InstallationId);
    }

    private static void VerifyRevision(string revision, StoragePolicyEntry? entry)
    {
        if (revision != (entry?.Revision ?? "0"))
            throw new CoreProviderException("storage_policy_revision_changed", "This policy changed. Refresh its settings and preview again.", 409);
    }

    private static void ValidatePolicy(StorageGroupDeclaration group, StorageCleanupPolicy? policy)
    {
        if (policy?.ValidationError(group.Maintenance!.Triggers) is { } message)
            throw new CoreProviderException("storage_policy_invalid", message, 400);
    }

    internal static AppIdentityException Denied() => new("permission_denied", "Current administrator approval for this storage policy is unavailable.");
    private static CoreProviderException Changed() => new("storage_binding_changed", "The reviewed storage policy binding changed.", 409);
    private static CoreProviderException InvalidResponse() => new("storage_owner_response_invalid", "The storage owner returned an invalid bounded policy result.", 502, true);

    private static string Reason(string code) => code switch
    {
        "storage_binding_changed" or "storage_installation_changed" or "storage_policy_unsupported" or "storage_group_not_found"
        or "app_not_found" or "storage_owner_busy" or "storage_owner_unavailable" or "storage_owner_timeout" or "storage_plan_stale"
        or "storage_path_unavailable" or "storage_owner_response_invalid" or "provider_unavailable" or "storage_pressure_unavailable"
        or "storage_inventory_incomplete" or "storage_protected" => code,
        _ => "storage_owner_failed"
    };

    private Task AuditAsync(StoragePolicyEntry entry, string action, string outcome, string? requestId, StoragePolicyRun? run)
    {
        var details = new Dictionary<string, string> { ["groupId"] = entry.GroupId, ["revision"] = entry.Revision };
        if (requestId is not null) details["requestId"] = requestId;
        if (run?.Reason is { } reason) details["reason"] = reason;
        if (run?.RemovedFiles is { } count) details["removedFiles"] = count.ToString(CultureInfo.InvariantCulture);
        if (run?.RemovedBytes is { } bytes) details["removedBytes"] = bytes.ToString(CultureInfo.InvariantCulture);
        if (run?.SkippedFiles is { } skipped) details["skippedFiles"] = skipped.ToString(CultureInfo.InvariantCulture);
        return audit.AppendAsync(new(Guid.NewGuid().ToString("N"), action, "app", entry.AppId, outcome,
            entry.Approval.UserId, clock.UtcNow, details), CancellationToken.None);
    }
}

internal sealed class StorageMaintenanceScheduler(AppStorageMaintenance maintenance,
    ILogger<StorageMaintenanceScheduler> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Yield();
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        while (!stoppingToken.IsCancellationRequested)
        {
            try { await maintenance.RunDueAsync(stoppingToken); }
            catch (Exception error) when (error is CoreProviderException or IOException or UnauthorizedAccessException)
            { logger.LogWarning("A storage maintenance sweep could not finish. It will retry."); }
            if (!await timer.WaitForNextTickAsync(stoppingToken)) return;
        }
    }
}
