using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Haas.Hosty.Core;

internal sealed record StorageGroupDeclaration(string Id, string Label, string Kind,
    string Description, string[] Paths, string? Recovery = null, string? CleanupInterface = null, string? WithinGroup = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Backup = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] StorageMaintenanceDeclaration? Maintenance = null)
{
    public bool AllowsCleanup(string mode) => Kind switch
    {
        "cache" => mode is "cache" or "recoverable" or "optional",
        "recoverable" => mode is "recoverable" or "optional",
        "optional" => mode == "optional",
        _ => false
    };

    // Existing owners understand the narrower cache/recoverable contract.
    public string OwnerMode(string mode) => mode == "optional" && Kind != "optional" ? "recoverable" : mode;
}

internal sealed record StoragePathTransition(string Id, int FromRevision, string GroupId, string From,
    string To, string Service, string Environment);

internal sealed record StorageGroupLayout(int Version, StorageGroupDeclaration[] Groups,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] int Revision = 0,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] StoragePathTransition[]? Migrations = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Reset = null)
{
    internal StorageGroupDeclaration ResolvePaths(StorageGroupDeclaration group)
        => group.WithinGroup is { } id && Array.Find(Groups, parent => parent?.Id == id) is { } parent
            ? group with { Paths = parent.Paths } : group;

    internal string? ValidationError()
    {
        if (Reset is not (null or "private-state-v1")) return "Unknown first-run reset contract.";
        if (Version is not (1 or 2) || Groups is not { Length: > 0 and <= 32 })
            return "Storage groups require a supported version and between 1 and 32 groups.";
        if (Version == 1 && (Revision != 0 || Migrations is not null) || Version == 2 && Revision < 1)
            return "A version 2 layout requires a positive revision. Legacy layouts cannot declare migrations.";

        var ids = new HashSet<string>(StringComparer.Ordinal);
        var bindings = new List<string>();
        foreach (var group in Groups)
        {
            if (group is null || group.Id is not { Length: > 0 and <= 63 }
                || !Regex.IsMatch(group.Id, @"\A[a-z][a-z0-9-]*\z") || !ids.Add(group.Id))
                return "A storage group needs a unique lowercase ID.";
            if (!ValidText(group.Label, 80) || !ValidText(group.Description, 300)
                || group.Kind is not ("essential" or "cache" or "recoverable" or "optional"))
                return "A storage group needs a label, description and a supported kind.";
            if ((group.Recovery is not null || group.Kind is "recoverable" or "optional") && !ValidText(group.Recovery, 300))
                return "Describe the recovery or the permanent effects of removing this group.";
            if (group.CleanupInterface is { } key && (group.Kind == "essential" || key.Length > 63
                || !Regex.IsMatch(key, @"\A[a-z][a-z0-9-]*\z")))
                return "Only removable groups can declare a valid cleanup interface key.";
            if (Version == 2 && group.WithinGroup is null ? group.Backup is not ("include" or "exclude") : group.Backup is not null)
                return "Each physical version 2 group must choose include or exclude for backups.";
            if (group.Maintenance is { } maintenance)
            {
                if (group.Kind != "cache" || group.WithinGroup is not null || group.CleanupInterface is null
                    || group.Paths is not { Length: > 0 } || group.Paths.Any(path => path?.StartsWith("cache/", StringComparison.Ordinal) != true))
                    return "Scheduled maintenance requires an independent disposable cache group bound below private cache.";
                if (maintenance.ValidationError() is { } policyError) return policyError;
            }
            // The owner measures the eligible subset at preview. Its parent already accounts for these bytes.
            if (group.WithinGroup is { } parentId)
            {
                if (group.Paths is not { Length: 0 } || group.CleanupInterface is null
                    || !Groups.Any(parent => parent?.Id == parentId && parent.WithinGroup is null
                        && parent.Kind != "essential" && parent.CleanupInterface == group.CleanupInterface))
                    return "An owner-measured subset needs an empty paths list and a removable parent with the same cleanup interface.";
                continue;
            }
            if (group.Paths is not { Length: > 0 and <= 8 } || bindings.Count + group.Paths.Length > 128)
                return "A storage group needs 1 to 8 paths and a layout supports at most 128 paths.";
            foreach (var path in group.Paths)
            {
                if (!ValidPath(path))
                    return "Use portable, relative storage paths rooted at data or cache.";
                if (bindings.Any(other => Overlaps(path, other)))
                    return "Storage group directories must be distinct and cannot overlap.";
                bindings.Add(path);
            }
        }
        var transitions = Migrations ?? [];
        if (transitions.Length > 128 || transitions.Select(t => t?.Id).Distinct(StringComparer.Ordinal).Count() != transitions.Length)
            return "A layout supports up to 128 uniquely identified transitions.";
        foreach (var move in transitions)
        {
            if (move is null || !IsIdentifier(move.Id) || move.FromRevision < 0 || move.FromRevision >= Revision
                || !ValidPath(move.From) || !ValidPath(move.To) || !move.From.Contains('/') || !move.To.Contains('/')
                || !Groups.Any(g => g.Id == move.GroupId && g.Paths.Contains(move.To, StringComparer.Ordinal))
                || !ValidText(move.Service, 100) || !ValidText(move.Environment, 100)
                || bindings.Any(path => Overlaps(path, move.From)))
                return "A transition needs a stable ID, an earlier revision, distinct private directories and its target group and service binding.";
            if (transitions.Any(other => other is not null && other != move && other.FromRevision == move.FromRevision
                    && other.From is not null && other.To is not null && (Overlaps(other.From, move.From) || Overlaps(other.To, move.To))))
                return "Transitions from the same revision cannot overlap.";
        }
        return null;
    }

