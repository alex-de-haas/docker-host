using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

internal sealed record BackupGroupBinding(string Id, string[] Paths, string Backup);

internal sealed record AppBackupScope(int Version, string Mode, string[] Files,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? LayoutRevision = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] BackupGroupBinding[]? Groups = null)
{
    internal const string Grouped = "groups";

    internal bool IsValid()
    {
        if (Mode != Grouped) return Version == 1 && Groups is null && LayoutRevision is null && new SettingsBackupPolicy(Mode, Files).IsValid();
        if (Version != 2 || Files is not { Length: 0 } || LayoutRevision is not > 0 || Groups is not { Length: > 0 and <= 32 }
            || Groups.Any(g => g is null)) return false;
        var layout = new StorageGroupLayout(2, Groups.Select(g => new StorageGroupDeclaration(g.Id, "Group", "essential",
            "Private directory", g.Paths, Backup: g.Backup)).ToArray(), LayoutRevision.Value);
        return layout.ValidationError() is null;
    }

    internal static AppBackupScope? For(SettingsBackupPolicy? settings, StorageGroupLayout? layout)
    {
        if (layout is not { Version: 2 }) return settings?.Coverage();
        if (settings is not null || layout.ValidationError() is not null)
            throw new AppLifecycleException("backup_groups_invalid", "The installed storage layout cannot authorize this checkpoint.");
        return new(2, Grouped, [], layout.Revision, layout.Groups.Where(g => g.WithinGroup is null)
            .OrderBy(g => g.Id, StringComparer.Ordinal).Select(g => new BackupGroupBinding(g.Id, g.Paths, g.Backup!)).ToArray());
    }

    internal static bool Same(AppBackupScope? left, AppBackupScope? right) =>
        left is null || right is null ? left is null && right is null : left.IsValid() && right.IsValid() && CoreJson.Text(left) == CoreJson.Text(right);
}
