using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record AppBackupStoragePreview(string? PlanDigest, long EligibleBytes, long EligibleFiles, bool Partial);
internal sealed record AppBackupStorageApplyResult(string State, long RemovedBytes, long RemovedFiles, string? Reason = null);
internal sealed record AppBackupStorageIdentity(ulong Device, ulong Inode, ulong InodeHigh);
internal sealed record AppBackupStorageFile(AppBackupStorageIdentity Identity, long Bytes, StorageFileVersion Version)
{
    internal bool SameAfterRename(AppBackupStorageFile? actual) => actual is not null && actual.Identity == Identity
        && actual.Bytes == Bytes && actual.Version.Links == Version.Links && actual.Version.Modified == Version.Modified
        && actual.Version.ModifiedSubsecond == Version.ModifiedSubsecond;
}
internal sealed record AppBackupStoragePair(string BackupId, bool Settings, AppBackupStorageFile Archive, AppBackupStorageFile Metadata,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)] bool Grouped = false);
internal sealed record AppBackupStoragePlan(string AppId, string? InstallationId, AppBackupStorageIdentity Directory,
    AppBackupStoragePair[] Pairs);
internal sealed record AppBackupStorageProgress(AppBackupStoragePair Pair, string State = "pending",
    AppBackupStorageFile? DetachedArchive = null, AppBackupStorageFile? DetachedMetadata = null);
internal sealed record AppBackupStorageReceipt(Guid RequestId, string PlanDigest, string AppId, string? InstallationId,
    AppBackupStorageIdentity Directory, AppBackupStorageProgress[] Items);

internal sealed partial class AppBackupService
{
    private const int MaximumArchiveEntries = 4096;
    private const int MaximumArchivePairs = 512;
    private const int MaximumArchivePlans = 48;
    private const int MaximumArchiveReceipts = 64;
    private const int MaximumArchiveRecordBytes = 64 * 1024;
    private const int MaximumArchiveJournalBytes = 2 * 1024 * 1024;
    private static readonly TimeSpan ArchivePlanLifetime = TimeSpan.FromMinutes(30);

