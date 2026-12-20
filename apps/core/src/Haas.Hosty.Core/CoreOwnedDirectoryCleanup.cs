namespace Haas.Hosty.Core;

/// <summary>Removes a verified Core-owned directory without following Windows reparse points.</summary>
internal static class CoreOwnedDirectoryCleanup
{
    // The caller verifies ownership and the root path before calling this helper.
    internal static void Delete(string path, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (!Directory.Exists(path)) return;
        if (OperatingSystem.IsWindows()) DeleteWindowsEntry(new DirectoryInfo(path), ct);
        else Directory.Delete(path, recursive: true);
    }

    // Leave the installation record and manifest available for a retry if an earlier child
    // (for example a locked log) cannot be removed. The caller holds the registry write lock.
    internal static void DeleteAppRoot(string path)
    {
        var root = new DirectoryInfo(path);
        using var rootLease = OperatingSystem.IsWindows() ? StorageWindowsFileSystem.ReserveDeletion(path) : null;
        // Reserve both files before deleting either. Close their handles before removing the
        // directory so Windows can finish any pending file deletions.
        IDisposable? Reserve(string name) => OperatingSystem.IsWindows()
            ? StorageWindowsFileSystem.ReserveDeletion(Path.Combine(path, name), optional: true) : null;
        using (Reserve("state.json"))
        using (Reserve("manifest.json"))
        {
            foreach (var entry in root.EnumerateFileSystemInfos().OrderBy(item => item.Name switch
                     { "state.json" => 2, "manifest.json" => 1, _ => 0 }))
            {
                if (OperatingSystem.IsWindows()) DeleteWindowsEntry(entry, default);
                else if (entry is DirectoryInfo directory && entry.LinkTarget is null) directory.Delete(recursive: true);
                else entry.Delete();
            }
        }
        if (OperatingSystem.IsWindows() && (root.Attributes & FileAttributes.ReadOnly) != 0)
            root.Attributes &= ~FileAttributes.ReadOnly;
        root.Delete();
    }

    private static void DeleteWindowsEntry(FileSystemInfo entry, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var attributes = entry.Attributes;
        // Delete links themselves without traversing or changing their targets. Removing a
        // junction directly also avoids recursive Directory.Delete's volume-unmount handling.
        if ((attributes & FileAttributes.ReparsePoint) == 0)
        {
            if (entry is DirectoryInfo directory)
                foreach (var child in directory.EnumerateFileSystemInfos()) DeleteWindowsEntry(child, ct);
            if ((attributes & FileAttributes.ReadOnly) != 0)
                entry.Attributes = attributes & ~FileAttributes.ReadOnly;
        }
        entry.Delete();
    }
}
