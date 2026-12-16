using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

internal sealed record AppResetFilePlan(int Version, string AppId, string RequestId, StorageFileEntry AppRoot,
    AppResetTierPlan[] Tiers);
internal sealed record AppResetTierPlan(string Name, StorageFileEntry? Root, StorageFileEntry[] Entries);

[JsonSerializable(typeof(AppResetFilePlan))]
internal sealed partial class SingleAppResetJson : JsonSerializerContext;

/// <summary>Resets the private files of a stopped app while its lifecycle lock is held.</summary>
internal sealed class SingleAppResetFiles(CoreDataPaths paths, string appId)
{
    private const int MaxEntries = 40_000;
    private const int MaxDepth = 128;
    private const int MaxRelativeLength = 1024;
    private static readonly string[] Tiers = ["data", "cache"];
    private const string Seal = "sealed";
    private const string PendingSeal = "sealing";
    private string AppPath => CoreDataPaths.ResolveContainedPath(paths.AppsRoot, appId);
    private string AppRelative => Path.GetRelativePath(paths.DataRoot, AppPath).Replace(Path.DirectorySeparatorChar, '/');

    internal AppResetFilePlan Collect(string requestId, CancellationToken ct)
    {
        var request = Request(requestId);
        try
        {
            var app = RequireAppRoot();
            if (Entry(Staging(request)) is not null) throw Conflict("This reset already has a private transaction directory.");
            var tiers = new AppResetTierPlan[Tiers.Length];
            var count = 0;
            for (var index = 0; index < Tiers.Length; index++)
            {
                ct.ThrowIfCancellationRequested();
                var tier = Tiers[index];
                var root = Entry(tier);
                var entries = root is null ? [] : ReadTree(tier, root, ref count, ct);
                tiers[index] = new(tier, root is null ? null : Normalize(root, ""), entries);
            }
            RequireIdentity(RequireAppRoot(), app);
            return new(1, appId, request, Normalize(app, ""), tiers);
        }
        catch (Exception error) when (FileSystemFailure(error)) { throw Conflict("The app storage could not be reviewed safely."); }
    }

    internal void Clear(string requestId, AppResetFilePlan plan, CancellationToken ct)
    {
        var request = Request(requestId);
        ValidatePlan(plan, request);
        var stage = Staging(request);
        try
        {
            RequireIdentity(RequireAppRoot(), plan.AppRoot);
            if (Entry(stage) is not { } staging)
            {
                ValidateOriginals(plan, stage, ct);
                StorageFileSystem.CreateMigrationDirectory(paths.DataRoot, Relative(stage));
                staging = Entry(stage) ?? throw Conflict("The reset transaction directory could not be verified.");
            }
            ValidateStage(stage, staging, ct);
            var fingerprint = Convert.ToHexStringLower(SHA256.HashData(
                JsonSerializer.SerializeToUtf8Bytes(plan, SingleAppResetJson.Default.AppResetFilePlan)));
            if (!IsSealed(stage, fingerprint))
            {
                try
                {
                    ValidateOriginals(plan, stage, ct);
                    foreach (var tier in plan.Tiers)
                    {
                        ct.ThrowIfCancellationRequested();
                        var target = stage + "/" + tier.Name;
                        if (tier.Root is null || Entry(target) is not null) continue;
                        var original = Entry(tier.Name);
                        RequireIdentity(original, tier.Root);
                        StorageFileSystem.RenameMigrationEntry(paths.DataRoot, Relative(tier.Name), Relative(target), original!);
                    }
                    // Check the detached bytes before the receipt permits any unlink. A writer
                    // racing the rename can leave data to recover instead of authorizing removal.
                    ValidateOriginals(plan, stage, ct, requireDetached: true);
                    WriteSeal(stage, fingerprint);
                }
                catch
                {
                    // The durable seal is the boundary between rollback and exact staged reaping.
                    // Check its existence directly so an uncertain write never restores a tree
                    // that could partly have been removed after a previously completed call.
                    if (!RawExists(Full(stage + "/" + Seal))) RestoreOriginalBindings(plan, stage);
                    throw;
                }
            }

            var sealedStage = Entry(stage);
            RequireIdentity(sealedStage, staging);
            // A previous rename can have returned an uncertain directory flush.
            StorageFileSystem.FlushResetDirectory(paths.DataRoot, Relative(stage), sealedStage!);
            var remaining = new (string Path, StorageFileEntry[] Entries)[Tiers.Length];
            var count = 0;
            for (var index = 0; index < plan.Tiers.Length; index++)
            {
                var tier = plan.Tiers[index];
                var target = stage + "/" + tier.Name;
                var current = Entry(target);
                if (current is null)
                {
                    remaining[index] = (target, []);
                    continue;
                }

                RequireIdentity(current, tier.Root);
                var entries = ReadTree(target, current, ref count, ct);
                var reviewed = tier.Entries.ToDictionary(item => item.RelativePath, StringComparer.Ordinal);
                if (entries.Any(item => !reviewed.TryGetValue(item.RelativePath, out var expected) ||
                       !(item.Directory ? SameIdentity(item, expected) : SameVersion(item, expected))))
                    throw Conflict("A detached reset directory contains data outside the reviewed file plan.");
                remaining[index] = (target, entries);
            }
            foreach (var (target, entries) in remaining)
            {
                foreach (var entry in entries.Reverse())
                {
                    ct.ThrowIfCancellationRequested();
                    var item = entry.RelativePath.Length == 0 ? target : target + "/" + entry.RelativePath;
                    StorageFileSystem.DeleteMigrationEntry(paths.DataRoot, Relative(item), entry with { RelativePath = Relative(item) });
                }
            }
            // Keep the payload-free seal. A replay after readiness must not address new data/cache roots.
        }
        catch (Exception error) when (FileSystemFailure(error)) { throw Conflict("The app storage changed or could not be reset safely."); }
    }

