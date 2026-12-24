using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Haas.Hosty.Core;

internal sealed partial class GitHubPublicationProvider
{
    private async Task<PublicationCompletionIssue?> Completion(UserProviderConnection c, PublicationRecord r,
        string commit, CancellationToken ct)
    {
        string kind = "merge", requirement = "commit";
        PublicationCompletionIssue Issue(string state) => new(kind, requirement, state, commit);
        if (string.IsNullOrEmpty(commit)) return Issue("missing");
        try
        {
            if (r.Policy.RequiredChecks.Length > 0)
            {
                kind = "check"; requirement = string.Join(", ", r.Policy.RequiredChecks);
                var checks = await Request(c, HttpMethod.Get, $"/repos/{r.Repository}/commits/{commit}/check-runs?per_page=100&filter=latest", null, ct);
                var runs = CompletePage(checks, "check_runs");
                foreach (var name in r.Policy.RequiredChecks)
                {
                    requirement = name;
                    var matches = runs.Where(n => Text(n, "name") == name && Text(n, "head_sha") == commit).ToArray();
                    if (matches.Length == 0) return Issue("missing");
                    foreach (var run in matches)
                    {
                        var state = RunState(run);
                        if (state is not null)
                        {
                            var link = run?["app"]?["slug"]?.ToString() == "github-actions"
                                ? CheckLink(r.Repository, run?["details_url"]) : null;
                            if (link is not null && run?["id"]?.ToString() != link.JobId?.ToString()) link = null;
                            if (link is not null && state == "failed")
                                link = await CheckAttempt(c, r.Repository, commit, link, ct);
                            return Issue(state) with { Actions = link };
                        }
                    }
                }
            }
            foreach (var workflow in r.Policy.RequiredWorkflows)
            {
                kind = "workflow"; requirement = workflow.ToString(CultureInfo.InvariantCulture);
                var response = await Request(c, HttpMethod.Get, $"/repos/{r.Repository}/actions/workflows/{workflow}/runs?head_sha={commit}&per_page=100", null, ct);
                var runs = CompletePage(response, "workflow_runs");
                var latest = runs.Where(n => Text(n, "head_sha") == commit && Text(n, "head_branch") == r.TargetBranch &&
                    Text(n, "event") is not ("" or "pull_request" or "pull_request_target"))
                    .OrderByDescending(n => n?["run_number"]?.GetValue<long>() ?? 0).FirstOrDefault();
                if (latest is null) return Issue("missing");
                var state = RunState(latest);
                if (state is not null) return Issue(state) with { Actions = WorkflowLink(r.Repository, latest) };
            }
            foreach (var artifact in r.Policy.Artifacts)
            {
                kind = "artifact";
                requirement = artifact.Kind == "release" ? $"release:{artifact.Tag}/{artifact.Asset}" : $"{artifact.Kind}:{artifact.Package}@{artifact.Version}";
                if (artifact.Kind != "release")
                {
                    if (!await new PublicationArtifacts(http).Verify(artifact, r.Repository, commit, ct)) return Issue("unverified");
                    continue;
                }
                var tag = await Request(c, HttpMethod.Get, $"/repos/{r.Repository}/commits/{Escape(artifact.Tag!)}", null, ct);
                if (Text(tag, "sha") != commit) return Issue("unverified");
                var release = await Request(c, HttpMethod.Get, $"/repos/{r.Repository}/releases/tags/{Escape(artifact.Tag!)}", null, ct);
                if (release["draft"]?.GetValue<bool>() != false) return Issue("pending");
                var assets = release["assets"] as JsonArray ?? throw new JsonException("Incomplete release evidence.");
                var asset = assets.FirstOrDefault(a => Text(a, "name") == artifact.Asset);
                if (asset is null) return Issue("missing");
                if (Text(asset, "state") != "uploaded") return Issue("pending");
            }
            return null;
        }
        catch (Exception ex) when (ex is PublicationException or HttpRequestException or JsonException or InvalidOperationException or FormatException)
        {
            // Never include provider response bodies, tokens or exception messages in diagnostics.
            return Issue("unavailable");
        }
    }

    private static PublicationActionsLink? WorkflowLink(string repository, JsonNode run)
    {
        if (run["id"] is not JsonValue id || !id.TryGetValue<long>(out var value) || value <= 0) return null;
        int? attempt = run["run_attempt"] is JsonValue field && field.TryGetValue<int>(out var number) && number > 0
            ? number : null;
        return new(value, attempt, null, $"https://github.com/{repository}/actions/runs/{value}");
    }

    // Keep only numeric IDs on a canonical same-repository GitHub URL. A check
    // publisher can supply arbitrary details URLs, including signed query strings.
    private static PublicationActionsLink? CheckLink(string repository, JsonNode? details)
    {
        var prefix = $"https://github.com/{repository}/actions/runs/";
        if (details is not JsonValue field || !field.TryGetValue<string>(out var url) ||
            url.Length > 512 || !url.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return null;
        var parts = url[prefix.Length..].Split('?', '#')[0].Split('/');
        if (parts is not [var run, "job", var job] ||
            !long.TryParse(run, NumberStyles.None, CultureInfo.InvariantCulture, out var runId) || runId <= 0 ||
            !long.TryParse(job, NumberStyles.None, CultureInfo.InvariantCulture, out var jobId) || jobId <= 0) return null;
        return new(runId, null, jobId, $"{prefix}{runId}/job/{jobId}");
    }

    private async Task<PublicationActionsLink> CheckAttempt(UserProviderConnection connection, string repository,
        string sha, PublicationActionsLink link, CancellationToken ct)
    {
        // A failed check may belong to a prior attempt. Look up that exact job,
        // never infer the attempt from the current run or change completion evidence.
        try
        {
            var job = await RepositoryRequest(connection, $"/repos/{Slug(repository)}/actions/jobs/{link.JobId}", ct);
            if (Number(job, "id") == link.JobId && Number(job, "run_id") == link.RunId && Text(job, "head_sha") == sha)
                return link with { Attempt = checked((int)Number(job, "run_attempt")) };
        }
        catch (Exception ex) when (ex is PublicationException or UserConnectionException or HttpRequestException
            or IOException or JsonException or InvalidOperationException or FormatException or OverflowException) { }
        return link;
    }

    private static JsonArray CompletePage(JsonNode response, string property)
    {
        var count = response["total_count"]?.GetValue<int>();
        var nodes = response[property] as JsonArray;
        if (count is null or < 0 or > 100 || nodes is null || count != nodes.Count)
            throw new JsonException("Incomplete publication evidence.");
        return nodes;
    }

    private static string? RunState(JsonNode? run) => Text(run, "status") switch
    {
        "completed" => Text(run, "conclusion") switch
        {
            "success" => null,
            "failure" or "cancelled" or "timed_out" or "action_required" or "neutral" or "skipped" or "stale" or "startup_failure" => "failed",
            _ => "unavailable"
        },
        "queued" or "in_progress" or "waiting" or "pending" or "requested" => "pending",
        _ => "unavailable"
    };
}
