using Haas.Hosty.Launch;
using System.IO.Compression;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record RestoreIdentity(ulong Device, ulong Inode, ulong High, bool Directory)
{
    internal static RestoreIdentity? Of(StorageFileEntry? entry) => entry is null ? null : new(entry.Device, entry.Inode, entry.InodeHigh, entry.Directory);
}

internal sealed record GroupedRestoreSwap(string Path, RestoreIdentity? Original, RestoreIdentity? Incoming);
internal sealed record GroupedRestoreStage(string Root, RestoreIdentity Identity);
internal sealed record GroupedRestoreJournal(string AppId, DateTimeOffset Installation, string Token, string Phase,
    GroupedRestoreStage[] Stages, GroupedRestoreSwap[] Swaps);

internal static partial class GroupedRestore
{
    private static string JournalPath(CoreDataPaths paths, string id)
        => Path.Combine(CoreDataPaths.ResolveContainedPath(Path.Combine(paths.CoreRoot, "group-restores"), id), "transaction.json");

    internal static bool IsPending(CoreDataPaths paths, string id)
    {
        var file = JournalPath(paths, id);
        if (CoreDataPaths.ContainsSymbolicLink(paths.CoreRoot, file)) throw GroupedBackup.Changed();
        if (StorageFileSystem.ReadManagedEntry(paths.CoreRoot, $"group-restores/{id}/transaction.json") is { Directory: false, Version.Links: 1 }) return true;
        if (File.Exists(file) || Directory.Exists(file)) throw Incompatible();
        return false;
    }

    internal static void RequireSettled(CoreDataPaths paths, string id)
    {
        if (IsPending(paths, id)) throw new AppLifecycleException("backup_restore_pending", "Complete the pending restore before creating a checkpoint.");
    }

    private static string Stage(string root, string token) => root + "/.hosty-restore-" + token;
    private static string Root(string path) => path.Split('/', 2)[0];
    private static string Incoming(string path, string token) => Stage(Root(path), token) + "/new" + path[Root(path).Length..];
    private static bool Within(string path, string root) => path == root || path.StartsWith(root + "/", StringComparison.Ordinal);