    // The defaults phase is durable before this is called. Only that phase can retire the seal.
    internal void PrepareFirstRun(string requestId, AppResetFilePlan plan, bool data, bool cache, CancellationToken ct)
    {
        var request = Request(requestId);
        ValidatePlan(plan, request);
        RequireIdentity(RequireAppRoot(), plan.AppRoot);
        var stage = Staging(request);
        if (Entry(stage) is { } dir)
        {
            ValidateStage(stage, dir, ct);
            var names = StorageFileSystem.ReadResetDirectory(paths.DataRoot, Relative(stage), dir, ct);
            if (names.Length != 0)
            {
                var fingerprint = Convert.ToHexStringLower(SHA256.HashData(
                    JsonSerializer.SerializeToUtf8Bytes(plan, SingleAppResetJson.Default.AppResetFilePlan)));
                if (names.Length != 1 || names[0] != Seal) throw Conflict("Unexpected reset staging contents.");
                var name = stage + "/" + Seal;
                var receipt = Entry(name) ?? throw Conflict("The retained seal changed.");
                RequireSeal(name, receipt, fingerprint);
                StorageFileSystem.DeleteMigrationEntry(paths.DataRoot, Relative(name), receipt);
            }
            StorageFileSystem.DeleteMigrationEntry(paths.DataRoot, Relative(stage), dir);
        }
        foreach (var tier in Tiers)
        {
            if (tier == "data" ? !data : !cache) continue;
            if (Entry(tier) is { } existing) RequireDirectory(existing);
            else StorageFileSystem.CreateMigrationDirectory(paths.DataRoot, Relative(tier), installDefaults: true);
        }
    }

