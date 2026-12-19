using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Haas.Hosty.Core;

internal sealed partial class GitHubPublicationProvider : IRepositoryProvider
{
    public async Task<RepositorySummary> GetRepositoryAsync(UserProviderConnection connection, string fullName, CancellationToken ct)
    {
        var path = "/repos/" + RepositorySlug(fullName);
        var node = await RepositoryRequest(connection, path, ct);
        return Summary(node, fullName);
    }

    public async Task<RepositoryPage> ListRepositoriesAsync(UserProviderConnection connection, RepositoryQuery query, CancellationToken ct)
    {
        if (query.Page is < 1 or > 1000000 || query.Limit is < 1 or > 100)
            throw new PublicationException("page_invalid", "Choose a positive page up to 1000000 and a limit between 1 and 100.");
        var path = $"/user/repos?sort=full_name&direction=asc&per_page={query.Limit}&page={query.Page}";
        var more = false;
        var node = await RepositoryRequest(connection, path, ct, onSuccess: response =>
            more = response.Headers.TryGetValues("Link", out var links) && links.Any(l => l.Contains("rel=\"next\"", StringComparison.Ordinal)));
        if (node is not JsonArray items || items.Count > query.Limit) throw InvalidRepositoryResponse();
        return new(items.Select(item => Summary(item)).ToArray(), more ? query.Page + 1 : null);
    }

    public async Task<RepositorySummary> CreateRepositoryAsync(UserProviderConnection connection, RepositoryCreation input,
        Func<Task> beforeSend, CancellationToken ct)
    {
        var isPrivate = input.Visibility == "private";
        if (connection.Method == "oauth" && connection.GrantedScopes is { } scopes &&
            !scopes.Contains("repo") && (isPrivate || !scopes.Contains("public_repo")))
            throw new UserConnectionException("connection_scope_insufficient", isPrivate
                ? "Reauthorize the selected connection with repo access for private repositories."
                : "Reauthorize the selected connection with public_repo or repo access.", 409);

        // POST /user/repos acts on the token owner. Verify the stable account ID before sending.
        var account = await RepositoryRequest(connection, "/user", ct);
        if (account is not JsonObject || account["id"]?.ToString() != connection.AccountId ||
            account["login"] is not JsonValue login || !login.TryGetValue<string>(out var owner))
            throw new PublicationException("identity_changed", "Check the selected GitHub account before creating a repository.");
        var fullName = RepositorySlug(owner + "/" + input.Name);
        var body = new JsonObject { ["name"] = input.Name, ["private"] = isPrivate, ["auto_init"] = false };
        var created = await RepositoryRequest(connection, "/user/repos", ct, body, beforeSend);
        var result = Summary(created, fullName);
        if (created["owner"] is not JsonObject createdOwner || createdOwner["id"]?.ToString() != connection.AccountId ||
            result.Visibility != input.Visibility) throw InvalidRepositoryResponse();
        return result;
    }

    private async Task<JsonNode> RepositoryRequest(UserProviderConnection connection, string path, CancellationToken ct,
        JsonObject? body = null, Func<Task>? beforeSend = null, Action<HttpResponseMessage>? onSuccess = null)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            return await RequestBudgeted(connection, body is null ? HttpMethod.Get : HttpMethod.Post, path, body, timeout.Token, beforeSend, response =>
            {
                if (response.StatusCode == (body is null ? HttpStatusCode.OK : HttpStatusCode.Created))
                    onSuccess?.Invoke(response);
                else if (response.StatusCode == HttpStatusCode.NotFound && body is null)
                    throw new UserConnectionException("repository_not_found_or_inaccessible",
                        "GitHub could not find this resource with the selected connection. Check the name and access.", 404);
                else if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                    throw new UserConnectionException("provider_access_denied", "GitHub denied access. Check the selected account and permissions.", 403);
                else if (body is not null && (int)response.StatusCode is 400 or 404 or 409 or 422 or 451)
                    throw new UserConnectionException("repository_create_rejected",
                        "GitHub rejected creation. Check the name, existing repositories and account restrictions.", 409);
                else if (response.IsSuccessStatusCode) throw InvalidRepositoryResponse();
            });
        }
        catch (PullRequestException ex) { throw new PublicationException(ex.Code, ex.Message); }
        catch (JsonException) { throw InvalidRepositoryResponse(); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        { throw new PublicationException("provider_unavailable", "GitHub did not respond in time."); }
    }

    private static string RepositorySlug(string? fullName)
    {
        if (string.IsNullOrEmpty(fullName) || fullName.Length > 256 || fullName.Any(char.IsControl))
            throw new PublicationException("repository_invalid", "Use a GitHub repository name in owner/name form.");
        return Slug(fullName);
    }

    private static RepositorySummary Summary(JsonNode? item, string? expectedName = null)
    {
        if (item is not JsonObject repo ||
            repo["full_name"] is not JsonValue name || !name.TryGetValue<string>(out var fullName) ||
            repo["private"] is not JsonValue privacy || !privacy.TryGetValue<bool>(out var isPrivate) ||
            repo["default_branch"] is not JsonValue branch || !branch.TryGetValue<string>(out var defaultBranch) ||
            string.IsNullOrWhiteSpace(defaultBranch) || defaultBranch.Length > 255 || defaultBranch.Any(char.IsControl) ||
            expectedName is not null && !string.Equals(expectedName, fullName, StringComparison.OrdinalIgnoreCase))
            throw InvalidRepositoryResponse();
        var visibility = repo["visibility"]?.ToString() ?? (isPrivate ? "private" : "public");
        if (visibility is not ("private" or "public" or "internal") || visibility == "public" && isPrivate ||
            visibility == "private" && !isPrivate) throw InvalidRepositoryResponse();
        bool? canPush = repo["permissions"] is JsonObject permissions && permissions["push"] is JsonValue push
            && push.TryGetValue<bool>(out var allowed) ? allowed : null;
        return new(fullName, "https://github.com/" + RepositorySlug(fullName) + ".git", visibility, defaultBranch, canPush);
    }

    private static PublicationException InvalidRepositoryResponse() =>
        new("response_invalid", "GitHub did not return verifiable repository details.");
}
