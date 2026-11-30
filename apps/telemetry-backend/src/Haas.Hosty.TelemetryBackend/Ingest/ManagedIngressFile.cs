using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Haas.Hosty.TelemetryBackend;

internal sealed record IngressFileStamp(string Identity, long Length, long Modified, long ModifiedNanos, long Changed, long ChangedNanos);
internal readonly record struct IngressFile(IngressFileStamp Stamp, byte[] Bytes);

// Keep native access anchored to the service's declared mount. Another mount, any link,
// and any file without a reliable incarnation identity are outside cleanup ownership.
internal sealed class ManagedIngressFile(SafeFileHandle directory, ulong device, ulong mount, string fullDirectory) : IDisposable
{
    internal const int MaxBytes = 8 * 1024 * 1024;
    private static bool Arm => RuntimeInformation.ProcessArchitecture is Architecture.Arm or Architecture.Arm64;
    private static int NoFollow => OperatingSystem.IsMacOS() ? 0x100 : Arm ? 0x8000 : 0x20000;
    private static int CloseOnExec => OperatingSystem.IsMacOS() ? 0x1000000 : 0x80000;
    private static int DirectoryFlags => NoFollow | CloseOnExec | (OperatingSystem.IsMacOS() ? 0x100000 : Arm ? 0x4000 : 0x10000);
    private int Fd => directory.DangerousGetHandle().ToInt32();

    internal static ManagedIngressFile? OpenDirectory(string root, string ownedName)
    {
        if ((!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS()) || ownedName is not ("otlp-logs" or "otlp-traces")) return null;
        using var parent = Handle(Open(root, DirectoryFlags));
        if (parent.IsInvalid || ReadStat(parent.DangerousGetHandle().ToInt32(), "") is not { } top) return null;
        var full = Path.Combine(root, ownedName);
        if (OperatingSystem.IsMacOS() && IsMacMount(full)) return null;
        var handle = Handle(OpenAt(parent.DangerousGetHandle().ToInt32(), ownedName, DirectoryFlags));
        if (handle.IsInvalid || ReadStat(handle.DangerousGetHandle().ToInt32(), "") is not { } leaf ||
            leaf.Device != top.Device || leaf.Mount != top.Mount || (leaf.Mode & 0xf000) != 0x4000)
        {
            handle.Dispose();
            return null;
        }
        return new(handle, leaf.Device, leaf.Mount, full);
    }

    internal static SafeFileHandle? LockRoot(string root)
    {
        if (!OperatingSystem.IsMacOS() && !OperatingSystem.IsLinux()) return null;
        var handle = Handle(Open(root, DirectoryFlags));
        if (!handle.IsInvalid && Flock(handle.DangerousGetHandle().ToInt32(), 6) == 0) return handle; // LOCK_EX | LOCK_NB
        handle.Dispose();
        return null;
    }

    internal bool Exists(string name)
    {
        if (!SafeName(name)) throw new IOException("An ingress path is invalid.");
        if (ReadStat(Fd, name) is not null) return true;
        if (Marshal.GetLastPInvokeError() == 2) return false; // ENOENT
        throw new IOException("Could not establish whether an ingress file exists.");
    }

    internal IngressFileStamp? Stamp(string name)
    {
        if (!SafeName(name) || OperatingSystem.IsMacOS() && IsMacMount(Path.Combine(fullDirectory, name))) return null;
        return Stamp(ReadStat(Fd, name));
    }

    internal IngressFile? Read(string name, CancellationToken ct, bool allowAppend = false)
    {
        var observed = Stamp(name);
        if (observed is null || observed.Length < 0 || observed.Length > MaxBytes) return null;
        using var handle = Handle(OpenAt(Fd, name, NoFollow | CloseOnExec | (OperatingSystem.IsMacOS() ? 4 : 0x800)));
        if (handle.IsInvalid || Stamp(ReadStat(handle.DangerousGetHandle().ToInt32(), "")) != observed) return null;
        using var stream = new FileStream(handle, FileAccess.Read);
        var bytes = new byte[(int)observed.Length];
        try
        {
            for (var offset = 0; offset < bytes.Length;)
            {
                ct.ThrowIfCancellationRequested();
                var count = stream.Read(bytes.AsSpan(offset));
                if (count == 0) return null;
                offset += count;
            }
        }
        catch (IOException) { return null; }
        var after = Stamp(ReadStat(handle.DangerousGetHandle().ToInt32(), ""));
        if (after == observed || allowAppend && after is not null && after.Identity == observed.Identity && after.Length >= observed.Length)
            return new(observed, bytes);
        return null;
    }