    private void ValidateOriginals(AppResetFilePlan plan, string stage, CancellationToken ct, bool requireDetached = false)
    {
        var count = 0;
        foreach (var tier in plan.Tiers)
        {
            ct.ThrowIfCancellationRequested();
            var target = stage + "/" + tier.Name;
            var detached = Entry(target);
            var live = Entry(tier.Name);
            if (tier.Root is null)
            {
                if (live is not null || detached is not null) throw Conflict("A previously absent app storage directory appeared.");
                continue;
            }
            if (detached is not null && live is not null)
                throw Conflict("Both the reviewed storage and a new live binding are present.");
            var current = detached ?? live;
            RequireIdentity(current, tier.Root);
            if (requireDetached && detached is null)
                throw Conflict("The reviewed app storage was not detached.");
            var original = ReadTree(detached is null ? tier.Name : target, current!, ref count, ct);
            var root = Normalize(current!, "");
            // A prior rollback moved the same root twice and can change its ctime.
            if (!SameVersion(root, tier.Root, rootWasRenamed: true) ||
                original.Length != tier.Entries.Length ||
                !original.Zip(tier.Entries).All(pair => SameVersion(pair.First, pair.Second,
                    rootWasRenamed: pair.First.RelativePath.Length == 0)))
                throw Conflict("A reviewed app storage file or directory changed.");
        }
    }

    private void RestoreOriginalBindings(AppResetFilePlan plan, string stage)
    {
        foreach (var tier in plan.Tiers.Reverse())
        {
            try
            {
                var staged = stage + "/" + tier.Name;
                if (Entry(tier.Name) is null && Entry(staged) is { } current && SameIdentity(current, tier.Root))
                    StorageFileSystem.RenameMigrationEntry(paths.DataRoot, Relative(staged), Relative(tier.Name), current);
            }
            catch (Exception error) when (FileSystemFailure(error) || error is AppLifecycleException)
            {
                // Retain a conflicting staged tree for an operator. Never replace a live path.
            }
        }
    }

    private StorageFileEntry[] ReadTree(string tier, StorageFileEntry root, ref int count, CancellationToken ct)
    {
        RequireDirectory(root);
        var entries = new List<StorageFileEntry>();
        var seen = count;
        Visit("", root, 0);
        count = seen;
        return entries.ToArray();

        void Visit(string name, StorageFileEntry entry, int depth)
        {
            ct.ThrowIfCancellationRequested();
            if (++seen > MaxEntries || depth > MaxDepth || name.Length > MaxRelativeLength)
                throw Conflict("The app reset exceeds the supported filesystem review budget.");
            var item = name.Length == 0 ? tier : tier + "/" + name;
            entries.Add(Normalize(entry, name));
            if (entry.Version is null || !entry.Directory && entry.Version.Value.Links != 1)
                throw Conflict("The app storage contains a hard link or incomplete file identity.");
            if (!entry.Directory) return;
            var names = StorageFileSystem.ReadResetDirectory(paths.DataRoot, Relative(item), entry, ct);
            foreach (var leaf in names)
            {
                var child = name.Length == 0 ? leaf : name + "/" + leaf;
                if (leaf.Contains('\ufffd') || !CoreDataPaths.TryResolveContainedRelativePath(AppPath, tier + "/" + child, out _))
                    throw Conflict("The app storage contains an unrecognized path.");
                var next = Entry(tier + "/" + child) ?? throw Conflict("An app storage path changed during review.");
                Visit(child, next, depth + 1);
            }
            var after = Entry(item);
            if (after is null || !SameVersion(Normalize(after, name), Normalize(entry, name)))
                throw Conflict("An app storage directory changed during review.");
        }
    }

    private void ValidateStage(string stage, StorageFileEntry staging, CancellationToken ct)
    {
        RequireDirectory(staging);
        StorageMigrationAccess access;
        try { access = StorageFileSystem.ReadMigrationAccess(paths.DataRoot, Relative(stage), staging); }
        catch (AppLifecycleException) { throw Conflict("The reset transaction directory is not privately owned."); }
        if (access.Mode != 0x1c0 || access.User != EffectiveUser())
            throw Conflict("The reset transaction directory is not privately owned.");
        var entries = StorageFileSystem.ReadResetDirectory(paths.DataRoot, Relative(stage), staging, ct);
        if (entries.Any(entry => entry is not ("data" or "cache" or PendingSeal or Seal)) ||
            entries.Contains(PendingSeal, StringComparer.Ordinal) && entries.Contains(Seal, StringComparer.Ordinal))
            throw Conflict("The private reset transaction directory has unexpected files.");
    }

