using System.Runtime.InteropServices;
using System.Security.AccessControl;
using Microsoft.Win32.SafeHandles;

namespace Haas.Hosty.Core;

internal sealed record StorageMigrationAccess(uint Mode, uint User, uint Group, string? Acl, FileAttributes Attributes = 0);

internal sealed partial class StorageFileSystem
{
    internal static StorageFileEntry? ReadMigrationRoot(string path)
    {
        if (OperatingSystem.IsWindows()) return StorageWindowsFileSystem.ReadMigrationRoot(path);
        using var directory = OpenMigrationDirectory(path, "");
        if (directory.IsInvalid || Stat(directory.DangerousGetHandle().ToInt32(), "") is not { } item) return null;
        return new("", item.Device, item.Inode, item.Blocks * 512, 0, true, false, false, Version: item.Version);
    }

    // Bind both parents and use the native no-replacement rename. In particular, Unix rename()
    // can replace an unexpected empty directory and Directory.Move does not atomically prevent that.
    internal static void RenameMigrationEntry(string root, string source, string destination, StorageFileEntry expected)
    {
        if (OperatingSystem.IsWindows())
        {
            StorageWindowsFileSystem.RenameMigrationEntry(root, source, destination, expected);
            return;
        }

        var (sourceParent, sourceName) = SplitMigrationPath(source);
        var (targetParent, targetName) = SplitMigrationPath(destination);
        using var from = OpenMigrationDirectory(root, sourceParent);
        using var to = OpenMigrationDirectory(root, targetParent);
        if (from.IsInvalid || to.IsInvalid) throw MigrationIo("A migration directory has no verified parent.");
        var sourceFd = from.DangerousGetHandle().ToInt32();
        var targetFd = to.DangerousGetHandle().ToInt32();
        if (Stat(sourceFd, sourceName) is not { } item
            || (expected.Directory ? (item.Mode & 0xf000) != 0x4000 :
                (item.Mode & 0xf000) != 0x8000 || item.Version is not { Links: 1 }
                || item.Version != expected.Version || item.Size != expected.LogicalBytes)
            || item.Device != expected.Device || item.Inode != expected.Inode
            || Stat(sourceFd, "") is not { } parent || item.MountId != parent.MountId
            || item.Device != parent.Device || MacMounts()?.Contains(Path.Combine(MountPathPolicy.ResolveRealPath(root), source)) != false)
            throw MigrationIo("A migration directory changed before rename.");
        var result = OperatingSystem.IsMacOS()
            ? RenameAtDarwin(sourceFd, sourceName, targetFd, targetName, 4) // RENAME_EXCL
            : RenameAtLinux(sourceFd, sourceName, targetFd, targetName, 1); // RENAME_NOREPLACE
        if (result != 0) throw MigrationIo("The migration rename could not be completed without replacement.");
        FlushMigrationDirectory(from);
        FlushMigrationDirectory(to);
    }

    internal static void CreateMigrationDirectory(string root, string relative, bool installDefaults = false)
    {
        var (parent, name) = SplitMigrationPath(relative);
        if (OperatingSystem.IsWindows())
        {
            StorageWindowsFileSystem.CreateMigrationDirectory(root, parent, name);
            return;
        }
        using var directory = OpenMigrationDirectory(root, parent);
        if (directory.IsInvalid || MkdirAt(directory.DangerousGetHandle().ToInt32(), name, installDefaults ? 0x1ffu : 0x1c0u) != 0)
            throw MigrationIo("The migration directory could not be created exclusively.");
        FlushMigrationDirectory(directory);
    }

    internal static FileStream CreateMigrationFile(string root, string relative)
    {
        if (OperatingSystem.IsWindows()) return StorageWindowsFileSystem.CreateMigrationFile(root, relative);
        var (parent, name) = SplitMigrationPath(relative);
        using var directory = OpenMigrationDirectory(root, parent);
        if (directory.IsInvalid) throw MigrationIo("A staged file has no verified parent.");
        var parentFd = directory.DangerousGetHandle().ToInt32();
        // Darwin arm64 puts the variadic mode argument of openat() on the stack. The native
        // mkostempsat_np() entry point has a fixed ABI and always creates an owner-only file.
        var fd = OperatingSystem.IsMacOS() ? CreateDarwinFile(parentFd, name)
            : CreateAt(parentFd, name, NoFollow | CloseOnExec | 0xc0 | 1, 0x180); // O_CREAT | O_EXCL | O_WRONLY, 0600
        if (fd < 0) throw MigrationIo("A staging file could not be created exclusively.");
        return new FileStream(new SafeFileHandle(new IntPtr(fd), true), FileAccess.Write);
    }

