using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Haas.Hosty.Launch;
using Haas.Hosty.Releases;

namespace Haas.Hosty.Core;

internal sealed record CoreStorageCleanupPreviewRequest(string[] Groups);
internal sealed record CoreStorageCleanupApplyRequest(Guid RequestId, string[] Groups, string PlanDigest);
internal sealed record CoreStorageCleanupItem(string Group, string RelativePath, string State, string Reason, long? LogicalBytes, long? LogicalFiles = null);
internal sealed record CoreStorageCleanupPreview(string Owner, string[] Groups, string PlanDigest, CoreStorageCleanupItem[] Items, bool Partial);
internal sealed record CoreStorageCleanupResult(string Owner, Guid RequestId, string State, CoreStorageCleanupItem[] Items);
internal sealed record CoreStorageCleanupCandidate(string Group, string RelativePath, string Fingerprint, ulong Device, ulong Inode,
    ulong InodeHigh, long LogicalBytes, string[] Hashes, long LogicalFiles = 0, string State = "pending", string Reason = "awaiting-cleanup");
internal sealed record CoreStorageCleanupReceipt(Guid RequestId, string Principal, string[] Groups, string PlanDigest,
    DateTimeOffset CreatedAt, CoreStorageCleanupCandidate[] Candidates, bool Completed = false);
internal sealed record CoreStorageCleanupSeed(string Owner, string[] Groups, CoreStorageCleanupCandidate[] Candidates);

internal sealed class CoreStorageCleanup(CoreDataPaths paths, IClock clock, StorageUsageService storage, AuditStore audit)
{
    private const string Owner = "hosty:core";
    private const string Executables = "executables";
    private const string Generations = "generations";
    private const int MaximumCandidates = 16;
    private const int MaximumReceipts = 128;
    private const int MaximumTreeEntries = 20_000;
    private const long MaximumExecutableBytes = 256L * 1024 * 1024;
    private string DirectoryPath => Path.Combine(paths.CoreRoot, "storage-cleanup");

    internal CoreStorageCleanupPreview Preview(string[] groups, string? configuredCli, CancellationToken ct)
        => Plan(NormalizeGroups(groups), configuredCli, ct).Preview;

