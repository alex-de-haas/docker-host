using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace Haas.Hosty.Launch;

internal sealed record CoreBuildGeneration(string Id, string State, DateTimeOffset CreatedAt,
    int OwnerPid, DateTimeOffset OwnerStartedAt, string? ProjectPath = null);

internal sealed record CoreBuildEvidence(string Path, string State, string Reason);

// Only directories with our versioned marker are eligible. Uncertain ownership or surviving
// runner references disable deletion; cleanup is never a reason to fail a successful launch.
internal static class CoreBuildRetention
{
    public const string Marker = "generation-v1.json";
    public static void Mark(string path, string state, string? project, int? ownerPid = null, DateTimeOffset? started = null)
    {
        using var owner = ownerPid is { } pid ? Process.GetProcessById(pid) : Process.GetCurrentProcess();
        var previous = CoreLaunchFiles.Read(Path.Combine(path, Marker), CoreLaunchJson.Default.CoreBuildGeneration);
        var record = new CoreBuildGeneration(Path.GetFileName(path), state, previous?.CreatedAt ?? DateTimeOffset.UtcNow,
            owner.Id, started ?? owner.StartTime.ToUniversalTime(), project);
        CoreLaunchFiles.Write(Path.Combine(path, Marker), record, CoreLaunchJson.Default.CoreBuildGeneration);
    }

    public static bool IsAlive(int pid, DateTimeOffset started)
    {
        // Nonpositive IDs represent unowned generations, never an OS process identity.
        if (pid <= 0) return false;
        try { using var process = Process.GetProcessById(pid); return !process.HasExited && Math.Abs((process.StartTime.ToUniversalTime() - started.UtcDateTime).TotalMilliseconds) < 100; }
        catch (ArgumentException) { return false; }
        // An inaccessible process is not evidence of death.
    }