    private static int CreateDarwinFile(int parentFd, string name)
    {
        var template = ".hosty-file-XXXXXX\0"u8.ToArray();
        var fd = MkOstempsAtDarwin(parentFd, template, 0, CloseOnExec);
        if (fd < 0) throw MigrationIo("A private staging file could not be created.");
        var temporary = System.Text.Encoding.ASCII.GetString(template.AsSpan(0, template.Length - 1));
        if (RenameAtDarwin(parentFd, temporary, parentFd, name, 4) == 0) return fd;
        var error = MigrationIo("A staging file could not be created exclusively.");
        Close(fd);
        _ = UnlinkAt(parentFd, temporary, 0);
        throw error;
    }

    internal static void DeleteMigrationEntry(string root, string relative, StorageFileEntry expected)
    {
        if (OperatingSystem.IsWindows())
        {
            StorageWindowsFileSystem.DeleteMigrationEntry(root, relative, expected);
            return;
        }

        var (parent, name) = SplitMigrationPath(relative);
        using var directory = OpenMigrationDirectory(root, parent);
        if (directory.IsInvalid) throw MigrationIo("A retiring entry has no verified parent.");
        var fd = directory.DangerousGetHandle().ToInt32();
        if (Stat(fd, name) is not { } item || Stat(fd, "") is not { } boundary
            || item.MountId != boundary.MountId || item.Device != boundary.Device
            || MacMounts()?.Contains(Path.Combine(MountPathPolicy.ResolveRealPath(root), relative)) != false
            || item.Device != expected.Device || item.Inode != expected.Inode
            || (expected.Directory ? (item.Mode & 0xf000) != 0x4000 :
                (item.Mode & 0xf000) != 0x8000 || item.Version != expected.Version || item.Size != expected.LogicalBytes))
            throw MigrationIo("A retiring entry changed before deletion.");
        if (UnlinkAt(fd, name, expected.Directory ? OperatingSystem.IsMacOS() ? 0x80 : 0x200 : 0) != 0)
            throw MigrationIo("Could not remove a verified migration entry.");
        FlushMigrationDirectory(directory);
    }

    internal static StorageMigrationAccess ReadMigrationAccess(string root, string relative, StorageFileEntry expected)
    {
        if (OperatingSystem.IsWindows()) return StorageWindowsFileSystem.ReadMigrationAccess(root, relative, expected);
        using var handle = OpenMigrationMetadata(root, relative, expected);
        if (handle.IsInvalid || Stat(handle.DangerousGetHandle().ToInt32(), "") is not { OwnerKnown: true } actual)
            throw MigrationIo("Could not read access restrictions of a verified migration entry.");
        var fd = handle.DangerousGetHandle().ToInt32();
        var hasUnsupportedAttributes = OperatingSystem.IsMacOS() ? DarwinHasExtendedAttributes(fd) : ListXattrLinux(fd, IntPtr.Zero, 0) != 0;
        // Do not silently discard ACLs, capabilities, labels, alternate resource forks or other extended state.
        // Darwin ACLs are independent from xattrs and need a separate query.
        if (hasUnsupportedAttributes || OperatingSystem.IsMacOS() && DarwinHasAcl(fd) || (actual.Mode & 0xe00) != 0)
            throw new AppLifecycleException("storage_migration_unsafe", "A storage entry has access or extended metadata that cannot be preserved by this migration.");
        return new(actual.Mode & 0x1ff, actual.User, actual.Group, null);
    }