    private bool IsSealed(string stage, string fingerprint)
    {
        var path = stage + "/" + Seal;
        if (Entry(path) is not { } receipt) return false;
        RequireSeal(path, receipt, fingerprint);
        return true;
    }

    private void WriteSeal(string stage, string fingerprint)
    {
        var temporary = stage + "/" + PendingSeal;
        var bytes = Encoding.ASCII.GetBytes(fingerprint);
        var receipt = Entry(temporary);
        if (receipt is not null)
        {
            var old = ReadSeal(temporary, receipt);
            if (!bytes.AsSpan().StartsWith(old))
                throw Conflict("The app reset seal does not match the reviewed plan.");
            // An interrupted create can leave a short prefix. Both old trees were
            // verified immediately before this call and no unlink has been admitted.
            if (old.Length != bytes.Length)
            {
                StorageFileSystem.DeleteMigrationEntry(paths.DataRoot, Relative(temporary), receipt);
                receipt = null;
            }
        }
        if (receipt is null)
        {
            using (var stream = StorageFileSystem.CreateMigrationFile(paths.DataRoot, Relative(temporary)))
            {
                stream.Write(bytes);
                stream.Flush(flushToDisk: true);
            }
            receipt = Entry(temporary) ?? throw Conflict("The private reset seal could not be verified.");
        }
        RequireSeal(temporary, receipt, fingerprint);
        StorageFileSystem.RenameMigrationEntry(paths.DataRoot, Relative(temporary), Relative(stage + "/" + Seal), receipt);
    }

    private void RequireSeal(string path, StorageFileEntry receipt, string fingerprint)
    {
        if (!ReadSeal(path, receipt).AsSpan().SequenceEqual(Encoding.ASCII.GetBytes(fingerprint)))
            throw Conflict("The app reset seal does not match the reviewed plan.");
    }

    private byte[] ReadSeal(string path, StorageFileEntry receipt)
    {
        if (receipt.Directory || receipt.Version is not { Links: 1 } || receipt.LogicalBytes is < 0 or > 64)
            throw Conflict("The app reset seal does not match the reviewed plan.");
        using var stream = StorageFileSystem.OpenManagedFile(paths.DataRoot, Relative(path), receipt)
            ?? throw Conflict("The app reset seal changed.");
        var bytes = new byte[(int)receipt.LogicalBytes];
        stream.ReadExactly(bytes);
        return bytes;
    }