    internal static async Task RestoreAsync(CoreDataPaths paths, AppRecord installation, AppBackupScope target, AppBackupRecord backup, Stream payloadStream, CancellationToken ct)
    {
        var id = installation.Id;
        RequireSettled(paths, id);
        var fs = new GroupedStorageFiles(paths, id);
        var token = Guid.NewGuid().ToString("N");
        var stages = new List<GroupedRestoreStage>();
        var journal = new GroupedRestoreJournal(id, installation.InstalledAt, token, "staging", [], []);
        var journalPath = JournalPath(paths, id);
        await JsonStorage.WriteDurablePrivateAsync(journalPath, journal, ct);
        try
        {
            var layout = installation.StorageGroups!;
            var source = backup.Coverage;
            var moves = source is null ? layout.TransitionsFrom(null) : (layout.Migrations ?? []).Where(m => m.FromRevision == source.LayoutRevision).ToArray();
            var roots = target.Groups!.SelectMany(g => g.Paths).Select(Root).Append("data").Distinct(StringComparer.Ordinal);
            foreach (var root in roots)
            {
                // Each stage lives on the same volume as the entries it replaces.
                EnsureDirectory(fs, root);
                var stage = Stage(root, token);
                fs.CreateDirectory(stage);
                stages.Add(new(root, RestoreIdentity.Of(fs.Inspect(stage))!));
                journal = journal with { Stages = stages.ToArray() };
                await JsonStorage.WriteDurablePrivateAsync(journalPath, journal, ct);
                fs.CreateDirectory(stage + "/new");
                fs.CreateDirectory(stage + "/old");
            }

            if (payloadStream.Length != backup.ArchiveSize) throw GroupedBackup.Corrupt();
            using var zip = new ZipArchive(payloadStream, ZipArchiveMode.Read, leaveOpen: true);
            if (source is not null)
            {
                var payload = zip.Entries.Where(e => e.FullName != GroupedBackup.IndexName && !e.FullName.EndsWith('/')).ToArray();
                if (backup.LogicalBytes < 0 || backup.FileCount != payload.Length || backup.LogicalBytes != payload.Sum(e => e.Length))
                    throw GroupedBackup.Corrupt();
            }
            var claimed = target.Groups!.SelectMany(g => g.Paths).ToArray();
            var covered = new HashSet<string>(StringComparer.Ordinal);
            var preserve = (await new StorageMigrationTransaction(paths).RetainedBackupPathsAsync(id, installation.InstalledAt, ct)).ToHashSet(StringComparer.Ordinal);
            var legacyAdopt = new HashSet<string>(StringComparer.Ordinal);
            var archivedSlots = new Dictionary<(string Id, int Index), string?>();
            var inherited = new HashSet<string>(StringComparer.Ordinal);
            var reviewedPaths = claimed.Concat(preserve).Concat(moves.Select(m => m.From))
                .Concat(source?.Groups?.SelectMany(g => g.Paths) ?? []).Distinct().ToArray();
            fs.ValidateBindings(reviewedPaths);
            if (source is null)
            {
                foreach (var move in moves)
                    if (fs.Inspect(move.From) is not null && fs.Inspect(move.To) is not null) throw Incompatible();
                foreach (var path in target.Groups!.Where(g => g.Backup == "include").SelectMany(g => g.Paths))
                    if (Within(path, "data")) covered.Add(path);
                foreach (var move in moves)
                    if (fs.Inspect(move.To) is not null) preserve.Add(move.To);
            }
            else
            {
                if (!source.IsValid() || source.LayoutRevision > target.LayoutRevision ||
                    source.LayoutRevision == target.LayoutRevision && !AppBackupScope.Same(source, target)) throw Incompatible();
                foreach (var old in source.Groups!.Where(g => g.Backup == "include"))
                {
                    var current = target.Groups!.SingleOrDefault(g => g.Id == old.Id);
                    for (var i = 0; i < old.Paths.Length; i++)
                    {
                        var originalPath = old.Paths[i];
                        string? destination = originalPath;
                        if (current?.Backup == "exclude") destination = null;
                        else if (current is null)
                        {
                            if (!Within(originalPath, "data") || claimed.Any(p => StorageGroupLayout.Overlaps(p, originalPath))) throw Incompatible();
                        }
                        else if (!current.Paths.Contains(originalPath, StringComparer.Ordinal))
                        {
                            destination = moves.SingleOrDefault(m => m.GroupId == current.Id && m.From == originalPath)?.To;
                            if (destination is null || !current.Paths.Contains(destination, StringComparer.Ordinal)) throw Incompatible();
                        }
                        archivedSlots.Add((old.Id, i), destination);
                        if (destination is not null) covered.Add(destination);
                    }
                }
                foreach (var path in target.Groups!.Where(g => g.Backup == "include").SelectMany(g => g.Paths))
                {
                    if (!covered.Contains(path) && Within(path, "data") && !source.Groups!.SelectMany(g => g.Paths).Any(p => StorageGroupLayout.Overlaps(path, p)))
                    {
                        inherited.Add(path);
                        covered.Add(path);
                    }
                }
            }

            var aliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var stagedFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var archivedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var permissions = new List<(string Path, StorageMigrationAccess? Access, uint? LegacyMode)>();
            using var inventory = new GroupedBackup.Inventory();
            foreach (var entry in zip.Entries)
            {
                ct.ThrowIfCancellationRequested();
                if (source is not null && entry.FullName == GroupedBackup.IndexName) continue;
                var directory = entry.FullName.EndsWith('/');
                var name = directory ? entry.FullName[..^1] : entry.FullName;
                var segments = name.Split('/');
                if (segments.Length > 256 || !archivedNames.Add(name.Normalize())) throw GroupedBackup.Corrupt();
                foreach (var segment in segments) GroupedStorageFiles.RequirePortable(segment);
                var kind = (entry.ExternalAttributes >> 16) & 0xf000;
                if (kind != 0 && kind != (directory ? 0x4000 : 0x8000) || directory && entry.Length != 0) throw GroupedBackup.Corrupt();
                var path = Map(name);
                if (path is not null && preserve.Any(p => Within(path, p))) path = null;
                if (path is not null)
                {
                    if (path.Contains("/.hosty-restore-" + token, StringComparison.Ordinal)) throw GroupedBackup.Corrupt();
                    var prefix = "";
                    foreach (var segment in path.Split('/'))
                    {
                        prefix = prefix.Length == 0 ? segment : prefix + "/" + segment;
                        if (aliases.TryGetValue(prefix.Normalize(), out var exact) && exact != prefix) throw GroupedBackup.Corrupt();
                        aliases[prefix.Normalize()] = prefix;
                    }
                    if (source is not null && path.Contains('/') && entry.Comment != "")
                    {
                        if (JsonSerializer.Deserialize(entry.Comment, CoreJson.TypeInfo<StorageMigrationAccess>()) is not { Mode: <= 511 } access) throw GroupedBackup.Corrupt();
                        if (OperatingSystem.IsWindows() != (access.Acl is not null)) throw Incompatible();
                        permissions.Add((Incoming(path, token), access, null));
                    }
                    if (source is null && !OperatingSystem.IsWindows() && kind != 0)
                        permissions.Add((Incoming(path, token), null, (uint)((entry.ExternalAttributes >> 16) & 0x1ff)));
                    if (!stagedFiles.Add(path)) throw GroupedBackup.Corrupt();
                    if (directory) EnsureDirectory(fs, Incoming(path, token));
                    else EnsureDirectory(fs, Incoming(path[..path.LastIndexOf('/')], token));
                }
                if (directory) inventory.Add(entry.FullName, null, 0);
                else
                {
                    await using var stream = entry.Open();
                    await using var output = path is null ? null : fs.CreateFile(Incoming(path, token));
                    var hash = await GroupedBackup.CopyAsync(stream, output, entry.Length, ct);
                    output?.Flush(flushToDisk: true);
                    inventory.Add(entry.FullName, hash, entry.Length);
                }
            }
            if (inventory.Files != backup.FileCount) throw GroupedBackup.Corrupt();
            if (source is not null)
            {
                var indexes = zip.Entries.Where(e => e.FullName == GroupedBackup.IndexName).ToArray();
                if (indexes is not [var index] || index.Length is <= 0 or > 128 * 1024) throw GroupedBackup.Corrupt();
                await using var stream = index.Open();
                var verified = await JsonSerializer.DeserializeAsync(stream, CoreJson.TypeInfo<GroupedArchiveIndex>(), ct);
                if (verified is null || !AppBackupScope.Same(source, verified.Coverage) || verified.Files != inventory.Files ||
                    backup.LogicalBytes != inventory.Bytes || verified.Bytes != inventory.Bytes || verified.Sha256 != inventory.Finish())
                    throw GroupedBackup.Corrupt();
            }
            foreach (var (path, access, legacyMode) in permissions.OrderByDescending(item => item.Path.Length))
            {
                var (root, relative) = fs.Boundary(path);
                var witness = fs.Inspect(path) ?? throw GroupedBackup.Changed();
                var permissionsToRestore = access ?? StorageFileSystem.ReadMigrationAccess(root, relative, witness) with { Mode = legacyMode!.Value };
                StorageFileSystem.SetMigrationAccess(root, relative, witness, permissionsToRestore);
            }
            var swaps = new List<GroupedRestoreSwap>();
            foreach (var root in stages) Plan(root.Root);
            journal = journal with { Phase = "switching", Swaps = swaps.ToArray() };
            await JsonStorage.WriteDurablePrivateAsync(journalPath, journal, ct);
            for (int i = 0; i < swaps.Count; i++)
            {
                ct.ThrowIfCancellationRequested();
                var swap = swaps[i];
                var old = Stage(Root(swap.Path), token) + "/old/" + i;
                if (swap.Original is not null) fs.Move(swap.Path, old, swap.Original);
                if (swap.Incoming is not null) fs.Move(Incoming(swap.Path, token), swap.Path, swap.Incoming);
            }
            journal = journal with { Phase = "committed" };
            await JsonStorage.WriteDurablePrivateAsync(journalPath, journal, CancellationToken.None);

            string? Map(string name)
            {
                if (source is null)
                {
                    var original = "data/" + name;
                    GroupedStorageFiles.CheckAliases(original, reviewedPaths);
                    var move = moves.SingleOrDefault(m => Within(original, m.From));
                    if (move is not null)
                    {
                        if (preserve.Contains(move.To)) return null;
                        legacyAdopt.Add(move.To);
                        return move.To + original[move.From.Length..];
                    }
                    return claimed.Any(p => Within(original, p) && !covered.Contains(p)) ? null : original;
                }

                if (Within(name, "unclassified"))
                {
                    var physical = "data" + name["unclassified".Length..];
                    GroupedStorageFiles.CheckAliases(physical, reviewedPaths);
                    if (source.Groups!.SelectMany(g => g.Paths).Any(p => Within(physical, p))) throw GroupedBackup.Corrupt();
                    return claimed.Any(p => Within(physical, p) && !inherited.Contains(p)) ? null : physical;
                }
                var parts = name.Split('/', 4);
                if (parts.Length < 3 || parts[0] != "groups" || !int.TryParse(parts[2], out var slot) || slot.ToString() != parts[2])
                    throw GroupedBackup.Corrupt();
                var old = source.Groups!.SingleOrDefault(g => g.Id == parts[1] && g.Backup == "include");
                if (old is null || slot < 0 || slot >= old.Paths.Length) throw GroupedBackup.Corrupt();
                var location = archivedSlots[(old.Id, slot)];
                return location is null ? null : location + (parts.Length == 4 ? "/" + parts[3] : "");
            }

            void Plan(string path)
            {
                ct.ThrowIfCancellationRequested();
                var root = Root(path);
                if (path == Stage(root, token)) return;
                GroupedStorageFiles.CheckAliases(path, reviewedPaths);
                if (preserve.Any(p => Within(path, p))) return;
                var binding = claimed.SingleOrDefault(p => Within(path, p));
                var implicitData = Within(path, "data") && binding is null;
                // A group newly included in this layout was not captured by an older grouped archive.
                bool managed = binding is null ? implicitData : covered.Contains(binding) || legacyAdopt.Contains(binding);
                bool subdivide = path == root || claimed.Concat(preserve).Any(p => p.StartsWith(path + "/", StringComparison.Ordinal));
                // A group excluded in the archived layout has no payload in the implicit remainder.
                bool previouslyClaimed = source?.Groups?.SelectMany(g => g.Paths).Any(p => Within(path, p)) == true;
                if (implicitData && previouslyClaimed) managed = covered.Any(p => Within(path, p));
                if (implicitData && source?.Groups?.SelectMany(g => g.Paths).Any(p => p.StartsWith(path + "/", StringComparison.Ordinal)) == true)
                    subdivide = true;
                if (!managed && !subdivide) return;
                var incoming = fs.Inspect(Incoming(path, token));
                var original = fs.Inspect(path);
                if (subdivide)
                {
                    if (incoming is { Directory: false } || original is { Directory: false }) throw Incompatible();
                    if (original is null && incoming is not null)
                    {
                        swaps.Add(new(path, null, RestoreIdentity.Of(incoming)));
                        return;
                    }
                    var children = (incoming is null ? [] : fs.Children(Incoming(path, token))).Concat(original is null ? [] : fs.Children(path))
                        .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
                    GroupedStorageFiles.ValidateNames(children);
                    foreach (var child in children) Plan(path + "/" + child);
                }
                else if (original is not null || incoming is not null)
                {
                    if (covered.Contains(path) || legacyAdopt.Contains(path))
                        if (original is { Directory: false } || incoming is { Directory: false }) throw Incompatible();
                    fs.CheckTree(path, ct);
                    swaps.Add(new(path, RestoreIdentity.Of(original), RestoreIdentity.Of(incoming)));
                }
            }
        }
        finally { await RecoverAsync(paths, installation, CancellationToken.None); }
    }

