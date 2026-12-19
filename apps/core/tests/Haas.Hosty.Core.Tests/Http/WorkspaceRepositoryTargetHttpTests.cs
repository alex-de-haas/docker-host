using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed partial class ExternalWorkspaceMcpHttpTests
{
    [Fact]
    public async Task RepositoryComponent_RequiresItsOwnPermissionAndSupportsGitWithoutApps()
    {
        await using var host = await CoreSourceHost();
        await SeedAdminAsync(host);
        var origin = Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().CoreRoot, "engine-remote");
        await CreateSourceRepositoryAsync(origin, "main");
        using var client = host.CreateClient();
        var target = new { kind = "repository", repository = "owner/repo", connectionId = "connection" };
        var args = new { requestId = Guid.NewGuid(), leaseId = Guid.NewGuid(), taskId = "catalog", name = "Add entry", target };
        var denied = await ToolAsync(client, await IssueAsync(host, [.. WorkspaceScopes, AccessTokenScopes.McpCoreSource,
            AccessTokenScopes.McpRepositoryRead]), "prepare_workspace", args);
        Assert.Contains("mcp:repository-source", denied.GetProperty("error").GetString());
        var token = await IssueAsync(host, [.. WorkspaceScopes, AccessTokenScopes.McpRepositorySource]);
        var result = await ToolAsync(client, token, "prepare_workspace", args);
        Assert.False(result.TryGetProperty("error", out var error), error.ToString());
        var tree = result.Deserialize<DevelopmentWorkspace>(JsonSerializerOptions.Web)!;
        Assert.Empty(tree.Apps);
        Assert.Null(tree.Core);
        Assert.Null(tree.SourceGrant);
        Assert.True(tree.RepositoryOnly);
        Assert.Equal(target.repository, tree.StandaloneRepository);
        Assert.Equal("main", tree.TargetBranch);
        Assert.Contains(args.leaseId.ToString(), tree.Leases);
        var row = Assert.Single((await ToolAsync(client, token, "list_workspaces", new { })).GetProperty("workspaces").EnumerateArray());
        Assert.Equal(target.repository, row.GetProperty("standaloneRepository").GetString());
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        const string url = "/api/workspaces/v1/prepare";
        var replay = await client.PostAsJsonAsync(url, args);
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.Equal(tree.Id, (await ReadJsonAsync(replay)).GetProperty("id").GetString());
        var conflict = await client.PostAsJsonAsync(url, args with { target = target with { connectionId = "other" } });
        Assert.Contains("request_conflict", await conflict.Content.ReadAsStringAsync());
        var next = args with { requestId = Guid.NewGuid(), leaseId = Guid.NewGuid() };
        var branch = await client.PostAsJsonAsync(url, new { next.requestId, next.leaseId, next.taskId, next.name, target, targetBranch = "other" });
        Assert.Contains("base_conflict", await branch.Content.ReadAsStringAsync());

        await File.WriteAllTextAsync(Path.Combine(tree.Path, "entry.json"), "{}\n");
        var head = tree.Observation!.Head!;
        var review = await ToolAsync(client, token, "get_workspace_commit_review", new {
            workspaceId = tree.Id, input = new WorkspaceCommitReviewRequest(Guid.NewGuid().ToString(), head, ["entry.json"]) });
        var commit = await ToolAsync(client, token, "commit_workspace", new { workspaceId = tree.Id, requestId = Guid.NewGuid(),
            expectedHead = head, message = "Add entry", paths = new[] { "entry.json" }, authorName = "Test Author",
            authorEmail = "author@example.test", reviewId = review.GetProperty("id").GetString() });
        Assert.False(commit.TryGetProperty("error", out var failure), failure.ToString());
        Assert.Equal("{}", (await GitAsync(tree.Path, "show", "HEAD:entry.json")).Trim());
        var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        var refreshed = await service.CommandAsync(tree.Id, tree.Owner, "refresh", new(Guid.NewGuid().ToString()), default);
        Assert.NotEqual(head, refreshed.Observation!.Head);
        Assert.True(await service.WithPublicationAsync(tree.Id, tree.Owner, refreshed.Observation.Head!,
            w => Task.FromResult(w.RepositoryOnly), default));
        Assert.Empty(await host.Services.GetRequiredService<AppRegistryStore>().ListAppRecordsAsync());
        var transport = (CoreLifecycleServiceTests.RemoteGitFixture)host.Services.GetRequiredService<ISourceGitAccess>();
        transport.Revoked = true;
        Assert.True((await ToolAsync(client, token, "prepare_workspace", args)).TryGetProperty("error", out _));
    }

    [Fact]
    public async Task RepositoryComponent_SessionChecksDiscoveryAndKeepsSourceOutOfRuntimeSelection()
    {
        await using var host = await CoreSourceHost();
        var revision = await ConfigureCoreTarget(host);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var caller = AssistantMcpAccessHttpTests.Record("independent.client", DateTimeOffset.UtcNow) with
        {
            GrantedCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.PrepareRepositorySource],
            ConfirmedRoles = ["assistant"],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["assistant"] = [new("default", null, "/assistant")] }
        };
        await apps.UpsertAppAsync(caller);
        var root = $"/api/internal/apps/{caller.Id}";
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(caller.Id));
        client.DefaultRequestHeaders.Add("X-Hosty-User-Token", (await BrowserAuthorityFixture.Grant(host, caller.Id, "admin")).AccessToken);
        var connections = root + "/workspace-repositories/connections";
        var accounts = await client.GetFromJsonAsync<WorkspaceRepositoryConnections>(connections);
        Assert.Empty(accounts!.Connections);
        Assert.False(accounts.CanList);
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.UpdateAsync(s => s with
        {
            ProviderConnections = [new("connection", "admin", "Work", "github", "", "", "42", "owner",
                "pat", "private-test-token", null, null, null, DateTimeOffset.UtcNow, null, "connected", "v1")]
        });
        var directory = await client.GetStringAsync(connections);
        Assert.DoesNotContain("private-test-token", directory);
        var selected = Assert.Single(JsonSerializer.Deserialize<WorkspaceRepositoryConnections>(directory, JsonSerializerOptions.Web)!.Connections);
        Assert.Equal(new WorkspaceRepositoryConnection("connection", "Work", "owner"), selected);
        var page = await client.PostAsJsonAsync(root + "/workspace-repositories/query", new RepositoryQuery("connection"));
        Assert.Equal(HttpStatusCode.Forbidden, page.StatusCode);
        await apps.UpsertAppAsync(caller with { GrantedCorePermissions = [.. caller.GrantedCorePermissions!, CoreAppPermissions.RepositoryRead] });
        Assert.True((await client.GetFromJsonAsync<WorkspaceRepositoryConnections>(connections))!.CanList);

        const string session = "catalog-session";
        var url = root + "/sessions/" + session + "/workspaces";
        var input = new WorkspacePrepare(Guid.NewGuid().ToString(), session, Name: "Catalog",
            Target: new("repository", Repository: "owner/repo", ConnectionId: "connection"));
        var result = await client.PostAsJsonAsync(url, input);
        Assert.True(result.IsSuccessStatusCode, await result.Content.ReadAsStringAsync());
        var tree = (await result.Content.ReadFromJsonAsync<DevelopmentWorkspace>())!;
        Assert.Empty(tree.Leases);
        Assert.True(tree.RepositoryOnly);
        Assert.Empty((await host.Services.GetRequiredService<CoreExecutionTargetService>().InventoryAsync("admin", default)).Targets);
        var planner = host.Services.GetRequiredService<WorkspaceActivationPlanner>();
        var plan = await planner.PlanAsync(tree.WorkspaceId, "admin", new(), default);
        Assert.Null(Assert.Single(plan.Participants).WorktreeId);
        var env = host.Services.GetRequiredService<CoreEnvironmentService>();
        var preview = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "Preview", "current",
            Context: new(WorkspaceId: tree.WorkspaceId, SessionId: session), WorktreeIds: [tree.Id]);
        var actor = new SandboxActor("admin", caller.Id, caller.InstalledAt);
        await Assert.ThrowsAsync<SandboxException>(() => env.ValidateCreateAsync(actor, preview, default));

        var coreInput = input with { RequestId = Guid.NewGuid().ToString(), Target = new("core", SourceRevision: revision),
            WorkspaceId = tree.WorkspaceId };
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(url, coreInput)).StatusCode);
        await apps.UpsertAppAsync(caller with { GrantedCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.PrepareCoreSource] });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync(connections)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(url, input)).StatusCode);
        await File.WriteAllTextAsync(Path.Combine(tree.Path, "uncommitted"), "keep");
        var bound = (await (await client.PostAsJsonAsync(url, coreInput)).Content.ReadFromJsonAsync<DevelopmentWorkspace>())!;
        Assert.Equal(tree.Id, bound.Id);
        Assert.NotNull(bound.Core);
        Assert.Equal("owner/repo", bound.StandaloneRepository);
        Assert.Equal("keep", await File.ReadAllTextAsync(Path.Combine(tree.Path, "uncommitted")));
    }

    [Theory]
    [InlineData("https://github.com/owner/repo")]
    [InlineData("../repo")]
    [InlineData("owner/..")]
    [InlineData("owner/repo.git")]
    [InlineData("owner/repo\n")]
    [InlineData("owner/repo?foo")]
    public void RepositoryComponent_RejectsUnboundPathsAndConflictingSelectors(string slug)
    {
        var input = new WorkspacePrepare("id", "task", Target: new("repository", Repository: slug, ConnectionId: "connection"));
        Assert.Throws<AppLifecycleException>(() => input.NormalizeTarget());
        Assert.Throws<AppLifecycleException>(() => (input with { AppId = "example", Target = input.Target! with { Repository = "owner/repo" } }).NormalizeTarget());
        Assert.Throws<AppLifecycleException>(() => (input with { Target = new("core", ConnectionId: "connection") }).NormalizeTarget());
    }
}
