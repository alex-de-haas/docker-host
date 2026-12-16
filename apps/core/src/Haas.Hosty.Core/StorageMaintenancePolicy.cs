namespace Haas.Hosty.Core;

internal sealed record StorageCleanupPolicy(int IntervalMinutes, int MaxFiles, long MaxBytes, int? MinAgeHours = null,
    long? HighBytes = null, long? LowBytes = null, long? PressureLowBytes = null, long? PressureHighBytes = null,
    int? KeepGenerations = null)
{
    private const long MaximumThreshold = 1_125_899_906_842_624;
    private static bool ValidWatermarks(long? low, long? high)
        => low is null && high is null || low is >= 0 && high is > 0 and <= MaximumThreshold && low < high;

    internal string? ValidationError(IReadOnlyList<string> triggers)
    {
        if (IntervalMinutes is < 60 or > 10080 || MaxFiles is < 1 or > 4096 || MaxBytes is < 1 or > 8_589_934_592)
            return "Use a 60–10080 minute interval, 1–4096 files and 1–8589934592 bytes per run.";
        if (MinAgeHours is < 1 or > 8760 || KeepGenerations is < 1 or > 512
            || !ValidWatermarks(LowBytes, HighBytes) || !ValidWatermarks(PressureLowBytes, PressureHighBytes))
            return "Use a valid age, generation count or two ordered byte watermarks.";
        if (MinAgeHours is null && HighBytes is null && PressureLowBytes is null && KeepGenerations is null)
            return "Select at least one maintenance trigger.";
        if (MinAgeHours is not null && !triggers.Contains("age", StringComparer.Ordinal)
            || HighBytes is not null && !triggers.Contains("size", StringComparer.Ordinal)
            || PressureLowBytes is not null && !triggers.Contains("pressure", StringComparer.Ordinal)
            || KeepGenerations is not null && !triggers.Contains("generations", StringComparer.Ordinal))
            return "Select only triggers declared by the reviewed cleanup owner.";
        return null;
    }
}

internal sealed record StorageMaintenanceDeclaration(int Version, string[] Triggers, StorageCleanupPolicy? Defaults = null)
{
    internal string? ValidationError()
        => Version != 1 || Triggers is not { Length: > 0 and <= 4 }
            || Triggers.Any(trigger => trigger is not ("age" or "size" or "pressure" or "generations"))
            || Triggers.Distinct(StringComparer.Ordinal).Count() != Triggers.Length
            ? "A maintenance declaration needs version 1 and unique supported triggers."
            : Defaults?.ValidationError(Triggers);
}

internal sealed record StoragePolicyInput(string InstallationId, string Revision, StorageCleanupPolicy? Policy);
internal sealed record StoragePolicyRun(DateTimeOffset At, string State, string? Reason = null,
    long? RemovedFiles = null, long? RemovedBytes = null, long? SkippedFiles = null);
internal sealed record StoragePolicyRow(string AppId, string InstallationId, string GroupId, string AppLabel,
    string GroupLabel, string Revision, string[] Triggers, StorageCleanupPolicy? Policy,
    StorageCleanupPolicy? RecommendedPolicy = null, DateTimeOffset? UpdatedAt = null, StoragePolicyRun? LastRun = null);
internal sealed record StoragePoliciesResponse(int Version, bool CanManage, StoragePolicyRow[] Policies);
internal sealed record StoragePolicyPreviewResponse(string State, long? EligibleFiles, long? EligibleBytes, string? Reason = null,
    long? ProtectedFiles = null, long? BusyFiles = null, long? WantedFiles = null, DateTimeOffset? MeasuredAt = null);

internal sealed record StoragePolicyObservation(StorageCleanupPolicy Policy, DateTimeOffset ObservedAt, long? AvailableBytes);
internal sealed record StorageOwnerPolicyPreview(string InstallationId, string GroupId, string Mode,
    StorageCleanupPolicy Policy, DateTimeOffset ObservedAt, long? AvailableBytes);
internal sealed record StorageOwnerPolicyApply(string InstallationId, string GroupId, string Mode,
    StorageCleanupPolicy Policy, DateTimeOffset ObservedAt, long? AvailableBytes, string PlanDigest, string RequestId);

internal sealed record StoragePolicyOrigin(string AppId, string InstallationId, string GroupId, string Revision,
    string? PendingBodyHash = null);
internal sealed record StoragePolicyPending(string RequestId, string Stamp, StoragePolicyObservation Observation,
    string OwnerPlanDigest, long EligibleFiles, long EligibleBytes)
{
    internal StorageOwnerPolicyApply Payload(string installationId, string groupId)
        => new(installationId, groupId, "cache", Observation.Policy, Observation.ObservedAt, Observation.AvailableBytes,
            OwnerPlanDigest, RequestId);
}
internal sealed record StoragePolicyApproval(string UserId, CoreAppPermissionSource? App, string? PermissionRevision);
internal sealed record StoragePolicyEntry(string AppId, string InstallationId, string GroupId, string InterfaceKey, string Stamp,
    string Revision, StorageCleanupPolicy? Policy, DateTimeOffset UpdatedAt, StoragePolicyApproval Approval,
    DateTimeOffset? NextRunAt = null, StoragePolicyRun? LastRun = null, StoragePolicyPending? Pending = null);
internal sealed record StoragePolicyDocument(int Version, StoragePolicyEntry[] Entries);

[System.Text.Json.Serialization.JsonSerializable(typeof(StoragePolicyDocument))]
[System.Text.Json.Serialization.JsonSerializable(typeof(StoragePoliciesResponse))]
[System.Text.Json.Serialization.JsonSerializable(typeof(StoragePolicyRow))]
[System.Text.Json.Serialization.JsonSerializable(typeof(StoragePolicyInput))]
[System.Text.Json.Serialization.JsonSerializable(typeof(StoragePolicyPreviewResponse))]
[System.Text.Json.Serialization.JsonSerializable(typeof(StorageOwnerPolicyPreview))]
[System.Text.Json.Serialization.JsonSerializable(typeof(StorageOwnerPolicyApply))]
internal sealed partial class CoreJsonSerializerContext;