    internal static async Task RecoverAsync(CoreDataPaths paths, AppRecord app, CancellationToken ct)
    {
        var file = JournalPath(paths, app.Id);
        if (!IsPending(paths, app.Id)) return;
        var relative = $"group-restores/{app.Id}/transaction.json";
        var observed = StorageFileSystem.ReadManagedEntry(paths.CoreRoot, relative);
        if (observed is not { Directory: false, Version.Links: 1 }) throw Incompatible();
        GroupedRestoreJournal? journal;
        await using (var input = StorageFileSystem.OpenManagedFile(paths.CoreRoot, relative, observed) ?? throw Incompatible())
            journal = await JsonSerializer.DeserializeAsync(input, CoreJson.TypeInfo<GroupedRestoreJournal>(), ct);
        if (journal is { Phase: PrimarySwitch or PrimaryCommitted })
        {
            RecoverPrimary(paths, app.Id, app.InstalledAt, journal);
            return;
        }
        if (journal is null || journal.AppId != app.Id || journal.Installation != app.InstalledAt || !Guid.TryParseExact(journal.Token, "N", out _)
            || journal.Phase is not ("staging" or "switching" or "committed" or "rolled-back") || journal.Stages is null || journal.Swaps is null)
            throw Incompatible();
        var fs = new GroupedStorageFiles(paths, app.Id);
        foreach (var stage in journal.Stages)
        {
            if (stage.Root is not ("data" or "cache")) throw Incompatible();
            var actual = RestoreIdentity.Of(fs.Inspect(Stage(stage.Root, journal.Token)));
            if (actual != stage.Identity && (actual is not null || journal.Phase == "switching")) throw Incompatible();
        }
        if (journal.Phase == "switching")
        {
            for (var i = journal.Swaps.Length - 1; i >= 0; i--)
            {
                var swap = journal.Swaps[i];
                var stage = Stage(Root(swap.Path), journal.Token);
                var old = stage + "/old/" + i;
                var incoming = Incoming(swap.Path, journal.Token);
                var live = RestoreIdentity.Of(fs.Inspect(swap.Path));
                if (live is not null && live == swap.Incoming)
                {
                    fs.Move(swap.Path, incoming, live);
                    live = null;
                }
                if (live is null && swap.Original is not null) fs.Move(old, swap.Path, swap.Original);
                else if (live != swap.Original) throw Incompatible();
            }
            journal = journal with { Phase = "rolled-back" };
            await JsonStorage.WriteDurablePrivateAsync(file, journal, ct);
        }
        if (journal.Phase == "committed")
        {
            foreach (var swap in journal.Swaps)
                if (RestoreIdentity.Of(fs.Inspect(swap.Path)) != swap.Incoming) throw Incompatible();
        }
        foreach (var stage in journal.Stages)
            fs.Remove(Stage(stage.Root, journal.Token), ct);
        File.Delete(file);
        StorageFileSystem.FlushMigrationDirectory(Path.GetDirectoryName(file)!);
    }

    private static void EnsureDirectory(GroupedStorageFiles fs, string path)
    {
        if (fs.Inspect(path) is { } existing)
        {
            if (!existing.Directory) throw Incompatible();
            return;
        }
        if (path.IndexOf('/') >= 0) EnsureDirectory(fs, path[..path.LastIndexOf('/')]);
        fs.CreateDirectory(path);
    }

    private static AppLifecycleException Incompatible() => new("backup_layout_incompatible", "The archive or pending restore cannot be reconciled safely with this installation's private layout.");
}
