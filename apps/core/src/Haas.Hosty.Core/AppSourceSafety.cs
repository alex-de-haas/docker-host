using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record AppSourceReview(string[] Details, string Fingerprint, bool Unknown, bool HasManagedSource = false,
    bool DeletingUncommittedChanges = false, bool GitCheckIncomplete = false);

// Facts come from current source and durable workspace records, never an advisory cached list.
// Callers hold repository source gates through validation and mutation; native writers hold leases.
internal sealed class AppSourceSafety(CoreDataPaths paths, AppRegistryStore apps)
{
    private string Records => Path.Combine(paths.CoreRoot, "development", "workspaces");
    internal string[] DeletionPaths(string appId) => [paths.ResolveManagedCheckoutPath(appId), CoreDataPaths.ResolveContainedPath(paths.SourcesRoot, appId)];

    private async Task<DevelopmentWorkspace[]> Trees(string appId, CancellationToken ct)
    {
        var result = new List<DevelopmentWorkspace>();
        if (!Directory.Exists(Records)) return [];
        var reader = new DevelopmentWorkspaceService(paths, apps, new SystemClock());
        foreach (var file in Directory.EnumerateFiles(Records, "*.json").Order(StringComparer.Ordinal))
        {
            DevelopmentWorkspace tree;
            try { tree = await reader.Read(Path.GetFileNameWithoutExtension(file), null, ct); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or AppLifecycleException)
            { throw new AppLifecycleException("source_activity_unknown", "Workspace activity cannot be verified. Restore unreadable workspace records before changing or removing source."); }
            if (tree.State != "released" && (tree.Apps.Any(a => a.AppId == appId) ||
                DeletionPaths(appId).Any(root => Path.IsPathFullyQualified(tree.Repository) && HostPathAuthority.Within(root, tree.Repository))))
                result.Add(tree);
        }
        return result.ToArray();
    }

    // The app operation lock prevents preparation for this app while its existing repository
    // admissions are collected. Sorted repository gates also fence consumers owned by other sessions.
    internal async Task<IDisposable> LockAsync(string appId, CancellationToken ct)
    {
        var ids = (await Trees(appId, ct)).Select(t => t.RepositoryId).ToHashSet(StringComparer.Ordinal);
        var source = (await apps.GetAppAsync(appId, ct))?.SourceState;
        if (source is not null)
        {
            try
            {
                var repository = await new DevelopmentWorkspaceService(paths, apps, new SystemClock())
                    .CanonicalRepositoryAsync(source.Repository, source.LocalOverridePath, ct);
                ids.Add(DevelopmentWorkspaceService.Hash(repository));
            }
            catch (AppLifecycleException) { /* Unknown source facts are reported by ReviewAsync. */ }
        }
        var held = new List<SemaphoreSlim>();
        try
        {
            foreach (var id in ids.Order(StringComparer.Ordinal))
            {
                var gate = apps.SourceActivityGate(id);
                await gate.WaitAsync(ct);
                held.Add(gate);
            }
            return new ActivityScope(held);
        }
        catch { foreach (var gate in held.AsEnumerable().Reverse()) gate.Release(); throw; }
    }

    private sealed class ActivityScope(List<SemaphoreSlim> gates) : IDisposable
    {
        public void Dispose() { foreach (var gate in gates.AsEnumerable().Reverse()) gate.Release(); }
    }

    internal async Task RequireIdleAsync(string appId, CancellationToken ct)
    {
        var trees = await Trees(appId, ct);
        if (trees.Any(t => t.Leases.Length > 0 || t.SandboxConsumers.Length > 0 ||
            t.State == "releasing" || t.Operations.Any(o => o.State is "pending" or "unknown")))
            throw new AppLifecycleException("source_in_use", "Stop active workspace work, finish attached sandboxes and recover pending source operations before removing the app or changing source. Files were retained.");
    }

