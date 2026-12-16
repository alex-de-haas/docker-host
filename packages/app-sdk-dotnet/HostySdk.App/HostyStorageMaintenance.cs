namespace HostySdk.App;

/// <summary>Opt-in, bounded eviction settings for one reviewed disposable cache.</summary>
public sealed record HostyStorageMaintenancePolicy(int IntervalMinutes, int MaxFiles, long MaxBytes,
    int? MinAgeHours = null, long? HighBytes = null, long? LowBytes = null, long? PressureLowBytes = null,
    long? PressureHighBytes = null, int? KeepGenerations = null);

/// <summary>The exact observation used to choose owner-managed candidates.</summary>
public sealed record HostyStoragePolicyPreviewRequest(string InstallationId, string GroupId, string Mode,
    HostyStorageMaintenancePolicy Policy, DateTimeOffset ObservedAt, long? AvailableBytes);

/// <summary>The exact scheduled plan and durable operation UUID retained by Core for retries.</summary>
public sealed record HostyStoragePolicyApplyRequest(string InstallationId, string GroupId, string Mode,
    HostyStorageMaintenancePolicy Policy, DateTimeOffset ObservedAt, long? AvailableBytes, string PlanDigest, string RequestId);

/// <summary>An owner-measured review. Supply a digest only when eligible files were selected.</summary>
public sealed record HostyStoragePolicyPreview(string GroupId, string State, long? EligibleFiles, long? EligibleBytes,
    string? PlanDigest = null, string? Reason = null, long? ProtectedFiles = null, long? BusyFiles = null, long? WantedFiles = null);

/// <summary>Actual removal and skips for a replayable storage action.</summary>
public sealed record HostyStorageCleanupResult(string GroupId, string RequestId, long RemovedFiles, long RemovedBytes, long SkippedFiles);
