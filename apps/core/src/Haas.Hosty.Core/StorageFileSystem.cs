using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Haas.Hosty.Core;

internal sealed record StorageFileEntry(string RelativePath, ulong Device, ulong Inode, long AllocatedBytes,
    long LogicalBytes, bool Directory, bool SymbolicLink, bool Mount, byte[]? Metadata = null, string? Error = null, ulong InodeHigh = 0,
    StorageFileVersion? Version = null);

internal readonly record struct StorageFileVersion(uint Links, long Modified, long ModifiedSubsecond, long Changed, long ChangedSubsecond);

internal interface IStorageFileSystem
{
    IEnumerable<StorageFileEntry> Walk(string root, CancellationToken ct);
}

// Descriptor-relative traversal pins every ancestor. A directory replaced by a symlink between stat
// and open is refused by openat(O_NOFOLLOW); its replacement cannot redirect the scan outside dataRoot.
// We inspect metadata only, never open app data. The few small registry documents are read through the
// same anchored descriptor with O_NOFOLLOW and projected into names/associations by the scanner.
internal sealed partial class StorageFileSystem : IStorageFileSystem
{
    public IEnumerable<StorageFileEntry> Walk(string root, CancellationToken ct)
        => OperatingSystem.IsWindows() ? new StorageWindowsFileSystem().Walk(root, ct) : WalkUnix(root, false, ct);

    // Removal must check every mount, even inside dependency directories. It needs neither the
    // storage report's sorted, bounded list of siblings nor the contents of registry documents.
    internal static bool HasUnsafeRemovalEntry(string root, CancellationToken ct)
        => WalkUnix(root, true, ct).Any(entry => entry.Mount || entry.Error is not null);