    internal static void SetMigrationAccess(string root, string relative, StorageFileEntry expected, StorageMigrationAccess access,
        DateTime? modified = null)
    {
        if (OperatingSystem.IsWindows())
        {
            StorageWindowsFileSystem.SetMigrationAccess(root, relative, expected, access, modified);
            return;
        }

        // The destination namespace is exclusively owned by this transaction. Open its file before
        // applying a potentially read-only original mode, so the flush uses the still-open handle.
        using var handle = OpenMigrationMetadata(root, relative, expected);
        if (handle.IsInvalid || Stat(handle.DangerousGetHandle().ToInt32(), "") is not { OwnerKnown: true } actual)
            throw MigrationIo("Could not set access restrictions on a verified migration entry.");
        var fd = handle.DangerousGetHandle().ToInt32();
        if (modified is { } timestamp) File.SetLastWriteTimeUtc(handle, timestamp);
        if ((actual.User != access.User || actual.Group != access.Group) && Fchown(fd, access.User, access.Group) != 0
            || Fchmod(fd, access.Mode) != 0 || Fsync(fd) != 0)
            throw MigrationIo("The destination could not preserve the original access restrictions or data.");
    }

    internal static void FlushMigrationDirectory(string path)
    {
        if (OperatingSystem.IsWindows()) return; // Same-volume publication uses MOVEFILE_WRITE_THROUGH.
        using var directory = OpenMigrationDirectory(path, "");
        FlushMigrationDirectory(directory);
    }

    private static void FlushMigrationDirectory(SafeFileHandle directory)
    {
        if (directory.IsInvalid || Fsync(directory.DangerousGetHandle().ToInt32()) != 0)
            throw MigrationIo("The migration directory could not be flushed.");
    }

    private static bool DarwinHasExtendedAttributes(int fd)
    {
        var length = ListXattrDarwin(fd, null, 0, 0);
        if (length == 0) return false;
        if (length < 0 || length > 4096) return true;
        var names = new byte[(int)length];
        if (ListXattrDarwin(fd, names, (nuint)names.Length, 0) != length) return true;
        // This metadata is assigned by macOS on ordinary file creation and is associated with
        // the new inode. Leave the platform-assigned value alone on both the original and copy.
        return !names.AsSpan().SequenceEqual("com.apple.provenance\0"u8);
    }

    private static bool DarwinHasAcl(int fd)
    {
        // macOS reports ENOENT when no extended ACL exists.
        var acl = DarwinGetAcl(fd, 0x100);
        if (acl == IntPtr.Zero) return Marshal.GetLastPInvokeError() != 2;
        try { return DarwinGetAclEntry(acl, 0, out _) == 0; }
        finally { DarwinFreeAcl(acl); }
    }

    private static SafeFileHandle OpenMigrationMetadata(string root, string relative, StorageFileEntry expected)
    {
        SafeFileHandle handle;
        if (expected.Directory)
            handle = OpenMigrationDirectory(root, relative);
        else
        {
            var (parent, name) = SplitMigrationPath(relative);
            using var directory = OpenMigrationDirectory(root, parent);
            if (directory.IsInvalid || MacMounts()?.Contains(Path.Combine(MountPathPolicy.ResolveRealPath(root), relative)) != false)
                return new(new IntPtr(-1), false);
            var parentFd = directory.DangerousGetHandle().ToInt32();
            var fd = OpenAt(parentFd, name, NoFollow | CloseOnExec | NonBlocking);
            if (fd < 0) return new(new IntPtr(-1), false);
            handle = new(new IntPtr(fd), true);
            var item = Stat(fd, "");
            var boundary = Stat(parentFd, "");
            if (item is null || boundary is null || item.Value.MountId != boundary.Value.MountId
                || item.Value.Device != boundary.Value.Device)
            {
                handle.Dispose();
                return new(new IntPtr(-1), false);
            }
        }

        // Allocated blocks are a measurement, not custody evidence. APFS may change the
        // allocation while a newly restored file's name, version or content remain identical.
        if (!handle.IsInvalid && Stat(handle.DangerousGetHandle().ToInt32(), "") is { } actual
            && actual.Device == expected.Device && actual.Inode == expected.Inode
            && (expected.Directory ? (actual.Mode & 0xf000) == 0x4000 :
                (actual.Mode & 0xf000) == 0x8000 && actual.Size == expected.LogicalBytes
                && actual.Version == expected.Version && actual.Version is { Links: 1 }))
            return handle;

        handle.Dispose();
        return new(new IntPtr(-1), false);
    }

