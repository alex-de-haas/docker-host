using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Haas.Hosty.Launch;

namespace Haas.Hosty.Core;

internal sealed record StorageMigrationPreview(string Id, string From, string To, string State,
    long? LogicalBytes, long? TemporaryBytes, string? Reason);

internal sealed record StorageMigrationPending(string TargetManifestDigest, string Phase);

internal sealed record StorageMigrationItem(StoragePathTransition Transition, string State,
    StorageFileEntry? Source, StorageFileEntry? Target = null, string? Stage = null, string? Fingerprint = null);

internal sealed record StorageMigrationReaping(string Tier, string Path, StorageFileEntry[] Entries);

internal sealed record StorageMigrationRetained(string Path, StorageFileEntry Directory);

internal sealed record StorageMigrationJournal(string AppId, DateTimeOffset Installation, string TargetManifestDigest,
    string Id, string Phase, StorageMigrationItem[] Items, StorageMigrationReaping? Reaping = null,
    StorageMigrationRetained[]? Retained = null);

[JsonSerializable(typeof(StorageMigrationJournal))]
[JsonSerializable(typeof(StorageMigrationAccess))]
internal sealed partial class StorageMigrationJson : JsonSerializerContext;

// Lifecycle owns the per-app lock and stops all affected writers before Begin/Rollback. The original
// bytes stay at their old binding until the new runtime is healthy: even same-device rename alone
// cannot restore the original when a newly started writer modifies or removes files outside a backup.
internal sealed partial class StorageMigrationTransaction(CoreDataPaths paths)
{
    private const int MaximumEntries = 20_000;
    private const long MaximumJournalBytes = 32 * 1024 * 1024;

    internal StorageMigrationPreview[] Preview(string appId, StoragePathTransition[] transitions, CancellationToken ct)
    {
        ValidateTransitions(transitions);
        return transitions.Select(transition =>
        {
            try
            {
                var inspected = Inspect(appId, transition);
                if (inspected.State != "copy")
                    return new StorageMigrationPreview(transition.Id, transition.From, transition.To, inspected.State, 0, 0, null);
                var source = Resolve(appId, transition.From);
                var tree = ReadTree(source, inspected.Source!, ct);
                var bytes = tree.Sum(entry => entry.LogicalBytes);
                return new(transition.Id, transition.From, transition.To, "copy", bytes, bytes, null);
            }
            catch (AppLifecycleException error)
            {
                return new(transition.Id, transition.From, transition.To, "blocked", null, null, error.Code);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or OverflowException)
            {
                return new(transition.Id, transition.From, transition.To, "blocked", null, null, "storage_migration_unsafe");
            }
        }).ToArray();
    }

    internal async Task<StorageMigrationPending?> GetPendingAsync(string appId, DateTimeOffset installation, CancellationToken ct)
    {
        var operation = await ReadAsync(appId, ct);
        if (operation is null || IsTerminal(operation)) return null;
        RequireOwner(operation, installation, operation.TargetManifestDigest);
        return new(operation.TargetManifestDigest, operation.Phase);
    }

