using System.Buffers;
using System.Buffers.Binary;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record GroupedArchiveIndex(AppBackupScope Coverage, int Files, long Bytes, string Sha256);

internal static class GroupedBackup
{
    internal const string IndexName = "hosty-backup.json";

    internal sealed class Inventory : IDisposable
    {
        private readonly IncrementalHash hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        public long Bytes { get; private set; }
        public int Files { get; private set; }

        public void Add(string name, byte[]? digest, long size)
        {
            var label = Encoding.UTF8.GetBytes(name);
            Span<byte> header = stackalloc byte[12];
            BinaryPrimitives.WriteInt32BigEndian(header, label.Length);
            BinaryPrimitives.WriteInt64BigEndian(header[4..], size);
            hash.AppendData(header);
            hash.AppendData(label);
            if (digest is null) return;
            hash.AppendData(digest);
            Bytes = checked(Bytes + size);
            Files = checked(Files + 1);
        }

        public string Finish() => Convert.ToHexString(hash.GetHashAndReset());
        public void Dispose() => hash.Dispose();
    }

    internal static async Task<GroupedArchiveIndex> WriteAsync(CoreDataPaths paths, string id, DateTimeOffset installation, AppBackupScope coverage, Stream output, CancellationToken ct)
    {
        using var zip = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true);
        var index = await ReadInputsAsync(paths, id, installation, coverage, zip, ct);
        await using var entry = zip.CreateEntry(IndexName).Open();
        await JsonSerializer.SerializeAsync(entry, index, CoreJson.TypeInfo<GroupedArchiveIndex>(), ct);
        return index;
    }

    internal static async Task<string> HashAsync(CoreDataPaths paths, string id, DateTimeOffset installation, AppBackupScope coverage, CancellationToken ct)
        => (await ReadInputsAsync(paths, id, installation, coverage, null, ct)).Sha256;

    private static async Task<GroupedArchiveIndex> ReadInputsAsync(CoreDataPaths paths, string id, DateTimeOffset installation, AppBackupScope coverage, ZipArchive? zip, CancellationToken ct)
    {
        if (!coverage.IsValid() || coverage.Groups is not { } groups) throw Corrupt();
        var held = (await new StorageMigrationTransaction(paths).RetainedBackupPathsAsync(id, installation, ct)).ToHashSet(StringComparer.Ordinal);
        var fs = new GroupedStorageFiles(paths, id);
        using var inventory = new Inventory();
        var excluded = groups.SelectMany(g => g.Paths).ToHashSet(StringComparer.OrdinalIgnoreCase);
        fs.ValidateBindings(excluded.Concat(held));
        await Visit("data", "unclassified", skipBindings: true, top: true);
        foreach (var group in groups.Where(g => g.Backup == "include"))
            for (var i = 0; i < group.Paths.Length; i++)
                await Visit(group.Paths[i], $"groups/{group.Id}/{i}", skipBindings: false, top: true);
        return new(coverage, inventory.Files, inventory.Bytes, inventory.Finish());

        void StoreAccess(ZipArchiveEntry entry, string path, StorageFileEntry owned)
        {
            var (root, relative) = fs.Boundary(path);
            if (relative.Length == 0) return; // Managed tier roots retain their installed access.
            entry.Comment = CoreJson.Text(StorageFileSystem.ReadMigrationAccess(root, relative, owned));
        }

        async Task Visit(string path, string name, bool skipBindings, bool top)
        {
            ct.ThrowIfCancellationRequested();
            if (held.Contains(path) || skipBindings && excluded.Contains(path)) return;
            var entry = fs.Inspect(path);
            if (entry is null)
            {
                if (!top) throw Changed();
                return;
            }
            if (entry.Directory)
            {
                var directory = name + "/";
                if (zip is not null) StoreAccess(zip.CreateEntry(directory), path, entry);
                inventory.Add(directory, null, 0);
                foreach (var child in fs.Children(path))
                    await Visit(path + "/" + child, name + "/" + child, skipBindings, top: false);
            }
            else
            {
                if (top) throw Changed();
                await using var source = fs.Open(path, entry);
                var archived = zip?.CreateEntry(name, CompressionLevel.Optimal);
                if (archived is not null) StoreAccess(archived, path, entry);
                await using var destination = archived?.Open();
                var digest = await CopyAsync(source, destination, entry.LogicalBytes, ct);
                inventory.Add(name, digest, entry.LogicalBytes);
            }
            if (fs.Inspect(path) != entry) throw Changed();
        }
    }

    internal static async Task<byte[]> CopyAsync(Stream input, Stream? output, long length, CancellationToken ct)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = ArrayPool<byte>.Shared.Rent(81920);
        try
        {
            long read = 0;
            while (true)
            {
                var count = await input.ReadAsync(buffer.AsMemory(), ct);
                if (count == 0) break;
                read = checked(read + count);
                if (read > length) throw Corrupt();
                hash.AppendData(buffer, 0, count);
                if (output is not null) await output.WriteAsync(buffer.AsMemory(0, count), ct);
            }
            if (read != length) throw Corrupt();
            return hash.GetHashAndReset();
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
    }

    internal static AppLifecycleException Changed() => new("backup_group_path_changed", "A backup path changed, aliases another entry or crosses a private storage boundary.");
    internal static AppLifecycleException Corrupt() => new("backup_archive_corrupt", "The archive inventory, layout or payload failed verification.");
}

internal sealed class GroupedStorageFiles(CoreDataPaths paths, string id)
{
    internal readonly string AppRoot = CoreDataPaths.ResolveContainedPath(paths.AppsRoot, id);

