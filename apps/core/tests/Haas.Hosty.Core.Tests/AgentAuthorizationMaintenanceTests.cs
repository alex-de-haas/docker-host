using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed class AgentAuthorizationMaintenanceTests : IDisposable
{
    private readonly DirectoryInfo root = Directory.CreateTempSubdirectory("hosty-observations-");
    private readonly DateTimeOffset now = DateTimeOffset.Parse("2026-12-18T18:00:00Z");
    private CoreDataPaths Paths => new(root.FullName, root.FullName, "", "", "", "", "");

    private CoreAgentAuthorization Observation(string operation = "runs.events")
    {
        var installation = now.AddDays(-30);
        var run = Guid.NewGuid().ToString();
        var request = new CoreAgentAuthorizeRequest(new("provider", installation.ToString("O"), "default"),
            operation, "GET", $"/runs/{run}/events?after=abc", new string('b', 64), RunId: run);
        return new(Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N"), new("app"),
            "owner", "actor", "consumer", installation, null, request, null, now.AddMinutes(-6), ProtocolVersion: 2);
    }

    [Fact]
    public async Task OnlyExpiredIndependentReadsAreRemovedEvenAcrossRestart()
    {
        var store = new CoreAgentAuthorizationStore(Paths);
        Assert.Equal(0, (await store.SweepObservationsAsync(now, false, default)).Scanned);
        var old = Observation();
        var reads = new[] { old, Observation("connections.models"), Observation("runs.read"), Observation("capabilities") };
        var retained = new[]
        {
            Observation() with { ExpiresAt = now.AddSeconds(1) },
            Observation() with { ExpiresAt = now.AddMinutes(-4) },
            Observation() with { ExpiresAt = default },
            Observation() with { Admitted = true },
            Observation() with { Leases = [new("w", "t", "s", "l", Released: true)] },
            Observation() with { Generation = "generation" },
            Observation() with { ExternalSessionProvider = old.Request.Provider },
            Observation() with { ProtocolVersion = 3 },
            Observation("runs.start") with { Request = old.Request with { Method = "PUT", Operation = "runs.start" } },
            Observation("runs.control"),
            Observation("unknown"),
            Observation() with { Request = old.Request with { Method = "POST" } }
        };
        foreach (var record in reads.Concat(retained)) await store.Put(record, default);
        var folder = Path.Combine(root.FullName, "agent-authorizations");
        var damaged = Path.Combine(folder, new string('e', 64) + ".json");
        await File.WriteAllTextAsync(damaged, "{");
        var mismatched = Path.Combine(folder, new string('d', 64) + ".json");
        File.Copy(Path.Combine(folder, old.Id + ".json"), mismatched);
        var preview = await store.SweepObservationsAsync(now, true, default);
        Assert.Equal(reads.Length, preview.Eligible);
        Assert.Equal(0, preview.Removed);
        Assert.Equal(1, preview.Skipped);
        Assert.Equal(old.Id, (await store.Get(old.Id, default)).Id);
        var reopened = new CoreAgentAuthorizationStore(Paths);
        var sweep = await reopened.SweepObservationsAsync(now, false, default);
        Assert.Equal(reads.Length, sweep.Removed);
        Assert.True(File.Exists(damaged) && File.Exists(mismatched));
        foreach (var record in retained) Assert.Equal(record.Id, (await reopened.Get(record.Id, default)).Id);
        foreach (var record in reads) Assert.False(File.Exists(Path.Combine(folder, record.Id + ".json")));
        Assert.Equal(0, (await reopened.SweepObservationsAsync(now, false, default)).Removed);
    }

    [Fact]
    public async Task CancellationPreservesRecordsAndBatchesDoNotStrandExpiredFiles()
    {
        var store = new CoreAgentAuthorizationStore(Paths);
        for (var i = 0; i < 70; i++) await store.Put(Observation(), default);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            store.SweepObservationsAsync(now, false, new CancellationToken(true)));
        Assert.Equal(70, (await store.SweepObservationsAsync(now, false, default)).Removed);
    }

    public void Dispose() => root.Delete(true);
}