    private static bool ContainsLink(string directory)
    {
        foreach (var path in Directory.EnumerateFileSystemEntries(directory))
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0) return true;
            if ((attributes & FileAttributes.Directory) != 0 && ContainsLink(path)) return true;
        }
        return false;
    }

    internal static IReadOnlyList<CoreBuildEvidence> Inspect(string root, CoreArtifactReadBudget? budget = null)
        => Inspect(root, budget ?? new(), report: null);

    public static void Cleanup(string root)
    {
        foreach (var generation in Inspect(root, budget: null, report: Console.Error.WriteLine))
        {
            if (generation.State != "candidate") continue;
            try
            {
                if (!IsLinked(generation.Path) && !ContainsLink(generation.Path))
                    Directory.Delete(generation.Path, recursive: true);
                else
                    Console.Error.WriteLine($"[core builds] Skipping generation containing links: {generation.Path}");
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine($"[core builds] Retaining {generation.Path}: {error.Message}");
            }
        }
    }

    private static IReadOnlyList<CoreBuildEvidence> Inspect(string root, CoreArtifactReadBudget? budget, Action<string>? report)
    {
        var builds = Path.Combine(root, "core", "builds");
        try
        {
            if (!Directory.Exists(builds)) return [];
            if (IsLinked(builds))
            {
                report?.Invoke($"[core builds] Skipping linked build root: {builds}");
                return [new(builds, "unknown", "linked-root")];
            }
            var evidence = new List<CoreBuildEvidence>();
            var candidates = new List<(string Path, CoreBuildGeneration Record)>();
            foreach (var path in Directory.EnumerateDirectories(builds))
            {
                budget?.Entry();
                var marker = Path.Combine(path, Marker);
                if (IsLinked(path))
                {
                    report?.Invoke($"[core builds] Skipping linked generation: {path}");
                    evidence.Add(new(path, "unknown", "linked-generation"));
                    continue;
                }
                var record = !(budget?.CanReadMetadata(marker) ?? File.Exists(marker)) || IsLinked(marker)
                    ? null : CoreLaunchFiles.Read(marker, CoreLaunchJson.Default.CoreBuildGeneration);
                if (record is null || record.Id != Path.GetFileName(path) || !Guid.TryParseExact(record.Id, "N", out _))
                {
                    evidence.Add(new(path, "unknown", "ownership-unverified"));
                    continue;
                }
                if (record.State is not ("building" or "prepared" or "starting" or "ready" or "failed" or "runner"))
                {
                    report?.Invoke($"[core builds] Skipping unrecognized generation state: {path}");
                    evidence.Add(new(path, "unknown", "unrecognized-generation-state"));
                    continue;
                }
                candidates.Add((path, record));
            }
            var keep = new Dictionary<string, string>(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
            foreach (var item in candidates.Where(x => x.Record.State == "ready").OrderByDescending(x => x.Record.CreatedAt).Take(2))
                keep[item.Path] = "recent-ready";
            foreach (var item in candidates.Where(x => x.Record.State == "failed").OrderByDescending(x => x.Record.CreatedAt).Take(1))
                keep[item.Path] = "latest-diagnostics";
            foreach (var item in candidates.Where(x => x.Record.State is "building" or "prepared" or "starting").OrderByDescending(x => x.Record.CreatedAt).Take(1))
                keep[item.Path] = "latest-preparation";
            foreach (var item in candidates)
                if (IsAlive(item.Record.OwnerPid, item.Record.OwnerStartedAt)) keep[item.Path] = "live-process";
            var activations = budget is null ? WorkspaceRuntimeFiles.List(root) :
                BoundedRecords(WorkspaceRuntimeFiles.Root(root), WorkspaceRuntimeJson.Default.WorkspaceRuntimeActivation, budget);
            foreach (var activation in activations.Where(a => a.Phase is not ("returned" or "cancelled")))
            {
                if (activation.Generation is { } generation) keep[generation] = "workspace-runtime";
                if (activation.PreviousCore.GenerationPath is { } previous) keep[previous] = "workspace-previous-runtime";
                if (activation.CoreReturnTarget?.Launch.GenerationPath is { } baseline) keep[baseline] = "workspace-return-target";
            }
            var pending = budget is null ? WorkspaceCoreLaunchContinuation.PendingGenerations(root) :
                BoundedRecords(WorkspaceCoreLaunchContinuation.Root(root), WorkspaceCoreLaunchJson.Default.WorkspaceCoreLaunchReceipt, budget)
                    .Where(receipt => receipt.State != "completed").Select(receipt => receipt.Generation);
            foreach (var generation in pending) keep[generation] = "workspace-continuation";
            var apps = Path.Combine(root, "apps");
            if (Directory.Exists(apps))
                foreach (var app in Directory.EnumerateDirectories(apps))
                {
                    budget?.Entry();
                    var run = Path.Combine(app, "run");
                    if (!Directory.Exists(run)) continue;
                    if (budget is not null && (IsLinked(apps) || IsLinked(app) || IsLinked(run)))
                        throw new IOException("Runner ownership directory is linked.");
                    foreach (var path in Directory.EnumerateFiles(run, "*.json"))
                    {
                        budget?.Entry();
                        if (budget is not null && !budget.CanReadMetadata(path))
                            throw new IOException("Runner ownership evidence is unavailable.");
                        using var json = JsonDocument.Parse(File.ReadAllText(path));
                        var value = json.RootElement;
                        if (!value.TryGetProperty("runnerGeneration", out var generation) || generation.ValueKind == JsonValueKind.Null) continue;
                        if (generation.ValueKind != JsonValueKind.String || !value.TryGetProperty("pid", out var pid)
                            || pid.ValueKind != JsonValueKind.Number || !pid.TryGetInt32(out var processId)
                            || !value.TryGetProperty("startedAtUtc", out var started) || started.ValueKind != JsonValueKind.String
                            || !started.TryGetDateTimeOffset(out var startTime))
                            throw new IOException("Runner ownership evidence is incomplete.");
                        if (IsAlive(processId, startTime)) keep[generation.GetString()!] = "live-app-runner";
                    }
                }
            foreach (var item in candidates)
            {
                if (keep.TryGetValue(item.Path, out var reason))
                    evidence.Add(new(item.Path, "protected", reason));
                else
                    evidence.Add(new(item.Path, "candidate", "unreferenced-managed-generation"));
            }
            return evidence;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            report?.Invoke($"[core builds] Cleanup skipped because ownership could not be verified: {error.Message}");
            return [new(builds, "unknown", "ownership-unavailable")];
        }
    }

    private static IEnumerable<T> BoundedRecords<T>(string directory,
        JsonTypeInfo<T> jsonType, CoreArtifactReadBudget budget)
    {
        if (!Directory.Exists(directory)) yield break;
        if (IsLinked(directory)) throw new IOException("Workspace ownership directory is linked.");
        foreach (var path in Directory.EnumerateFiles(directory, "*.json"))
        {
            budget.Entry();
            if (!budget.CanReadMetadata(path) || CoreLaunchFiles.Read(path, jsonType) is not { } record)
                throw new IOException("Workspace ownership evidence is unavailable.");
            yield return record;
        }
    }

    private static bool IsLinked(string path)
        => (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
}