    internal static void RequirePortable(string name)
    {
        if (name is "" or "." or ".." || name.Length > 255 || name[^1] is '.' or ' ' ||
            name.Any(c => char.IsControl(c) || "<>:\"/\\|?*".Contains(c)) ||
            System.Text.RegularExpressions.Regex.IsMatch(name, @"\A(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|\z)",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant))
            throw GroupedBackup.Changed();
    }

    internal string Resolve(string path)
    {
        if (!CoreDataPaths.TryResolveContainedRelativePath(AppRoot, path, out var result)) throw GroupedBackup.Changed();
        return result;
    }

    internal void ValidateBindings(IEnumerable<string> bindings)
    {
        foreach (var binding in bindings)
        {
            var path = "";
            foreach (var segment in binding.Split('/'))
            {
                if (path.Length != 0)
                {
                    if (Inspect(path) is null) break;
                    var names = Children(path);
                    CheckAliases(segment, names);
                    if (!names.Contains(segment, StringComparer.Ordinal)) break;
                }
                path = path.Length == 0 ? segment : path + "/" + segment;
            }
        }
    }

    internal static void CheckAliases(string path, IEnumerable<string> bindings)
    {
        var parts = path.Split('/');
        foreach (var binding in bindings)
        {
            var scope = binding.Split('/');
            for (var i = 0; i < Math.Min(parts.Length, scope.Length); i++)
            {
                if (parts[i] == scope[i]) continue;
                if (string.Equals(parts[i].Normalize(), scope[i].Normalize(), StringComparison.OrdinalIgnoreCase))
                    throw GroupedBackup.Changed();
                break;
            }
        }
    }

    internal StorageFileEntry? Inspect(string path)
    {
        var parts = path.Split('/');
        if (parts.Length > 256 || parts[0] is not ("cache" or "data")) throw GroupedBackup.Changed();
        foreach (var part in parts) RequirePortable(part);
        if (StorageFileSystem.ReadManagedEntry(paths.AppsRoot, id) is not { Directory: true }) throw GroupedBackup.Changed();
        if (CoreDataPaths.ContainsSymbolicLink(AppRoot, Resolve(path))) throw GroupedBackup.Changed();
        var (boundary, relative) = Boundary(path);
        var verified = relative.Length == 0 ? StorageFileSystem.ReadMigrationRoot(boundary) : StorageFileSystem.ReadManagedEntry(boundary, relative);
        if (verified is { } entry)
        {
            if (!entry.Directory && entry.Version?.Links != 1) throw GroupedBackup.Changed();
            return entry;
        }
        try { _ = File.GetAttributes(Resolve(path)); }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            if (parts.Length > 1 && Inspect(path[..path.LastIndexOf('/')]) is { Directory: false }) throw GroupedBackup.Changed();
            return null;
        }
        throw GroupedBackup.Changed();
    }

    internal void CreateDirectory(string path)
    {
        _ = Resolve(path);
        if (Inspect(path) is not null) throw GroupedBackup.Changed();
        var (root, relative) = Boundary(path);
        if (relative.Length == 0) StorageFileSystem.CreateMigrationDirectory(AppRoot, path, installDefaults: true);
        else StorageFileSystem.CreateMigrationDirectory(root, relative);
    }

    internal FileStream CreateFile(string path)
    {
        if (Inspect(path) is not null) throw GroupedBackup.Changed();
        var (root, relative) = Boundary(path);
        return StorageFileSystem.CreateMigrationFile(root, relative);
    }

    internal void Move(string from, string to, RestoreIdentity expected)
    {
        var entry = Inspect(from);
        if (RestoreIdentity.Of(entry) != expected || Inspect(to) is not null) throw GroupedBackup.Changed();
        var (root, relative) = Boundary(from);
        var (targetRoot, targetPath) = Boundary(to);
        if (root != targetRoot) throw GroupedBackup.Changed();
        StorageFileSystem.RenameMigrationEntry(root, relative, targetPath, entry!);
    }

    internal void CheckTree(string path, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (Inspect(path) is not { Directory: true }) return;
        foreach (var child in Children(path)) CheckTree(path + "/" + child, ct);
    }

    internal void Remove(string path, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (Inspect(path) is not { } item) return;
        if (item.Directory)
            foreach (var child in Children(path)) Remove(path + "/" + child, ct);
        var (root, relative) = Boundary(path);
        StorageFileSystem.DeleteMigrationEntry(root, relative, item);
    }

    internal (string Root, string Relative) Boundary(string path)
    {
        var parts = path.Split('/', 2);
        if (parts[0] is not ("data" or "cache")) throw GroupedBackup.Changed();
        return (Path.Combine(AppRoot, parts[0]), parts.Length == 1 ? "" : parts[1]);
    }

    internal FileStream Open(string path, StorageFileEntry expected)
    {
        var (root, relative) = Boundary(path);
        try { return StorageFileSystem.OpenManagedFile(root, relative, expected) ?? throw GroupedBackup.Changed(); }
        catch (IOException error) when ((error.HResult & 0xffff) is 11 or 32 or 33 or 35)
        { throw new AppLifecycleException("backup_source_busy", "A process still holds a grouped backup input."); }
    }

    internal string[] Children(string path)
    {
        if (Inspect(path) is not { Directory: true }) throw GroupedBackup.Changed();
        var names = Directory.EnumerateFileSystemEntries(Resolve(path)).Select(p => Path.GetFileName(p)!).Order(StringComparer.Ordinal).ToArray();
        ValidateNames(names);
        return names;
    }

    internal static void ValidateNames(IEnumerable<string> names)
    {
        var canonical = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var name in names)
        {
            RequirePortable(name);
            if (!canonical.Add(name.Normalize(NormalizationForm.FormC))) throw GroupedBackup.Changed();
        }
    }
}