    internal async Task BeginAsync(string appId, DateTimeOffset installation, string targetManifestDigest,
        StoragePathTransition[] transitions, CancellationToken ct)
    {
        ValidateTransitions(transitions);
        if (transitions.Length == 0) return;
        var journal = await ReadAsync(appId, ct);
        if (journal is null || IsTerminal(journal))
        {
            if (journal is { Phase: "committed" } && journal.Installation == installation
                && journal.TargetManifestDigest == targetManifestDigest)
                return;
            var items = transitions.Select(transition => Inspect(appId, transition)).ToArray();
            // Preflight every member before changing any binding, even if one earlier item could be copied.
            var volumes = new Dictionary<ulong, (long Needed, string Path)>();
            foreach (var item in items.Where(item => item.Source is not null))
            {
                ct.ThrowIfCancellationRequested();
                var source = Resolve(appId, item.Transition.From);
                var tree = ReadTree(source, item.Source!, ct);
                foreach (var entry in tree)
                {
                    ct.ThrowIfCancellationRequested();
                    var location = entry.RelativePath.Length == 0 ? source : source.Child(entry.RelativePath);
                    _ = StorageFileSystem.ReadMigrationAccess(location.Root, location.Relative, WithBinding(entry, location));
                }
                var target = Resolve(appId, item.Transition.To);
                EnsureParent(target);
                var device = StorageFileSystem.ReadMigrationRoot(target.Root)?.Device
                    ?? throw Unsafe("Could not determine the destination volume.");
                var needed = checked(volumes.GetValueOrDefault(device).Needed + tree.Sum(entry => entry.LogicalBytes));
                volumes[device] = (needed, target.Root);
            }
            foreach (var (needed, volume) in volumes.Values)
            {
                var disk = new DriveInfo(OperatingSystem.IsWindows() ? Path.GetPathRoot(volume)! : volume);
                if (disk.AvailableFreeSpace < needed)
                    throw new AppLifecycleException("storage_migration_space", "The destination volume cannot hold the verified copy while the original remains available.");
            }
            journal = new(appId, installation, targetManifestDigest, Guid.NewGuid().ToString("N"), "preparing", items, Retained: journal?.Retained);
            await SaveAsync(journal, ct);
        }
        else
        {
            RequireOwner(journal, installation, targetManifestDigest);
            if (!journal.Items.Select(item => item.Transition).SequenceEqual(transitions))
                throw Conflict("The reviewed storage transitions changed.");
            if (journal.Phase == "published") return;
            if (journal.Phase != "preparing")
                throw Pending("An interrupted storage migration must be settled before a new one starts.");
        }

        journal = await FinishReapingAsync(journal, ct);
        for (var index = 0; index < journal.Items.Length; index++)
        {
            ct.ThrowIfCancellationRequested();
            var item = journal.Items[index];
            if (item.State is "fresh" or "adopted" or "published") continue;
            var source = Resolve(appId, item.Transition.From);
            var target = Resolve(appId, item.Transition.To);
            if (item.State == "copy" || item.State == "building")
            {
                if (Entry(target) is not null) throw Conflict("The destination appeared after storage review.");
                if (item.Stage is not null)
                {
                    var incomplete = target with { Relative = item.Stage };
                    if (Entry(incomplete) is { } leftover)
                    {
                        RequireIdentity(leftover, item.Target);
                        journal = await ReapAsync(journal, incomplete, ReadTree(incomplete, leftover, ct), ct);
                    }
                }
                var stage = target with { Relative = Sibling(target, Guid.NewGuid().ToString("N"), "stage") };
                StorageFileSystem.CreateMigrationDirectory(stage.Root, stage.Relative);
                var stageEntry = Entry(stage) ?? throw Unsafe("Could not verify the new staging directory.");
                item = item with { State = "building", Stage = stage.Relative, Target = stageEntry };
                await SaveItem(item);

                var original = RequireIdentity(Entry(source), item.Source);
                var sourceFiles = ReadTree(source, original, ct);
                var sourceDigest = await CopyAsync(source, stage, sourceFiles, ct);
                item = item with { State = "staged", Fingerprint = sourceDigest };
                await SaveItem(item);
            }
            if (item.State != "staged" || item.Stage is null || item.Target is null)
                throw Unsafe("The storage migration phase is invalid.");
            var ready = target with { Relative = item.Stage };
            var destination = Entry(target);
            if (destination is null)
            {
                var prepared = RequireIdentity(Entry(ready), item.Target);
                var original = RequireIdentity(Entry(source), item.Source);
                if (await FingerprintAsync(source, ReadTree(source, original, ct), ct) != item.Fingerprint
                    || await FingerprintAsync(ready, ReadTree(ready, prepared, ct), ct) != item.Fingerprint)
                    throw Conflict("The verified source or staged copy changed before publication.");
                StorageFileSystem.RenameMigrationEntry(ready.Root, ready.Relative, target.Relative, prepared);
            }
            else
            {
                RequireIdentity(destination, item.Target);
                if (Entry(ready) is not null) throw Conflict("Both staged and published migration directories are present.");
                var original = RequireIdentity(Entry(source), item.Source);
                if (await FingerprintAsync(source, ReadTree(source, original, ct), ct) != item.Fingerprint
                    || await FingerprintAsync(target, ReadTree(target, destination, ct), ct) != item.Fingerprint)
                    throw Conflict("An interrupted publication no longer matches the verified copy.");
            }
            await SaveItem(item with { State = "published", Stage = null });

            Task SaveItem(StorageMigrationItem state)
            {
                journal.Items[index] = state;
                return SaveAsync(journal, ct);
            }
        }
        await SaveAsync(journal with { Phase = "published" }, ct);
    }