    private static SafeFileHandle OpenMigrationDirectory(string root, string relative)
    {
        if (relative.Length != 0 && !CoreDataPaths.TryResolveContainedRelativePath(root, relative, out _))
            return new(new IntPtr(-1), false);
        var fd = Open(root, DirectoryFlags);
        if (fd < 0) return new(new IntPtr(-1), false);
        try
        {
            if (relative.Length == 0) return Transfer();
            var boundary = Stat(fd, "");
            var mounts = MacMounts();
            if (boundary is null || mounts is null) return new(new IntPtr(-1), false);
            var canonical = MountPathPolicy.ResolveRealPath(root);
            foreach (var segment in relative.Split('/'))
            {
                canonical = Path.Combine(canonical, segment);
                if (mounts.Contains(canonical)) return new(new IntPtr(-1), false);
                var next = OpenAt(fd, segment, DirectoryFlags);
                if (next < 0) return new(new IntPtr(-1), false);
                Close(fd);
                fd = next;
                if (Stat(fd, "") is not { } item || item.Device != boundary.Value.Device || item.MountId != boundary.Value.MountId)
                    return new(new IntPtr(-1), false);
            }
            return Transfer();
        }
        finally { if (fd >= 0) Close(fd); }

        SafeFileHandle Transfer()
        {
            var handle = new SafeFileHandle(new IntPtr(fd), true);
            fd = -1;
            return handle;
        }
    }

    private static (string Parent, string Name) SplitMigrationPath(string relative)
    {
        if (!CoreDataPaths.TryResolveContainedRelativePath(Path.GetTempPath(), relative, out _))
            throw new AppLifecycleException("storage_migration_unsafe", "The migration path is not relative and contained.");
        var slash = relative.LastIndexOf('/');
        return slash < 0 ? ("", relative) : (relative[..slash], relative[(slash + 1)..]);
    }

    private static IOException MigrationIo(string message) => new(message, Marshal.GetLastPInvokeError());

    [DllImport("libc", EntryPoint = "renameat2", SetLastError = true)]
    private static extern int RenameAtLinux(int sourceFd, [MarshalAs(UnmanagedType.LPUTF8Str)] string source,
        int targetFd, [MarshalAs(UnmanagedType.LPUTF8Str)] string target, uint flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "renameatx_np", SetLastError = true)]
    private static extern int RenameAtDarwin(int sourceFd, [MarshalAs(UnmanagedType.LPUTF8Str)] string source,
        int targetFd, [MarshalAs(UnmanagedType.LPUTF8Str)] string target, uint flags);
    [DllImport("libSystem.B.dylib", EntryPoint = "mkostempsat_np", SetLastError = true)]
    private static extern int MkOstempsAtDarwin(int directory, [In, Out] byte[] template, int suffixLength, int flags);
    [DllImport("libc", EntryPoint = "openat", SetLastError = true)]
    private static extern int CreateAt(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, int flags, uint mode);
    [DllImport("libc", EntryPoint = "mkdirat", SetLastError = true)]
    private static extern int MkdirAt(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, uint mode);
    [DllImport("libc", EntryPoint = "unlinkat", SetLastError = true)]
    private static extern int UnlinkAt(int fd, [MarshalAs(UnmanagedType.LPUTF8Str)] string name, int flags);
    [DllImport("libc", EntryPoint = "fsync", SetLastError = true)] private static extern int Fsync(int fd);
    [DllImport("libc", EntryPoint = "fchmod", SetLastError = true)] private static extern int Fchmod(int fd, uint mode);
    [DllImport("libc", EntryPoint = "fchown", SetLastError = true)] private static extern int Fchown(int fd, uint owner, uint group);
    [DllImport("libc", EntryPoint = "flistxattr", SetLastError = true)]
    private static extern nint ListXattrLinux(int fd, IntPtr buffer, nuint bytes);
    [DllImport("libSystem.B.dylib", EntryPoint = "flistxattr", SetLastError = true)]
    private static extern nint ListXattrDarwin(int fd, [Out] byte[]? buffer, nuint bytes, int options);
    [DllImport("libSystem.B.dylib", EntryPoint = "acl_get_fd_np", SetLastError = true)]
    private static extern IntPtr DarwinGetAcl(int fd, int type);
    [DllImport("libSystem.B.dylib", EntryPoint = "acl_get_entry", SetLastError = true)]
    private static extern int DarwinGetAclEntry(IntPtr acl, int index, out IntPtr entry);
    [DllImport("libSystem.B.dylib", EntryPoint = "acl_free")] private static extern int DarwinFreeAcl(IntPtr acl);
}

