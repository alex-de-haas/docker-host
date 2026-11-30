using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record SavedStorageUsage(int Version, string InstanceId, string DataRoot, StorageUsageSnapshot Snapshot);

// Only Core writes this private directory. One staging slot bounds disk usage across failed writes
// and process crashes. Both slots live on the same volume so the final rename is atomic.
internal sealed class StorageUsageCache(CoreDataPaths paths, HostyCoreRuntimeConfig config, ILogger<StorageUsageCache> logger)
{
    internal const int MaxBytes = 8 * 1024 * 1024;
    internal string FilePath => Path.Combine(paths.CoreRoot, "cache", "storage", "measurement.json");
    private string DataRoot => Path.TrimEndingDirectorySeparator(Path.GetFullPath(paths.DataRoot));

    public async Task<StorageUsageSnapshot?> ReadAsync(CancellationToken ct)
    {
        try
        {
            if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, FilePath)) return null;
            using var file = File.OpenRead(FilePath);
            if (file.Length is <= 0 or > MaxBytes) return null;
            var buffer = new byte[(int)file.Length];
            await file.ReadExactlyAsync(buffer, ct);
            var saved = JsonSerializer.Deserialize(buffer, CoreJsonSerializerContext.Default.SavedStorageUsage);
            if (saved is not { Version: 1 } || saved.InstanceId != config.InstanceId ||
                !string.Equals(saved.DataRoot, DataRoot, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
                return null;
            return Valid(saved.Snapshot) ? saved.Snapshot : null;
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            logger.LogWarning(ex, "Could not load the cached storage measurement");
            return null;
        }
    }

    private static bool Valid(StorageUsageSnapshot? snapshot) =>
        snapshot is { InstallationScoped: true, Categories: not null, Resources: not null, Issues: not null, DurationMs: >= 0, LogicalBytes: >= 0 } &&
        snapshot.AllocatedBytes is not < 0 && Guid.TryParse(snapshot.Id, out _) &&
        snapshot.StartedAt != default && snapshot.MeasuredAt != default &&
        snapshot.Resources.Length <= StorageUsageScanner.MaximumResources &&
        snapshot.Issues.Length <= StorageUsageScanner.MaximumIssues && snapshot.IssueCount >= snapshot.Issues.Length &&
        snapshot.Categories.Length == StorageUsageScanner.Categories.Length &&
        snapshot.Categories.All(category => category is { Id: not null, LogicalBytes: >= 0 } && category.AllocatedBytes is not < 0) &&
        snapshot.Categories.Select(category => category.Id).ToHashSet(StringComparer.Ordinal).SetEquals(StorageUsageScanner.Categories) &&
        snapshot.Resources.All(ValidResource) &&
        snapshot.Issues.All(issue => issue is { RelativePath: not null, Code: not null });

    private static bool ValidResource(StorageUsageResource? resource)
    {
        if (resource is not { Id: not null, Kind: not null, Label: not null, RelativePath: not null,
                RelatedAppIds: not null, Parts: not null, LogicalBytes: >= 0 } || resource.AllocatedBytes is < 0 ||
            !StorageUsageScanner.Categories.Contains(resource.Category) || resource.RelatedAppIds.Any(string.IsNullOrWhiteSpace))
            return false;
        var groups = new List<StorageGroupDeclaration>();
        foreach (var part in resource.Parts)
        {
            if (part is not { Id: not null, LogicalBytes: >= 0 } || part.AllocatedBytes is < 0) return false;
            if (part.Group is { } group)
            {
                if (part.Id != "group:" + group.Id || groups.Count == 32) return false;
                groups.Add(group);
            }
        }
        var grouped = groups.Any(group => group.Backup is not null);
        return groups.Count == 0 || new StorageGroupLayout(grouped ? 2 : 1, groups.ToArray(), grouped ? 1 : 0).ValidationError() is null;
    }

    public async Task<bool> WriteAsync(StorageUsageSnapshot snapshot, CancellationToken ct)
    {
        var staging = FilePath + ".tmp";
        try
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new SavedStorageUsage(1, config.InstanceId, DataRoot, snapshot),
                CoreJsonSerializerContext.Default.SavedStorageUsage);
            if (bytes.Length > MaxBytes) throw new InvalidDataException("Storage measurement exceeds the cache budget.");
            if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, FilePath) || CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, staging))
                throw new IOException("Linked storage measurement cache path.");
            SecureFileSystem.EnsurePrivateDirectory(Path.GetDirectoryName(FilePath)!);
            File.Delete(staging);
            try
            {
                await using (var stream = SecureFileSystem.CreatePrivateFile(staging, FileMode.CreateNew))
                    await stream.WriteAsync(bytes, ct);
                File.Move(staging, FilePath, overwrite: true);
            }
            finally { File.Delete(staging); }
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            logger.LogWarning(ex, "Could not persist the storage measurement");
            return false;
        }
    }
}