    internal async Task VerifyPublishedAsync(string appId, DateTimeOffset installation, string targetManifestDigest,
        CancellationToken ct)
    {
        var journal = await ReadAsync(appId, ct)
            ?? throw Pending("The reviewed storage migration has not been published.");
        RequireOwner(journal, installation, targetManifestDigest);
        VerifyPublishedBindings(journal, ct);
    }

    internal async Task<string[]> RetainedBackupPathsAsync(string appId, DateTimeOffset installation, CancellationToken ct)
    {
        var journal = await ReadAsync(appId, ct);
        if (journal is null) return [];
        var excluded = new List<string>();
        if (!IsTerminal(journal))
        {
            RequireOwner(journal, installation, journal.TargetManifestDigest);
            VerifyPublishedBindings(journal, ct);
            excluded.AddRange(journal.Items.Where(item => item.State == "published").Select(item => item.Transition.From));
        }
        foreach (var retained in journal.Retained ?? [])
        {
            ct.ThrowIfCancellationRequested();
            if (SameIdentity(Entry(Resolve(appId, retained.Path)), retained.Directory))
                excluded.Add(retained.Path);
        }
        return excluded.Distinct(StringComparer.Ordinal).ToArray();
    }

    private void VerifyPublishedBindings(StorageMigrationJournal journal, CancellationToken ct)
    {
        if (journal.Phase != "published")
            throw Pending("The reviewed storage migration has not been published.");
        var appId = journal.AppId;
        foreach (var item in journal.Items)
        {
            ct.ThrowIfCancellationRequested();
            var source = Entry(Resolve(appId, item.Transition.From));
            var target = Entry(Resolve(appId, item.Transition.To));
            if (item.State == "published")
            {
                RequireIdentity(source, item.Source);
                RequireIdentity(target, item.Target);
            }
            else if (source is not null)
                throw Conflict("A previous binding appeared after the storage layout was reviewed.");
            else if (item.State == "adopted")
                RequireIdentity(target, item.Target);
            else if (item.State != "fresh" || target is { Directory: false })
                throw Unsafe("The published storage binding is no longer a physical directory.");
        }
    }

    internal async Task CommitAsync(string appId, DateTimeOffset installation, string targetManifestDigest, CancellationToken ct)
    {
        var journal = await ReadAsync(appId, ct);
        if (journal is null || IsTerminal(journal)) return;
        RequireOwner(journal, installation, targetManifestDigest);
        if (journal.Phase is not ("published" or "committing"))
            throw Pending("Storage must be published and validated before its previous copy can be retired.");
        if (journal.Phase != "committing")
        {
            VerifyPublishedBindings(journal, ct);
            foreach (var item in journal.Items.Where(item => item.State == "published"))
            {
                var source = Resolve(appId, item.Transition.From);
                var target = Resolve(appId, item.Transition.To);
                RequireIdentity(Entry(target), item.Target);
                var original = RequireIdentity(Entry(source), item.Source);
                if (await FingerprintAsync(source, ReadTree(source, original, ct), ct) != item.Fingerprint)
                    throw Conflict("The previous location changed; both locations have been kept.");
            }
            journal = journal with { Phase = "committing" };
            await SaveAsync(journal, ct);
        }

        // A restarted Core must still see the published target before deleting any remaining
        // original, including after interruption in the middle of verified retirement.
        foreach (var item in journal.Items.Where(item => item.State is "published" or "retiring" or "committed"))
            RequireIdentity(Entry(Resolve(appId, item.Transition.To)), item.Target);
        journal = await FinishReapingAsync(journal, ct);
        for (var index = 0; index < journal.Items.Length; index++)
        {
            ct.ThrowIfCancellationRequested();
            var item = journal.Items[index];
            if (item.State is not ("published" or "retiring")) continue;
            var source = Resolve(appId, item.Transition.From);
            var target = Resolve(appId, item.Transition.To);
            RequireIdentity(Entry(target), item.Target);
            var retired = source with { Relative = Sibling(source, journal.Id, "previous") };
            var original = Entry(source);
            var saved = Entry(retired);
            if (item.State == "published")
            {
                RequireIdentity(original, item.Source);
                if (saved is not null) throw Conflict("The private retirement directory is occupied.");
                journal.Items[index] = item with { State = "retiring" };
                await SaveAsync(journal, ct);
            }
            if (original is not null)
            {
                if (saved is not null) throw Conflict("Both copies of the previous location are present.");
                RequireIdentity(original, item.Source);
                if (await FingerprintAsync(source, ReadTree(source, original, ct), ct) != item.Fingerprint)
                    throw Conflict("The previous location changed; both locations have been kept.");
                StorageFileSystem.RenameMigrationEntry(source.Root, source.Relative, retired.Relative, original);
                saved = RequireIdentity(Entry(retired), item.Source);
            }
            if (saved is not null)
            {
                RequireIdentity(saved, item.Source);
                var tree = ReadTree(retired, saved, ct);
                if (await FingerprintAsync(retired, tree, ct) != item.Fingerprint)
                    throw Conflict("The retired copy changed and has been kept.");
                journal = await ReapAsync(journal, retired, tree, ct);
            }
            journal.Items[index] = item with { State = "committed" };
            await SaveAsync(journal, ct);
        }
        await SaveAsync(journal with { Phase = "committed" }, ct);
    }

