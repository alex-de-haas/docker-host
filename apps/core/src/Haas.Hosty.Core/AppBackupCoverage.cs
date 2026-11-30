using System.IO.Compression;

namespace Haas.Hosty.Core;

/// <summary>The managed cache sibling stays outside ordinary app data backups.</summary>
internal sealed class AppBackupCoverage
{
    private readonly string cachePath;

    public AppBackupCoverage(string dataPath)
    {
        var appPath = Path.GetDirectoryName(Path.GetFullPath(dataPath))!;
        cachePath = Path.Combine(MountPathPolicy.ResolveRealPath(appPath), "cache");
    }

    public bool Excludes(string path, FileAttributes attributes)
    {
        if ((attributes & FileAttributes.ReparsePoint) == 0) return false;
        try
        {
            if (new DirectoryInfo(path).LinkTarget is null) return false;
            var target = MountPathPolicy.ResolveRealPath(path);
            // A cache sibling redirected outside the application cannot authorize an exclusion.
            // A dangling directory link may be rebuilt after restore or cache loss.
            return MountPathPolicy.PathEqualsOrWithin(cachePath, target)
                && ((attributes & FileAttributes.Directory) != 0 || !File.Exists(target));
        }
        catch (AppLifecycleException) { return false; }
    }

    public async Task<int> WriteArchiveAsync(string dataPath, Stream stream, CancellationToken ct)
    {
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true);
        var activeDirectories = new HashSet<string>(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        return await AddDirectoryAsync(dataPath, new DirectoryInfo(dataPath),
            MountPathPolicy.ResolveRealPath(dataPath), activeDirectories, archive, ct);
    }

    private async Task<int> AddDirectoryAsync(string root, DirectoryInfo directory, string resolvedDirectory,
        HashSet<string> activeDirectories, ZipArchive archive, CancellationToken ct)
    {
        if (!activeDirectories.Add(resolvedDirectory))
            throw new IOException($"App data contains a directory link cycle: {directory.FullName}");
        var count = 0;
        var empty = true;
        foreach (var item in directory.EnumerateFileSystemInfos())
        {
            ct.ThrowIfCancellationRequested();
            var attributes = item.Attributes;
            if (Excludes(item.FullName, attributes)) continue;
            empty = false;
            if ((attributes & FileAttributes.Directory) != 0)
            {
                var resolved = (attributes & FileAttributes.ReparsePoint) == 0
                    ? Path.Combine(resolvedDirectory, item.Name) : MountPathPolicy.ResolveRealPath(item.FullName);
                count += await AddDirectoryAsync(root, new DirectoryInfo(item.FullName), resolved, activeDirectories, archive, ct);
                continue;
            }

            var source = (attributes & FileAttributes.ReparsePoint) == 0
                ? item.FullName : MountPathPolicy.ResolveRealPath(item.FullName);
            // ZipFile's default Unix traversal also rejects special files before opening them.
            var regular = StorageFileSystem.IsRegularUnixFile(source);
            if (regular == false)
                throw new IOException($"App data contains an unsupported backup entry: {item.FullName}");
            if (regular is null && !OperatingSystem.IsWindows())
                await AppSourceService.RequireRegularFileAsync(source, ct);
            var entry = EntryName(root, item.FullName);
            try { archive.CreateEntryFromFile(item.FullName, entry, CompressionLevel.Optimal); }
            catch (IOException error) when ((error.HResult & 0xffff) is 11 or 32 or 33 or 35)
            {
                // EAGAIN/EWOULDBLOCK or Windows sharing/lock violation from opening a source.
                throw new AppLifecycleException("backup_source_busy",
                    $"A process still holds '{entry}'. Retry the backup after that process finishes.");
            }
            count++;
        }
        if (empty && !string.Equals(root, directory.FullName, StringComparison.Ordinal))
            archive.CreateEntry(EntryName(root, directory.FullName) + "/");
        activeDirectories.Remove(resolvedDirectory);
        return count;
    }

    private static string EntryName(string root, string path) =>
        Path.GetRelativePath(root, path).Replace(Path.DirectorySeparatorChar, '/');
}
