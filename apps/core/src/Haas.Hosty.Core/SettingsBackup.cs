using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace Haas.Hosty.Core;

internal sealed record SettingsBackupPolicy(string Mode, string[] Files)
{
    internal const string SettingsOnly = "settings-only";
    internal bool IsValid() => Mode == SettingsOnly && Files is [var file] && ValidFile(file);
    internal AppBackupScope Coverage() => new(1, Mode, Files);
    internal static bool Same(SettingsBackupPolicy? left, SettingsBackupPolicy? right)
        => left is null ? right is null : right is not null && left.Mode == right.Mode
            && left.Files is { } leftFiles && right.Files is { } rightFiles
            && leftFiles.SequenceEqual(rightFiles, StringComparer.Ordinal);

    private static bool ValidFile(string? file)
        => file is { Length: > 5 and <= 100 }
            && Regex.IsMatch(file, @"\A[a-z0-9][a-z0-9_-]*\.json\z", RegexOptions.CultureInvariant)
            && !Regex.IsMatch(file, @"\A(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.", RegexOptions.CultureInvariant);
}

internal static class SettingsBackup
{
    private const int MaximumBytes = 4 * 1024 * 1024;

    internal static async Task<int> WriteAsync(string appsRoot, string appId, AppBackupScope coverage, Stream stream, CancellationToken ct)
    {
        var file = FileName(coverage);
        var contents = await ReadAsync(appsRoot, appId, file, ct);
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true);
        if (contents is null) return 0;
        await using var entry = archive.CreateEntry(file, CompressionLevel.Optimal).Open();
        await entry.WriteAsync(contents, ct);
        return 1;
    }

    internal static async Task<string> HashAsync(string appsRoot, string appId, SettingsBackupPolicy policy, CancellationToken ct)
    {
        var file = FileName(policy.Coverage());
        var contents = await ReadAsync(appsRoot, appId, file, ct);
        return file + ":" + (contents is null ? "missing" : Convert.ToHexString(SHA256.HashData(contents)));
    }

    internal static async Task<byte[]?> ReadArchiveAsync(AppBackupRecord record, Stream payload, CancellationToken ct)
    {
        var file = FileName(record.Coverage!);
        // The compressed archive is also bounded before the ZIP reader walks its central directory.
        if (payload.Length > MaximumBytes + 64 * 1024)
            throw InvalidArchive();
        using var archive = new ZipArchive(payload, ZipArchiveMode.Read, leaveOpen: true);
        if (record.FileCount != archive.Entries.Count || archive.Entries.Count > 1) throw InvalidArchive();
        if (archive.Entries.Count == 0) return null;
        var entry = archive.Entries[0];
        if (!string.Equals(entry.FullName, file, StringComparison.Ordinal) || entry.Length > MaximumBytes
            || ((entry.ExternalAttributes >> 16) & 0xf000) is not (0 or 0x8000))
            throw InvalidArchive();
        await using var stream = entry.Open();
        return await ReadExactAsync(stream, checked((int)entry.Length), ct);
    }

    internal static async Task RestoreAsync(string appsRoot, string appId, AppBackupScope coverage, byte[]? contents, CancellationToken ct)
    {
        var name = FileName(coverage);
        var directory = ResolveRoot(appsRoot, appId, create: contents is not null);
        if (directory is null) return;
        var target = Path.Combine(directory, name);
        var current = Inspect(appsRoot, appId, target, name);
        if (contents is null)
        {
            ct.ThrowIfCancellationRequested();
            if (current is not null) File.Delete(target);
            return;
        }

        var staged = Path.Combine(directory, $".hosty-settings-restore-{Guid.NewGuid():N}.tmp");
        try
        {
            await using (var stream = SecureFileSystem.CreatePrivateFile(staged, FileMode.CreateNew))
            {
                await stream.WriteAsync(contents, ct);
                stream.Flush(flushToDisk: true);
            }
            ct.ThrowIfCancellationRequested();
            _ = Inspect(appsRoot, appId, target, name);
            File.Move(staged, target, overwrite: true);
        }
        finally { File.Delete(staged); }
    }

    private static async Task<byte[]?> ReadAsync(string appsRoot, string appId, string file, CancellationToken ct)
    {
        var directory = ResolveRoot(appsRoot, appId, create: false);
        if (directory is null) return null;
        var path = Path.Combine(directory, file);
        var entry = Inspect(appsRoot, appId, path, file);
        if (entry is null) return null;
        if (entry.LogicalBytes > MaximumBytes)
            throw new AppLifecycleException("backup_settings_too_large", $"The declared settings file '{file}' exceeds the backup size limit.");
        try
        {
            await using var stream = StorageFileSystem.OpenManagedFile(appsRoot, appId + "/data/" + file, entry)
                ?? throw InvalidPath();
            return await ReadExactAsync(stream, checked((int)entry.LogicalBytes), ct);
        }
        catch (IOException error) when ((error.HResult & 0xffff) is 11 or 32 or 33 or 35)
        { throw new AppLifecycleException("backup_source_busy", $"A process still holds '{file}'. Retry the backup after that process finishes."); }
    }

    private static async Task<byte[]> ReadExactAsync(Stream stream, int length, CancellationToken ct)
    {
        var bytes = new byte[length];
        await stream.ReadExactlyAsync(bytes, ct);
        if (stream.ReadByte() != -1) throw InvalidArchive();
        return bytes;
    }

    private static string? ResolveRoot(string appsRoot, string appId, bool create)
    {
        var app = CoreDataPaths.ResolveContainedPath(appsRoot, appId);
        var directory = Path.Combine(app, "data");
        if (CoreDataPaths.ContainsSymbolicLink(appsRoot, directory)) throw InvalidPath();
        if (!Directory.Exists(directory))
        {
            if (File.Exists(directory)) throw InvalidPath();
            if (!create) return null;
            if (StorageFileSystem.ReadManagedEntry(appsRoot, appId) is not { Directory: true }) throw InvalidPath();
            Directory.CreateDirectory(directory);
        }
        return StorageFileSystem.ReadManagedEntry(appsRoot, appId + "/data") is { Directory: true } ? directory : throw InvalidPath();
    }

    private static StorageFileEntry? Inspect(string appsRoot, string appId, string path, string file)
    {
        if (CoreDataPaths.ContainsSymbolicLink(appsRoot, path)) throw InvalidPath();
        try { _ = File.GetAttributes(path); }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return null; }
        return StorageFileSystem.ReadManagedEntry(appsRoot, appId + "/data/" + file) is { Directory: false } entry ? entry : throw InvalidPath();
    }

    private static string FileName(AppBackupScope coverage) => coverage.IsValid() ? coverage.Files[0] : throw InvalidArchive();
    private static AppLifecycleException InvalidPath() => new("backup_settings_path_invalid", "The declared settings path must be a regular file within the managed data directory.");
    private static AppLifecycleException InvalidArchive() => new("backup_archive_corrupt", "The settings archive does not match its declared coverage.");
}