    internal async Task<CoreStorageCleanupResult> ApplyAsync(CoreStorageCleanupApplyRequest input, string principal,
        string actorId, string? configuredCli, Func<CancellationToken, Task<bool>> stillAuthorized, CancellationToken ct)
    {
        var groups = NormalizeGroups(input.Groups);
        if (input.RequestId == Guid.Empty || input.PlanDigest is not { Length: 64 } || !input.PlanDigest.All(Uri.IsHexDigit))
            throw Failure("storage_cleanup_invalid", "Use a request UUID and the exact cleanup preview digest.", 400);
        EnsureLockPath(Path.Combine(paths.CoreRoot, "run", "launch.lock"));
        var targets = ResolveTargets(configuredCli);
        var executableScope = groups.Contains(Executables) && ManagedTargets(targets);
        if (executableScope) EnsureLockPath(targets.Cli + ".update.lock");
        try
        {
            // Keep exactly the same lock order as the platform updater and retain both through execution.
            using var executableLock = executableScope ? PlatformUpdateTransaction.LockExecutable(targets.Cli) : null;
            using var launchLock = CoreLaunchFiles.Lock(paths.DataRoot);
            RequireAuthority(await stillAuthorized(ct));
            EnsureReceiptDirectory();
            var receipt = await ReadReceiptAsync(input.RequestId, ct);

            if (receipt is not null)
            {
                if (receipt.Principal != principal || receipt.PlanDigest != input.PlanDigest || !receipt.Groups.SequenceEqual(groups))
                    throw Failure("storage_cleanup_request_conflict", "The request is bound to a different principal or preview.");
                if (receipt.Completed) return Result(receipt);
            }

            // This also performs the same bounded publication of stale helper recovery as a launch.
            // An active or uncertain update, restore or workspace handover fences this operation.
            CoreLaunchFiles.AssertNoPendingOperations(paths.DataRoot);
            var plan = Plan(groups, configuredCli, ct);
            if (receipt is null)
            {
                if (plan.Preview.PlanDigest != input.PlanDigest)
                    throw Failure("storage_cleanup_preview_stale", "The exact cleanup candidates changed. Request a new preview.");
                await ReserveReceiptAsync(ct);
                receipt = new(input.RequestId, principal, groups, input.PlanDigest, clock.UtcNow, plan.Candidates);
                await SaveAsync(receipt);
            }

            var verifiedHashes = executableScope && ExecutableAuthority(targets)
                ? PlatformUpdateArtifacts.RemovalHashes(paths.DataRoot, targets.Cli, targets.Core, verifyRecovery: true, new(), ManagedFile)
                : new Dictionary<string, string[]>();
            var current = plan.Candidates.ToDictionary(item => item.RelativePath, StringComparer.Ordinal);
            var changed = false;
            try
            {
                for (var index = 0; index < receipt.Candidates.Length; index++)
                {
                    ct.ThrowIfCancellationRequested();
                    RequireAuthority(await stillAuthorized(ct));
                    var candidate = receipt.Candidates[index];
                    if (candidate.State != "pending") continue;

                    var quarantine = QuarantinePath(receipt.RequestId, index);
                    var source = Resolve(candidate.RelativePath);
                    if (candidate.Group == Executables && (!executableScope || !ExecutableAuthority(targets)))
                    {
                        // Retain any quarantined bytes until the same shared executable authority returns.
                        receipt.Candidates[index] = File.Exists(quarantine)
                            ? candidate with { Reason = "shared-executable-unavailable" }
                            : candidate with { State = "skipped", Reason = "shared-executable-unavailable" };
                    }
                    else if (File.Exists(quarantine) || Directory.Exists(quarantine))
                    {
                        receipt.Candidates[index] = RemoveQuarantined(candidate, quarantine, verifyExecutable: true, ct);
                    }
                    else if (!current.TryGetValue(candidate.RelativePath, out var present) || !SameCandidate(candidate, present)
                        || !SameIdentity(candidate, StorageFileSystem.ReadManagedEntry(paths.DataRoot, candidate.RelativePath))
                        || candidate.Group == Executables && !CanRemoveExecutable(candidate, source, verifiedHashes))
                    {
                        receipt.Candidates[index] = candidate with { State = "skipped", Reason = "eligibility-changed" };
                    }
                    else
                    {
                        try
                        {
                            if (candidate.Group == Generations) Directory.Move(source, quarantine);
                            else File.Move(source, quarantine);
                            changed = true;
                            receipt.Candidates[index] = RemoveQuarantined(candidate, quarantine, verifyExecutable: false, ct);
                        }
                        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                        {
                            // The source or quarantine can be held open on Windows. Keep the same
                            // request available for retry and check exact evidence again.
                            receipt.Candidates[index] = candidate with { Reason = "locked-or-unavailable" };
                        }
                    }
                    changed |= receipt.Candidates[index].State == "removed";
                    await SaveAsync(receipt);
                }

                if (receipt.Candidates.All(candidate => candidate.State != "pending"))
                {
                    receipt = receipt with { Completed = true };
                    await SaveAsync(receipt);
                    await audit.AppendAsync(new(Guid.NewGuid().ToString("N"), "storage.cleanup.core",
                        "core.storage", Owner, "completed", actorId, clock.UtcNow,
                        new Dictionary<string, string>
                        {
                            ["requestId"] = receipt.RequestId.ToString("D"),
                            ["removed"] = receipt.Candidates.Count(candidate => candidate.State == "removed").ToString(CultureInfo.InvariantCulture),
                            ["skipped"] = receipt.Candidates.Count(candidate => candidate.State == "skipped").ToString(CultureInfo.InvariantCulture),
                        }), CancellationToken.None);
                }
                return Result(receipt);
            }
            finally
            {
                if (changed) storage.StorageChanged();
            }
        }
        catch (CoreProviderException) { throw; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidOperationException or System.Text.Json.JsonException)
        {
            throw Failure("storage_cleanup_busy", "The Core storage owner is busy or its retained evidence is unavailable. Retry with the same request ID.");
        }
    }

