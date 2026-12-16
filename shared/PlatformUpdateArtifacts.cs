using System.Text.Json;
using Haas.Hosty.Launch;

namespace Haas.Hosty.Releases;

internal sealed record PlatformUpdateArtifactEvidence(string Path, string State, string Reason, long? LogicalBytes);

/// <summary>Conservatively classifies executable sidecars using durable, root-scoped update receipts.</summary>
internal static class PlatformUpdateArtifacts
{
    private sealed record Artifact(string Path, string Kind, string? Sha256, string? AlternativeSha256 = null);
    private static StringComparer Paths => OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
    private static string ReceiptDirectory(string root) => Path.Combine(root, "core", "platform-update-artifacts");
    private static string ReceiptPath(PlatformUpdateOperation operation) => Path.Combine(ReceiptDirectory(operation.Root), operation.Id + ".json");

    // Preserve the sole legacy completed journal before a later operation overwrites it.
    internal static void Remember(PlatformUpdateOperation operation, string root, string cli, string core)
    {
        try
        {
            if (operation is not { Phase: "completed", Unchanged: false } || !IsOwned(operation, root, cli, core)
                || IsLinked(ReceiptDirectory(root)) || IsLinked(ReceiptPath(operation))) return;
            CoreLaunchFiles.Write(ReceiptPath(operation), operation, PlatformUpdateJson.Default.PlatformUpdateOperation);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine("[platform update] Retained executable artifacts because their ownership receipt could not be saved.");
        }
    }