    internal IEnumerable<string> ListNames(int limit)
    {
        // Enumerate through a new descriptor for the exact managed directory.
        var clone = OpenAt(Fd, ".", DirectoryFlags);
        if (clone < 0) yield break;
        var stream = FdOpenDir(clone);
        if (stream == IntPtr.Zero) { using var ignored = Handle(clone); yield break; }
        try
        {
            for (var index = 0; index < limit; index++)
            {
                var item = OperatingSystem.IsMacOS() && RuntimeInformation.ProcessArchitecture == Architecture.X64
                    ? ReadDirDarwin64(stream) : ReadDir(stream);
                if (item == IntPtr.Zero) yield break;
                var name = Marshal.PtrToStringUTF8(IntPtr.Add(item, OperatingSystem.IsMacOS() ? 21 : 19));
                if (name is not null && SafeName(name)) yield return name;
            }
        }
        finally { CloseDir(stream); }
    }

    internal bool Detach(string name, string target, IngressFileStamp expected)
    {
        if (!SafeName(target) || Stamp(name) != expected) return false;
        var result = OperatingSystem.IsMacOS() ? RenameDarwin(Fd, name, Fd, target, 4) : RenameLinux(Fd, name, Fd, target, 1);
        if (result != 0) return false;
        Flush();
        return true;
    }

    internal bool Delete(string name, IngressFileStamp expected)
    {
        if (!name.StartsWith(".hosty-ingress-", StringComparison.Ordinal) || Stamp(name) != expected || UnlinkAt(Fd, name, 0) != 0)
            return false;
        Flush();
        return true;
    }

    internal void Flush()
    {
        if (Fsync(Fd) != 0) throw new IOException("Could not flush the managed ingress directory.");
    }

    public void Dispose() => directory.Dispose();

    private IngressFileStamp? Stamp(StatData? item)
        => item is { } found && found.Device == device && found.Mount == mount
            && (found.Mode & 0xf000) == 0x8000 && found.Links == 1 && found.Birth > 0
            ? new(FormattableString.Invariant($"{found.Device}:{found.Inode}:{found.Birth}:{found.BirthNanos}"),
                found.Size, found.Modified, found.ModifiedNanos, found.Changed, found.ChangedNanos)
            : null;

    private static bool SafeName(string value) => value.Length is > 0 and <= 180 && value is not ("." or "..") &&
        !value.Any(ch => !(char.IsAsciiLetterOrDigit(ch) || ch is '.' or '-' or '_'));

    private static SafeFileHandle Handle(int value) => new(new IntPtr(value), ownsHandle: value >= 0);

    private readonly record struct StatData(ulong Device, ulong Mount, ulong Inode, ushort Mode, uint Links, long Size,
        long Birth, long BirthNanos, long Modified, long ModifiedNanos, long Changed, long ChangedNanos);

    private static StatData? ReadStat(int fd, string name)
    {
        if (OperatingSystem.IsLinux())
        {
            const uint required = 0x13c5; // TYPE | NLINK | MTIME | CTIME | INO | SIZE | MNT_ID
            const uint birthTime = 0x800;
            try
            {
                if (Statx(fd, name, 0x100 | (name.Length == 0 ? 0x1000 : 0), required | birthTime, out var stat) != 0 ||
                    (stat.Mask & required) != required || stat.Size < 0) return null;
                return new(((ulong)stat.DeviceMajor << 32) | stat.DeviceMinor, stat.Mount, stat.Inode, stat.Mode, stat.Links,
                    stat.Size, (stat.Mask & birthTime) != 0 ? stat.Birth : 0, stat.BirthNanos, stat.Modified, stat.ModifiedNanos, stat.Changed, stat.ChangedNanos);
            }
            catch (EntryPointNotFoundException) { return null; }
        }
        DarwinStat item;
        var result = RuntimeInformation.ProcessArchitecture == Architecture.X64
            ? FstatAtDarwin64(fd, name.Length == 0 ? "." : name, out item, 0x20)
            : FstatAtDarwin(fd, name.Length == 0 ? "." : name, out item, 0x20);
        if (name.Length == 0)
            result = RuntimeInformation.ProcessArchitecture == Architecture.X64 ? FstatDarwin64(fd, out item) : FstatDarwin(fd, out item);
        return result == 0 && item.Size >= 0
            ? new((uint)item.Device, 0, item.Inode, item.Mode, item.Links, item.Size, item.Birth, item.BirthNanos,
                item.Modified, item.ModifiedNanos, item.Changed, item.ChangedNanos)
            : null;
    }

