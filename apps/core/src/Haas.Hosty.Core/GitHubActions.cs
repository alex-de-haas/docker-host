using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Haas.Hosty.Core;

internal sealed partial class GitHubPublicationProvider : IActionsProvider
{
    public Task<ActionsRunPage> RunsAsync(UserProviderConnection connection, ActionsQuery input, CancellationToken ct) =>
        WithActionsTimeout<ActionsRunPage>(async token =>
        {
            var repository = RepositorySlug(input.Repository);
            var path = $"/repos/{repository}/actions/runs?{Paging(input.Page, input.Limit)}";
            if (input.Branch is { } branch)
            {
                if (string.IsNullOrWhiteSpace(branch) || branch.Length > 255 || branch.Any(char.IsControl))
                    throw new PublicationException("branch_invalid", "Supply a non-empty branch name of up to 255 characters.");
                path += "&branch=" + Escape(branch);
            }
            if (input.HeadSha is { } head) path += "&head_sha=" + HeadSha(head);
            var (items, next) = await ActionsPage(connection, path, "workflow_runs", input.Page, input.Limit, token);
            var runs = items.Select(item => ReadRun(connection, item, repository)).ToArray();
            if (runs.Any(run => input.Branch is not null && run.Branch != input.Branch ||
                input.HeadSha is not null && !string.Equals(run.HeadSha, input.HeadSha, StringComparison.OrdinalIgnoreCase)))
                throw InvalidActionsResponse();
            return new(runs, next);
        }, ct);

    public Task<ActionsRunDetails> RunAsync(UserProviderConnection connection, ActionsRunQuery input, CancellationToken ct) =>
        WithActionsTimeout<ActionsRunDetails>(async token =>
        {
            var repository = RepositorySlug(input.Repository);
            var paging = Paging(input.Page, input.Limit);
            var run = await LookupRun(connection, repository, input.RunId, input.Attempt, token);
            var path = $"/repos/{repository}/actions/runs/{run.RunId}/attempts/{run.Attempt}/jobs?{paging}";
            var (items, next) = await ActionsPage(connection, path, "jobs", input.Page, input.Limit, token);
            var jobs = items.Select(item =>
            {
                if (Number(item, "run_id") != run.RunId || item?["run_attempt"] is not null && Number(item, "run_attempt") != run.Attempt ||
                    !string.Equals(Text(item, "head_sha"), run.HeadSha, StringComparison.OrdinalIgnoreCase))
                    throw InvalidActionsResponse();
                var steps = item?["steps"]?.AsArray().Select(step => new ActionsStep(checked((int)Number(step, "number")),
                    Label(connection, step, "name"), Label(connection, step, "status"), OptionalLabel(connection, step, "conclusion"))).ToArray();
                return new ActionsJob(Number(item, "id"), Label(connection, item, "name"), Label(connection, item, "status"),
                    OptionalLabel(connection, item, "conclusion"), steps ?? []);
            }).ToArray();
            return new(run, jobs, next);
        }, ct);

    public Task RerunFailedAsync(UserProviderConnection connection, ActionsRerun input, Func<Task> beforeSend, CancellationToken ct) =>
        WithActionsTimeout(async token =>
        {
            var repository = RepositorySlug(input.Repository);
            var head = HeadSha(input.ExpectedHeadSha);
            if (input.ExpectedAttempt <= 0 || input.RunId <= 0) throw InvalidActionsId();
            if (connection.Method == "oauth" && connection.GrantedScopes is { } scopes && !scopes.Contains("repo"))
                throw new UserConnectionException("connection_scope_insufficient", "Reauthorize with repo access to retry GitHub Actions.", 409);

            var account = await RepositoryRequest(connection, "/user", token);
            if (account["id"]?.ToString() != connection.AccountId)
                throw new PublicationException("identity_changed", "Check the selected GitHub account.");
            if ((await GetRepositoryAsync(connection, repository, token)).CanPush != true)
                throw new UserConnectionException("provider_access_denied", "GitHub Actions retries require repository write access.", 403);

            // Never authorize from a cached PR check or a historical attempt.
            var run = await LookupRun(connection, repository, input.RunId, null, token);
            if (run.Attempt != input.ExpectedAttempt || !string.Equals(run.HeadSha, head, StringComparison.OrdinalIgnoreCase))
                throw new PublicationException("actions_run_changed", "The SHA or attempt changed. Review actions_get_run before retrying.");
            if (run.Status != "completed" || run.Conclusion is not ("failure" or "timed_out"))
                throw new PublicationException("actions_not_failed", "Only completed failed or timed-out runs can be retried.");

            return await ActionsHeaders(connection, HttpMethod.Post,
                $"/repos/{repository}/actions/runs/{input.RunId}/rerun-failed-jobs", beforeSend, token);
        }, ct);

