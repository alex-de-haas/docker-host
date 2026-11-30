using Haas.Hosty.Launch;
using System.Text.Json;

namespace Haas.Hosty.Core;

// One durable current policy and at most one in-flight operation per reviewed group. The owning
// provider retains its normal idempotent receipts; Core needs no per-tick receipt history.
internal sealed class StorageMaintenanceStore(CoreDataPaths paths)
{
    private const int MaximumEntries = 256;
    private const int MaximumBytes = 1024 * 1024;
    private const string Relative = "core/storage-policies.json";
    private readonly SemaphoreSlim gate = new(1, 1);
    private string FilePath => Path.Combine(paths.CoreRoot, "storage-policies.json");

    internal async Task<StoragePolicyEntry[]> ReadAsync(CancellationToken ct)
    {
        try
        {
            if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, FilePath)) throw Unavailable();
            var witness = StorageFileSystem.ReadManagedEntry(paths.DataRoot, Relative);
            if (witness is null)
            {
                if (!Path.Exists(FilePath)) return [];
                throw Unavailable();
            }
            if (witness is not { Directory: false, Version.Links: 1, LogicalBytes: > 0 and <= MaximumBytes })
                throw Unavailable();
            await using var stream = StorageFileSystem.OpenManagedFile(paths.DataRoot, Relative, witness) ?? throw Unavailable();
            var result = await JsonSerializer.DeserializeAsync(stream, CoreJson.TypeInfo<StoragePolicyDocument>(), ct);
            if (result is not { Version: 1, Entries.Length: <= MaximumEntries }
                || result.Entries.Any(entry => !Valid(entry))
                || result.Entries.Select(entry => (entry.AppId, entry.InstallationId, entry.GroupId)).Distinct().Count() != result.Entries.Length)
                throw Unavailable();
            return result.Entries;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            throw Unavailable();
        }
    }

    private static bool Valid(StoragePolicyEntry? entry)
        => entry is not null && !string.IsNullOrWhiteSpace(entry.AppId) && !string.IsNullOrWhiteSpace(entry.InstallationId)
            && !string.IsNullOrWhiteSpace(entry.GroupId) && !string.IsNullOrWhiteSpace(entry.InterfaceKey)
            && IsDigest(entry.Stamp) && Guid.TryParseExact(entry.Revision, "N", out _)
            && entry.Approval is { UserId.Length: > 0 }
            && (entry.Policy is null || entry.Policy.ValidationError(["age", "size", "pressure", "generations"]) is null)
            && (entry.Pending is null || entry.Policy is { } policy && entry.Pending.Observation?.Policy == policy && entry.Pending.Stamp == entry.Stamp
                && Guid.TryParseExact(entry.Pending.RequestId, "D", out var id) && id != Guid.Empty
                && IsDigest(entry.Pending.OwnerPlanDigest) && entry.Pending.EligibleFiles >= 0
                && entry.Pending.EligibleFiles <= policy.MaxFiles && entry.Pending.EligibleBytes >= 0
                && entry.Pending.EligibleBytes <= policy.MaxBytes);

    internal static bool IsDigest(string? value) => value is { Length: 64 } && value.All(char.IsAsciiHexDigitLower);

    internal async Task<StoragePolicyEntry?> FindAsync(string app, string installation, string group, CancellationToken ct)
        => (await ReadAsync(ct)).SingleOrDefault(entry => entry.AppId == app && entry.InstallationId == installation && entry.GroupId == group);

    internal async Task<StoragePolicyEntry?> ReplaceAsync(string app, string installation, string group,
        Func<StoragePolicyEntry?, StoragePolicyEntry?> update, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            var entries = (await ReadAsync(ct)).ToList();
            var index = entries.FindIndex(entry => entry.AppId == app && entry.InstallationId == installation && entry.GroupId == group);
            var old = index < 0 ? null : entries[index];
            var next = update(old);
            if (next == old) return old;
            if (index >= 0) entries.RemoveAt(index);
            if (next is not null)
            {
                // Reinstallation cannot revive settlements from an old installation.
                entries.RemoveAll(entry => entry.AppId == app && entry.InstallationId != installation);
                entries.Add(next);
            }
            if (entries.Count > MaximumEntries)
            {
                var inactive = entries.Where(entry => entry != next && entry.NextRunAt is null && entry.Pending is null)
                    .MinBy(entry => entry.UpdatedAt);
                if (inactive is null)
                    throw new CoreProviderException("storage_policy_limit", "The host storage policy limit was reached.", 409);
                entries.Remove(inactive);
            }
            await PublishAsync(new StoragePolicyDocument(1, entries.ToArray()), ct);
            return next;
        }
        finally { gate.Release(); }
    }

    private async Task PublishAsync(StoragePolicyDocument document, CancellationToken ct)
    {
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, "core") is not { Directory: true })
            throw Unavailable();
        var file = FilePath;
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        var publishing = false;
        try
        {
            await using (var stream = SecureFileSystem.CreatePrivateFile(temp, FileMode.CreateNew))
            {
                await JsonSerializer.SerializeAsync(stream, document, CoreJson.TypeInfo<StoragePolicyDocument>(), ct);
                if (stream.Length > MaximumBytes) throw Unavailable();
                stream.Flush(flushToDisk: true);
            }
            publishing = true;
            CoreLaunchFiles.PublishTemporaryFile(temp, file);
            StorageFileSystem.FlushMigrationDirectory(paths.CoreRoot);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or AppLifecycleException)
        {
            throw Unavailable();
        }
        finally { if (!publishing) File.Delete(temp); }
    }

    private static CoreProviderException Unavailable()
        => new("storage_policy_store_unavailable", "The stored maintenance policies are unavailable.", 503, true);
}