internal sealed partial class StorageWindowsFileSystem
{
    internal static StorageFileEntry? ReadMigrationRoot(string path)
    {
        using var directory = Open(path, ReadAttributes);
        return !directory.IsInvalid && Read(directory) is { Directory: true, Reparse: false } metadata
            ? Entry("", metadata) with { Version = ReadVersion(directory, metadata) } : null;
    }

    internal static void RenameMigrationEntry(string root, string source, string target, StorageFileEntry expected)
    {
        WithMigrationParent(root, source, (fullSource, _) => WithMigrationParent(root, target, (fullTarget, _) =>
        {
            if (!SameMigrationEntry(root, source, expected)
                || !expected.Directory && expected.Version is not { Links: 1 }
                || !MoveMigrationDirectory(fullSource, fullTarget, 8)) // MOVEFILE_WRITE_THROUGH, no replace/copy
                throw new IOException("The migration rename could not be completed without replacement.", Marshal.GetLastPInvokeError());
        }));
    }

    internal static void CreateMigrationDirectory(string root, string parent, string name)
    {
        var relative = parent.Length == 0 ? name : parent + "/" + name;
        WithMigrationParent(root, relative, (path, _) =>
        {
            if (!CreateMigrationDirectoryNative(path, IntPtr.Zero))
                throw new IOException("The migration directory could not be created exclusively.", Marshal.GetLastPInvokeError());
        });
    }

    internal static FileStream CreateMigrationFile(string root, string relative)
    {
        FileStream? output = null;
        WithMigrationParent(root, relative, (path, _) => output = SecureFileSystem.CreatePrivateFile(path, FileMode.CreateNew));
        return output!;
    }

