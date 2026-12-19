namespace Haas.Hosty.Core;

internal sealed record WorkspaceSummaryRequest(string[] WorkspaceIds);
internal sealed record WorkspaceStepCounts(int Completed, int Skipped, int Total);
internal sealed record WorkspaceSummary(WorkspaceStepCounts? Progress, string? CodeStatus,
    int Merged, int Open, int Drafts, int Closed)
{
    // Display order only. A merge observation is never authority for cleanup or completion.
    private enum Stage { Changes, Branch, Failed, Draft, Closed, Unknown, Open, Ready, Merged, Empty }

    internal static WorkspaceSummary From(WorkspaceStepCounts? progress,
        IEnumerable<(WorkspaceObservation? Source, InspectionPullRequest[] Pulls)> trees, DateTimeOffset now)
    {
        var stage = Stage.Empty;
        var links = new Dictionary<string, PublicationObservation?>(StringComparer.OrdinalIgnoreCase);
        void Include(Stage candidate) { if (candidate < stage) stage = candidate; }
        foreach (var (source, pulls) in trees)
        {
            foreach (var pull in pulls)
            {
                var state = Classify(pull, now);
                Include(state);
                // A conflicting draft is still a draft. Count each URL by its latest valid
                // observation, keeping unavailable duplicates conservative as in the inventory.
                var observation = state == Stage.Unknown ? null : pull.Observation;
                if (!links.TryGetValue(pull.Url, out var previous) || observation is null ||
                    previous is not null && observation.At > previous.At)
                    links[pull.Url] = observation;
            }
            if (source is not { State: "ok", Head: { Length: > 0 } head, Local: { } local } ||
                local.Head != head || local.Truncated || local.Error is not null)
                Include(Stage.Unknown);
            else if (source.Conflict || local.State == "changes" || local.Files.Count > 0)
                Include(Stage.Changes);
            else if (local.State != "clean" || source.Ahead is null)
                Include(Stage.Unknown);
            else if (!pulls.Any(p => p.PublishedHead == head))
            {
                // A stale local target can still be behind a verified, already merged PR.
                // Conversely an older merged PR cannot cover a new local commit.
                if (source.Ahead > 0)
                    Include(pulls.Any(p => p.PublishedHead is null) ? Stage.Unknown : Stage.Branch);
                else if (pulls.Length > 0 && head != source.TargetHead)
                    Include(Stage.Unknown);
            }
        }
        return new(progress, stage == Stage.Empty ? null : stage.ToString().ToLowerInvariant(),
            links.Values.Count(pr => pr?.State == "merged"),
            links.Values.Count(pr => pr?.State == "open"),
            links.Values.Count(pr => pr is { State: "open", Draft: true }),
            links.Values.Count(pr => pr?.State == "closed"));
    }

    private static Stage Classify(InspectionPullRequest pull, DateTimeOffset now)
    {
        if (pull.Unavailable is not null || pull.Observation is not { Error: null, Head: { Length: > 0 } } pr ||
            pr.Head != pull.PublishedHead) return Stage.Unknown;
        if (pr.State == "merged") return Stage.Merged;
        if (pr.State == "closed") return Stage.Closed;
        if (pr.State != "open" || now - pr.At >= OpenLifetime) return Stage.Unknown;
        if (pr.MergeState is "DIRTY" or "CONFLICTING" or "CONFLICT") return Stage.Failed;
        if (pr.Draft) return Stage.Draft;
        var checks = WorkspacePullRequestSummary.From([pull])?.Checks;
        if (checks == "failed" || pr.ReviewDecision == "CHANGES_REQUESTED") return Stage.Failed;
        return checks == "passed" && pr.ReviewDecision != "REVIEW_REQUIRED" && pr.UnresolvedThreads <= 0
            && pr.MergeState is not ("BLOCKED" or "BEHIND" or "UNKNOWN" or "UNSTABLE") ? Stage.Ready : Stage.Open;
    }

    // Allow a background refresh interval plus jitter and one retry.
    internal static readonly TimeSpan OpenLifetime = PullRequestPolicy.Baseline * 2;
}

internal sealed partial class DevelopmentWorkspaceService
{
    internal async Task<WorkspaceStepCounts?> StepCountsAsync(WorkspaceOwner owner, CancellationToken ct)
    {
        try
        {
            var steps = (await ReadProgressAsync(owner, ct))?.Progress.Steps;
            return steps is null ? null : new(steps.Count(s => s.Status == "completed"),
                steps.Count(s => s.Status == "skipped"), steps.Length);
        }
        catch (AppLifecycleException ex) when (ex.Code == "workspace_progress_unavailable") { return null; }
    }
}

internal sealed partial class WorkspaceInspectionService
{
    internal async Task<(WorkspaceSummary Summary, DateTimeOffset? Expires)> SummarizeAsync(
        DevelopmentWorkspace[] trees, string user, CancellationToken ct)
    {
        var rows = new List<(WorkspaceObservation?, InspectionPullRequest[])>();
        DateTimeOffset? expires = null;
        var now = clock.UtcNow;
        foreach (var tree in trees)
        {
            var source = tree.State == "active" && observationState?.Health(tree.Id) is null or "watching"
                ? tree.Observation : null;
            var pulls = await PullRequestsAsync(tree, user, ct);
            rows.Add((source, pulls));
            foreach (var pull in pulls)
                if (pull.Observation is { State: "open" } pr && pr.At + WorkspaceSummary.OpenLifetime > now &&
                    (expires is null || pr.At + WorkspaceSummary.OpenLifetime < expires))
                    expires = pr.At + WorkspaceSummary.OpenLifetime;
        }
        var progress = await workspaces.StepCountsAsync(trees[0].Owner, ct);
        return (WorkspaceSummary.From(progress, rows, now), expires);
    }
}