    private StorageFileEntry RequireAppRoot()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            throw Conflict("The native app reset is unavailable on this operating system.");
        var app = StorageFileSystem.ReadManagedEntry(paths.DataRoot, AppRelative);
        RequireDirectory(app);
        return app!;
    }

    private StorageFileEntry? Entry(string relative)
    {
        var item = StorageFileSystem.ReadManagedEntry(paths.DataRoot, Relative(relative));
        if (item is not null) return item;
        if (RawExists(Full(relative))) throw Conflict("The app storage contains a link, mount, special file or unreadable entry.");
        return null;
    }

    private static bool RawExists(string file)
    {
        try { _ = File.GetAttributes(file); return true; }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return false; }
    }

    private string Relative(string relative) => AppRelative + "/" + relative;
    private string Full(string relative) => Path.Combine(AppPath, relative.Replace('/', Path.DirectorySeparatorChar));
    private static string Staging(string request) => ".hosty-reset-" + request;
    private static string Request(string value)
        => (Guid.TryParseExact(value, "N", out var id) || Guid.TryParseExact(value, "D", out id)) && id != Guid.Empty
            ? id.ToString("N")
            : throw Conflict("A stable app reset request identity is required.");

    private void ValidatePlan(AppResetFilePlan plan, string request)
    {
        if (plan.Version != 1 || plan.AppId != appId || plan.RequestId != request ||
            plan.Tiers is not { Length: 2 } || !plan.Tiers.Select(tier => tier?.Name).SequenceEqual(Tiers))
            throw Conflict("The reset file plan belongs to a different app or request.");
        RequireDirectory(plan.AppRoot);
        var total = 0;
        foreach (var tier in plan.Tiers)
        {
            if (tier.Entries is null || tier.Entries.Length > MaxEntries - total ||
                (tier.Root is null ? tier.Entries.Length != 0 :
                    tier.Entries.Length == 0 || tier.Root != tier.Entries[0] || !tier.Root.Directory))
                throw Conflict("The app reset file plan has invalid storage ownership.");
            var directories = new HashSet<string>(StringComparer.Ordinal);
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (var item in tier.Entries)
            {
                var name = item?.RelativePath;
                if (name is null || name.Length > MaxRelativeLength || !names.Add(name) ||
                    item!.Version is null || !item.Directory && item.Version is not { Links: 1 } ||
                    name.Length > 0 && (!CoreDataPaths.TryResolveContainedRelativePath(AppPath, tier.Name + "/" + name, out _)
                        || !directories.Contains(Parent(name))))
                    throw Conflict("The app reset plan contains an unverified path.");
                if (item.Directory) directories.Add(name);
            }
            total += tier.Entries.Length;
        }
    }

    private static string Parent(string relative)
        => relative.LastIndexOf('/') is var separator && separator >= 0 ? relative[..separator] : "";

    private static bool SameIdentity(StorageFileEntry? left, StorageFileEntry? right)
        => left is not null && right is not null && left.Device == right.Device && left.Inode == right.Inode
            && left.InodeHigh == right.InodeHigh && left.Directory == right.Directory;

    private static bool SameVersion(StorageFileEntry left, StorageFileEntry right, bool rootWasRenamed = false)
        => SameIdentity(left, right) && left.RelativePath == right.RelativePath && left.LogicalBytes == right.LogicalBytes &&
            left.Version is { } observed && right.Version is { } expected && (rootWasRenamed
                ? observed.Links == expected.Links && observed.Modified == expected.Modified
                    && observed.ModifiedSubsecond == expected.ModifiedSubsecond
                : observed == expected);

    private static StorageFileEntry Normalize(StorageFileEntry entry, string path)
        => entry with { RelativePath = path, AllocatedBytes = 0, Metadata = null };

    private static void RequireIdentity(StorageFileEntry? current, StorageFileEntry? expected)
    {
        if (!SameIdentity(current, expected)) throw Conflict("The reviewed app storage identity changed.");
    }

    private static void RequireDirectory(StorageFileEntry? directory)
    {
        if (directory is not { Directory: true, Version: not null })
            throw Conflict("A verified managed app directory is required.");
    }

    private static bool FileSystemFailure(Exception error)
        => error is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException;

    private static AppLifecycleException Conflict(string message) => new("storage_reset_files_conflict", message);

    [DllImport("libc", EntryPoint = "geteuid")]
    private static extern uint EffectiveUser();
}

internal sealed partial class StorageFileSystem
{
    internal static string[] ReadResetDirectory(string root, string relative, StorageFileEntry expected, CancellationToken ct)
    {
        using var directory = OpenMigrationDirectory(root, relative);
        if (directory.IsInvalid) throw new IOException("The reset directory could not be opened.");
        var fd = directory.DangerousGetHandle().ToInt32();
        Verify();
        var names = ReadNames(fd, ct, out var error);
        if (error is not null) throw new IOException("The reset directory could not be enumerated completely.");
        Verify();
        return names;

        void Verify() => VerifyResetDirectory(fd, expected);
    }

    internal static void FlushResetDirectory(string root, string relative, StorageFileEntry expected)
    {
        using var directory = OpenMigrationDirectory(root, relative);
        if (directory.IsInvalid) throw new IOException("The reset directory could not be opened.");
        VerifyResetDirectory(directory.DangerousGetHandle().ToInt32(), expected);
        FlushMigrationDirectory(directory);
    }

    private static void VerifyResetDirectory(int fd, StorageFileEntry expected)
    {
        if (Stat(fd, ".") is not { } info || info.Device != expected.Device || info.Inode != expected.Inode ||
            (info.Mode & 0xf000) != 0x4000 || info.Version != expected.Version)
            throw new IOException("The reset directory changed while being inspected.");
    }
}