    internal Task<(string[] AppIds, bool Partial)> ListStorageArchiveOwnersAsync(CancellationToken ct)
    {
        if (!Directory.Exists(paths.BackupsRoot)) return Task.FromResult((Array.Empty<string>(), false));
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, "backups") is not { Directory: true })
            return Task.FromResult((Array.Empty<string>(), true));
        var owners = new List<string>();
        var partial = false;
        var directories = 0;
        var contents = 0;
        try
        {
            foreach (var root in Directory.EnumerateDirectories(paths.BackupsRoot))
            {
                ct.ThrowIfCancellationRequested();
                if (++directories > MaximumArchiveEntries || contents >= MaximumArchiveEntries * 2)
                {
                    partial = true;
                    break;
                }
                var id = Path.GetFileName(root);
                if (!ValidBackupStorageId(id, allowDots: true) || BackupDirectoryIdentity(id) is null)
                {
                    partial = true;
                    continue;
                }
                try
                {
                    foreach (var file in Directory.EnumerateFiles(root))
                    {
                        ct.ThrowIfCancellationRequested();
                        if (++contents > MaximumArchiveEntries * 2)
                        {
                            partial = true;
                            break;
                        }
                        if (Path.GetExtension(file) is not (".zip" or ".json" or SettingsArchiveExtension or SettingsMetadataExtension or GroupArchiveExtension or GroupMetadataExtension))
                            continue;
                        owners.Add(id);
                        break;
                    }
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { partial = true; }
                if (owners.Count <= MaximumArchivePairs) continue;
                partial = true;
                break;
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { partial = true; }
        return Task.FromResult((owners.Order(StringComparer.Ordinal).Take(MaximumArchivePairs).ToArray(), partial));
    }

    internal async Task<AppBackupStoragePreview> PreviewStorageArchivesAsync(string appId, string? installationId, CancellationToken ct)
    {
        EnsureSafeBackupStorageId(appId);
        var appLock = registry.OperationLock(appId);
        if (!await appLock.WaitAsync(0, ct)) throw StorageArchiveError("storage_backup_busy", "Another lifecycle operation is using these backups.");
        try
        {
            await RequireBackupInstallationAsync(appId, installationId, ct);
            var retention = retentionGates.GetOrAdd(appId, _ => new(1, 1));
            if (!await retention.WaitAsync(0, ct)) throw StorageArchiveError("storage_backup_busy", "Backup maintenance is already in progress.");
            try
            {
                var root = GetBackupRoot(appId);
                if (BackupDirectoryIdentity(appId) is not { } directory)
                {
                    if (PathAbsent(root)) return new(null, 0, 0, false);
                    throw StorageArchiveError("storage_backup_scope_unavailable", "The managed backup directory could not be verified.");
                }
                var (pairs, partial) = await BackupStorageSnapshotAsync(appId, root, ct);
                if (pairs.Length == 0) return new(null, 0, 0, partial);
                if (BackupDirectoryIdentity(appId) != directory)
                    throw StorageArchiveError("storage_backup_scope_unavailable", "The backup directory changed while it was being reviewed.");
                var plan = new AppBackupStoragePlan(appId, installationId, directory, pairs);
                var digest = BackupStorageDigest(plan);
                var journal = EnsureBackupStorageJournal(appId);
                var file = Path.Combine(journal, $"plan-{digest}.json");
                ReserveBackupPlan(journal, file, ct);
                await JsonStorage.WriteAsync(file, plan, restrictToOwner: true, ct);
                return new(digest, pairs.Sum(pair => pair.Archive.Bytes), pairs.Length, partial);
            }
            finally { retention.Release(); }
        }
        finally { appLock.Release(); }
    }

    internal async Task<AppBackupStorageApplyResult> ApplyStorageArchivesAsync(string appId, string? installationId,
        string planDigest, Guid requestId, Func<CancellationToken, Task> authorize, CancellationToken ct)
    {
        EnsureSafeBackupStorageId(appId);
        if (requestId == Guid.Empty || !ValidBackupDigest(planDigest))
            throw StorageArchiveError("storage_backup_preview_stale", "Use the exact backup review and a non-empty request ID.");
        var appLock = registry.OperationLock(appId);
        if (!await appLock.WaitAsync(0, ct)) return new("pending", 0, 0, "storage_backup_busy");
        try
        {
            await authorize(ct);
            await RequireBackupInstallationAsync(appId, installationId, ct);
            var retention = retentionGates.GetOrAdd(appId, _ => new(1, 1));
            if (!await retention.WaitAsync(0, ct)) return new("pending", 0, 0, "storage_backup_busy");
            try
            {
                var journal = EnsureBackupStorageJournal(appId);
                var receiptPath = Path.Combine(journal, $"apply-{requestId:N}.json");
                var receipt = await ReadBackupJournalAsync<AppBackupStorageReceipt>(receiptPath, ct);
                if (receipt is null)
                {
                    var planPath = Path.Combine(journal, $"plan-{planDigest}.json");
                    var saved = await ReadBackupJournalAsync<AppBackupStoragePlan>(planPath, ct);
                    if (saved is null || !WithinArchivePlanLifetime(planPath) || saved.AppId != appId
                        || saved.InstallationId != installationId || saved.Pairs is not { Length: > 0 and <= MaximumArchivePairs }
                        || BackupStorageDigest(saved) != planDigest)
                        throw StorageArchiveError("storage_backup_preview_stale", "The backup review is no longer available. Preview the archives again.");
                    await ReserveBackupReceiptAsync(journal, ct);
                    receipt = new(requestId, planDigest, appId, installationId, saved.Directory,
                        saved.Pairs.Select(pair => new AppBackupStorageProgress(pair)).ToArray());
                    await SaveBackupStorageReceiptAsync(receiptPath, receipt);
                }
                else if (receipt.RequestId != requestId || receipt.AppId != appId || receipt.InstallationId != installationId
                    || receipt.PlanDigest != planDigest || !MatchesBackupReview(receipt))
                    throw StorageArchiveError("storage_backup_request_conflict", "This request is bound to a different backup review.");

                var root = GetBackupRoot(appId);
                var started = System.Diagnostics.Stopwatch.GetTimestamp();
                for (var index = 0; index < receipt.Items.Length; index++)
                {
                    var item = receipt.Items[index];
                    if (item.State is "removed" or "skipped") continue;
                    if (System.Diagnostics.Stopwatch.GetElapsedTime(started) >= TimeSpan.FromSeconds(12)) break;
                    await authorize(ct);
                    if (BackupDirectoryIdentity(appId) != receipt.Directory)
                        throw StorageArchiveError("storage_backup_scope_unavailable", "The reviewed backup directory changed.");
                    try
                    {
                        await ApplyBackupStoragePairAsync(root, receiptPath, receipt, index, authorize, ct);
                    }
                    catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                    {
                        // The receipt and any detached files retain the exact scope on a Windows
                        // sharing violation or interrupted disk write. Independent pairs can finish.
                        logger?.LogDebug(error, "Storage backup cleanup is pending for {AppId}.", appId);
                    }
                }
                return BackupStorageResult(receipt);
            }
            finally { retention.Release(); }
        }
        finally { appLock.Release(); }
    }

    private async Task ApplyBackupStoragePairAsync(string root, string receiptPath, AppBackupStorageReceipt receipt, int index,
        Func<CancellationToken, Task> authorize, CancellationToken ct)
    {
        var before = receipt.Items[index];
        var pair = before.Pair;
        var archive = Path.Combine(root, pair.BackupId + (pair.Grouped ? GroupArchiveExtension : pair.Settings ? SettingsArchiveExtension : ".zip"));
        var metadata = Path.Combine(root, pair.BackupId + (pair.Grouped ? GroupMetadataExtension : pair.Settings ? SettingsMetadataExtension : ".json"));
        var prefix = Path.Combine(root, $".storage-cleanup-{receipt.RequestId:N}-{index}");
        var detachedArchive = prefix + "-archive";
        var detachedMetadata = prefix + "-metadata";

        if (before.State == "pending")
        {
            var archiveVersion = FindBackupStorageFile(archive);
            var metadataVersion = FindBackupStorageFile(metadata);
            var heldArchive = DetachedFile(detachedArchive, pair.Archive);
            var heldMetadata = DetachedFile(detachedMetadata, pair.Metadata);
            var sameArchive = heldArchive is not null || archiveVersion == pair.Archive;
            var sameMetadata = heldMetadata is not null || metadataVersion == pair.Metadata;
            if (!sameArchive || !sameMetadata)
            {
                RestoreReviewedFile(heldArchive, detachedArchive, archive);
                RestoreReviewedFile(heldMetadata, detachedMetadata, metadata);
                await SetProgressAsync(before with { State = "skipped" });
                return;
            }
            // Recheck the exact record and archive before each rename. The durable pending receipt
            // assigns these two no-overwrite staging names even if Core exits between the renames.
            // Detach metadata first. If Core restarts before the second rename, scheduled
            // retention sees the archive as an orphan and keeps it for explicit review.
            heldMetadata ??= MoveReviewedFile(metadata, detachedMetadata, pair.Metadata);
            heldArchive ??= MoveReviewedFile(archive, detachedArchive, pair.Archive);
            before = before with { State = "detached", DetachedArchive = heldArchive, DetachedMetadata = heldMetadata };
            await SetProgressAsync(before);
        }

        await authorize(ct);
        RequireUnchangedDetachedFile(detachedArchive, before.DetachedArchive);
        RequireUnchangedDetachedFile(detachedMetadata, before.DetachedMetadata);
        // A detached receipt is durable before these unlinks. An absent staging file therefore
        // means this request already reclaimed it. Newly created canonical files are unrelated.
        File.Delete(detachedArchive);
        File.Delete(detachedMetadata);
        await SetProgressAsync(before with { State = "removed" });

        async Task SetProgressAsync(AppBackupStorageProgress next)
        {
            var previous = receipt.Items[index];
            receipt.Items[index] = next;
            try { await SaveBackupStorageReceiptAsync(receiptPath, receipt); }
            catch { receipt.Items[index] = previous; throw; }
        }
    }

    private async Task<(AppBackupStoragePair[] Pairs, bool Partial)> BackupStorageSnapshotAsync(string appId, string root, CancellationToken ct)
    {
        var entries = Directory.EnumerateFileSystemEntries(root).Take(MaximumArchiveEntries + 1).Order(StringComparer.Ordinal).ToArray();
        var pairs = new List<AppBackupStoragePair>();
        var recognizedArchives = new HashSet<string>(StringComparer.Ordinal);
        var partial = entries.Length > MaximumArchiveEntries;
        foreach (var metadataPath in entries.Take(MaximumArchiveEntries))
        {
            ct.ThrowIfCancellationRequested();
            if (Path.GetExtension(metadataPath) is not (".json" or SettingsMetadataExtension or GroupMetadataExtension)) continue;
            var id = Path.GetFileNameWithoutExtension(metadataPath);
            if (pairs.Count == MaximumArchivePairs || !ValidBackupStorageId(id, allowDots: true)
                || FindBackupStorageFile(metadataPath) is not { Bytes: > 0 and <= MaximumArchiveRecordBytes } metadataVersion)
            {
                partial = true;
                continue;
            }
            var extension = Path.GetExtension(metadataPath);
            var settings = extension == SettingsMetadataExtension;
            if (new[] { ".json", SettingsMetadataExtension, GroupMetadataExtension }.Any(other => other != extension && !PathAbsent(Path.Combine(root, id + other))))
            {
                partial = true;
                continue;
            }

            var metadata = await ReadReviewedBackupMetadataAsync(metadataPath, metadataVersion, ct);
            if (metadata is null || metadata.AppId != appId || metadata.BackupId != id || string.IsNullOrWhiteSpace(metadata.Reason)
                || metadata.Coverage is { } coverage && !coverage.IsValid() || MetadataExtension(metadata.Coverage) != extension
                || !ValidBackupDigest(metadata.ArchiveSha256))
            {
                partial = true;
                continue;
            }
            var archivePath = ArchivePath(root, id, metadata.Coverage);
            var samePath = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            if (!string.Equals(archivePath, metadata.ArchivePath, samePath)
                || FindBackupStorageFile(archivePath) is not { } archiveVersion || archiveVersion.Bytes != metadata.ArchiveSize)
            {
                partial = true;
                continue;
            }
            recognizedArchives.Add(archivePath);
            pairs.Add(new(id, settings, archiveVersion, metadataVersion, extension == GroupMetadataExtension));
        }

        // Standalone ZIPs and damaged metadata remain for the backup owner's existing recovery tools.
        partial |= entries.Any(file => (Path.GetExtension(file) is ".zip" or SettingsArchiveExtension or GroupArchiveExtension)
            && !recognizedArchives.Contains(file));
        return (pairs.ToArray(), partial);
    }

    private async Task<AppBackupRecord?> ReadReviewedBackupMetadataAsync(string file, AppBackupStorageFile version, CancellationToken ct)
    {
        try
        {
            var relative = BackupStorageRelative(file);
            if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, relative) is not { } current
                || ToBackupStorageFile(current) != version) return null;
            await using var stream = StorageFileSystem.OpenManagedFile(paths.DataRoot, relative, current);
            if (stream is null) return null;
            var record = await JsonSerializer.DeserializeAsync(stream, CoreJsonSerializerContext.Default.AppBackupRecord, ct);
            return FindBackupStorageFile(file) == version ? record : null;
        }
        catch (Exception error) when (error is JsonException or IOException or UnauthorizedAccessException) { return null; }
    }

    private AppBackupStorageFile? FindBackupStorageFile(string file)
        => ToBackupStorageFile(StorageFileSystem.ReadManagedEntry(paths.DataRoot, BackupStorageRelative(file)));

    private static AppBackupStorageFile? ToBackupStorageFile(StorageFileEntry? entry)
        => entry is { Directory: false, Version: { Links: 1 } version }
            ? new(new(entry.Device, entry.Inode, entry.InodeHigh), entry.LogicalBytes, version) : null;

    private AppBackupStorageIdentity? BackupDirectoryIdentity(string appId)
        => StorageFileSystem.ReadManagedEntry(paths.DataRoot, "backups/" + appId) is { Directory: true } entry
            ? new(entry.Device, entry.Inode, entry.InodeHigh) : null;

    private string BackupStorageRelative(string absolute)
        => Path.GetRelativePath(paths.DataRoot, absolute).Replace(Path.DirectorySeparatorChar, '/');

    private AppBackupStorageFile? DetachedFile(string path, AppBackupStorageFile expected)
    {
        if (PathAbsent(path)) return null;
        var actual = FindBackupStorageFile(path);
        return expected.SameAfterRename(actual) ? actual : throw new IOException("Backup cleanup staging identity changed.");
    }

    private AppBackupStorageFile MoveReviewedFile(string source, string target, AppBackupStorageFile expected)
    {
        if (FindBackupStorageFile(source) != expected || !PathAbsent(target))
            throw new IOException("The reviewed backup file changed before staging.");
        File.Move(source, target);
        if (DetachedFile(target, expected) is { } detached) return detached;
        throw new IOException("The reviewed backup file could not be verified after staging.");
    }

    private static void RestoreReviewedFile(AppBackupStorageFile? staged, string stage, string target)
    {
        if (staged is null) return;
        if (!PathAbsent(target)) throw new IOException("A replacement prevents returning the staged backup.");
        File.Move(stage, target);
    }

    private void RequireUnchangedDetachedFile(string path, AppBackupStorageFile? expected)
    {
        if (!PathAbsent(path) && (expected is null || FindBackupStorageFile(path) != expected))
            throw new IOException("A staged backup file changed before removal.");
    }

    private async Task RequireBackupInstallationAsync(string appId, string? installationId, CancellationToken ct)
    {
        var current = await registry.GetAppAsync(appId, ct);
        if ((current is null ? null : PanelIdentity.Installation(current)) != installationId)
            throw StorageArchiveError("storage_backup_installation_changed", "The backup belongs to a changed installation scope. Preview again.");
    }

    private string EnsureBackupStorageJournal(string appId)
    {
        var directory = Path.Combine(paths.CoreRoot, "storage-backup-archives", appId);
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, directory)
            || StorageFileSystem.ReadManagedEntry(paths.DataRoot, "core") is not { Directory: true })
            throw StorageArchiveError("storage_backup_scope_unavailable", "The backup cleanup journal could not be verified.");
        SecureFileSystem.EnsurePrivateDirectory(directory);
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, BackupStorageRelative(directory)) is not { Directory: true })
            throw StorageArchiveError("storage_backup_scope_unavailable", "The backup cleanup journal could not be verified.");
        return directory;
    }

    private async Task<T?> ReadBackupJournalAsync<T>(string file, CancellationToken ct) where T : class
    {
        if (PathAbsent(file)) return null;
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, BackupStorageRelative(file)) is not
            { Directory: false, Version.Links: 1, LogicalBytes: > 0 and <= MaximumArchiveJournalBytes } entry)
            throw new IOException("The backup cleanup journal entry is unavailable.");
        await using var input = StorageFileSystem.OpenManagedFile(paths.DataRoot, BackupStorageRelative(file), entry);
        if (input is null) throw new IOException("The backup cleanup journal changed.");
        return await JsonSerializer.DeserializeAsync(input, CoreJson.TypeInfo<T>(), ct);
    }

    private Task SaveBackupStorageReceiptAsync(string file, AppBackupStorageReceipt receipt)
        => JsonStorage.WriteAsync(file, receipt, restrictToOwner: true, CancellationToken.None);

    private bool WithinArchivePlanLifetime(string file)
        => File.GetLastWriteTimeUtc(file) + ArchivePlanLifetime >= DateTime.UtcNow;

    private void ReserveBackupPlan(string directory, string destination, CancellationToken ct)
    {
        var plans = Directory.EnumerateFiles(directory, "plan-*.json").Take(MaximumArchivePlans + 1).ToArray();
        foreach (var file in plans)
        {
            ct.ThrowIfCancellationRequested();
            if (IsBackupJournalFile(file, "plan-") && !WithinArchivePlanLifetime(file)) File.Delete(file);
        }
        if (!PathAbsent(destination))
        {
            if (!IsBackupJournalFile(destination, "plan-")) throw new IOException("The backup cleanup plan destination changed.");
            return;
        }
        if (plans.Count(File.Exists) >= MaximumArchivePlans)
            throw StorageArchiveError("storage_backup_busy", "Too many current backup reviews. Retry once a review expires.");
    }

    private async Task ReserveBackupReceiptAsync(string directory, CancellationToken ct)
    {
        var receipts = Directory.EnumerateFiles(directory, "apply-*.json").Take(MaximumArchiveReceipts + 1).ToArray();
        if (receipts.Length < MaximumArchiveReceipts) return;
        foreach (var file in receipts.OrderBy(File.GetLastWriteTimeUtc))
        {
            if (!IsBackupJournalFile(file, "apply-")) continue;
            var receipt = await ReadBackupJournalAsync<AppBackupStorageReceipt>(file, ct);
            if (receipt is null || receipt.Items.Any(item => item.State is not ("removed" or "skipped"))) continue;
            File.Delete(file);
            return;
        }
        throw StorageArchiveError("storage_backup_busy", "Pending backup cleanup requests must finish before starting another.");
    }

    private bool IsBackupJournalFile(string path, string prefix)
    {
        var name = Path.GetFileNameWithoutExtension(path);
        var id = name.AsSpan(prefix.Length);
        return (prefix == "plan-" ? ValidBackupDigest(id.ToString()) : Guid.TryParseExact(id, "N", out _))
            && FindBackupStorageFile(path) is not null;
    }

    private static bool PathAbsent(string file)
    {
        try { _ = File.GetAttributes(file); return false; }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return true; }
    }

    private static bool MatchesBackupReview(AppBackupStorageReceipt receipt)
    {
        if (receipt.Items is not { Length: > 0 and <= MaximumArchivePairs }
            || receipt.Items.Any(item => item is not { Pair: not null }
                || item.State is not ("pending" or "detached" or "removed" or "skipped")))
            return false;
        var plan = new AppBackupStoragePlan(receipt.AppId, receipt.InstallationId, receipt.Directory,
            receipt.Items.Select(item => item.Pair).ToArray());
        return BackupStorageDigest(plan) == receipt.PlanDigest
            && receipt.Items.Where(item => item.State is "detached" or "removed").All(item =>
                item.Pair.Archive.SameAfterRename(item.DetachedArchive) && item.Pair.Metadata.SameAfterRename(item.DetachedMetadata));
    }

    private static AppBackupStorageApplyResult BackupStorageResult(AppBackupStorageReceipt receipt)
    {
        var removed = receipt.Items.Where(item => item.State == "removed").ToArray();
        var bytes = removed.Sum(item => item.Pair.Archive.Bytes);
        if (receipt.Items.Any(item => item.State is not ("removed" or "skipped"))) return new("pending", bytes, removed.Length, "storage_backup_busy");
        return receipt.Items.Any(item => item.State == "skipped")
            ? new("skipped", bytes, removed.Length, "storage_backup_eligibility_changed") : new("completed", bytes, removed.Length);
    }

    private static string BackupStorageDigest(AppBackupStoragePlan plan)
        => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(CoreJson.Text(plan))));

    private static bool ValidBackupDigest(string? digest) => digest is { Length: 64 } && digest.All(Uri.IsHexDigit);

    private static bool ValidBackupStorageId(string id, bool allowDots)
        => id is { Length: > 0 and <= 180 } && !id.EndsWith('.') && char.IsAsciiLetterOrDigit(id[0])
            && id.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_' || allowDots && character == '.');

    private static void EnsureSafeBackupStorageId(string appId)
    {
        if (!ValidBackupStorageId(appId, allowDots: true))
            throw StorageArchiveError("storage_backup_scope_unavailable", "The backup owner scope is unavailable.");
    }

    private static AppLifecycleException StorageArchiveError(string code, string message) => new(code, message);
}