    internal async Task RollbackAsync(string appId, DateTimeOffset installation, string targetManifestDigest, CancellationToken ct)
    {
        var journal = await ReadAsync(appId, ct);
        if (journal is null || journal.Phase == "rolled-back") return;
        RequireOwner(journal, installation, targetManifestDigest);
        if (journal.Phase is "committed" or "committing")
            throw Pending("Storage validation committed the new layout; retirement must finish.");
        if (journal.Phase != "rolling-back")
        {
            journal = journal with { Phase = "rolling-back" };
            await SaveAsync(journal, ct);
        }
        journal = await FinishReapingAsync(journal, ct);
        for (var index = journal.Items.Length - 1; index >= 0; index--)
        {
            ct.ThrowIfCancellationRequested();
            var item = journal.Items[index];
            if (item.State is "fresh" or "adopted" or "rolled-back") continue;
            var source = Resolve(appId, item.Transition.From);
            var target = Resolve(appId, item.Transition.To);
            var original = RequireIdentity(Entry(source), item.Source);
            if (item.Fingerprint is not null && await TryMatchAsync(source, original, item.Fingerprint, ct) is null)
                throw Conflict("The previous location changed; both locations have been kept.");

            var parked = target with { Relative = Sibling(target, journal.Id, "rollback") };
            var destination = Entry(target);
            var prior = Entry(parked);
            // A target that appeared independently during preparation remains untouched.
            if (destination is not null && SameIdentity(destination, item.Target) && item.State is not ("copy" or "building"))
            {
                RequireIdentity(destination, item.Target);
                if (prior is not null) throw Conflict("A private rollback directory is already occupied.");
                StorageFileSystem.RenameMigrationEntry(target.Root, target.Relative, parked.Relative, destination);
                prior = RequireIdentity(Entry(parked), item.Target);
            }
            if (prior is not null)
            {
                RequireIdentity(prior, item.Target);
                // The candidate might have written during its attempted startup. Move such bytes
                // out of the public binding and leave them intact for recovery.
                var unchanged = await TryMatchAsync(parked, prior, item.Fingerprint, ct);
                if (unchanged is not null)
                    journal = await ReapAsync(journal, parked, unchanged, ct);
                else
                {
                    var relative = parked.Tier + "/" + parked.Relative;
                    if (!(journal.Retained ?? []).Any(entry => entry.Path == relative))
                        journal = journal with { Retained = [.. journal.Retained ?? [], new(relative, prior)] };
                }
            }
            if (item.Stage is not null)
            {
                var stage = target with { Relative = item.Stage };
                if (Entry(stage) is { } current)
                {
                    RequireIdentity(current, item.Target);
                    journal = await ReapAsync(journal, stage, ReadTree(stage, current, ct), ct);
                }
            }
            journal.Items[index] = item with { State = "rolled-back" };
            await SaveAsync(journal, ct);
        }
        await SaveAsync(journal with { Phase = "rolled-back" }, ct);
    }

    private StorageMigrationItem Inspect(string appId, StoragePathTransition transition)
    {
        var source = Entry(Resolve(appId, transition.From));
        var target = Entry(Resolve(appId, transition.To));
        if (source is { Directory: false } || target is { Directory: false })
            throw Unsafe("A migration binding is not a physical directory.");
        if (source is not null && target is not null)
            throw Conflict("Both migration bindings are populated; neither directory was changed.");
        return new(transition, source is not null ? "copy" : target is not null ? "adopted" : "fresh", source, target);
    }

