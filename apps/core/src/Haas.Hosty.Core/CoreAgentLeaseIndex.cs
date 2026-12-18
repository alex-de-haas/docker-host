namespace Haas.Hosty.Core;

internal sealed partial class CoreAgentAuthorizationStore
{
    // Only the singleton store writes admissions. The metadata gate protects both the
    // on-disk lease set and this derived index, including during initial reconstruction.
    private readonly record struct LeaseKey(string User, string App, string Installation, string Session, string Lease);
    private Dictionary<LeaseKey, string?>? leaseOwners;

    private static LeaseKey Key(CoreAgentAuthorization record, CoreAgentLease lease)
        => new(record.UserId, record.Request.Provider.AppId, record.Request.Provider.InstallationId,
            lease.SessionId, lease.LeaseId);

    private static CoreProviderException LeaseConflict()
        => new("execution_conflict", "A lease UUID cannot be reused by another execution.", 409);

    internal async Task WarmLeaseIndexAsync(CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try { await LeaseOwnersLockedAsync(ct); }
        finally { gate.Release(); }
    }

    private async Task<Dictionary<LeaseKey, string?>> LeaseOwnersLockedAsync(CancellationToken ct)
    {
        if (leaseOwners is not null) return leaseOwners;
        var owners = new Dictionary<LeaseKey, string?>();
        var directory = Directory.CreateDirectory(Path.Combine(paths.CoreRoot, "agent-authorizations"));
        foreach (var file in Directory.EnumerateFiles(directory.FullName, "*.json"))
        {
            ct.ThrowIfCancellationRequested();
            var record = await JsonStorage.ReadAsync<CoreAgentAuthorization>(file, ct)
                ?? throw new InvalidDataException("Incomplete agent authorization during lease lookup.");
            foreach (var lease in record.Leases ?? [])
            {
                var key = Key(record, lease);
                // Ambiguous ownership in existing data blocks only the affected lease.
                if (!owners.TryAdd(key, record.Id) && owners[key] != record.Id) owners[key] = null;
            }
        }
        ct.ThrowIfCancellationRequested();
        return leaseOwners = owners;
    }

    private async Task<CoreAgentAuthorization> WriteLockedAsync(CoreAgentAuthorization? previous,
        CoreAgentAuthorization value, CancellationToken ct)
    {
        var file = File(value.Id);
        var additions = value.Leases?.Select(lease => Key(value, lease)).ToHashSet();
        if (previous is not null)
        {
            if (previous.Id != value.Id) throw LeaseConflict();
            // Intent completion, release and expiry never free a UUID. Metadata-only
            // changes (including release) do not need to wait for a cold rebuild.
            foreach (var lease in previous.Leases ?? [])
                if (additions?.Remove(Key(previous, lease)) != true) throw LeaseConflict();
        }
        if (additions is not { Count: > 0 })
        {
            await JsonStorage.WriteOwnerFileAsync(file, value, ct);
            return value;
        }
        var owners = await LeaseOwnersLockedAsync(ct);
        if (additions.Any(owners.ContainsKey)) throw LeaseConflict();
        try
        {
            await JsonStorage.WriteOwnerFileAsync(file, value, ct);
            foreach (var key in additions) owners.Add(key, value.Id);
            return value;
        }
        catch
        {
            // Publication may have succeeded. Resolve from disk before another claim.
            leaseOwners = null;
            throw;
        }
    }
}
