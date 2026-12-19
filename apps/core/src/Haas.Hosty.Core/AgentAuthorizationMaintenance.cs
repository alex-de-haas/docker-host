using System.Diagnostics;
using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record AgentAuthorizationSweep(int Scanned, int Eligible, int Removed, int Skipped);

internal sealed partial class CoreAgentAuthorizationStore
{
    // Only independent observations. Starts, commands and leases (including released
    // leases) remain necessary for identity, replay and recovery after expiration.
    private static bool ExpiredObservation(CoreAgentAuthorization? record, string id, DateTimeOffset cutoff)
        => record is
        {
            ProtocolVersion: 2, Admitted: false, Generation: null, Authority: null,
            Leases: null or { Length: 0 }, WorkspaceLeasesClosed: false, WriterScopeClosed: false,
            ExternalLaunch: null, ExternalSessionProvider: null, ExternalSessionPrincipal: null,
            ExternalSessionIncarnation: null, ExternalDiscoveryOperation: null, ExternalProfileRead: false,
            Request: { Method: "GET", Authority: null, Ceiling: null, Resources: null, Conversation: null,
                Operation: "runs.events" or "runs.read" or "runs.controls.read" or "sessions.read"
                    or "sessions.list" or "connections.list" or "connections.models" or "connections.usage" or "capabilities" }
        } && record.Id == id && record.ExpiresAt != default && record.ExpiresAt <= cutoff;

    internal async Task<AgentAuthorizationSweep> SweepObservationsAsync(DateTimeOffset now, bool dryRun, CancellationToken ct)
    {
        var directory = Path.Combine(paths.CoreRoot, "agent-authorizations");
        if (!Directory.Exists(directory)) return new(0, 0, 0, 0);
        // All issued observation tokens expire by ExpiresAt. Allow extra clock skew.
        var cutoff = now.AddMinutes(-5);
        int scanned = 0, eligible = 0, removed = 0, skipped = 0;
        var options = new EnumerationOptions { AttributesToSkip = FileAttributes.ReparsePoint };
        foreach (var path in Directory.EnumerateFiles(directory, "*.json", options))
        {
            ct.ThrowIfCancellationRequested();
            if (++scanned % 64 == 0) await Task.Delay(10, ct);
            var id = Path.GetFileNameWithoutExtension(path);
            if (id.Length != 64 || !id.All(char.IsAsciiHexDigitLower)) { skipped++; continue; }
            try
            {
                // Leave the metadata gate free while scanning. Put can replace a
                // record between this snapshot and deletion, so check again inside it.
                var candidate = await JsonStorage.ReadAsync<CoreAgentAuthorization>(path, ct);
                if (!ExpiredObservation(candidate, id, cutoff)) continue;
                eligible++;
                if (dryRun) continue;
                await gate.WaitAsync(ct);
                try
                {
                    if (!ExpiredObservation(await JsonStorage.ReadAsync<CoreAgentAuthorization>(path, ct), id, cutoff)) continue;
                    ct.ThrowIfCancellationRequested();
                    System.IO.File.Delete(path);
                    removed++;
                }
                finally { gate.Release(); }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
            {
                // Leave an unreadable record intact. Other observations can still expire.
                skipped++;
            }
        }
        return new(scanned, eligible, removed, skipped);
    }
}

internal sealed class AgentAuthorizationMaintenance(CoreAgentAuthorizationStore store, IClock clock,
    ILogger<AgentAuthorizationMaintenance> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            var started = Stopwatch.GetTimestamp();
            await store.WarmLeaseIndexAsync(stoppingToken);
            logger.LogInformation("Agent lease index ready in {ElapsedMs} ms", Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
        catch (Exception ex) { logger.LogError(ex, "Lease index warmup failed. Lease acquisition retries initialization."); }

        using var daily = new PeriodicTimer(TimeSpan.FromDays(1));
        do
        {
            try
            {
                var started = Stopwatch.GetTimestamp();
                var result = await store.SweepObservationsAsync(clock.UtcNow, dryRun: false, stoppingToken);
                logger.LogInformation("Agent authorizations scanned {Scanned}, eligible {Eligible}, removed {Removed}, skipped {Skipped} in {ElapsedMs} ms",
                    result.Scanned, result.Eligible, result.Removed, result.Skipped, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception ex) { logger.LogError(ex, "Agent authorization maintenance failed."); }
        } while (await daily.WaitForNextTickAsync(stoppingToken));
    }
}
