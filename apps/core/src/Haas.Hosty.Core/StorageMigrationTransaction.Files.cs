using System.Buffers;
using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed partial class StorageMigrationTransaction
{
    private static async Task<string> CopyAsync(Binding source, Binding target, StorageFileEntry[] entries,
        CancellationToken ct)
    {
        using var fingerprint = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = ArrayPool<byte>.Shared.Rent(128 * 1024);
        var directories = new List<(Binding Path, StorageMigrationAccess Access, DateTime Time)>();
        try
        {
            foreach (var entry in entries)
            {
                ct.ThrowIfCancellationRequested();
                var from = entry.RelativePath.Length == 0 ? source : source.Child(entry.RelativePath);
                var to = entry.RelativePath.Length == 0 ? target : target.Child(entry.RelativePath);
                var access = StorageFileSystem.ReadMigrationAccess(from.Root, from.Relative, WithBinding(entry, from));
                var timestamp = ModifiedUtc(entry);
                if (entry.Directory)
                {
                    if (entry.RelativePath.Length != 0)
                        StorageFileSystem.CreateMigrationDirectory(to.Root, to.Relative);
                    directories.Add((to, access, timestamp));
                    AppendEntry(fingerprint, entry, access, timestamp, []);
                    continue;
                }

                await using var original = Open(from, entry);
                await using var output = StorageFileSystem.CreateMigrationFile(to.Root, to.Relative);
                using var content = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                while (await original.ReadAsync(buffer.AsMemory(), ct) is var bytes && bytes > 0)
                {
                    content.AppendData(buffer.AsSpan(0, bytes));
                    await output.WriteAsync(buffer.AsMemory(0, bytes), ct);
                }
                if (output.Length != entry.LogicalBytes) throw Conflict("A source file changed while being copied.");
                output.Flush(flushToDisk: true);
                await output.DisposeAsync();
                ApplyAccess(to, access, timestamp);
                AppendEntry(fingerprint, entry, access, timestamp, content.GetHashAndReset());
            }
            foreach (var (directory, access, time) in directories.AsEnumerable().Reverse())
                ApplyAccess(directory, access, time);
            return Convert.ToHexStringLower(fingerprint.GetHashAndReset());
        }
        finally { ArrayPool<byte>.Shared.Return(buffer, clearArray: true); }
    }

    private static async Task<string> FingerprintAsync(Binding root, StorageFileEntry[] entries, CancellationToken ct)
    {
        using var fingerprint = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var entry in entries)
        {
            ct.ThrowIfCancellationRequested();
            var location = entry.RelativePath.Length == 0 ? root : root.Child(entry.RelativePath);
            var access = StorageFileSystem.ReadMigrationAccess(location.Root, location.Relative, WithBinding(entry, location));
            var timestamp = ModifiedUtc(entry);
            if (entry.Directory)
            {
                AppendEntry(fingerprint, entry, access, timestamp, []);
                continue;
            }
            await using var stream = Open(location, entry);
            var hash = await SHA256.HashDataAsync(stream, ct);
            if (Entry(location) != WithBinding(entry, location))
                throw Conflict("A storage file changed while being verified.");
            AppendEntry(fingerprint, entry, access, timestamp, hash);
        }
        return Convert.ToHexStringLower(fingerprint.GetHashAndReset());
    }

    private static void AppendEntry(IncrementalHash fingerprint, StorageFileEntry entry, StorageMigrationAccess access,
        DateTime timestamp, byte[] contents)
    {
        Append(Encoding.UTF8.GetBytes(entry.RelativePath));
        Append(JsonSerializer.SerializeToUtf8Bytes(access, StorageMigrationJson.Default.StorageMigrationAccess));
        Span<byte> metadata = stackalloc byte[17];
        metadata[0] = entry.Directory ? (byte)1 : (byte)0;
        BinaryPrimitives.WriteInt64LittleEndian(metadata[1..], entry.LogicalBytes);
        BinaryPrimitives.WriteInt64LittleEndian(metadata[9..], timestamp.Ticks);
        Append(metadata);
        Append(contents);

        void Append(ReadOnlySpan<byte> data)
        {
            Span<byte> length = stackalloc byte[4];
            BinaryPrimitives.WriteInt32LittleEndian(length, data.Length);
            fingerprint.AppendData(length);
            fingerprint.AppendData(data);
        }
    }

    private static void ApplyAccess(Binding target, StorageMigrationAccess access, DateTime timestamp)
    {
        var entry = Entry(target) ?? throw Unsafe("A staged storage entry disappeared.");
        StorageFileSystem.SetMigrationAccess(target.Root, target.Relative, entry, access, timestamp);
    }

    private static DateTime ModifiedUtc(StorageFileEntry entry)
    {
        var version = entry.Version ?? throw Unsafe("The filesystem could not verify a storage entry's modification time.");
        return OperatingSystem.IsWindows() ? DateTime.FromFileTimeUtc(version.Modified)
            : DateTimeOffset.FromUnixTimeSeconds(version.Modified).AddTicks(version.ModifiedSubsecond / 100).UtcDateTime;
    }

    private static FileStream Open(Binding binding, StorageFileEntry entry)
        => StorageFileSystem.OpenManagedFile(binding.Root, binding.Relative, WithBinding(entry, binding))
            ?? throw Conflict("A storage file changed before it could be opened.");

    private static StorageFileEntry WithBinding(StorageFileEntry entry, Binding binding)
        => entry with { RelativePath = binding.Relative };

    private static async Task<StorageFileEntry[]?> TryMatchAsync(Binding root, StorageFileEntry expected,
        string? fingerprint, CancellationToken ct)
    {
        try
        {
            var tree = ReadTree(root, expected, ct);
            return await FingerprintAsync(root, tree, ct) == fingerprint ? tree : null;
        }
        catch (Exception error) when (error is AppLifecycleException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private async Task<StorageMigrationJournal> ReapAsync(StorageMigrationJournal journal, Binding root,
        StorageFileEntry[] entries, CancellationToken ct)
    {
        journal = journal with { Reaping = new(root.Tier, root.Relative, entries) };
        await SaveAsync(journal, ct);
        return await FinishReapingAsync(journal, ct);
    }

    private async Task<StorageMigrationJournal> FinishReapingAsync(StorageMigrationJournal journal, CancellationToken ct)
    {
        if (journal.Reaping is not { } reaping) return journal;
        var root = Resolve(journal.AppId, reaping.Tier + "/" + reaping.Path);
        if (Entry(root) is { } actual)
        {
            var current = ReadTree(root, reaping.Entries[0], ct);
            var expected = reaping.Entries.ToDictionary(entry => entry.RelativePath, StringComparer.Ordinal);
            // A crash can have removed some entries. Every remaining entry still has to match
            // the exact durable removal list before another file is touched.
            if (current.Any(entry => !expected.TryGetValue(entry.RelativePath, out var item) || !SameForRemoval(item, entry)))
                throw Conflict("A private migration directory contains changed or unknown entries.");
            foreach (var entry in current.Reverse())
            {
                ct.ThrowIfCancellationRequested();
                var location = entry.RelativePath.Length == 0 ? root : root.Child(entry.RelativePath);
                StorageFileSystem.DeleteMigrationEntry(location.Root, location.Relative, WithBinding(entry, location));
            }
        }
        journal = journal with { Reaping = null };
        await SaveAsync(journal, ct);
        return journal;
    }

    private static bool SameForRemoval(StorageFileEntry expected, StorageFileEntry actual)
        => actual.Device == expected.Device && actual.Inode == expected.Inode && actual.InodeHigh == expected.InodeHigh
           && actual.Directory == expected.Directory
           && (actual.Directory || actual.Version == expected.Version && actual.LogicalBytes == expected.LogicalBytes);
}