    private static readonly object MountLock = new();
    private static bool IsMacMount(string full)
    {
        var canonical = RealPath(full);
        if (canonical == IntPtr.Zero) return true;
        string path;
        try { path = Marshal.PtrToStringUTF8(canonical) ?? ""; }
        finally { Free(canonical); }
        lock (MountLock)
        {
            var count = RuntimeInformation.ProcessArchitecture == Architecture.X64
                ? GetMounts64(out var list, 2) : GetMounts(out list, 2);
            if (count is <= 0 or > 4096) return true;
            for (var index = 0; index < count; index++)
                if (Marshal.PtrToStringUTF8(IntPtr.Add(list, index * 2168 + 88)) == path) return true;
        }
        return false;
    }

    [StructLayout(LayoutKind.Explicit, Size = 256)]
    private struct LinuxStatx
    {
        [FieldOffset(0)] public uint Mask;
        [FieldOffset(16)] public uint Links;
        [FieldOffset(28)] public ushort Mode;
        [FieldOffset(32)] public ulong Inode;
        [FieldOffset(40)] public long Size;
        [FieldOffset(80)] public long Birth;
        [FieldOffset(88)] public uint BirthNanos;
        [FieldOffset(96)] public long Changed;
        [FieldOffset(104)] public uint ChangedNanos;
        [FieldOffset(112)] public long Modified;
        [FieldOffset(120)] public uint ModifiedNanos;
        [FieldOffset(136)] public uint DeviceMajor;
        [FieldOffset(140)] public uint DeviceMinor;
        [FieldOffset(144)] public ulong Mount;
    }

    [StructLayout(LayoutKind.Explicit, Size = 144)]
    private struct DarwinStat
    {
        [FieldOffset(0)] public int Device;
        [FieldOffset(4)] public ushort Mode;
        [FieldOffset(6)] public ushort Links;
        [FieldOffset(8)] public ulong Inode;
        [FieldOffset(48)] public long Modified;
        [FieldOffset(56)] public long ModifiedNanos;
        [FieldOffset(64)] public long Changed;
        [FieldOffset(72)] public long ChangedNanos;
        [FieldOffset(80)] public long Birth;
        [FieldOffset(88)] public long BirthNanos;
        [FieldOffset(96)] public long Size;
    }

    [DllImport("libc", EntryPoint = "open")] private static extern int Open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);
    [DllImport("libc", EntryPoint = "openat")] private static extern int OpenAt(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);
    [DllImport("libc", EntryPoint = "statx", SetLastError = true)] private static extern int Statx(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, int flags, uint mask, out LinuxStatx stat);
    [DllImport("libc", EntryPoint = "flock")] private static extern int Flock(int fd, int operation);
    [DllImport("libc", EntryPoint = "fsync")] private static extern int Fsync(int fd);
    [DllImport("libc", EntryPoint = "renameat2")] private static extern int RenameLinux(int from, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, int to, [MarshalAs(UnmanagedType.LPUTF8Str)] string target, uint flags);
    [DllImport("libc", EntryPoint = "unlinkat")] private static extern int UnlinkAt(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, int flags);
    [DllImport("libc", EntryPoint = "fdopendir")] private static extern IntPtr FdOpenDir(int fd);
    [DllImport("libc", EntryPoint = "closedir")] private static extern int CloseDir(IntPtr dir);
    [DllImport("libc", EntryPoint = "readdir")] private static extern IntPtr ReadDir(IntPtr dir);
    [DllImport("libc", EntryPoint = "realpath")] private static extern IntPtr NativeRealPath([MarshalAs(UnmanagedType.LPUTF8Str)] string path, IntPtr output);
    [DllImport("libc", EntryPoint = "free")] private static extern void Free(IntPtr buffer);
    private static IntPtr RealPath(string full) => NativeRealPath(full, IntPtr.Zero);
    [DllImport("libSystem.B.dylib", EntryPoint = "renameatx_np")] private static extern int RenameDarwin(int from, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, int to, [MarshalAs(UnmanagedType.LPUTF8Str)] string target, uint flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstatat", SetLastError = true)] private static extern int FstatAtDarwin(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, out DarwinStat item, int flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstatat$INODE64", SetLastError = true)] private static extern int FstatAtDarwin64(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, out DarwinStat item, int flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstat")] private static extern int FstatDarwin(int fd, out DarwinStat item);
    [DllImport("libSystem.B.dylib", EntryPoint = "fstat$INODE64")] private static extern int FstatDarwin64(int fd, out DarwinStat item);
    [DllImport("libSystem.B.dylib", EntryPoint = "getmntinfo")] private static extern int GetMounts(out IntPtr mounts, int flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "getmntinfo$INODE64")] private static extern int GetMounts64(out IntPtr mounts, int flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "readdir$INODE64")] private static extern IntPtr ReadDirDarwin64(IntPtr dir);
}