    private sealed record Binding(string AppRoot, string Tier, string Relative)
    {
        public string Root => Path.Combine(AppRoot, Tier);
        public string Full => Path.Combine(Root, Relative.Replace('/', Path.DirectorySeparatorChar));
        public Binding Child(string relative) => this with { Relative = Relative + "/" + relative };
    }

    private Binding Resolve(string appId, string binding)
    {
        var slash = binding.IndexOf('/');
        return new(AppRoot(appId), binding[..slash], binding[(slash + 1)..]);
    }

    private string AppRoot(string appId)
    {
        var appRoot = CoreDataPaths.ResolveContainedPath(paths.AppsRoot, appId);
        var appNamespace = Path.GetRelativePath(paths.DataRoot, appRoot).Replace(Path.DirectorySeparatorChar, '/');
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, appNamespace) is not { Directory: true })
            throw Unsafe("App storage does not have a verified managed root.");
        return appRoot;
    }

    private static StorageFileEntry? Entry(Binding binding)
    {
        if (!Exists(binding.Root)) return null;
        // A provisioned data/cache root may be on another volume. No descendants may introduce
        // additional mounts, aliases, symlinks, or reparse points.
        if (StorageFileSystem.ReadMigrationRoot(binding.Root) is null)
            throw Unsafe("The private data/cache root is not a verified physical directory.");
        var segments = binding.Relative.Split('/');
        var partial = "";
        foreach (var part in segments)
        {
            partial = partial.Length == 0 ? part : partial + "/" + part;
            var full = Path.Combine(binding.Root, partial.Replace('/', Path.DirectorySeparatorChar));
            if (!Exists(full)) return null;
            var current = StorageFileSystem.ReadManagedEntry(binding.Root, partial)
                ?? throw Unsafe("A storage binding is linked, on a foreign nested mount, or unreadable.");
            if (partial == binding.Relative) return current;
            if (!current.Directory) throw Unsafe("A storage binding parent is not a directory.");
        }
        throw Unsafe("A storage binding is empty.");
    }

    private static bool Exists(string path)
    {
        try { _ = File.GetAttributes(path); return true; }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return false; }
    }

    private static void EnsureParent(Binding binding)
    {
        if (!Exists(binding.Root)) StorageFileSystem.CreateMigrationDirectory(binding.AppRoot, binding.Tier);
        if (StorageFileSystem.ReadMigrationRoot(binding.Root) is null)
            throw Unsafe("The private data/cache root is not a verified physical directory.");
        var partial = "";
        foreach (var part in binding.Relative.Split('/').SkipLast(1))
        {
            partial = partial.Length == 0 ? part : partial + "/" + part;
            var component = binding with { Relative = partial };
            var existing = Entry(component);
            if (existing is null) StorageFileSystem.CreateMigrationDirectory(binding.Root, partial);
            else if (!existing.Directory) throw Unsafe("A storage binding parent is not a directory.");
        }
    }

    private static string Sibling(Binding binding, string id, string kind)
    {
        var slash = binding.Relative.LastIndexOf('/');
        var parent = slash < 0 ? "" : binding.Relative[..(slash + 1)];
        var bindingId = Convert.ToHexStringLower(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(binding.Relative)))[..16];
        return parent + $".hosty-storage-{kind}-{id}-{bindingId}";
    }

    private static StorageFileEntry[] ReadTree(Binding root, StorageFileEntry expected, CancellationToken ct)
    {
        var top = RequireIdentity(Entry(root), expected);
        if (!top.Directory) throw Unsafe("A migration tree is not a directory.");
        var entries = new List<StorageFileEntry> { top with { RelativePath = "" } };
        Visit(root, "", 0);
        RequireIdentity(Entry(root), expected);
        return entries.OrderBy(entry => entry.RelativePath, StringComparer.Ordinal).ToArray();

        void Visit(Binding directory, string prefix, int depth)
        {
            if (depth > 128) throw Unsafe("The migration tree exceeds the supported depth.");
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var path in Directory.EnumerateFileSystemEntries(directory.Full))
            {
                ct.ThrowIfCancellationRequested();
                if (entries.Count >= MaximumEntries)
                    throw Unsafe("The storage tree exceeds the supported entry count.");
                var name = Path.GetFileName(path);
                if (!PortableName(name) || prefix.Length + name.Length > 600 || !names.Add(name))
                    throw Unsafe("A storage entry cannot be represented portably without an alias.");
                var child = directory.Child(name);
                var entry = Entry(child) ?? throw Unsafe("A storage entry vanished while being checked.");
                if (entry.Version is null || !entry.Directory && entry.Version.Value.Links != 1)
                    throw Unsafe("The storage tree includes a linked file or unverified filesystem entry.");
                var relative = prefix + name;
                entries.Add(entry with { RelativePath = relative });
                if (entry.Directory) Visit(child, relative + "/", depth + 1);
            }
        }
    }

    private static bool PortableName(string name)
        => name.Length is > 0 and <= 240 && name is not ("." or "..") && !name.EndsWith('.') && !name.EndsWith(' ')
            && !name.Any(character => char.IsControl(character) || character is '\\' or '/' or ':' or '"' or '*' or '<' or '>' or '?' or '|')
            && !System.Text.RegularExpressions.Regex.IsMatch(name.Split('.')[0],
                @"\A(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\z",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    private static StorageFileEntry RequireIdentity(StorageFileEntry? actual, StorageFileEntry? expected)
        => SameIdentity(actual, expected) ? actual! : throw Conflict("A previously reviewed storage directory has changed.");

    private static bool SameIdentity(StorageFileEntry? actual, StorageFileEntry? expected)
        => actual is not null && expected is not null && actual.Device == expected.Device
            && actual.Inode == expected.Inode && actual.InodeHigh == expected.InodeHigh
            && actual.Directory == expected.Directory;

    private static AppLifecycleException Conflict(string message) => new("storage_migration_conflict", message);
    private static AppLifecycleException Pending(string message) => new("storage_migration_pending", message);
    private static AppLifecycleException Unsafe(string message) => new("storage_migration_unsafe", message);
    private static bool IsTerminal(StorageMigrationJournal journal) => journal.Phase is "committed" or "rolled-back";

    private static void RequireOwner(StorageMigrationJournal journal, DateTimeOffset installation, string digest)
    {
        if (journal.Installation != installation || journal.TargetManifestDigest != digest)
            throw Pending("A different installation or manifest owns the unfinished storage migration.");
    }

    private static void ValidateTransitions(StoragePathTransition[] transitions)
    {
        if (transitions.Length > 32) throw Unsafe("Too many storage transitions.");
        var bindings = new List<string>();
        foreach (var transition in transitions)
        {
            foreach (var path in new[] { transition.From, transition.To })
            {
                var segments = path.Split('/');
                if (segments.Length < 2 || segments[0] is not ("data" or "cache") || segments.Skip(1).Any(name => !PortableName(name)
                        || name.StartsWith(".hosty-storage-", StringComparison.OrdinalIgnoreCase))
                    || bindings.Any(binding => binding.Equals(path, StringComparison.OrdinalIgnoreCase)
                        || binding.StartsWith(path + "/", StringComparison.OrdinalIgnoreCase)
                        || path.StartsWith(binding + "/", StringComparison.OrdinalIgnoreCase)))
                    throw Unsafe("Storage transitions need disjoint exact subdirectories inside private data/cache.");
                bindings.Add(path);
            }
        }
    }

    private string JournalDirectory(string appId)
    {
        if (!PortableName(appId) || !CoreDataPaths.IsSafePathSegment(appId))
            throw Unsafe("An app storage migration requires a valid app identity.");
        return Path.Combine(paths.CoreRoot, "storage-migrations", appId);
    }

    private async Task<StorageMigrationJournal?> ReadAsync(string appId, CancellationToken ct)
    {
        var directory = JournalDirectory(appId);
        var file = Path.Combine(directory, "filesystem.json");
        if (!Exists(file)) return null;
        var relative = Path.GetRelativePath(paths.CoreRoot, file).Replace(Path.DirectorySeparatorChar, '/');
        if (StorageFileSystem.ReadManagedEntry(paths.CoreRoot, relative) is not
            { Directory: false, Version.Links: 1, LogicalBytes: > 0 and <= MaximumJournalBytes } entry)
            throw Unsafe("The storage migration journal cannot be verified.");
        await using var stream = StorageFileSystem.OpenManagedFile(paths.CoreRoot, relative, entry)
            ?? throw Unsafe("The storage migration journal changed while opening.");
        try
        {
            var journal = await JsonSerializer.DeserializeAsync(stream, StorageMigrationJson.Default.StorageMigrationJournal, ct)
                ?? throw Unsafe("The storage migration journal is empty.");
            if (journal.AppId != appId || !Guid.TryParseExact(journal.Id, "N", out _)
                || journal.Phase is not ("preparing" or "published" or "committing" or "committed" or "rolling-back" or "rolled-back"))
                throw Unsafe("The storage migration journal has unrecognized ownership or state.");
            ValidateTransitions(journal.Items.Select(item => item.Transition).ToArray());
            foreach (var retained in journal.Retained ?? [])
                if (!IsPrivateJournalPath(retained.Path, "rollback") || !retained.Directory.Directory)
                    throw Unsafe("A retained migration binding in the journal is invalid.");
            if (journal.Reaping is { } reaping && (!IsPrivateJournalPath(reaping.Tier + "/" + reaping.Path)
                || reaping.Entries is not { Length: > 0 and <= MaximumEntries }
                || reaping.Entries[0] is not { RelativePath.Length: 0, Directory: true }))
                throw Unsafe("A migration retirement binding in the journal is invalid.");
            foreach (var item in journal.Items)
            {
                if (item.Stage is not null && !IsPrivateJournalPath(item.Transition.To.Split('/')[0] + "/" + item.Stage, "stage"))
                    throw Unsafe("A migration staging binding in the journal is invalid.");
            }
            return journal;
        }
        catch (JsonException) { throw Unsafe("The storage migration journal is unreadable."); }
    }

    private static bool IsPrivateJournalPath(string path, string? kind = null)
    {
        var segments = path.Split('/');
        if (segments.Length < 2 || segments[0] is not ("data" or "cache")
            || segments.Skip(1).Any(name => !PortableName(name))) return false;
        var kinds = kind is null ? new[] { "stage", "rollback", "previous" } : [kind];
        return kinds.Any(candidate => System.Text.RegularExpressions.Regex.IsMatch(segments[^1],
            @"\A\.hosty-storage-" + candidate + @"-[0-9a-f]{32}-[0-9a-f]{16}\z"));
    }

    private async Task SaveAsync(StorageMigrationJournal journal, CancellationToken ct)
    {
        var directory = JournalDirectory(journal.AppId);
        var parent = Path.GetDirectoryName(directory)!;
        if (!Exists(parent)) CreateJournalDirectory(paths.CoreRoot, "storage-migrations");
        if (!Exists(directory)) CreateJournalDirectory(paths.CoreRoot, "storage-migrations/" + journal.AppId);
        var relative = Path.GetRelativePath(paths.CoreRoot, directory).Replace(Path.DirectorySeparatorChar, '/');
        if (StorageFileSystem.ReadManagedEntry(paths.CoreRoot, relative) is not { Directory: true })
            throw Unsafe("The storage migration journal directory is unsafe.");

        var file = Path.Combine(directory, "filesystem.json");
        if (Exists(file) && StorageFileSystem.ReadManagedEntry(paths.CoreRoot, relative + "/filesystem.json") is not
            { Directory: false, Version.Links: 1 })
            throw Unsafe("The storage migration journal has been replaced.");
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        var publicationOwnsTemp = false;
        try
        {
            await using (var stream = SecureFileSystem.CreatePrivateFile(temp, FileMode.CreateNew))
            {
                await JsonSerializer.SerializeAsync(stream, journal, StorageMigrationJson.Default.StorageMigrationJournal, ct);
                if (stream.Length > MaximumJournalBytes) throw Unsafe("The storage migration journal exceeds its supported size.");
                stream.Flush(flushToDisk: true);
            }
            publicationOwnsTemp = true;
            CoreLaunchFiles.PublishTemporaryFile(temp, file);
            StorageFileSystem.FlushMigrationDirectory(directory);
        }
        finally { if (!publicationOwnsTemp) File.Delete(temp); }
    }

    private static void CreateJournalDirectory(string root, string relative)
    {
        try { StorageFileSystem.CreateMigrationDirectory(root, relative); }
        catch (IOException)
        {
            // Other apps have independent lifecycle locks and can create the shared parent.
            if (StorageFileSystem.ReadManagedEntry(root, relative) is not { Directory: true }) throw;
        }
    }
}
