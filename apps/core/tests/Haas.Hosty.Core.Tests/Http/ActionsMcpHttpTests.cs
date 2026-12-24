using System.Net;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed partial class McpHttpTests
{
    private const string ActionSha = "0123456789012345678901234567890123456789";
    private const long RunId = 51077860135;
    private static ActionsRerun Retry() => new(Guid.NewGuid().ToString(), "git", "owner/project", RunId, ActionSha, 2);
    private static Task<JsonElement> CallActions(HttpClient client, string name, object input) =>
        CallToolAsync(client, RepositoryCredential, name, JsonSerializer.SerializeToElement(new { input }, JsonSerializerOptions.Web));

    private sealed class ActionsTransport : HttpMessageHandler
    {
        public readonly List<string> Calls = [];
        public string Run = """
            {"id":51077860135,"repository":{"full_name":"owner/project"},"workflow_id":31,
             "head_sha":"0123456789012345678901234567890123456789","head_branch":"release/test","event":"push",
             "run_attempt":2,"name":"Build","status":"completed","conclusion":"failure","html_url":"fixture-provider-token"}
            """;
        public string Job = """
            {"id":17,"run_id":51077860135,"run_attempt":2,"head_sha":"0123456789012345678901234567890123456789",
             "name":"Publish","status":"completed","conclusion":"failure",
             "steps":[{"number":1,"name":"Docker","status":"completed","conclusion":"failure"}]}
            """;
        public string Location = "https://logs.blob.core.windows.net/download?sig=private-url";
        public string Log = "old\nAuthorization: Bearer private-token\npassword=secret value\n" + GitSecret +
            "\nghp_privatevalue\nhttps://example.test?sig=hidden\n\u001b[33mfailed to push\u001b[0m\n";
        public bool LoseResponse;
        public HttpStatusCode Status = HttpStatusCode.Created;
        public int Posts;
        public bool Writable = true;
        public Func<Task>? AfterRun;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var uri = request.RequestUri!;
            if (uri.Host == "logs.blob.core.windows.net")
            {
                Assert.Null(request.Headers.Authorization);
                Assert.Equal(HttpMethod.Get, request.Method);
                Calls.Add("download");
                return new(HttpStatusCode.OK) { Content = new StringContent(Log) };
            }
            Assert.Equal("https://api.github.com", uri.GetLeftPart(UriPartial.Authority));
            Assert.Equal("Bearer " + GitSecret, request.Headers.Authorization?.ToString());
            Calls.Add(request.Method + " " + uri.PathAndQuery);
            if (request.Method == HttpMethod.Post)
            {
                Assert.Equal("/repos/owner/project/actions/runs/51077860135/rerun-failed-jobs", uri.PathAndQuery);
                Posts++;
                if (LoseResponse) throw new HttpRequestException(GitSecret);
                return new(Status) { Content = new StringContent(GitSecret) };
            }
            static HttpResponseMessage Ok(string text) => new(HttpStatusCode.OK) { Content = new StringContent(text) };
            switch (uri.AbsolutePath)
            {
                case "/user": return Ok("""{"id":42}""");
                case "/repos/owner/project": return Ok(Writable ? RepositoryJson : RepositoryJson.Replace("true", "false"));
                case "/repos/owner/project/actions/runs":
                    var runs = Ok("{\"workflow_runs\":[" + Run + "]}");
                    runs.Headers.Add("Link", "<https://untrusted.example/>; rel=\"next\"");
                    return runs;
                case "/repos/owner/project/actions/runs/51077860135":
                case "/repos/owner/project/actions/runs/51077860135/attempts/2":
                    if (AfterRun is not null) await AfterRun();
                    return Ok(Run);
                case "/repos/owner/project/actions/runs/51077860135/attempts/2/jobs": return Ok("{\"jobs\":[" + Job + "]}");
                case "/repos/owner/project/actions/jobs/17": return Ok(Job);
                case "/repos/owner/project/actions/jobs/17/logs":
                    return new(HttpStatusCode.Found) { Headers = { Location = new Uri(Location) } };
                default: return new(HttpStatusCode.NotFound) { Content = new StringContent(GitSecret) };
            }
        }
    }

    [Fact]
    public async Task Actions_ReadsAreScopedPagedAndBoundToTheAttempt()
    {
        using var transport = new ActionsTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpActionsRead]);
        using var client = host.CreateClient();
        var input = new ActionsQuery("git", "owner/project", "release/test", ActionSha, 2, 1);
        var page = await CallActions(client, "actions_list_runs", input);
        Assert.Equal(3, page.GetProperty("nextPage").GetInt32());
        Assert.Equal(RunId, page.GetProperty("runs")[0].GetProperty("runId").GetInt64());
        Assert.DoesNotContain(GitSecret, page.GetRawText());
        Assert.DoesNotContain("untrusted", page.GetRawText());
        Assert.Equal($"GET /repos/owner/project/actions/runs?per_page=1&page=2&branch=release%2Ftest&head_sha={ActionSha}",
            Assert.Single(transport.Calls));
        var query = new ActionsRunQuery("git", "owner/project", RunId, Attempt: 2);
        var details = await CallActions(client, "actions_get_run", query);
        Assert.Equal(2, details.GetProperty("run").GetProperty("attempt").GetInt32());
        var job = details.GetProperty("jobs")[0];
        Assert.Equal(17, job.GetProperty("jobId").GetInt64());
        Assert.Equal("failure", job.GetProperty("steps")[0].GetProperty("conclusion").GetString());
        Assert.Equal("scope_required", (await RepositoryError(client, "actions_rerun_failed", Retry())).GetProperty("code").GetString());
        Assert.Equal("connection_not_found", (await RepositoryError(client, "actions_get_run", query with { ConnectionId = "foreign" })).GetProperty("code").GetString());
        await RepositoryError(client, "actions_list_runs", input with { Repository = "owner/../bad" });
        await RepositoryError(client, "actions_list_runs", input with { Limit = 51 });
        await RepositoryError(client, "actions_list_runs", input with { HeadSha = "short" });
        Assert.Equal(3, transport.Calls.Count);
        transport.Job = transport.Job.Replace("\"run_attempt\":2", "\"run_attempt\":1");
        await RepositoryError(client, "actions_get_run", query);
    }

    [Fact]
    public async Task Actions_LogsStripSecretsAndRejectForeignJobsOrRedirects()
    {
        using var transport = new ActionsTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpActionsRead]);
        using var client = host.CreateClient();
        var input = new ActionsLogQuery("git", "owner/project", RunId, 2, 17, 6);
        var tail = await CallActions(client, "actions_get_logs", input);
        var lines = tail.GetProperty("lines");
        Assert.True(tail.GetProperty("truncated").GetBoolean());
        Assert.Equal(6, lines.GetArrayLength());
        Assert.Equal("failed to push", lines[5].GetString());
        Assert.All(lines.EnumerateArray().Take(5), line => Assert.Equal("[redacted]", line.GetString()));
        Assert.DoesNotContain("private-url", tail.GetRawText());
        transport.Location = "https://logs.blob.core.windows.net.attacker.example/?sig=private-url";
        var denied = await RepositoryError(client, "actions_get_logs", input);
        Assert.DoesNotContain("private-url", denied.GetRawText());
        Assert.Equal("publication_log_redirect_invalid", denied.GetProperty("code").GetString());
        await RepositoryError(client, "actions_get_logs", input with { Attempt = 1 });
        await RepositoryError(client, "actions_get_logs", input with { Lines = 201 });
        Assert.Equal(6, transport.Calls.Count);
        Assert.Equal(1, transport.Calls.Count(call => call == "download"));
    }

    [Fact]
    public async Task Actions_LogsLimitOutputAndMaskMultilineKeysBeforeTakingTail()
    {
        using var transport = new ActionsTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpActionsRead]);
        using var client = host.CreateClient();
        var input = new ActionsLogQuery("git", "owner/project", RunId, 2, 17, 3);
        transport.Log = "-----BEGIN PRIVATE KEY-----\r\nprivate material\r\n-----END PRIVATE KEY-----\r\nlast\r\n";
        var tail = await CallActions(client, "actions_get_logs", input);
        Assert.Equal(["[redacted]", "[redacted]", "last"], tail.GetProperty("lines").EnumerateArray().Select(line => line.GetString()));
        transport.Log = string.Join('\n', Enumerable.Repeat(new string('x', 4000), 20));
        tail = await CallActions(client, "actions_get_logs", input with { Lines = 20 });
        Assert.Equal(6, tail.GetProperty("lines").GetArrayLength());
        Assert.True(tail.GetProperty("truncated").GetBoolean());
    }

    [Fact]
    public async Task Actions_KnownInsufficientOAuthScopeRefusesBeforeContactingGitHub()
    {
        using var transport = new ActionsTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpActionsWrite], ["public_repo"]);
        using var client = host.CreateClient();
        var error = await RepositoryError(client, "actions_rerun_failed", Retry());
        Assert.Equal("connection_scope_insufficient", error.GetProperty("code").GetString());
        Assert.Empty(transport.Calls);
    }

    [Fact]
    public async Task Actions_RetryBindsInputToOneAttemptAndAuditsSubmission()
    {
        using var transport = new ActionsTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpActionsWrite]);
        using var client = host.CreateClient();
        var input = Retry();
        Task<JsonElement> Send() => CallActions(client, "actions_rerun_failed", input);
        var responses = await Task.WhenAll(Send(), Send());
        Assert.All(responses, response => Assert.Equal("accepted", response.GetProperty("state").GetString()));
        Assert.Equal(4, transport.Calls.Count);
        var conflict = await RepositoryError(client, "actions_rerun_failed", input with { RunId = 42 });
        Assert.Equal("publication_request_conflict", conflict.GetProperty("code").GetString());
        var duplicate = await RepositoryError(client, "actions_rerun_failed", Retry());
        Assert.Equal("publication_actions_attempt_reserved", duplicate.GetProperty("code").GetString());
        Assert.Equal(1, transport.Posts);
        var audit = await host.Services.GetRequiredService<AuditStore>().SearchAsync(new(ActionPrefix: "development.actions.rerun_failed"), DateTimeOffset.UtcNow);
        Assert.Equal(["succeeded", "accepted"], audit.Entries.Select(e => e.Outcome));
        Assert.All(audit.Entries, entry => Assert.Equal(input.RequestId, entry.Details["requestId"]));
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var files = Directory.GetFiles(Path.Combine(paths.CoreRoot, "development", "actions-reruns"), "*.json", SearchOption.AllDirectories);
        Assert.Equal(2, files.Length);
        foreach (var file in files.Append(paths.AuditLogPath)) Assert.DoesNotContain(GitSecret, await File.ReadAllTextAsync(file));
    }

    [Theory]
    [InlineData(true, "publication_actions_rerun_uncertain")]
    [InlineData(false, "actions_rejected")]
    public async Task Actions_RecoveryNeverRepeatsAnUncertainOrRejectedPost(bool lost, string code)
    {
        using var transport = new ActionsTransport { LoseResponse = lost, Status = HttpStatusCode.Forbidden };
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpActionsWrite]);
        using var client = host.CreateClient();
        var input = Retry();
        for (var i = 0; i < 2; i++)
            Assert.Equal(code, (await RepositoryError(client, "actions_rerun_failed", input)).GetProperty("code").GetString());
        Assert.Equal(1, transport.Posts);
        await RepositoryError(client, "actions_rerun_failed", Retry());
        Assert.Equal(lost ? 1 : 2, transport.Posts);
    }

    [Fact]
    public async Task Actions_RejectsStaleWrongOrNonFailedRunsAndReadOnlyRepositories()
    {
        using var transport = new ActionsTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpActionsWrite]);
        using var client = host.CreateClient();
        async Task<string?> Error(ActionsRerun input) =>
            (await RepositoryError(client, "actions_rerun_failed", input)).GetProperty("code").GetString();
        Assert.Equal("publication_actions_run_changed", await Error(Retry() with { ExpectedAttempt = 1 }));
        Assert.Equal("publication_actions_run_changed", await Error(Retry() with { ExpectedHeadSha = new string('b', 40) }));
        var original = transport.Run;
        transport.Run = original.Replace("owner/project", "unrelated/repo");
        Assert.Equal("publication_actions_invalid", await Error(Retry()));
        transport.Run = original.Replace("failure", "success");
        Assert.Equal("publication_actions_not_failed", await Error(Retry()));
        transport.Run = original.Replace("completed", "in_progress");
        Assert.Equal("publication_actions_not_failed", await Error(Retry()));
        transport.Writable = false;
        Assert.Equal("provider_access_denied", await Error(Retry()));
        transport.Writable = true;
        transport.Run = original;
        transport.AfterRun = () => host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state =>
            state with { Sessions = state.Sessions.Select(s => s with { Scopes = [AccessTokenScopes.McpRead] }).ToArray() });
        Assert.Equal("scope_required", await Error(Retry()));
        Assert.Equal(0, transport.Posts);
    }

    [Fact]
    public async Task Actions_PublicationGrantsDoNotAuthorizeActions()
    {
        using var transport = new ActionsTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpPublicationRead, AccessTokenScopes.McpPublicationWrite]);
        using var client = host.CreateClient();
        var list = await RepositoryError(client, "actions_list_runs", new ActionsQuery("git", "owner/project"));
        Assert.Contains("mcp:actions-read", list.GetProperty("message").GetString());
        var rerun = await RepositoryError(client, "actions_rerun_failed", Retry());
        Assert.Contains("mcp:actions-write", rerun.GetProperty("message").GetString());
        Assert.Empty(transport.Calls);
        var app = CreateApp("independent.client") with { GrantedCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.ActionsRead] };
        Assert.True(McpEndpoints.HasAppToolPermission(app, "actions_get_run"));
        Assert.False(McpEndpoints.HasAppToolPermission(app, "actions_rerun_failed"));
        Assert.True(McpEndpoints.HasAppToolPermission(app with { GrantedCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.ActionsWrite] }, "actions_rerun_failed"));
    }
}
