using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed partial class McpHttpTests
{
    private const string RepositoryCredential = "fixture-scoped-credential";
    private const string GitSecret = "fixture-provider-token";
    private const string RepositoryJson = """
        {"full_name":"owner/project","owner":{"id":42},"private":false,"default_branch":"main",
         "permissions":{"push":true},"clone_url":"https://unsafe.example/","description":"fixture-provider-token"}
        """;

    private sealed class RepositoryTransport : HttpMessageHandler
    {
        public readonly List<string> Calls = [];
        public readonly List<JsonElement> Posts = [];
        public HttpStatusCode Status = HttpStatusCode.Created;
        public string Created = RepositoryJson;
        public int AccountId = 42;
        public bool LoseResponse;
        public Func<Task>? AfterIdentity;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("https://api.github.com", request.RequestUri!.GetLeftPart(UriPartial.Authority));
            Assert.Equal("Bearer " + GitSecret, request.Headers.Authorization?.ToString());
            var path = request.RequestUri.PathAndQuery;
            Calls.Add(request.Method + " " + path);
            if (request.Method == HttpMethod.Post)
            {
                Assert.Equal("/user/repos", path);
                Posts.Add(JsonElement.Parse(await request.Content!.ReadAsStringAsync(ct)));
                if (LoseResponse) throw new HttpRequestException(GitSecret);
                return new(Status) { Content = new StringContent(Created) };
            }
            if (path == "/user")
            {
                if (AfterIdentity is not null) await AfterIdentity();
                return new(HttpStatusCode.OK) { Content = new StringContent($$"""{"login":"owner","id":{{AccountId}}}""") };
            }
            if (path.StartsWith("/user/repos?", StringComparison.Ordinal))
            {
                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("[" + RepositoryJson + "]") };
                response.Headers.Add("Link", "<https://unsafe.example/>; rel=\"next\"");
                return response;
            }
            return path == "/repos/owner/project"
                ? new(HttpStatusCode.OK) { Content = new StringContent(RepositoryJson) }
                : new(HttpStatusCode.NotFound) { Content = new StringContent(GitSecret) };
        }
    }

    private static async Task<CoreHttpHarness> RepositoryHost(HttpClient http, string[]? scopes = null, string[]? granted = null)
    {
        var host = await CoreHttpHarness.StartAsync(configure: services => services.AddSingleton(sp =>
            new SourceProviderRegistry([new GitHubSourceProvider(http, new ConfigurationBuilder().Build(), sp.GetRequiredService<IClock>())])));
        var now = DateTimeOffset.UtcNow;
        var connection = new UserProviderConnection("git", "admin", "Test", "github", "", "", "42", "owner", "oauth",
            GitSecret, null, null, null, now, now, "connected", "revision", granted ?? ["repo"]);
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [],
            [new(RepositoryCredential, "admin", now, now.AddHours(1), null, now, Audience: AccessTokenScopes.CoreAudience,
                Scopes: [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces,
                    .. scopes ?? [AccessTokenScopes.McpRepositoryRead, AccessTokenScopes.McpRepositoryCreate]], Kind: AccessTokenKinds.Manual)],
            ProviderConnections: [connection, connection with { Id = "foreign", UserId = "other" }]));
        return host;
    }

    private static async Task<JsonElement> RepositoryError(HttpClient client, string name, object input)
    {
        var arguments = JsonSerializer.SerializeToElement(new { input }, JsonSerializerOptions.Web);
        var result = await CallAsync(client, RepositoryCredential, "tools/call", new { name, arguments });
        Assert.DoesNotContain(GitSecret, result.GetRawText());
        return ReadToolError(result);
    }

    [Fact]
    public async Task Repository_ReadsAreBoundedAndUseTheSelectedConnection()
    {
        using var transport = new RepositoryTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpRepositoryRead]);
        using var client = host.CreateClient();
        var page = await CallToolAsync(client, RepositoryCredential, "repository_list",
            new { input = new { connectionId = "git", limit = 1, page = 2 } });
        Assert.Equal(3, page.GetProperty("nextPage").GetInt32());
        var repo = await CallToolAsync(client, RepositoryCredential, "repository_get",
            new { input = new { connectionId = "git", fullName = "owner/project" } });
        Assert.Equal(repo.GetRawText(), page.GetProperty("repositories")[0].GetRawText());
        Assert.Equal("https://github.com/owner/project.git", repo.GetProperty("repository").GetString());
        Assert.True(repo.GetProperty("canPush").GetBoolean());
        Assert.DoesNotContain(GitSecret, page.GetRawText());
        Assert.DoesNotContain("unsafe", page.GetRawText());

        async Task<string?> Error(string name, object input) => (await RepositoryError(client, name, input)).GetProperty("code").GetString();
        Assert.Equal("repository_not_found_or_inaccessible", await Error("repository_get", new { connectionId = "git", fullName = "owner/hidden" }));
        Assert.Equal("connection_not_found", await Error("repository_list", new { connectionId = "foreign" }));
        Assert.Equal("publication_page_invalid", await Error("repository_list", new { connectionId = "git", limit = 101 }));
        Assert.Equal("publication_repository_invalid", await Error("repository_get", new { connectionId = "git", fullName = "owner/../bad" }));
        Assert.Equal("scope_required", await Error("repository_create", new RepositoryCreation(Guid.NewGuid().ToString(), "git", "project")));
        Assert.Equal(["GET /user/repos?sort=full_name&direction=asc&per_page=1&page=2", "GET /repos/owner/project", "GET /repos/owner/hidden"], transport.Calls);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Repository_CreateIsEmptyAuditedAndReplayable(bool isPrivate)
    {
        using var transport = new RepositoryTransport();
        if (isPrivate) transport.Created = RepositoryJson.Replace("false", "true");
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpRepositoryCreate], isPrivate ? ["repo"] : ["public_repo"]);
        using var client = host.CreateClient();
        var requestId = Guid.NewGuid().ToString();
        var visibility = isPrivate ? "private" : "public";
        object input = isPrivate ? new { requestId, connectionId = "git", name = "project", visibility }
            : new { requestId, connectionId = "git", name = "project" };
        Task<JsonElement> Create() => CallToolAsync(client, RepositoryCredential, "repository_create", new { input });
        var results = await Task.WhenAll(Create(), Create());
        Assert.Equal(results[0].GetRawText(), results[1].GetRawText());
        Assert.Equal(visibility, results[0].GetProperty("visibility").GetString());
        Assert.DoesNotContain(GitSecret, results[0].GetRawText());
        var post = Assert.Single(transport.Posts);
        Assert.Equal(3, post.EnumerateObject().Count());
        Assert.False(post.GetProperty("auto_init").GetBoolean());
        Assert.Equal(isPrivate, post.GetProperty("private").GetBoolean());
        Assert.Equal("project", post.GetProperty("name").GetString());
        var changed = new RepositoryCreation(requestId, "git", "project", isPrivate ? "public" : "private");
        var error = await RepositoryError(client, "repository_create", changed);
        Assert.Equal("publication_request_conflict", error.GetProperty("code").GetString());
        Assert.Equal(["GET /user", "POST /user/repos"], transport.Calls);
        var audit = await host.Services.GetRequiredService<AuditStore>().SearchAsync(new(ActionPrefix: "development.repository.create"), DateTimeOffset.UtcNow);
        Assert.Equal(["succeeded", "accepted"], audit.Entries.Select(e => e.Outcome));
        Assert.All(audit.Entries, entry =>
        {
            Assert.Equal("admin", entry.ActorUserId);
            Assert.Equal(requestId, entry.Details["requestId"]);
            Assert.Equal(visibility, entry.Details["visibility"]);
        });
        var root = host.Services.GetRequiredService<CoreDataPaths>();
        var receipt = Assert.Single(Directory.GetFiles(Path.Combine(root.CoreRoot, "development", "repository-creations"), "*.json"));
        Assert.DoesNotContain(GitSecret, await File.ReadAllTextAsync(receipt));
        Assert.DoesNotContain(GitSecret, await File.ReadAllTextAsync(root.AuditLogPath));
    }

    [Theory]
    [InlineData(true, "publication_repository_create_uncertain")]
    [InlineData(false, "repository_create_rejected")]
    public async Task Repository_LostResponseOrRejectionNeverRepeatsPost(bool lose, string code)
    {
        using var transport = new RepositoryTransport { Status = HttpStatusCode.UnprocessableEntity, LoseResponse = lose, Created = GitSecret };
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http);
        using var client = host.CreateClient();
        var input = new RepositoryCreation(Guid.NewGuid().ToString(), "git", "project");
        for (var i = 0; i < 2; i++)
            Assert.Equal(code, (await RepositoryError(client, "repository_create", input)).GetProperty("code").GetString());
        Assert.Single(transport.Posts);
    }

    [Fact]
    public async Task Repository_NoDispatchWithInvalidInputMissingScopesOrRevokedAccess()
    {
        using var transport = new RepositoryTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, granted: ["public_repo"]);
        using var client = host.CreateClient();
        var input = new RepositoryCreation(Guid.NewGuid().ToString(), "git", "project");
        async Task<string?> Error(RepositoryCreation value) =>
            (await RepositoryError(client, "repository_create", value)).GetProperty("code").GetString();
        Assert.Equal("connection_scope_insufficient", await Error(input with { Visibility = "private" }));
        Assert.Equal("publication_visibility_invalid", await Error(input with { Visibility = "secret" }));
        Assert.Equal("publication_repository_invalid", await Error(input with { Name = "../path" }));
        Assert.Equal("publication_request_invalid", await Error(input with { RequestId = "bad-id" }));
        Assert.Equal("connection_not_found", await Error(input with { ConnectionId = "foreign" }));
        var wrongFlag = await CallAsync(client, RepositoryCredential, "tools/call", new
        {
            name = "repository_create", arguments = new { input = new { requestId = input.RequestId, connectionId = "git", name = "project", @private = true } }
        });
        Assert.True(wrongFlag.GetProperty("isError").GetBoolean());
        var misplaced = ReadToolError(await CallAsync(client, RepositoryCredential, "tools/call", new
        {
            name = "repository_create", arguments = new { visibility = "private", input = new { requestId = input.RequestId, connectionId = "git", name = "project" } }
        }));
        Assert.Equal("mcp_argument_invalid", misplaced.GetProperty("code").GetString());
        Assert.Empty(transport.Calls);
        transport.AfterIdentity = () => host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state =>
            state with { Sessions = state.Sessions.Select(s => s with { Scopes = [AccessTokenScopes.McpRead] }).ToArray() });
        Assert.Equal("scope_required", await Error(input));
        Assert.Equal(["GET /user"], transport.Calls);
        Assert.Empty(transport.Posts);
    }

    [Fact]
    public async Task Repository_IdentityMismatchStopsDispatchAndInconsistentResponsesRemainUncertain()
    {
        using var transport = new RepositoryTransport { AccountId = 99, Created = RepositoryJson.Replace("false", "true") };
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http);
        using var client = host.CreateClient();
        var input = new RepositoryCreation(Guid.NewGuid().ToString(), "git", "project");
        async Task<string?> Error() => (await RepositoryError(client, "repository_create", input)).GetProperty("code").GetString();
        Assert.Equal("publication_identity_changed", await Error());
        Assert.Empty(transport.Posts);
        transport.AccountId = 42;
        Assert.Equal("publication_repository_create_uncertain", await Error());
        Assert.Equal("publication_repository_create_uncertain", await Error());
        Assert.Single(transport.Posts);
    }

    [Fact]
    public async Task Repository_PublicationWriteAloneCannotReadOrCreateRepositories()
    {
        using var transport = new RepositoryTransport();
        using var http = new HttpClient(transport);
        await using var host = await RepositoryHost(http, [AccessTokenScopes.McpPublicationRead, AccessTokenScopes.McpPublicationWrite]);
        using var client = host.CreateClient();
        var create = await RepositoryError(client, "repository_create", new RepositoryCreation(Guid.NewGuid().ToString(), "git", "project"));
        Assert.Contains("mcp:repository-create", create.GetProperty("message").GetString());
        var list = await RepositoryError(client, "repository_list", new { connectionId = "git" });
        Assert.Contains("mcp:repository-read", list.GetProperty("message").GetString());
        var app = CreateApp("independent.client") with { GrantedCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.PublicationWrite] };
        Assert.False(McpEndpoints.HasAppToolPermission(app, "repository_create"));
        Assert.True(McpEndpoints.HasAppToolPermission(app with { GrantedCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.RepositoryCreate] }, "repository_create"));
        Assert.Empty(transport.Calls);
    }
}