    internal async Task<AppSourceReview> ReviewAsync(string appId, AppRemoveRequest? removal, CancellationToken ct)
    {
        var deleting = removal?.DeleteSource == true;
        var details = new List<string>();
        var seed = new List<string> { appId, deleting.ToString() };
        var unknown = false;
        var hasManagedSource = false;
        var deletingUncommittedChanges = false;
        var gitCheckIncomplete = false;
        var app = await apps.GetAppAsync(appId, ct);
        seed.Add(CoreJson.Text(app?.SourceState));
        var owned = DeletionPaths(appId);
        var roots = owned.Concat(new[] { app?.SourceState?.LocalOverridePath, app?.SourceState?.ManagedCheckoutPath }
            .OfType<string>()).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal);
        string? canonicalHead = null;
        foreach (var root in roots)
        {
            var deletes = deleting && owned.Contains(root, StringComparer.Ordinal);
            seed.Add(root);
            if (!Directory.Exists(root) && !File.Exists(root)) { seed.Add("absent"); continue; }
            hasManagedSource |= owned.Contains(root, StringComparer.Ordinal);
            details.Add($"{root}: {(deletes ? "permanently delete" : "keep on disk")}.");
            try
            {
                if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, root) && owned.Contains(root, StringComparer.Ordinal))
                    throw new IOException("Managed source is a symbolic link.");
                var git = await GitFacts(root, removal is not null, ct);
                seed.Add(git.Facts);
                details.Add(git.Description);
                if (root == owned[0]) canonicalHead = git.Head;
                if (deletes)
                {
                    deletingUncommittedChanges |= git.Dirty == true;
                    gitCheckIncomplete |= git.Dirty is null;
                    seed.Add(MetadataFingerprint(root, ct));
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or AppLifecycleException)
            {
                unknown = true; seed.Add("unknown");
                details.Add("Core could not verify the source path, file metadata or Git repository.");
            }
        }
        try
        {
            foreach (var tree in await Trees(appId, ct))
            {
                seed.Add(CoreJson.Text(tree with { Observation = null }));
                try
                {
                    var git = await GitFacts(tree.Path, removal is not null, ct);
                    seed.Add(git.Facts);
                    var integrated = canonicalHead is not null && git.Head is not null &&
                        (await DevelopmentWorkspaceService.Git(tree.Path, ["merge-base", "--is-ancestor", git.Head, canonicalHead], ct, true)).ExitCode == 0;
                    details.Add($"Worktree {tree.Id}: {git.Description} {(integrated ? "Committed HEAD is included in canonical source." : "Integration into canonical source is not verified.")} Worktree files are kept.");
                    details.Add($"Activity: {tree.Leases.Length} lease(s), {tree.SandboxConsumers.Length} sandbox consumer(s); pending or unknown source operations: {tree.Operations.Count(o => o.State is "pending" or "unknown")}.");
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or AppLifecycleException)
                { unknown = true; seed.Add("worktree-unknown"); details.Add($"Worktree {tree.Id}: source state unknown; files are kept."); }
            }
        }
        catch (AppLifecycleException)
        { unknown = true; seed.Add("activity-unknown"); details.Add("Workspace activity is unknown; source changes and removal are blocked."); }
        if (!deleting && app?.SourceState?.Type == "local-git")
            details.Add("The local source binding and accepted commit are retained for explicit reinstallation, even when app data and settings are deleted.");
        if (hasManagedSource) details.Add("Local commits and an existing remote do not prove a remote backup. No remote backup was checked.");
        if (deleting && hasManagedSource) details.Add("Deleting source does not delete retained worktrees, but their original source binding may become unavailable. Export or accept outstanding work before deletion if you need to continue it.");
        return new(details.ToArray(), DevelopmentWorkspaceService.Hash(string.Join("\0", seed)), unknown, hasManagedSource,
            deletingUncommittedChanges, gitCheckIncomplete);
    }

    private static async Task<(string Facts, string Description, string? Head, bool? Dirty)> GitFacts(
        string root, bool forRemoval, CancellationToken ct)
    {
        var git = await DevelopmentWorkspaceService.Git(root, ["rev-parse", "--show-toplevel"], ct, true);
        if (git.ExitCode != 0 || MountPathPolicy.ResolveRealPath(git.StandardOutput.Trim()) != MountPathPolicy.ResolveRealPath(root))
        {
            if (File.Exists(Path.Combine(root, ".git")) || Directory.Exists(Path.Combine(root, ".git")))
                throw new IOException("Git metadata cannot be read.");
            return ("no-git", "No Git history in this folder; recovery from commits is unavailable.", null, false);
        }
        var revision = await DevelopmentWorkspaceService.Git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], ct, allowFailure: forRemoval);
        if (revision.ExitCode is not (0 or 1)) throw new IOException("Git HEAD cannot be read.");
        var head = revision.ExitCode == 0 ? revision.StandardOutput.Trim() : null;
        try
        {
            string[] statusArgs = forRemoval
                ? ["--no-literal-pathspecs", "status", "--porcelain", "--untracked-files=all", "--",
                    ":(exclude,glob)**/node_modules", ":(exclude,glob)**/node_modules/**"]
                : ["status", "--porcelain", "--untracked-files=all"];
            var status = (await DevelopmentWorkspaceService.Git(root, statusArgs, ct)).StandardOutput;
            // A newly initialized repository can have uncommitted work before its first commit.
            var refs = await DevelopmentWorkspaceService.Git(root, ["show-ref", "--head"], ct, allowFailure: head is null);
            if (refs.ExitCode is not (0 or 1)) throw new IOException("Git references cannot be read.");
            var remotes = (await DevelopmentWorkspaceService.Git(root, ["remote"], ct)).StandardOutput;
            var description = head is null ? "Git repository without a current commit" : $"Git HEAD {head}";
            return (string.Join("\n", head, status, refs.StandardOutput, remotes),
                $"{description}: {(status.Length == 0 ? "clean" : "uncommitted changes")}; {(remotes.Length == 0 ? "local only, no remote" : "remote configured, backup unverified")}",
                head, status.Length != 0);
        }
        catch (AppLifecycleException ex) when (forRemoval && ex.Code is "workspace_output_limit" or "workspace_git_timeout")
        {
            // The shared Git runner bounds its output even when a checkout has millions of changes.
            return ($"incomplete-git:{head}", "Git could not finish listing changes or references.", head, null);
        }
    }

    // Detect edits even when Git still reports the same dirty paths, including in non-Git folders.
    // Dependency churn is irrelevant to approval. Deletion still checks mount boundaries separately.
    private static string MetadataFingerprint(string root, CancellationToken ct)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        void Walk(DirectoryInfo dir)
        {
            foreach (var entry in dir.EnumerateFileSystemInfos().OrderBy(e => e.Name, StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();
                if (entry is DirectoryInfo && entry.Name == "node_modules") continue;
                var relative = Path.GetRelativePath(root, entry.FullName);
                if (relative == ".git" && (entry.Attributes & FileAttributes.ReparsePoint) == 0) continue;
                hash.AppendData(Encoding.UTF8.GetBytes(relative + "\0"));
                if ((entry.Attributes & FileAttributes.ReparsePoint) != 0)
                    hash.AppendData(Encoding.UTF8.GetBytes($"link:{entry.LinkTarget}\0"));
                else if (entry is DirectoryInfo child)
                {
                    hash.AppendData("dir\0"u8);
                    Walk(child);
                }
                else if (entry is FileInfo file)
                    hash.AppendData(Encoding.UTF8.GetBytes($"file:{file.Length:x}:{file.LastWriteTimeUtc.Ticks:x}\0"));
            }
        }
        Walk(new DirectoryInfo(root));
        return Convert.ToHexString(hash.GetHashAndReset());
    }
}
