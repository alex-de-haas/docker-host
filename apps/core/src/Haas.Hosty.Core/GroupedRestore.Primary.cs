using System.IO.Compression;

namespace Haas.Hosty.Core;

internal static partial class GroupedRestore
{
    internal const string PrimarySwitch = "primary-switching";
    internal const string PrimaryCommitted = "primary-committed";

    // A whole-tree restore must stage beside data, never inside the tree being replaced.
    private static RestoreIdentity? PrimaryIdentity(string root, string name)
    {
        if (StorageFileSystem.ReadManagedEntry(root, name) is { Directory: true } entry)
            return RestoreIdentity.Of(entry);
        try { _ = File.GetAttributes(Path.Combine(root, name)); }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { return null; }
        throw Incompatible();
    }

    internal static async Task RestorePrimaryAsync(CoreDataPaths paths, string id, DateTimeOffset installedAt,
        Stream payload, CancellationToken ct)
    {
        RequireSettled(paths, id);
        var root = CoreDataPaths.ResolveContainedPath(paths.AppsRoot, id);
        Directory.CreateDirectory(root);
        var token = Guid.NewGuid().ToString("N");
        var stage = $"data.restore-{token}.tmp";
        var incoming = Path.Combine(root, stage);
        var data = Path.Combine(root, "data");
        var replaced = Path.Combine(root, $"data.replaced-{token}.tmp");
        var file = JournalPath(paths, id);
        Directory.CreateDirectory(incoming);
        try
        {
            var original = PrimaryIdentity(root, "data");
            var next = PrimaryIdentity(root, stage) ?? throw Incompatible();
            // Until commit the same rollback handles partial extraction and either move.
            var journal = new GroupedRestoreJournal(id, installedAt, token, PrimarySwitch, [],
                [new("data", original, next)]);
            await JsonStorage.WriteDurablePrivateAsync(file, journal, ct);
            await ZipFile.ExtractToDirectoryAsync(payload, incoming, overwriteFiles: true, cancellationToken: ct);
            ct.ThrowIfCancellationRequested();
            if (PrimaryIdentity(root, "data") != original || PrimaryIdentity(root, stage) != next) throw Incompatible();
            if (original is not null) Directory.Move(data, replaced);
            Directory.Move(incoming, data);
            StorageFileSystem.FlushMigrationDirectory(root);
            await JsonStorage.WriteDurablePrivateAsync(file, journal with { Phase = PrimaryCommitted }, CancellationToken.None);
        }
        finally
        {
            // Re-read the durable decision, including a failure just after journal replacement.
            if (IsPending(paths, id))
            {
                var journal = await JsonStorage.ReadAsync<GroupedRestoreJournal>(file, CancellationToken.None) ?? throw Incompatible();
                RecoverPrimary(paths, id, installedAt, journal);
            }
            else CoreOwnedDirectoryCleanup.Delete(incoming);
        }
    }

    internal static void RecoverPrimary(CoreDataPaths paths, string id, DateTimeOffset installedAt, GroupedRestoreJournal journal)
    {
        if (journal.AppId != id || journal.Installation != installedAt || !Guid.TryParseExact(journal.Token, "N", out _) ||
            journal.Phase is not (PrimarySwitch or PrimaryCommitted) || journal.Stages is not { Length: 0 } ||
            journal.Swaps is not [{ Path: "data", Incoming: { Directory: true } }] ||
            journal.Swaps[0].Original is { Directory: false }) throw Incompatible();

        var root = CoreDataPaths.ResolveContainedPath(paths.AppsRoot, id);
        var swap = journal.Swaps[0];
        var stage = $"data.restore-{journal.Token}.tmp";
        var replaced = $"data.replaced-{journal.Token}.tmp";
        var live = PrimaryIdentity(root, "data");
        var incoming = PrimaryIdentity(root, stage);
        var previous = PrimaryIdentity(root, replaced);
        var data = Path.Combine(root, "data");
        if (incoming is not null && incoming != swap.Incoming || previous is not null && previous != swap.Original)
            throw Incompatible();

        if (journal.Phase == PrimaryCommitted)
        {
            if (live != swap.Incoming || incoming is not null) throw Incompatible();
            if (previous is not null) CoreOwnedDirectoryCleanup.Delete(Path.Combine(root, replaced));
        }
        else
        {
            // Rollback is restartable after each move and after cleanup. Never move the
            // only live copy away if the recorded original is unexpectedly missing.
            if (live == swap.Incoming)
            {
                if (previous != swap.Original || incoming is not null) throw Incompatible();
                Directory.Move(data, Path.Combine(root, stage));
                incoming = live;
                live = null;
            }
            if (live is null && previous is not null) Directory.Move(Path.Combine(root, replaced), data);
            else if (live != swap.Original || previous is not null) throw Incompatible();
            if (incoming is not null) CoreOwnedDirectoryCleanup.Delete(Path.Combine(root, stage));
        }
        StorageFileSystem.FlushMigrationDirectory(root);
        var file = JournalPath(paths, id);
        File.Delete(file);
        StorageFileSystem.FlushMigrationDirectory(Path.GetDirectoryName(file)!);
    }
}
