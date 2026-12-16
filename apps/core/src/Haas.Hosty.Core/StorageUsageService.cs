namespace Haas.Hosty.Core;

// GET only observes state. A scan is independent of the HTTP request or scheduler that admitted it.
internal sealed class StorageUsageService(StorageUsageScanner scanner, StorageUsageCache cache, IClock clock,
    IHostApplicationLifetime lifetime, ILogger<StorageUsageService> logger) : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromHours(1);
    private static readonly TimeSpan RetryDelay = TimeSpan.FromMinutes(5);
    private readonly object gate = new();
    private readonly HashSet<Guid> requests = [];
    private readonly Queue<Guid> order = [];
    private StorageUsageState state = new(null, false, null);
    private Task active = Task.CompletedTask;
    private bool changed;
    private DateTimeOffset? failedAt;

    public StorageUsageState GetState()
    {
        lock (gate) return Current();
    }

    private StorageUsageState Current() => state with { IsStale = state.IsStale || changed || IsDue() };

    private bool IsDue()
    {
        if (state.Snapshot is not { } snapshot) return true;
        var age = clock.UtcNow - snapshot.MeasuredAt;
        return age >= Interval || age < TimeSpan.Zero;
    }

    public StorageUsageState Refresh(Guid requestId)
    {
        lock (gate)
        {
            if (requests.Add(requestId))
            {
                order.Enqueue(requestId);
                while (order.Count > 1024) requests.Remove(order.Dequeue());
                StartScan();
            }
            return Current();
        }
    }

    // A scan already in flight can predate the mutation. All changes during that scan
    // require only one additional walk, even if multiple cleanup groups finished.
    public void StorageChanged()
    {
        lock (gate)
        {
            changed = true;
            if (!RetryDelayed()) StartScan();
        }
    }

    private void StartScan()
    {
        if (state.IsScanning || lifetime.ApplicationStopping.IsCancellationRequested) return;
        state = state with { IsScanning = true, LastError = null, IsStale = changed || state.IsStale };
        changed = false;
        active = Task.Run(ScanAsync);
    }

    internal Task WaitForScanAsync() { lock (gate) return active; }

    public override async Task StartAsync(CancellationToken cancellationToken)
    {
        var saved = await cache.ReadAsync(cancellationToken);
        lock (gate) state = state with { Snapshot = saved };
        ScheduleIfDue();
        await base.StartAsync(cancellationToken);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        while (await timer.WaitForNextTickAsync(stoppingToken)) ScheduleIfDue();
    }

    internal void ScheduleIfDue()
    {
        lock (gate)
        {
            if (!RetryDelayed() && (changed || failedAt.HasValue || IsDue())) StartScan();
        }
    }

    private bool RetryDelayed()
    {
        if (failedAt is not { } lastFailure) return false;
        var elapsed = clock.UtcNow - lastFailure;
        return elapsed >= TimeSpan.Zero && elapsed < RetryDelay;
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken);
        await WaitForScanAsync().WaitAsync(cancellationToken);
    }

    private async Task ScanAsync()
    {
        var stopping = lifetime.ApplicationStopping;
        try
        {
            while (true)
            {
                var snapshot = await scanner.ScanAsync(stopping);
                var persisted = await cache.WriteAsync(snapshot, stopping);
                lock (gate)
                {
                    failedAt = null;
                    state = new(snapshot, changed && !stopping.IsCancellationRequested, persisted ? null : "storage_cache_write_failed");
                    if (!state.IsScanning) return;
                    changed = false;
                    state = state with { IsStale = true };
                }
            }
        }
        catch (OperationCanceledException) when (stopping.IsCancellationRequested)
        { lock (gate) state = state with { IsScanning = false, LastError = "storage_scan_cancelled" }; }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Storage measurement failed");
            lock (gate)
            {
                failedAt = clock.UtcNow;
                changed |= state.IsStale;
                state = state with { IsScanning = false, LastError = "storage_scan_failed" };
            }
        }
    }
}
