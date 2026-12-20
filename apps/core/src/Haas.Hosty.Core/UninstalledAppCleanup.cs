using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

// A retained app directory has no live storage owner. Offer whole, independently verified
// directories only in the explicit uninstalled-apps batch. The regular cache policy never calls here.
internal sealed class UninstalledAppCleanup(CoreDataPaths paths, AppRegistryStore registry,
    LocalCommandProcessRegistry localProcesses, IDockerCommandRunner docker, HostyCoreRuntimeConfig config)
{
    private const int MaximumFolders = 4096;
    private const int MaximumEntries = 100_000;
    private sealed record Plan(StorageCleanupBatchGroup Group, List<StorageFileEntry> Entries);

    internal async Task<(StorageCleanupBatchGroup[] Groups, bool Partial)> PreviewAsync(int limit, CancellationToken ct)
    {
        if (!Directory.Exists(paths.AppsRoot)) return ([], false);
        var groups = new List<StorageCleanupBatchGroup>();
        var partial = false;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        var token = deadline.Token;
        try
        {
            var names = Names(Entry("apps"), token);
            partial = names.Length > MaximumFolders;
            var candidates = new List<string>();
            foreach (var id in names.Take(MaximumFolders))
            {
                token.ThrowIfCancellationRequested();
                if (!ValidId(id)) continue;
                try
                {
                    var folder = Entry("apps/" + id);
                    // ListAppRecordsAsync skips malformed documents. Even an unreadable or dangling
                    // state file must keep the entire directory out of uninstalled-app cleanup.
                    if (!Names(folder, token).Contains("state.json", StringComparer.OrdinalIgnoreCase)) candidates.Add(id);
                }
                catch (Exception error) when (Unavailable(error) || error is CoreProviderException) { partial = true; }
            }
            if (candidates.Count == 0) return ([], partial);
            var containers = await ContainersAsync(token);
            var references = await BoundPathsAsync(token);
            foreach (var id in candidates)
            {
                if (groups.Count >= limit) { partial = true; break; }
                try
                {
                    using var operation = Enter(registry.OperationLock(id), token);
                    if (Referenced(id, references)) throw Changed();
                    var plan = await InspectAsync(id, containers, token);
                    groups.Add(plan.Group);
                }
                catch (Exception error) when (Unavailable(error) || error is CoreProviderException) { partial = true; }
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { partial = true; }
        catch (Exception error) when (Unavailable(error) || error is CoreProviderException) { partial = true; }
        return (groups.OrderByDescending(g => g.EligibleBytes).ToArray(), partial);
    }

    internal async Task<(long Bytes, long Files)> ApplyAsync(string appId, string digest,
        Func<CancellationToken, Task> reauthorize, CancellationToken ct)
    {
        if (!ValidId(appId)) throw Changed();
        try
        {
            using var operation = Enter(registry.OperationLock(appId), ct);
            var plan = await InspectAsync(appId, await ContainersAsync(ct), ct);
            if (plan.Group.PlanDigest != digest) throw Changed();

            // Keep the expensive inventory outside the global path lock. Fence source consumers,
            // host-path bindings, registry and secret writers through the last directory unlink.
            var safety = new AppSourceSafety(paths, registry);
            using var activity = await safety.LockAsync(appId, ct);
            await safety.RequireIdleAsync(appId, ct);
            using var host = Enter(registry.HostPathMutationLock, ct);
            if (Referenced(appId, await BoundPathsAsync(ct))) throw Changed();
            await reauthorize(ct);
            using var writes = Enter(registry.GetAppLock(appId), ct);
            foreach (var e in plan.Entries)
            {
                ct.ThrowIfCancellationRequested();
                if (Entry(e.RelativePath) != e) throw Changed();
            }
            if (localProcesses.HasApp(appId) ||
                Names(plan.Entries[0], ct).Contains("state.json", StringComparer.OrdinalIgnoreCase)) throw Changed();
            ct.ThrowIfCancellationRequested();
            registry.BumpDataRemovalGeneration(appId);
            Delete(plan);
            return (plan.Group.EligibleBytes!.Value, plan.Group.EligibleFiles!.Value);
        }
        catch (Exception error) when (Unavailable(error)) { throw Changed(); }
    }

    private async Task<Plan> InspectAsync(string id, HashSet<string>? containers, CancellationToken ct)
    {
        var root = Entry("apps/" + id);
        var names = Names(root, ct);
        if (names.Contains("state.json", StringComparer.OrdinalIgnoreCase) ||
            names.Contains("manifest.json", StringComparer.OrdinalIgnoreCase) ||
            containers?.Contains(id) == true || localProcesses.HasApp(id) || SingleAppReset.IsActive(paths, id) ||
            LayoutPending(id) ||
            await new StorageMigrationTransaction(paths).GetPendingAsync(id, default, ct) is not null)
            throw Changed();

        await new AppSourceSafety(paths, registry).RequireIdleAsync(id, ct);
        var retained = names.Contains("retained-config.json", StringComparer.Ordinal)
            ? await RetainedAsync(id, ct) : null;
        if (containers is null && retained is not { RuntimeRemoved: true, VerifiedLocalRemoval: true }) throw Changed();
        if (retained is null && names.Any(name => name is not ("assets" or "docs" or "source" or "data" or
                "cache" or "logs" or "run" or "runtimes" or "secrets.json" or NamedProviderImplementations.FileName)))
            throw Changed();
        return Inspect(id, root, names, retained is not null, ct);
    }

    private bool LayoutPending(string id)
    {
        var path = Path.Combine(paths.CoreRoot, "storage-layout", id, "lifecycle.json");
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, path)) return true;
        try { _ = File.GetAttributes(path); return true; }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return false; }
    }

    private void Delete(Plan plan)
    {
        try
        {
            // Only remove entries in the validated snapshot. Do not recurse into a replacement,
            // a new file or a mount introduced after review. Keep retained settings until last.
            if (OperatingSystem.IsWindows()) StorageWindowsFileSystem.DeleteAppFolder(paths.DataRoot, plan.Entries);
            else foreach (var item in plan.Entries.AsEnumerable().Reverse())
                StorageFileSystem.DeleteMigrationEntry(paths.DataRoot, item.RelativePath, item);
        }
        catch (Exception error) when (Unavailable(error))
        {
            throw new CoreProviderException("storage_folder_failed",
                "Folder cleanup was incomplete. Check for files in use and review the remaining files again.", 500);
        }
    }

    private Plan Inspect(string id, StorageFileEntry root, string[] names, bool retained, CancellationToken ct)
    {
        var entries = new List<StorageFileEntry> { root };
        var parts = new Dictionary<string, long>(StringComparer.Ordinal);
        long files = 0;
        var marker = retained;
        var git = false;
        var head = false;
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        Bind(root);
        // Both filesystem readers return ordinally sorted names. Visit retention metadata
        // first so reverse traversal retires it only after the rest of the payload.
        foreach (var name in names.OrderByDescending(name => name == "retained-config.json"))
        {
            var item = Entry(root.RelativePath + "/" + name);
            Visit(item, name, Label(name), 0);
        }
        if (!marker || Entry(root.RelativePath) != root) throw Changed();
        var digest = Convert.ToHexStringLower(hash.GetHashAndReset());
        return new(new(id, null, id, "app-folder", "App folder", "app-folder", parts.Values.Sum(), files, "eligible",
            Recovery: git && !head ? "The Git checkout is incomplete. Local changes may be lost." : null,
            PlanDigest: digest, Source: "app-folder",
            Parts: parts.OrderByDescending(p => p.Value).Select(p => new StorageCleanupFolderPart(p.Key, p.Value)).ToArray()), entries);

        void Visit(StorageFileEntry entry, string relative, string category, int depth)
        {
            ct.ThrowIfCancellationRequested();
            if (entries.Count >= MaximumEntries || depth > 128 || relative.Length > 2048 ||
                relative.Contains('\ufffd') || relative.StartsWith("run/", StringComparison.OrdinalIgnoreCase) ||
                relative.StartsWith("source/.git/worktrees/", StringComparison.OrdinalIgnoreCase))
                throw Changed();
            entries.Add(entry);
            Bind(entry);
            // Legacy removal sometimes left just vendored display files or read-only Git packs.
            // Neither a valid-looking app id nor a generic directory called "docs" is sufficient.
            marker |= entry.Directory ? relative == "source/.git/objects" : relative is
                "assets/icon.svg" or "assets/icon.png" or "assets/icon.webp" or "assets/icon.ico" or
                "docs/agent.md" or "docs/store.md" or "source/.git/HEAD";
            git |= relative == "source/.git";
            head |= relative == "source/.git/HEAD" && !entry.Directory;
            parts[category] = checked(parts.GetValueOrDefault(category) + entry.LogicalBytes);
            if (!entry.Directory) { files++; return; }
            foreach (var leaf in Names(entry, ct))
                Visit(Entry(entry.RelativePath + "/" + leaf), relative + "/" + leaf, category, depth + 1);
            if (Entry(entry.RelativePath) != entry) throw Changed();
        }

        void Bind(StorageFileEntry item)
        {
            var v = item.Version!.Value;
            hash.AppendData(Encoding.UTF8.GetBytes(FormattableString.Invariant(
                $"{item.RelativePath}\0{item.Device}:{item.Inode}:{item.InodeHigh}:{item.Directory}:{item.LogicalBytes}:{v.Links}:{v.Modified}:{v.ModifiedSubsecond}:{v.Changed}:{v.ChangedSubsecond}\0")));
        }
    }

    private static string Label(string name) => name switch
    {
        "source" => "Local source", "data" => "App data", "cache" => "Cache", "logs" => "Logs",
        "retained-config.json" => "Saved settings", "secrets.json" => "Stored secrets",
        "assets" => "Assets", "docs" => "Documents", "run" or "runtimes" => "Runtime files",
        NamedProviderImplementations.FileName => "Provider settings", _ => "Other files",
    };

    private bool Referenced(string id, HashSet<string> references)
    {
        var root = CoreDataPaths.ResolveContainedPath(paths.AppsRoot, id);
        var real = MountPathPolicy.ResolveRealPath(root);
        static bool Overlap(string a, string b) => HostPathAuthority.Within(a, b) || HostPathAuthority.Within(b, a);
        return references.Any(path => Overlap(root, path) || Overlap(real, path));
    }

    private async Task<HashSet<string>> BoundPathsAsync(CancellationToken ct)
    {
        var references = new HashSet<string>(StringComparer.Ordinal);
        foreach (var app in await registry.ListAppRecordsAsync(ct))
        {
            Add(CoreDataPaths.ResolveContainedPath(paths.AppsRoot, app.Id));
            Add(app.SourceState?.ManagedCheckoutPath);
            Add(app.SourceState?.Repository);
            Add(app.ManifestPath);
            Add(app.InstallManifestPath);
            foreach (var source in HostPathAuthority.CodePaths(app)) Add(source);
            foreach (var mount in app.ActiveMountPaths ?? []) Add(mount);
            foreach (var mount in app.Mounts ?? []) Add(mount.HostPath);
            foreach (var mapping in app.StorageMappings ?? []) Add(mapping.HostPath);
        }
        foreach (var mount in (await new GlobalMountStore(paths).ReadAsync(ct)).Mounts) Add(mount.HostPath);
        return references;

        void Add(string? path)
        {
            if (path is null) return;
            if (path.StartsWith("file:", StringComparison.OrdinalIgnoreCase) && Uri.TryCreate(path, UriKind.Absolute, out var file))
                path = file.LocalPath;
            if (Path.IsPathFullyQualified(path) && references.Add(path))
                references.Add(MountPathPolicy.ResolveRealPath(path));
        }
    }

    // Include stopped containers: they can restart independently of the Core registry.
    private async Task<HashSet<string>?> ContainersAsync(CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(5));
        try
        {
            const int limit = 1024 * 1024;
            var result = await docker.RunBoundedAsync(["ps", "-a", "--filter", "label=hosty.app.id", "--format",
                "{{.Label \"hosty.app.id\"}}|{{.Label \"hosty.instance\"}}"], limit, deadline.Token);
            if (result.ExitCode != 0) return null;
            if (result.StandardOutput.Length >= limit) throw Changed();
            var ids = new HashSet<string>(StringComparer.Ordinal);
            foreach (var line in result.StandardOutput.Split('\n', StringSplitOptions.RemoveEmptyEntries))
            {
                var fields = line.TrimEnd('\r').Split('|');
                if (fields.Length != 2 || fields[0].Length == 0) throw Changed();
                if (fields[1] == config.InstanceId) ids.Add(fields[0]);
            }
            return ids;
        }
        catch (DockerUnavailableException) { return null; }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return null; }
    }

    // Older RuntimeRemoved values include best-effort Docker teardown. Hosts without a working
    // Docker inventory require positive proof that the app used local commands exclusively.
    private async Task<RetainedAppConfig> RetainedAsync(string id, CancellationToken ct)
    {
        var path = "apps/" + id + "/retained-config.json";
        var file = Entry(path);
        if (file is not { Directory: false, LogicalBytes: <= 4 * 1024 * 1024 }) throw Changed();
        await using var stream = StorageFileSystem.OpenManagedFile(paths.DataRoot, path, file) ?? throw Changed();
        var retained = await JsonSerializer.DeserializeAsync(stream, CoreJsonSerializerContext.Default.RetainedAppConfig, ct);
        return retained is { SchemaVersion: 1, Settings: not null, Mounts: not null } ? retained : throw Changed();
    }

    private StorageFileEntry Entry(string relative)
    {
        var entry = StorageFileSystem.ReadManagedEntry(paths.DataRoot, relative);
        if (entry?.Version is null || !entry.Directory && entry.Version.Value.Links != 1) throw Changed();
        return entry;
    }

    private string[] Names(StorageFileEntry directory, CancellationToken ct)
    {
        if (!directory.Directory) throw Changed();
        return OperatingSystem.IsWindows()
            ? StorageWindowsFileSystem.AppDirectoryNames(paths.DataRoot, directory, ct)
            : StorageFileSystem.ReadResetDirectory(paths.DataRoot, directory.RelativePath, directory, ct);
    }

    private static bool ValidId(string id) => id is { Length: > 0 and <= 63 } && !id.EndsWith('.') && CoreDataPaths.IsSafePathSegment(id)
        && char.IsAsciiLetterOrDigit(id[0]) && id.All(c => char.IsAsciiLetterLower(c) || char.IsAsciiDigit(c) || c is '.' or '-' or '_');

    private static IDisposable Enter(SemaphoreSlim semaphore, CancellationToken ct)
    {
        if (!semaphore.Wait(0, ct))
            throw new CoreProviderException("storage_folder_busy", "Another operation is using this folder.", 409, true);
        return new Gate(semaphore);
    }

    private sealed class Gate(SemaphoreSlim semaphore) : IDisposable
    {
        public void Dispose() => semaphore.Release();
    }

    private static CoreProviderException Changed() => new("storage_folder_changed",
        "This app folder is no longer eligible. Refresh storage and review again.", 409);

    private static bool Unavailable(Exception error) => error is IOException or UnauthorizedAccessException or
        JsonException or AppLifecycleException or OverflowException or ArgumentException or NotSupportedException;
}
