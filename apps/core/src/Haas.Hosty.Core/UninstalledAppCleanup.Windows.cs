using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Haas.Hosty.Core;

internal sealed partial class StorageWindowsFileSystem
{
    internal static string[] AppDirectoryNames(string root, StorageFileEntry expected, CancellationToken ct)
    {
        string[] names = [];
        WithMigrationParent(root, expected.RelativePath, (path, _) =>
        {
            using var handle = Open(path, ReadAttributes | ReadData);
            VerifyAppEntry(handle, path, expected);
            var (items, error) = ReadNames(handle, new ScanContext(), ct);
            if (error is not null) throw new IOException("The app directory cannot be verified.");
            VerifyAppEntry(handle, path, expected);
            names = items;
        });
        return names;
    }

    internal static void DeleteAppFolder(string root, IReadOnlyList<StorageFileEntry> entries)
    {
        var children = entries.Skip(1).Reverse().ToLookup(e => e.RelativePath[..e.RelativePath.LastIndexOf('/')], StringComparer.Ordinal);
        // Reserve DELETE on the app directory before touching children. A concurrent scanner
        // denying delete sharing must leave the entire folder in place. Pin each reviewed parent
        // on descent, without reopening it through a handle that denies our own DELETE access.
        WithMigrationParent(root, entries[0].RelativePath, (path, _) => Delete(path, entries[0]));

        void Delete(string path, StorageFileEntry expected)
        {
            const uint deleteAccess = 0x10000;
            using var handle = Open(path, ReadAttributes | deleteAccess, 1); // FILE_SHARE_READ
            VerifyAppEntry(handle, path, expected);
            foreach (var child in children[expected.RelativePath])
                Delete(Path.Combine(path, Path.GetFileName(child.RelativePath)), child);

            // FileDispositionInfoEx + DELETE | IGNORE_READONLY_ATTRIBUTE handles Git packs without
            // clearing attributes on a replacement at this path, or on another hard link.
            uint flags = 0x1 | 0x10;
            if (!RemoveAppEntry(handle, 21, in flags, sizeof(uint)))
                throw new IOException("The reviewed app entry could not be removed.", Marshal.GetLastPInvokeError());
        }
    }

    private static void VerifyAppEntry(SafeFileHandle handle, string path, StorageFileEntry expected)
    {
        if (handle.IsInvalid || Read(handle) is not { Reparse: false } actual || !SamePath(FinalPath(handle), path) ||
            actual.Volume != expected.Device || actual.IdLow != expected.Inode || actual.IdHigh != expected.InodeHigh ||
            actual.Directory != expected.Directory || actual.Logical != expected.LogicalBytes ||
            ReadVersion(handle, actual) != expected.Version)
            throw new IOException("The app entry changed during cleanup.");
    }

    [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RemoveAppEntry(SafeFileHandle handle, int information, in uint flags, uint length);
}