    // Logs and retry submissions have header-only contracts (302 and 201).
    private async Task<Uri?> ActionsHeaders(UserProviderConnection connection, HttpMethod method, string path,
        Func<Task>? beforeSend, CancellationToken ct)
    {
        using var request = GitHubRequest(connection, method, path);
        using var lease = budget is null ? null : await budget.AcquireAsync(connection, false, false, ct, waitForPacing: true);
        if (beforeSend is not null) await beforeSend();
        using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        var status = response.StatusCode;
        try { lease?.Complete(response); }
        catch (PullRequestException) when (status is HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
        {
            throw new UserConnectionException("actions_limited", "GitHub rate limited the request. Wait before retrying.", 429);
        }
        if (method == HttpMethod.Post && status == HttpStatusCode.Created) return null;
        if (method == HttpMethod.Get && status == HttpStatusCode.Found && response.Headers.Location is { } location)
            return location;
        if ((int)status is 400 or 401 or 403 or 404 or 409 or 410 or 422 or 429)
            throw new UserConnectionException("actions_rejected",
                $"GitHub rejected the request ({(int)status}). Check Actions permissions, run eligibility and log retention.", 409);
        throw new PublicationException("actions_unavailable", "GitHub did not confirm the requested operation.");
    }

    private async Task<ActionsRun> LookupRun(UserProviderConnection connection, string repository, long runId, int? attempt, CancellationToken ct)
    {
        if (runId <= 0 || attempt is <= 0) throw InvalidActionsId();
        var path = $"/repos/{repository}/actions/runs/{runId}" + (attempt is null ? "" : $"/attempts/{attempt}");
        var run = ReadRun(connection, await RepositoryRequest(connection, path, ct), repository);
        if (run.RunId != runId || attempt is not null && run.Attempt != attempt) throw InvalidActionsResponse();
        return run;
    }

    private static ActionsRun ReadRun(UserProviderConnection connection, JsonNode? node, string repository)
    {
        if (!string.Equals(Text(node?["repository"], "full_name"), repository, StringComparison.OrdinalIgnoreCase))
            throw InvalidActionsResponse();
        var id = Number(node, "id");
        var sha = Text(node, "head_sha");
        if (!IsSha(sha)) throw InvalidActionsResponse();
        return new(repository, id, checked((int)Number(node, "run_attempt")), sha, Number(node, "workflow_id"),
            OptionalLabel(connection, node, "name") ?? "", Label(connection, node, "event"),
            OptionalLabel(connection, node, "head_branch"), Label(connection, node, "status"),
            OptionalLabel(connection, node, "conclusion"), $"https://github.com/{repository}/actions/runs/{id}");
    }

    private async Task<(JsonArray Items, int? Next)> ActionsPage(UserProviderConnection connection,
        string path, string field, int page, int limit, CancellationToken ct)
    {
        var more = false;
        var response = await RepositoryRequest(connection, path, ct, onSuccess: result =>
            more = result.Headers.TryGetValues("Link", out var links) && links.Any(l => l.Contains("rel=\"next\"", StringComparison.Ordinal)));
        if (response[field] is not JsonArray items || items.Count > limit) throw InvalidActionsResponse();
        return (items, more ? page + 1 : null);
    }

    private static string Paging(int page, int limit) => page is >= 1 and <= 1000000 && limit is >= 1 and <= 50
        ? $"per_page={limit}&page={page}"
        : throw new PublicationException("page_invalid", "Choose a positive page up to 1000000 and a limit between 1 and 50.");

    private static string Label(UserProviderConnection c, JsonNode? node, string key) =>
        OptionalLabel(c, node, key) ?? throw InvalidActionsResponse();
    private static string? OptionalLabel(UserProviderConnection c, JsonNode? node, string key) =>
        node?[key] is null ? null : ActionsRedaction.Clean(c, Text(node, key));
    private static long Number(JsonNode? node, string key) =>
        node?[key] is JsonValue field && field.TryGetValue<long>(out var n) && n > 0 ? n : throw InvalidActionsResponse();
    private static bool IsSha(string? value) => value is { Length: 40 } && value.All(char.IsAsciiHexDigit);
    private static string HeadSha(string value) => IsSha(value) ? value :
        throw new PublicationException("sha_invalid", "Supply a full 40-character commit SHA.");
    private static PublicationException InvalidActionsId() => new("actions_id_invalid", "Run, attempt and job IDs must be positive.");
    private static PublicationException InvalidActionsResponse() => new("actions_invalid", "GitHub did not return verifiable Actions data.");

    private static async Task<T> WithActionsTimeout<T>(Func<CancellationToken, Task<T>> action, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        try { return await action(timeout.Token); }
        catch (PullRequestException ex) { throw new PublicationException(ex.Code, ex.Message); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        { throw new PublicationException("provider_unavailable", "GitHub did not respond in time."); }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or FormatException or OverflowException)
        { throw InvalidActionsResponse(); }
    }
}