    private static IEnumerable<StorageFileEntry> WalkUnix(string root, bool forRemoval, CancellationToken ct)
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
        {
            yield return Error("", "filesystem_metadata_unavailable");
            yield break;
        }
        var rootFd = Open(root, DirectoryFlags);
        if (rootFd < 0) { yield return Error("", "root_unreadable"); yield break; }
        try
        {
            var identity = Stat(rootFd, ".");
            if (identity is null) { yield return Error("", "filesystem_metadata_unavailable"); yield break; }
            var mounts = MacMounts();
            if (mounts is null) { yield return Error("", "filesystem_metadata_unavailable"); yield break; }
            yield return new("", identity.Value.Device, identity.Value.Inode, identity.Value.Blocks * 512, 0, true, false, false);
            foreach (var entry in WalkDirectory(rootFd, "", MountPathPolicy.ResolveRealPath(root), identity.Value, mounts, 0, forRemoval, ct))
                yield return entry;
        }
        finally { Close(rootFd); }
    }

    // Resolve one owned cleanup entry from the configured root without walking siblings.
    internal static StorageFileEntry? ReadManagedEntry(string root, string relativePath)
        => ReadManagedEntry(root, relativePath, null, out _);

    internal static FileStream? OpenManagedFile(string root, string relativePath, StorageFileEntry expected)
    {
        _ = ReadManagedEntry(root, relativePath, expected, out var stream);
        return stream;
    }

    private static StorageFileEntry? ReadManagedEntry(string root, string relativePath, StorageFileEntry? expected, out FileStream? stream)
    {
        stream = null;
        if (!CoreDataPaths.TryResolveContainedRelativePath(root, relativePath, out var path)) return null;
        if (OperatingSystem.IsWindows())
        {
            if (expected is null) return StorageWindowsFileSystem.ReadManagedEntry(root, relativePath, path);
            stream = StorageWindowsFileSystem.OpenManagedFile(root, relativePath, path, expected);
            return stream is null ? null : expected;
        }
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return null;
        var fd = Open(root, DirectoryFlags);
        if (fd < 0) return null;
        try
        {
            var boundary = Stat(fd, ".");
            var mounts = MacMounts();
            if (boundary is null || mounts is null) return null;
            var realPath = MountPathPolicy.ResolveRealPath(root);
            var segments = relativePath.Split('/');
            for (var index = 0; index < segments.Length; index++)
            {
                var name = segments[index];
                realPath = Path.Combine(realPath, name);
                if (Stat(fd, name) is not { } item || item.Device != boundary.Value.Device
                    || item.MountId != boundary.Value.MountId || mounts.Contains(realPath)) return null;

                var type = item.Mode & 0xf000;
                if (index == segments.Length - 1)
                {
                    if (type is not (0x8000 or 0x4000)) return null;
                    var entry = new StorageFileEntry(relativePath, item.Device, item.Inode, item.Blocks * 512,
                        type == 0x4000 ? 0 : item.Size, type == 0x4000, false, false, Version: item.Version);
                    if (expected is null) return entry;
                    if (type != 0x8000 || entry != expected) return null;
                    stream = OpenManagedUnixFile(fd, name, item);
                    return stream is null ? null : entry;
                }
                if (type != 0x4000) return null;
                var next = OpenAt(fd, name, DirectoryFlags);
                if (next < 0) return null;
                var opened = Stat(next, ".");
                if (opened is null || opened.Value.Device != item.Device || opened.Value.Inode != item.Inode
                    || opened.Value.MountId != item.MountId)
                {
                    Close(next);
                    return null;
                }
                Close(fd);
                fd = next;
            }
            return null;
        }
        finally { Close(fd); }
    }

    private static IEnumerable<StorageFileEntry> WalkDirectory(int fd, string relative, string root,
        FileMetadata boundary, HashSet<string> mounts, int depth, bool forRemoval, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (depth > 256) { yield return Error(relative, "depth_limit"); yield break; }
        IEnumerable<string?> names;
        if (forRemoval) names = EnumerateNames(fd, ct);
        else
        {
            names = WithAppStateFirst(relative, ReadNames(fd, ct, out var enumerationError));
            if (enumerationError is not null) yield return Error(relative, enumerationError);
        }
        foreach (var name in names)
        {
            ct.ThrowIfCancellationRequested();
            if (name is null) { yield return Error(relative, "directory_unreadable"); yield break; }
            var path = relative.Length == 0 ? name : relative + "/" + name;
            var metadata = Stat(fd, name);
            if (metadata is null) { yield return Error(path, "entry_unreadable"); continue; }
            var m = metadata.Value;
            var symbolic = (m.Mode & 0xf000) == 0xa000;
            var isDirectory = (m.Mode & 0xf000) == 0x4000;
            var mount = m.Device != boundary.Device || (m.MountId != 0 && m.MountId != boundary.MountId)
                || mounts.Contains(Path.Combine(root, path));
            byte[]? document = null;
            var isMetadata = !forRemoval && !symbolic && !mount && IsMetadata(path);
            if (isMetadata && (m.Mode & 0xf000) == 0x8000 && m.Size <= 1024 * 1024)
                document = ReadMetadata(fd, name, m);
            yield return new(path, m.Device, m.Inode, m.Blocks * 512, isDirectory ? 0 : m.Size,
                isDirectory, symbolic, mount, document,
                isMetadata && document is null ? "metadata_unreadable" : null);
            if (!isDirectory || symbolic || mount) continue;
            var child = OpenAt(fd, name, DirectoryFlags);
            if (child < 0) { yield return Error(path, "directory_changed_or_unreadable"); continue; }
            try
            {
                var opened = Stat(child, ".");
                if (opened is null || opened.Value.Device != m.Device || opened.Value.Inode != m.Inode
                    || opened.Value.MountId != m.MountId)
                { yield return Error(path, "directory_changed"); continue; }
                foreach (var entry in WalkDirectory(child, path, root, boundary, mounts, depth + 1, forRemoval, ct)) yield return entry;
            }
            finally { Close(child); }
        }
    }

    // Sorted, bounded sibling names make hardlink ownership repeatable across measurements.
    private static string[] ReadNames(int fd, CancellationToken ct, out string? error)
    {
        error = null;
        var names = new List<string>();
        foreach (var name in EnumerateNames(fd, ct))
        {
            if (name is null) { error = "directory_unreadable"; break; }
            if (names.Count >= 100_000) { error = "directory_entry_limit"; break; }
            names.Add(name);
        }
        names.Sort(StringComparer.Ordinal);
        return names.ToArray();
    }

    // A null entry distinguishes a failed enumeration from the end of the directory.
    private static IEnumerable<string?> EnumerateNames(int fd, CancellationToken ct)
    {
        var copy = Dup(fd);
        var directory = copy < 0 ? IntPtr.Zero : FdOpenDir(copy);
        if (directory == IntPtr.Zero)
        {
            if (copy >= 0) Close(copy);
            yield return null;
            yield break;
        }
        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                Marshal.SetLastPInvokeError(0);
                var pointer = OperatingSystem.IsMacOS() && RuntimeInformation.ProcessArchitecture == Architecture.X64
                    ? DarwinReadDir64(directory) : ReadDir(directory);
                if (pointer == IntPtr.Zero)
                {
                    if (Marshal.GetLastPInvokeError() != 0) yield return null;
                    break;
                }
                var name = Marshal.PtrToStringUTF8(IntPtr.Add(pointer, OperatingSystem.IsMacOS() ? 21 : 19));
                if (string.IsNullOrEmpty(name) || name is "." or "..") continue;
                yield return name;
            }
        }
        finally { CloseDir(directory); }
    }

    // Installed group bindings must be observed before the contents of data and cache.
    internal static string[] WithAppStateFirst(string relative, string[] names)
    {
        if (relative.StartsWith("apps/", StringComparison.Ordinal) && relative.IndexOf('/', 5) < 0)
        {
            var index = Array.IndexOf(names, "state.json");
            if (index > 0)
            {
                Array.Copy(names, 0, names, 1, index);
                names[0] = "state.json";
            }
        }
        return names;
    }

    internal static bool IsMetadata(string path)
    {
        var segments = path.Split('/');
        return (segments.Length == 3 && segments[0] == "apps" && segments[2] == "state.json")
            || (segments.Length == 4 && segments[0] == "core" && segments[1] == "development" && segments[2] is "workspaces" or "metadata" && path.EndsWith(".json", StringComparison.Ordinal))
            || (segments.Length == 3 && segments[0] == "core" && segments[1] == "environments" && path.EndsWith(".json", StringComparison.Ordinal));
    }

    private static FileStream? OpenManagedUnixFile(int parent, string name, FileMetadata expected)
    {
        var fd = OpenAt(parent, name, NoFollow | CloseOnExec | NonBlocking);
        if (fd < 0) return null;
        var handle = new SafeFileHandle(new IntPtr(fd), ownsHandle: true);
        try
        {
            if (Stat(fd, "") is not { } actual || (actual.Mode & 0xf000) != 0x8000
                || actual.Device != expected.Device || actual.Inode != expected.Inode
                || actual.MountId != expected.MountId || actual.Size != expected.Size)
                return null;
            // Match the ordinary FileShare.Read safety check for a process holding the file.
            if (Flock(fd, 1 | 4) != 0) // LOCK_SH | LOCK_NB
                throw new IOException("The managed file could not be locked for reading.", Marshal.GetLastPInvokeError());
            // Open nonblocking until the descriptor is proven to be a regular file. .NET
            // treats a nonblocking native handle as sequential even when its fstat says regular.
            // Clear the flag on the same descriptor so verified archives can seek.
            if (SetIsNonBlocking(handle.DangerousGetHandle(), 0) != 0)
                throw new IOException("The verified managed file could not be made seekable.", Marshal.GetLastPInvokeError());
            var stream = new FileStream(handle, FileAccess.Read);
            handle = null;
            return stream;
        }
        finally { handle?.Dispose(); }
    }

    private static byte[]? ReadMetadata(int parent, string name, FileMetadata expected)
    {
        var fd = OpenAt(parent, name, NoFollow | CloseOnExec | NonBlocking);
        if (fd < 0) return null;
        using var handle = new SafeFileHandle(new IntPtr(fd), ownsHandle: true);
        // openat cannot race into a FIFO/device: O_NONBLOCK prevents blocking, and a second descriptor
        // stat verifies identity/type before FileStream touches it.
        var actual = Stat(fd, "");
        if (actual is null || actual.Value.Device != expected.Device || actual.Value.Inode != expected.Inode
            || (actual.Value.Mode & 0xf000) != 0x8000 || actual.Value.Size > 1024 * 1024) return null;
        try
        {
            using var stream = new FileStream(handle, FileAccess.Read);
            var bytes = new byte[(int)actual.Value.Size];
            stream.ReadExactly(bytes);
            return stream.ReadByte() == -1 ? bytes : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    internal static bool? IsRegularUnixFile(string path)
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) return null;
        var metadata = Stat(OperatingSystem.IsMacOS() ? -2 : -100, path); // AT_FDCWD
        return metadata is { } found ? (found.Mode & 0xf000) == 0x8000 : null;
    }

    private readonly record struct FileMetadata(ulong Device, ulong Inode, uint Mode, long Size, long Blocks, ulong MountId,
        StorageFileVersion? Version, uint User, uint Group, bool OwnerKnown);
    private static FileMetadata? Stat(int fd, string name)
    {
        if (OperatingSystem.IsLinux())
        {
            const uint required = 0x1701; // TYPE | INO | SIZE | BLOCKS | MNT_ID (same-device bind mounts)
            const uint version = 0x00c4; // NLINK | MTIME | CTIME
            try
            {
                if (Statx(fd, name, 0x100 | (name.Length == 0 ? 0x1000 : 0), required | version | 0x18, out var s) != 0
                    || (s.Mask & required) != required || s.Size < 0 || s.Blocks < 0) return null;
                return new(((ulong)s.DeviceMajor << 32) | s.DeviceMinor, s.Inode, s.Mode, s.Size, s.Blocks, s.MountId,
                    (s.Mask & version) == version ? new(s.Links, s.Modified, s.ModifiedNanos, s.Changed, s.ChangedNanos) : null, s.User, s.Group, (s.Mask & 0x18) == 0x18);
            }
            catch (EntryPointNotFoundException) { return null; }
        }
        DarwinStat d;
        var result = name.Length == 0
            ? (RuntimeInformation.ProcessArchitecture == Architecture.X64 ? DarwinFStat64(fd, out d) : DarwinFStat(fd, out d))
            : (RuntimeInformation.ProcessArchitecture == Architecture.X64 ? DarwinFStatAt64(fd, name, out d, 0x20) : DarwinFStatAt(fd, name, out d, 0x20));
        return result == 0 && d.Size >= 0 && d.Blocks >= 0
            ? new((uint)d.Device, d.Inode, d.Mode, d.Size, d.Blocks, 0,
                new(d.Links, d.Modified, d.ModifiedNanos, d.Changed, d.ChangedNanos), d.User, d.Group, true) : null;
    }

    private static readonly object MacMountInfoGate = new();
    private static HashSet<string>? MacMounts()
    {
        var result = new HashSet<string>(StringComparer.Ordinal);
        if (!OperatingSystem.IsMacOS()) return result;
        // getmntinfo exposes reusable native storage, so copy it before another scan can refresh it.
        lock (MacMountInfoGate)
        {
            IntPtr buffer;
            var count = RuntimeInformation.ProcessArchitecture == Architecture.X64
                ? GetMountInfo64(out buffer, 2) : GetMountInfo(out buffer, 2); // MNT_NOWAIT
            if (count <= 0) return null;
            for (var i = 0; i < count; i++)
                if (Marshal.PtrToStringUTF8(IntPtr.Add(buffer, i * 2168 + 88)) is { Length: > 0 } path)
                    result.Add(Path.TrimEndingDirectorySeparator(path));
        }
        return result;
    }

    private static StorageFileEntry Error(string path, string code) => new(path, 0, 0, 0, 0, false, false, false, Error: code);
    // Linux ARM uses the AArch32-compatible fcntl ABI. The x64 O_DIRECTORY and
    // O_NOFOLLOW bits are O_DIRECT and O_LARGEFILE there.
    private static bool LinuxArmOpenFlags => OperatingSystem.IsLinux()
        && RuntimeInformation.ProcessArchitecture is Architecture.Arm or Architecture.Arm64;
    private static int NoFollow => OperatingSystem.IsMacOS() ? 0x100 : LinuxArmOpenFlags ? 0x8000 : 0x20000;
    private static int CloseOnExec => OperatingSystem.IsMacOS() ? 0x1000000 : 0x80000;
    private static int NonBlocking => OperatingSystem.IsMacOS() ? 4 : 0x800;
    private static int DirectoryOnly => OperatingSystem.IsMacOS() ? 0x100000 : LinuxArmOpenFlags ? 0x4000 : 0x10000;
    private static int DirectoryFlags => NoFollow | CloseOnExec | DirectoryOnly;
    [StructLayout(LayoutKind.Explicit, Size = 256)] private struct LinuxStatx
    {
        [FieldOffset(0)] public uint Mask;
        [FieldOffset(16)] public uint Links;
        [FieldOffset(20)] public uint User;
        [FieldOffset(24)] public uint Group;
        [FieldOffset(28)] public ushort Mode;
        [FieldOffset(32)] public ulong Inode;
        [FieldOffset(40)] public long Size;
        [FieldOffset(48)] public long Blocks;
        [FieldOffset(96)] public long Changed;
        [FieldOffset(104)] public uint ChangedNanos;
        [FieldOffset(112)] public long Modified;
        [FieldOffset(120)] public uint ModifiedNanos;
        [FieldOffset(136)] public uint DeviceMajor;
        [FieldOffset(140)] public uint DeviceMinor;
        [FieldOffset(144)] public ulong MountId;
    }
    [StructLayout(LayoutKind.Explicit, Size = 144)] private struct DarwinStat
    {
        [FieldOffset(0)] public int Device;
        [FieldOffset(4)] public ushort Mode;
        [FieldOffset(6)] public ushort Links;
        [FieldOffset(8)] public ulong Inode;
        [FieldOffset(16)] public uint User;
        [FieldOffset(20)] public uint Group;
        [FieldOffset(48)] public long Modified;
        [FieldOffset(56)] public long ModifiedNanos;
        [FieldOffset(64)] public long Changed;
        [FieldOffset(72)] public long ChangedNanos;
        [FieldOffset(96)] public long Size;
        [FieldOffset(104)] public long Blocks;
    }
    [DllImport("libc", EntryPoint = "open", SetLastError = true)] private static extern int Open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);
    [DllImport("libc", EntryPoint = "openat", SetLastError = true)] private static extern int OpenAt(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);
    // The runtime's fixed-signature wrapper handles Darwin ARM64's variadic fcntl ABI.
    [DllImport("System.Native", EntryPoint = "SystemNative_FcntlSetIsNonBlocking", SetLastError = true)]
    private static extern int SetIsNonBlocking(IntPtr fd, int isNonBlocking);
    [DllImport("libc", EntryPoint = "flock", SetLastError = true)] private static extern int Flock(int fd, int operation);
    [DllImport("libc", EntryPoint = "close")] private static extern int Close(int fd);
    [DllImport("libc", EntryPoint = "dup")] private static extern int Dup(int fd);
    [DllImport("libc", EntryPoint = "fdopendir", SetLastError = true)] private static extern IntPtr FdOpenDir(int fd);
    [DllImport("libc", EntryPoint = "readdir", SetLastError = true)] private static extern IntPtr ReadDir(IntPtr directory);
    [DllImport("libSystem.B.dylib", EntryPoint = "readdir$INODE64", SetLastError = true)] private static extern IntPtr DarwinReadDir64(IntPtr directory);
    [DllImport("libc", EntryPoint = "closedir")] private static extern int CloseDir(IntPtr directory);
    [DllImport("libc", EntryPoint = "statx", SetLastError = true)] private static extern int Statx(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags, uint mask, out LinuxStatx stat);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstatat", SetLastError = true)] private static extern int DarwinFStatAt(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, out DarwinStat stat, int flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstatat$INODE64", SetLastError = true)] private static extern int DarwinFStatAt64(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, out DarwinStat stat, int flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstat", SetLastError = true)] private static extern int DarwinFStat(int fd, out DarwinStat stat);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstat$INODE64", SetLastError = true)] private static extern int DarwinFStat64(int fd, out DarwinStat stat);
    [DllImport("libSystem.B.dylib", EntryPoint = "getmntinfo")] private static extern int GetMountInfo(out IntPtr buffer, int flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "getmntinfo$INODE64")] private static extern int GetMountInfo64(out IntPtr buffer, int flags);
}
