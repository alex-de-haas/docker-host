using System.Text.RegularExpressions;

namespace HostySdk.App;

internal static partial class LanguageTag
{
    internal const int MaxLength = 63;

    // Core runs in invariant globalization mode. Match the regular BCP 47 form using ASCII subtags.
    [GeneratedRegex(
        @"\A(?<language>[A-Za-z]{2,3}(?:-[A-Za-z]{3}){0,3}|[A-Za-z]{4,8})(?<script>-[A-Za-z]{4})?(?<region>-(?:[A-Za-z]{2}|[0-9]{3}))?(?<suffix>(?:-(?<variant>[A-Za-z0-9]{5,8}|[0-9][A-Za-z0-9]{3}))*(?:-(?<extension>[0-9A-WY-Za-wy-z])(?:-[A-Za-z0-9]{2,8})+)*(?:-[Xx](?:-[A-Za-z0-9]{1,8})+)?)\z",
        RegexOptions.CultureInvariant)]
    private static partial Regex Syntax();

    internal static string? Normalize(string? tag)
    {
        // Keep Unicode whitespace trimming in sync with the TypeScript language-tag parser.
        tag = tag?.Trim();
        if (tag is null || tag.Length > MaxLength)
            return null;

        var match = Syntax().Match(tag);
        if (!match.Success || HasDuplicateSubtag(match.Groups["variant"]) || HasDuplicateSubtag(match.Groups["extension"]))
            return null;

        var script = match.Groups["script"].Value.ToLowerInvariant();
        if (script.Length > 0)
            script = "-" + char.ToUpperInvariant(script[1]) + script[2..];

        return match.Groups["language"].Value.ToLowerInvariant() + script
            + match.Groups["region"].Value.ToUpperInvariant() + match.Groups["suffix"].Value.ToLowerInvariant();
    }

    internal static string WithoutRegion(string normalizedTag)
    {
        var region = Syntax().Match(normalizedTag).Groups["region"];
        return region.Success ? normalizedTag.Remove(region.Index, region.Length) : normalizedTag;
    }

    private static bool HasDuplicateSubtag(Group group)
        => group.Captures.Select(capture => capture.Value).Distinct(StringComparer.OrdinalIgnoreCase).Count() != group.Captures.Count;
}