    internal StoragePathTransition[] TransitionsFrom(StorageGroupLayout? installed)
    {
        int previous = installed?.Revision ?? 0;
        if (previous == Revision && (Version == 1 || PhysicalSignature(this) == PhysicalSignature(installed))) return [];
        if (previous >= Revision)
            throw new AppLifecycleException("storage_revision_incompatible", "Changed storage bindings require a newer layout revision.");
        var moves = (Migrations ?? []).Where(move => move.FromRevision == previous).ToArray();
        if (Migrations is { Length: > 0 } && moves.Length == 0)
            throw new AppLifecycleException("storage_revision_incompatible", $"The target does not support storage layout revision {previous}.");
        foreach (var old in installed?.Groups ?? [])
        {
            var next = Array.Find(Groups, g => g.Id == old.Id);
            if (next is null || next.WithinGroup is not null || old.WithinGroup is not null) continue;
            for (var slot = 0; slot < Math.Min(old.Paths.Length, next.Paths.Length); slot++)
            {
                if (old.Paths[slot] == next.Paths[slot]) continue;
                if (!moves.Any(move => move.GroupId == next.Id && move.From == old.Paths[slot] && move.To == next.Paths[slot]))
                    throw new AppLifecycleException("storage_revision_incompatible", "A relocated group binding needs an explicit transition from its installed path.");
            }
        }
        return moves;
    }

    internal static string PhysicalSignature(StorageGroupLayout? layout) => layout is not { Version: 2 } ? "" :
        string.Join("\n", layout.Groups.Where(g => g.WithinGroup is null).OrderBy(g => g.Id, StringComparer.Ordinal)
            .Select(g => string.Join('|', g.Id, g.Backup, string.Join(',', g.Paths))));

    private static bool IsIdentifier(string? value) => value is { Length: > 0 and <= 63 }
        && Regex.IsMatch(value, @"\A[a-z][a-z0-9-]*\z");

    private static bool ValidText(string? text, int limit) => !string.IsNullOrWhiteSpace(text)
        && text.Length <= limit && text.Trim() == text && !text.Any(char.IsControl);

    internal static bool ValidPath(string? path)
    {
        if (path is not { Length: > 0 and <= 240 }) return false;
        var segments = path.Split('/');
        return segments.Length <= 12 && segments[0] is ("data" or "cache") && segments.All(part =>
            part.Length is > 0 and <= 100 && part is not ("." or "..") && !part.EndsWith('.')
            && part.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or '-')
            && !Regex.IsMatch(part, @"\A(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|\z)",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant));
    }

    internal static bool Overlaps(string left, string right)
        => left.Equals(right, StringComparison.OrdinalIgnoreCase)
        || left.StartsWith(right + "/", StringComparison.OrdinalIgnoreCase)
        || right.StartsWith(left + "/", StringComparison.OrdinalIgnoreCase);
}