    // The update holds both launch and shared CLI executable locks. A live Windows image can still
    // hold its retired name open. Keep the receipt and try again on a later completed update.
    internal static void Collect(PlatformUpdateOperation operation, string cli, string core)
    {
        Remember(operation, operation.Root, cli, core);
        try
        {
            var completed = ReadCompleted(operation.Root, cli, core, operation).ToArray();
            var recovery = completed.FirstOrDefault(candidate => HasPreviousPair(candidate, Matches));
            foreach (var candidate in completed)
            {
                foreach (var artifact in Artifacts(candidate))
                {
                    if (artifact.Kind == "previous" && (recovery is null || recovery.Id == candidate.Id)) continue;
                    try { if (Matches(artifact)) File.Delete(artifact.Path); }
                    catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
                }
                if (!Artifacts(candidate).Any(Exists) && !IsLinked(ReceiptPath(candidate)))
                    File.Delete(ReceiptPath(candidate));
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            Console.Error.WriteLine("[platform update] Executable artifact cleanup was deferred.");
        }
    }

    // Diagnostic only. A subsequent cleanup verifies file bytes and reacquires the owning locks.
    internal static IReadOnlyList<PlatformUpdateArtifactEvidence> Inspect(string root, string cli, string core,
        bool includeCli = true, CoreArtifactReadBudget? budget = null)
    {
        root = Path.GetFullPath(root);
        cli = Path.GetFullPath(cli);
        core = Path.GetFullPath(core);
        var current = Read(PlatformUpdateTransaction.JournalPath(root), budget);
        var completed = ReadCompleted(root, cli, core, current, budget).ToArray();
        var recovery = includeCli && !IsLinked(Path.GetDirectoryName(core)!) && !IsLinked(Path.GetDirectoryName(cli)!)
            ? completed.FirstOrDefault(candidate => HasPreviousPair(candidate, Exists))
            : null;
        var known = new Dictionary<string, (string State, string Reason)>(Paths);
        foreach (var operation in completed)
            foreach (var artifact in Artifacts(operation))
                known[artifact.Path] = artifact.Kind == "previous" && (recovery is null || recovery.Id == operation.Id)
                    ? ("protected", "previous-release")
                    : ("candidate", "terminal-update");
        if (current is { Phase: not "completed" } && IsOwned(current, root, cli, core))
            foreach (var artifact in Artifacts(current))
                known[artifact.Path] = ("protected", "update-in-progress");

        var result = new List<PlatformUpdateArtifactEvidence>();
        foreach (var target in (includeCli ? new[] { cli, core } : new[] { core }).Distinct(Paths))
        {
            var directory = Path.GetDirectoryName(target)!;
            if (!Directory.Exists(directory)) continue;
            if (IsLinked(directory))
            {
                result.Add(new(directory, "unknown", "linked-directory", null));
                continue;
            }
            if (IsLinked(target))
                result.Add(new(target, "unknown", "linked-artifact", null));
            else if (File.Exists(target))
                result.Add(new(target, "protected", "installed-executable", new FileInfo(target).Length));
            var prefix = Path.GetFileName(target) + ".";
            foreach (var path in Directory.EnumerateFileSystemEntries(directory))
            {
                budget?.Entry();
                var name = Path.GetFileName(path);
                if (!name.StartsWith(prefix, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)
                    || !LooksLikeArtifact(name[prefix.Length..])) continue;
                if (IsLinked(path))
                    result.Add(new(path, "unknown", "linked-artifact", null));
                else if (File.Exists(path))
                {
                    var (state, reason) = known.TryGetValue(path, out var value) ? value : ("unknown", "ownership-unverified");
                    result.Add(new(path, state, reason, new FileInfo(path).Length));
                }
                else
                    result.Add(new(path, "unknown", "artifact-type-unverified", null));
            }
        }
        return result;
    }

    // The caller holds the shared CLI and Core launch locks when validating a removal.
    internal static IReadOnlyDictionary<string, string[]> RemovalHashes(string root, string cli, string core,
        bool verifyRecovery, CoreArtifactReadBudget budget, Func<string, bool> isManaged)
    {
        var current = Read(PlatformUpdateTransaction.JournalPath(root), budget);
        var completed = ReadCompleted(root, cli, core, current, budget).ToArray();
        var recoveryBytesLeft = 512L * 1024 * 1024;
        var recovery = completed.FirstOrDefault(candidate => HasPreviousPair(candidate, artifact =>
            isManaged(artifact.Path) && (verifyRecovery ? MatchesBounded(artifact, ref recoveryBytesLeft) : Exists(artifact))));
        var hashes = new Dictionary<string, string[]>(Paths);
        foreach (var operation in completed)
            foreach (var artifact in Artifacts(operation))
            {
                if (artifact.Sha256 is not { } hash || !isManaged(artifact.Path) || !Exists(artifact)
                    || artifact.Kind == "previous" && (recovery is null || recovery.Id == operation.Id)) continue;
                hashes[artifact.Path] = artifact.AlternativeSha256 is { } alternative ? [hash, alternative] : [hash];
            }
        return hashes;
    }

    private static bool MatchesBounded(Artifact artifact, ref long bytesLeft)
    {
        if (!File.Exists(artifact.Path)) return false;
        var length = new FileInfo(artifact.Path).Length;
        if (length > bytesLeft || length > 256L * 1024 * 1024) return false;
        bytesLeft -= length;
        return Matches(artifact);
    }

    private static bool LooksLikeArtifact(string name)
        => name.Length > 32 && Guid.TryParseExact(name[..32], "N", out _) && name[32] is '.' or '-'
            || name is "bak" or "bootstrap" or "download";

    private static IEnumerable<PlatformUpdateOperation> ReadCompleted(string root, string cli, string core, PlatformUpdateOperation? current,
        CoreArtifactReadBudget? budget = null)
    {
        var completed = new Dictionary<string, PlatformUpdateOperation>(StringComparer.Ordinal);
        var directory = ReceiptDirectory(root);
        if (Directory.Exists(directory) && !IsLinked(directory))
            foreach (var path in Directory.EnumerateFiles(directory, "*.json"))
            {
                budget?.Entry();
                if (Read(path, budget) is { Phase: "completed", Unchanged: false } operation
                    && operation.Id == Path.GetFileNameWithoutExtension(path) && IsOwned(operation, root, cli, core))
                    completed[operation.Id] = operation;
            }
        if (current is { Phase: "completed", Unchanged: false } && IsOwned(current, root, cli, core))
            completed[current.Id] = current;
        return completed.Values.OrderByDescending(operation => operation.CreatedAt).ThenBy(operation => operation.Id);
    }

    private static PlatformUpdateOperation? Read(string path, CoreArtifactReadBudget? budget = null)
    {
        if (budget is not null && !budget.CanReadMetadata(path)) return null;
        try { return IsLinked(path) ? null : CoreLaunchFiles.Read(path, PlatformUpdateJson.Default.PlatformUpdateOperation); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    private static bool IsOwned(PlatformUpdateOperation operation, string root, string cli, string core)
    {
        if (operation.SchemaVersion != "hosty-platform-update.0.1" || !Guid.TryParseExact(operation.Id, "N", out _)) return false;
        try
        {
            if (!PlatformUpdateTransaction.SamePath(root, operation.Root)) return false;
            PlatformUpdateTransaction.ValidateTargets(operation, cli, core);
            return true;
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException) { return false; }
    }

    private static IEnumerable<Artifact> Artifacts(PlatformUpdateOperation operation)
    {
        foreach (var replacement in operation.Replacements)
        {
            yield return new(replacement.Staged, "next", replacement.Asset.Sha256);
            yield return new(replacement.Backup, "previous", replacement.PreviousSha256);
            var prefix = replacement.Target + "." + operation.Id;
            yield return new(prefix + ".restore", "restore", replacement.PreviousSha256);
            yield return new(prefix + ".retired", "retired", replacement.PreviousSha256);
            yield return new(prefix + "-restore.retired", "retired", replacement.PreviousSha256, replacement.Asset.Sha256);
        }
    }

    private static bool HasPreviousPair(PlatformUpdateOperation operation, Func<Artifact, bool> check)
        => operation.Replacements.All(replacement => replacement.PreviousSha256 is not null
            && check(new(replacement.Backup, "previous", replacement.PreviousSha256)));

    private static bool Exists(Artifact artifact) => File.Exists(artifact.Path) || Directory.Exists(artifact.Path) || IsLinked(artifact.Path);

    private static bool Matches(Artifact artifact)
    {
        if (artifact.Sha256 is null || IsLinked(Path.GetDirectoryName(artifact.Path)!)
            || IsLinked(artifact.Path) || !File.Exists(artifact.Path)) return false;
        var hash = PlatformUpdateTransaction.FileHash(artifact.Path);
        return hash == artifact.Sha256 || hash == artifact.AlternativeSha256;
    }

    private static bool IsLinked(string path)
    {
        try { return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0; }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return false; }
    }
}