    private (CoreStorageCleanupPreview Preview, CoreStorageCleanupCandidate[] Candidates) Plan(string[] groups,
        string? configuredCli, CancellationToken ct)
    {
        var inspection = CoreStorageArtifactInspection.Read(paths, configuredCli);
        var targets = ResolveTargets(configuredCli);
        var candidates = new List<CoreStorageCleanupCandidate>();
        var items = new List<CoreStorageCleanupItem>();
        var partial = inspection.Partial;
        var entriesLeft = MaximumTreeEntries;
        var hashBytesLeft = 1024L * 1024 * 1024;
        var hashes = groups.Contains(Executables) && ManagedTargets(targets) && ExecutableAuthority(targets)
            ? PlatformUpdateArtifacts.RemovalHashes(paths.DataRoot, targets.Cli, targets.Core, verifyRecovery: false, new(), ManagedFile)
            : new Dictionary<string, string[]>();

        foreach (var evidence in inspection.Items)
        {
            ct.ThrowIfCancellationRequested();
            var group = evidence.Kind == "generation" ? Generations : Executables;
            if (!groups.Contains(group)) continue;
            if (evidence.State != "candidate")
            {
                items.Add(new(group, evidence.RelativePath, evidence.State, evidence.Reason, evidence.LogicalBytes));
                continue;
            }
            if (candidates.Count >= MaximumCandidates || entriesLeft <= 0)
            {
                partial = true;
                items.Add(new(group, evidence.RelativePath, "protected", "batch-limit", evidence.LogicalBytes));
                continue;
            }
            var entry = StorageFileSystem.ReadManagedEntry(paths.DataRoot, evidence.RelativePath);
            var path = Resolve(evidence.RelativePath);
            string[] expected = [];
            if (entry is null || (group == Generations) != entry.Directory || group == Executables
                && (!hashes.TryGetValue(path, out expected!) || entry.LogicalBytes > MaximumExecutableBytes))
            {
                items.Add(new(group, evidence.RelativePath, "unknown", "cleanup-evidence-unavailable", evidence.LogicalBytes));
                continue;
            }
            if (group == Executables && entry.LogicalBytes > hashBytesLeft)
            {
                partial = true;
                items.Add(new(group, evidence.RelativePath, "protected", "batch-limit", entry.LogicalBytes));
                continue;
            }
            if (!Measure(path, entry, group, ref entriesLeft, ct, out var fingerprint, out var bytes, out var files))
            {
                items.Add(new(group, evidence.RelativePath, "unknown", "content-unverified", evidence.LogicalBytes));
                continue;
            }
            if (group == Executables) hashBytesLeft -= entry.LogicalBytes;
            candidates.Add(new(group, evidence.RelativePath, fingerprint, entry.Device, entry.Inode, entry.InodeHigh, bytes, expected, files));
            items.Add(new(group, evidence.RelativePath, "candidate", evidence.Reason, bytes, files));
        }
        var exact = candidates.ToArray();
        var digest = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(CoreJson.Text(new CoreStorageCleanupSeed(Owner, groups, exact)))));
        return (new(Owner, groups, digest, items.ToArray(), partial), exact);
    }

    private static bool Measure(string path, StorageFileEntry entry, string group, ref int entriesLeft, CancellationToken ct,
        out string digest, out long bytes, out long files)
    {
        digest = "";
        bytes = 0;
        files = 0;
        if (group == Executables)
        {
            bytes = entry.LogicalBytes;
            files = 1;
            digest = File.GetLastWriteTimeUtc(path).Ticks.ToString(CultureInfo.InvariantCulture);
            return true;
        }
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var item in new StorageFileSystem().Walk(path, ct))
        {
            if (--entriesLeft < 0 || item.SymbolicLink || item.Mount || item.Error is not null
                || item.RelativePath.Length == 0 && !SameIdentity(entry, item)) return false;
            var certificate = FormattableString.Invariant($"{item.RelativePath}\0{item.Device}\0{item.Inode}\0{item.InodeHigh}\0{item.Directory}\0{item.LogicalBytes}\0");
            hash.AppendData(Encoding.UTF8.GetBytes(certificate));
            if (item.Directory) continue;
            bytes = checked(bytes + item.LogicalBytes);
            files++;
        }
        digest = Convert.ToHexStringLower(hash.GetHashAndReset());
        return true;
    }

    private CoreStorageCleanupCandidate RemoveQuarantined(CoreStorageCleanupCandidate candidate, string quarantine, bool verifyExecutable, CancellationToken ct)
    {
        var path = Relative(quarantine);
        var entry = StorageFileSystem.ReadManagedEntry(paths.DataRoot, path);
        if (!SameIdentity(candidate, entry) || entry!.Directory != (candidate.Group == Generations)) return candidate with { Reason = "quarantine-identity-unverified" };
        try
        {
            if (candidate.Group == Generations)
            {
                var budget = MaximumTreeEntries;
                if (!Measure(quarantine, entry!, Generations, ref budget, ct, out _, out _, out _))
                    return candidate with { Reason = "quarantine-content-unverified" };
                Directory.Delete(quarantine, recursive: true);
            }
            else
            {
                if (entry is not { Directory: false } || entry.LogicalBytes != candidate.LogicalBytes
                    || verifyExecutable && !candidate.Hashes.Contains(PlatformUpdateTransaction.FileHash(quarantine), StringComparer.Ordinal))
                    return candidate with { Reason = "quarantine-content-unverified" };
                File.Delete(quarantine);
            }
            return candidate with { State = "removed", Reason = "verified-owner-cleanup" };
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return candidate with { Reason = "locked-or-unavailable" };
        }
    }

    private static bool CanRemoveExecutable(CoreStorageCleanupCandidate candidate, string path, IReadOnlyDictionary<string, string[]> hashes)
        => hashes.TryGetValue(path, out var expected) && candidate.Hashes.SequenceEqual(expected)
            && new FileInfo(path).Length == candidate.LogicalBytes
            && expected.Contains(PlatformUpdateTransaction.FileHash(path), StringComparer.Ordinal);

    private (string Cli, string Core) ResolveTargets(string? configuredCli)
        => CoreStorageArtifactInspection.ResolveTargets(paths, configuredCli);

    private bool ManagedTargets((string Cli, string Core) targets)
        => ManagedFile(targets.Cli) && ManagedFile(targets.Core);

    private bool ManagedFile(string path)
        => PathsInsideRoot(path) && StorageFileSystem.ReadManagedEntry(paths.DataRoot, Relative(path)) is { Directory: false };

    private bool ExecutableAuthority((string Cli, string Core) targets)
    {
        var ownerPath = PlatformUpdateTransaction.OwnerPath(targets.Cli);
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, ownerPath)) return false;
        if (!File.Exists(ownerPath)) return true;
        if (!ManagedFile(ownerPath) || new FileInfo(ownerPath).Length > 256 * 1024) return false;
        var owner = CoreLaunchFiles.Read(ownerPath, PlatformUpdateJson.Default.PlatformUpdateOwner);
        return owner is not null && PlatformUpdateTransaction.SamePath(paths.DataRoot, owner.Root);
    }

    private void EnsureReceiptDirectory()
    {
        EnsureLockPath(DirectoryPath);
        SecureFileSystem.EnsurePrivateDirectory(DirectoryPath);
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, Relative(DirectoryPath)) is not { Directory: true })
            throw Failure("storage_cleanup_unavailable", "Core storage cleanup needs a private directory on the managed volume.");
    }

    private void EnsureLockPath(string path)
    {
        if (!PathsInsideRoot(path) || CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, path)
            || File.Exists(path) && !ManagedFile(path)
            || Directory.Exists(path) && StorageFileSystem.ReadManagedEntry(paths.DataRoot, Relative(path)) is not { Directory: true })
            throw Failure("storage_cleanup_unavailable", "Core storage cleanup cannot use a redirected management path.");
        var parent = Path.GetDirectoryName(path)!;
        while (PathsInsideRoot(parent) && !Directory.Exists(parent)) parent = Path.GetDirectoryName(parent)!;
        if (PathsInsideRoot(parent) && StorageFileSystem.ReadManagedEntry(paths.DataRoot, Relative(parent)) is not { Directory: true })
            throw Failure("storage_cleanup_unavailable", "Core storage cleanup cannot cross a mounted management path.");
    }

    private async Task ReserveReceiptAsync(CancellationToken ct)
    {
        var existing = new List<CoreStorageCleanupReceipt>();
        var files = Directory.EnumerateFiles(DirectoryPath, "*.json").Take(MaximumReceipts + 1).ToArray();
        if (files.Length > MaximumReceipts) throw Failure("storage_cleanup_unavailable", "The cleanup receipt store exceeds its limit.");
        foreach (var path in files)
        {
            if (!Guid.TryParseExact(Path.GetFileNameWithoutExtension(path), "N", out var id)) continue;
            if (await ReadReceiptAsync(id, ct) is not { } receipt) continue;
            if (!receipt.Completed) throw Failure("storage_cleanup_pending", "Resume the existing Core cleanup request before starting another.");
            existing.Add(receipt);
        }
        foreach (var expired in existing.OrderByDescending(receipt => receipt.CreatedAt).Skip(MaximumReceipts - 1))
            File.Delete(ReceiptPath(expired.RequestId));
    }

    private Task<CoreStorageCleanupReceipt?> ReadReceiptAsync(Guid id, CancellationToken ct)
    {
        var path = ReceiptPath(id);
        if (!File.Exists(path)) return Task.FromResult<CoreStorageCleanupReceipt?>(null);
        if (!ManagedFile(path) || new FileInfo(path).Length > 256 * 1024)
            throw Failure("storage_cleanup_unavailable", "The retained cleanup receipt cannot be verified.");
        return JsonStorage.ReadAsync<CoreStorageCleanupReceipt>(path, ct);
    }

    private Task SaveAsync(CoreStorageCleanupReceipt receipt)
        => JsonStorage.WriteAsync(ReceiptPath(receipt.RequestId), receipt, restrictToOwner: true, CancellationToken.None);

    private string ReceiptPath(Guid id) => Path.Combine(DirectoryPath, id.ToString("N") + ".json");
    private string QuarantinePath(Guid id, int index) => Path.Combine(DirectoryPath, $"{id:N}.{index:D2}.item");
    private string Resolve(string relative) => CoreDataPaths.TryResolveContainedRelativePath(paths.DataRoot, relative, out var path)
        ? path : throw Failure("storage_cleanup_unavailable", "The recorded cleanup path is invalid.");
    private string Relative(string path) => Path.GetRelativePath(paths.DataRoot, path).Replace(Path.DirectorySeparatorChar, '/');
    private bool PathsInsideRoot(string path) => CoreDataPaths.TryResolveContainedRelativePath(paths.DataRoot, Relative(path), out _);
    private static string[] NormalizeGroups(string[]? groups)
    {
        if (groups is null || groups.Length is < 1 or > 2 || groups.Any(group => group is not (Executables or Generations))
            || groups.Distinct(StringComparer.Ordinal).Count() != groups.Length)
            throw Failure("storage_cleanup_invalid", "Select executable artifacts, build generations, or both.", 400);
        return groups.Order(StringComparer.Ordinal).ToArray();
    }

    private static bool SameCandidate(CoreStorageCleanupCandidate expected, CoreStorageCleanupCandidate actual)
        => expected.Group == actual.Group && expected.RelativePath == actual.RelativePath && expected.Fingerprint == actual.Fingerprint
            && expected.Device == actual.Device && expected.Inode == actual.Inode && expected.InodeHigh == actual.InodeHigh
            && expected.LogicalBytes == actual.LogicalBytes && expected.LogicalFiles == actual.LogicalFiles
            && expected.Hashes.SequenceEqual(actual.Hashes);
    private static bool SameIdentity(StorageFileEntry expected, StorageFileEntry actual)
        => expected.Device == actual.Device && expected.Inode == actual.Inode && expected.InodeHigh == actual.InodeHigh;
    private static bool SameIdentity(CoreStorageCleanupCandidate expected, StorageFileEntry? actual)
        => actual is not null && expected.Device == actual.Device && expected.Inode == actual.Inode && expected.InodeHigh == actual.InodeHigh;

    private static CoreStorageCleanupResult Result(CoreStorageCleanupReceipt receipt)
        => new(Owner, receipt.RequestId, receipt.Completed ? "completed" : "pending",
            receipt.Candidates.Select(candidate => new CoreStorageCleanupItem(candidate.Group, candidate.RelativePath,
                candidate.State, candidate.Reason, candidate.LogicalBytes, candidate.LogicalFiles)).ToArray());
    private static void RequireAuthority(bool authorized)
    {
        if (!authorized) throw Failure("storage_cleanup_denied", "Current administrator and cleanup authority are required.", 403);
    }
    private static CoreProviderException Failure(string code, string message, int status = 409) => new(code, message, status);
}
