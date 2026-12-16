using Haas.Hosty.Launch;
using Haas.Hosty.Releases;

namespace Haas.Hosty.Core;

internal sealed record CoreStorageArtifact(string Kind, string RelativePath, string State, string Reason, long? LogicalBytes = null);
internal sealed record CoreStorageArtifactResponse(IReadOnlyList<CoreStorageArtifact> Items, bool Partial, string CliCoverage);

internal static class CoreStorageArtifactInspection
{
    internal static CoreStorageArtifactResponse Read(CoreDataPaths paths, string? configuredCli)
    {
        var (cli, core) = ResolveTargets(paths, configuredCli);
        var relativeCli = Relative(paths.DataRoot, cli);
        var includeCli = relativeCli is not null && !CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, cli);
        var cliCoverage = relativeCli is null ? "outside-managed-root" : !includeCli ? "unverified"
            : File.Exists(cli) ? "managed" : "unavailable";
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, paths.CoreRoot))
            return new([new("generation", "core/builds", "unknown", "linked-root"),
                new("executable", "core/bin", "unknown", "linked-root")], true, cliCoverage);

        var budget = new CoreArtifactReadBudget();
        var items = new List<CoreStorageArtifact>();
        var partial = false;
        foreach (var generation in CoreBuildRetention.Inspect(paths.DataRoot, budget))
        {
            if (Relative(paths.DataRoot, generation.Path) is not { } relative) continue;
            items.Add(new("generation", relative, generation.State, generation.Reason));
            partial |= generation.Reason is "linked-root" or "ownership-unavailable";
        }

        try
        {
            foreach (var executable in PlatformUpdateArtifacts.Inspect(paths.DataRoot, cli, core, includeCli, budget))
            {
                if (Relative(paths.DataRoot, executable.Path) is not { } relative) continue;
                items.Add(new("executable", relative, executable.State, executable.Reason, executable.LogicalBytes));
                partial |= executable.Reason == "linked-directory";
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            partial = true;
            items.Add(new("executable", "core/bin", "unknown", "ownership-unavailable"));
        }
        return new(items.OrderBy(item => item.RelativePath, StringComparer.Ordinal).ToArray(), partial, cliCoverage);
    }

    internal static (string Cli, string Core) ResolveTargets(CoreDataPaths paths, string? configuredCli)
    {
        var cliName = OperatingSystem.IsWindows() ? "hosty.exe" : "hosty";
        var coreName = OperatingSystem.IsWindows() ? "hosty-core.exe" : "hosty-core";
        var cli = configuredCli is not null && Path.IsPathFullyQualified(configuredCli)
            && StringComparer.OrdinalIgnoreCase.Equals(Path.GetFileName(configuredCli), cliName)
            ? Path.GetFullPath(configuredCli)
            : Path.Combine(paths.DataRoot, "bin", cliName);
        return (cli, Path.Combine(paths.CoreRoot, "bin", coreName));
    }

    private static string? Relative(string root, string path)
    {
        var relative = Path.GetRelativePath(root, path).Replace(Path.DirectorySeparatorChar, '/');
        return relative is "." or ".." || relative.StartsWith("../", StringComparison.Ordinal) || Path.IsPathRooted(relative)
            ? null : relative;
    }
}