    internal static void DeleteMigrationEntry(string root, string relative, StorageFileEntry expected)
    {
        WithMigrationParent(root, relative, (path, _) =>
        {
            if (!SameMigrationEntry(root, relative, expected))
                throw new IOException("A retiring entry changed before deletion.");
            if (expected.Directory) Directory.Delete(path);
            else File.Delete(path);
        });
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    internal static StorageMigrationAccess ReadMigrationAccess(string root, string relative, StorageFileEntry expected)
    {
        string? acl = null;
        FileAttributes attributes = 0;
        WithMigrationParent(root, relative, (path, _) =>
        {
            using var handle = Open(path, ReadAttributes);
            if (handle.IsInvalid || !SameMigrationEntry(root, relative, expected))
                throw new IOException("A migration entry changed before reading access restrictions.");
            attributes = File.GetAttributes(path) & ~(FileAttributes.Directory | FileAttributes.Normal);
            const FileAttributes supported = FileAttributes.Hidden | FileAttributes.System
                | FileAttributes.Archive | FileAttributes.NotContentIndexed;
            if ((attributes & ~supported) != 0 || !expected.Directory && !HasOnlyPrimaryStream(path))
                throw new AppLifecycleException("storage_migration_unsafe", "A storage entry has attributes or additional streams that cannot be safely copied.");
            // Effective permissions depend on the destination directory. Capture the rules and
            // ownership; an ACL that cannot be reproduced exactly blocks publication.
            var security = expected.Directory
                ? (FileSystemSecurity)new DirectoryInfo(path).GetAccessControl(MigrationSecuritySections)
                : new FileInfo(path).GetAccessControl(MigrationSecuritySections);
            acl = security.GetSecurityDescriptorSddlForm(MigrationSecuritySections);
        });
        return new(0, 0, 0, acl, attributes);
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    internal static void SetMigrationAccess(string root, string relative, StorageFileEntry expected, StorageMigrationAccess access,
        DateTime? modified = null)
    {
        var previous = ReadMigrationAccess(root, relative, expected);
        if (previous == access && modified is null) return;
        WithMigrationParent(root, relative, (path, _) =>
        {
            using var handle = Open(path, ReadAttributes | 0x100); // FILE_WRITE_ATTRIBUTES
            if (handle.IsInvalid || !SameMigrationEntry(root, relative, expected))
                throw new IOException("A migration entry changed before setting access restrictions.");
            if (modified is { } timestamp) File.SetLastWriteTimeUtc(handle, timestamp);
            if (previous.Attributes != access.Attributes)
                File.SetAttributes(handle, access.Attributes == 0 ? FileAttributes.Normal : access.Attributes);
            if (previous.Acl == access.Acl) return;
            if (expected.Directory)
            {
                var security = new DirectorySecurity();
                security.SetSecurityDescriptorSddlForm(access.Acl!, MigrationSecuritySections);
                new DirectoryInfo(path).SetAccessControl(security);
            }
            else
            {
                var security = new FileSecurity();
                security.SetSecurityDescriptorSddlForm(access.Acl!, MigrationSecuritySections);
                new FileInfo(path).SetAccessControl(security);
            }
        });
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    private const AccessControlSections MigrationSecuritySections =
        AccessControlSections.Access | AccessControlSections.Owner | AccessControlSections.Group;

    private static bool SameMigrationEntry(string root, string relative, StorageFileEntry expected)
    {
        // Recheck against the lexical root with its own path spelling. Win32 calls below
        // the pinned parents still use the canonical path, including its verbatim prefix.
        var actual = StorageFileSystem.ReadManagedEntry(root, relative);
        return actual is not null && actual.Device == expected.Device && actual.Inode == expected.Inode
            && actual.InodeHigh == expected.InodeHigh && actual.Directory == expected.Directory
            && (expected.Directory || actual.Version == expected.Version && actual.LogicalBytes == expected.LogicalBytes);
    }

    private static void WithMigrationParent(string root, string relative, Action<string, SafeFileHandle> use)
    {
        if (!CoreDataPaths.TryResolveContainedRelativePath(root, relative, out _))
            throw new IOException("The migration path is not relative and contained.");
        var pinned = new List<SafeFileHandle>();
        try
        {
            var rootHandle = Open(Path.GetFullPath(root), ReadAttributes);
            pinned.Add(rootHandle);
            if (rootHandle.IsInvalid || Read(rootHandle) is not { Directory: true, Reparse: false } boundary
                || FinalPath(rootHandle) is not { } canonical)
                throw new IOException("A migration root is not a verified directory.");
            var segments = relative.Split('/');
            for (var index = 0; index < segments.Length - 1; index++)
            {
                canonical = Path.Combine(canonical, segments[index]);
                var handle = Open(canonical, ReadAttributes);
                pinned.Add(handle);
                if (handle.IsInvalid || Read(handle) is not { Directory: true, Reparse: false } item
                    || item.Volume != boundary.Volume || !SamePath(FinalPath(handle), canonical))
                    throw new IOException("A migration parent is not a verified directory.");
            }
            use(Path.Combine(canonical, segments[^1]), pinned[^1]);
        }
        finally { foreach (var handle in pinned) handle.Dispose(); }
    }

    private static bool HasOnlyPrimaryStream(string path)
    {
        var handle = FindFirstStream(path, 0, out var stream, 0);
        if (handle == new IntPtr(-1)) return false;
        try
        {
            return stream.Name == "::$DATA" && !FindNextStream(handle, out _)
                && Marshal.GetLastPInvokeError() == 38; // ERROR_HANDLE_EOF
        }
        finally { FindCloseStream(handle); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StreamData
    {
        public long Size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 296)] public string Name;
    }

    [DllImport("kernel32.dll", EntryPoint = "FindFirstStreamW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindFirstStream(string path, int level, out StreamData stream, uint flags);
    [DllImport("kernel32.dll", EntryPoint = "FindNextStreamW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FindNextStream(IntPtr handle, out StreamData stream);
    [DllImport("kernel32.dll", EntryPoint = "FindClose")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FindCloseStream(IntPtr handle);

    [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool MoveMigrationDirectory(string source, string target, uint flags);
    [DllImport("kernel32.dll", EntryPoint = "CreateDirectoryW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateMigrationDirectoryNative(string path, IntPtr security);
}
