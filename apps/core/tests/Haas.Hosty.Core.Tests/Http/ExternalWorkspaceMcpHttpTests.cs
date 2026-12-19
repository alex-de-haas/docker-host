using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed partial class ExternalWorkspaceMcpHttpTests
{
    private const string SourceApp = "com.example.external-source";
    private static readonly string[] WorkspaceScopes = [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces];

    [Fact]
    public async Task CanonicalWorkspaceApi_AllowsAnIndependentSourceClientWithoutAnAssistantConversation()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var clientApp = AssistantMcpAccessHttpTests.Record("independent.source.editor", DateTimeOffset.UtcNow) with {
            GrantedCorePermissions = [CoreAppPermissions.Sources], ConfirmedRoles = [], Interfaces = null };
        await apps.UpsertAppAsync(clientApp);
        var identity = await BrowserAuthorityFixture.Grant(host, clientApp.Id, "admin");
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(clientApp.Id));
        client.DefaultRequestHeaders.Add(AppManagementAuthorization.IdentityHeader, identity.AccessToken);
        var input = new CanonicalWorkspacePrepare(Guid.NewGuid().ToString(), "opaque-work-context", SourceApp,
            Guid.NewGuid().ToString(), "Improve source behavior", "main");
        using var response = await client.PostAsJsonAsync("/api/workspaces/v1/prepare", input);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var prepared = await ReadJsonAsync(response);
        Assert.False(prepared.TryGetProperty("preparation", out _));
        var tree = prepared.Deserialize<DevelopmentWorkspace>(JsonSerializerOptions.Web)!;
        Assert.Equal(clientApp.Id, tree.Owner.AppId);
        Assert.Equal(input.TaskId, tree.Owner.SessionId);
        Assert.Null(tree.SessionPath);
        Assert.True(Directory.Exists(tree.Path));
        Assert.Equal(tree.Id, (await (await client.PostAsJsonAsync("/api/workspaces/v1/prepare", input)).Content.ReadFromJsonAsync<DevelopmentWorkspace>())!.Id);
        var inventory = (await (await client.PostAsJsonAsync("/api/workspaces/v1/query", new CoreWorkspaceQuery())).Content.ReadFromJsonAsync<WorkspaceList>())!;
        Assert.Equal(tree.Id, Assert.Single(inventory.Workspaces).Id);
        using var direct = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        Assert.Equal(tree.Id, (await ToolAsync(direct, token, "get_workspace", new { workspaceId = tree.Id })).GetProperty("id").GetString());
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync($"/api/workspaces/v1/{tree.Id}/commands/cleanup", new WorkspaceCommand(Guid.NewGuid().ToString()))).StatusCode);
        await apps.UpsertAppAsync(clientApp with { GrantedCorePermissions = [] });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/workspaces/v1/query", new CoreWorkspaceQuery())).StatusCode);
        Assert.True(Directory.Exists(tree.Path));
    }

    [Fact]
    public async Task CanonicalWorkspaceApi_PreparesAllNamedSourcesAndPreservesReplacedCheckout()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        var backendOrigin = await SeedSourceAsync(host);
        await GitAsync(backendOrigin, "branch", "integration");
        var webOrigin = await CreateSourceRepositoryAsync(
            Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().CoreRoot, "web-source"), "trunk");
        await SetNamedSourceManifestAsync(host, backendOrigin, webOrigin);

        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await IssueAsync(host, WorkspaceScopes));
        var input = new CanonicalWorkspacePrepare(Guid.NewGuid().ToString(), "edit-api", SourceApp,
            Guid.NewGuid().ToString(), "Improve API service", "integration");
        var first = await PrepareNamedSourcesAsync(client, input);

        Assert.True(first.Preparation.Complete);
        Assert.Empty(first.Preparation.Failures);
        Assert.Equal(2, first.Preparation.Worktrees.Length);
        var backend = Assert.Single(first.Preparation.Worktrees, tree => tree.Id == first.RepresentativeId);
        var web = Assert.Single(first.Preparation.Worktrees, tree => tree.Id != backend.Id);
        Assert.Equal("integration", backend.TargetBranch);
        Assert.Equal("trunk", web.TargetBranch);
        Assert.Equal(new[] { "api", "jobs" }, Assert.Single(backend.ServiceSources!).ServiceKeys);
        Assert.Equal("web", Assert.Single(Assert.Single(web.ServiceSources!).ServiceKeys));
        Assert.Equal(2, first.Preparation.Leases.Select(lease => lease.LeaseId).Distinct().Count());
        Assert.All(first.Preparation.Worktrees, tree =>
        {
            Assert.Equal(first.WorkspaceId, tree.WorkspaceId);
            Assert.True(Directory.Exists(tree.Path));
            Assert.Contains(Assert.Single(first.Preparation.Leases, lease => lease.WorktreeId == tree.Id).LeaseId, tree.Leases);
        });
        await File.WriteAllTextAsync(Path.Combine(backend.Path, "README.md"), "unfinished backend edit");
        await File.WriteAllTextAsync(Path.Combine(web.Path, "README.md"), "unfinished frontend edit");

        var reopened = await PrepareNamedSourcesAsync(client, input);
        Assert.True(reopened.Preparation.Complete);
        Assert.Equal(first.Preparation.Leases, reopened.Preparation.Leases);
        Assert.Equal(first.Preparation.Worktrees.Select(tree => (tree.Id, tree.Path)),
            reopened.Preparation.Worktrees.Select(tree => (tree.Id, tree.Path)));

        var replacementOrigin = await CreateSourceRepositoryAsync(
            Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().CoreRoot, "replacement-web-source"), "next");
        await SetNamedSourceManifestAsync(host, backendOrigin, replacementOrigin);

        using var stale = await client.PostAsJsonAsync("/api/workspaces/v1/prepare", input);
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        var replacement = input with { RequestId = Guid.NewGuid().ToString(), LeaseId = Guid.NewGuid().ToString() };
        var current = await PrepareNamedSourcesAsync(client, replacement);

        Assert.True(current.Preparation.Complete);
        Assert.Equal(first.WorkspaceId, current.WorkspaceId);
        Assert.Equal(backend.Id, current.RepresentativeId);
        Assert.Equal(2, current.Preparation.Worktrees.Length);
        var newWeb = Assert.Single(current.Preparation.Worktrees, tree => tree.Id != backend.Id);
        Assert.NotEqual(web.Id, newWeb.Id);
        Assert.Equal("next", newWeb.TargetBranch);
        Assert.Equal("unfinished backend edit", await File.ReadAllTextAsync(Path.Combine(backend.Path, "README.md")));
        Assert.Equal("unfinished frontend edit", await File.ReadAllTextAsync(Path.Combine(web.Path, "README.md")));
        Assert.Equal("source\n", await File.ReadAllTextAsync(Path.Combine(newWeb.Path, "README.md")));
        Assert.Equal("source\n", await File.ReadAllTextAsync(Path.Combine(backendOrigin, "README.md")));
        Assert.Equal("source\n", await File.ReadAllTextAsync(Path.Combine(webOrigin, "README.md")));

        var audit = await host.Services.GetRequiredService<AuditStore>().ReadRecentAsync();
        var preparations = audit.Where(entry => entry.Action == "development.workspace.prepare").ToArray();
        Assert.All(preparations, entry =>
        {
            Assert.Equal("succeeded", entry.Outcome);
            Assert.Equal(SourceApp, entry.Details["appId"]);
        });
        var original = preparations.Where(entry => entry.Details["requestId"] == input.RequestId).ToArray();
        Assert.Equal(4, original.Length);
        Assert.All(original, entry => Assert.Equal("created", entry.Details["disposition"]));
        Assert.Equal(2, original.Count(entry => entry.ResourceId == backend.Id));
        Assert.Equal(2, original.Count(entry => entry.ResourceId == web.Id));
        var changes = preparations.Where(entry => entry.Details["requestId"] == replacement.RequestId).ToArray();
        Assert.Equal(2, changes.Length);
        Assert.Equal("reused", Assert.Single(changes, entry => entry.ResourceId == backend.Id).Details["disposition"]);
        Assert.Equal("created", Assert.Single(changes, entry => entry.ResourceId == newWeb.Id).Details["disposition"]);

        using var previousResponse = await client.GetAsync($"/api/workspaces/v1/{web.Id}");
        Assert.Equal(HttpStatusCode.OK, previousResponse.StatusCode);
        var previous = (await previousResponse.Content.ReadFromJsonAsync<DevelopmentWorkspace>())!;
        Assert.Equal(web.Path, previous.Path);
        Assert.True(Assert.Single(previous.ServiceSources!).Previous);
    }

    [Fact]
    public async Task CanonicalWorkspaceApi_RetriesMissingNamedBranchWithoutLosingPreparedEdits()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        var backendOrigin = await SeedSourceAsync(host);
        var webOrigin = await CreateSourceRepositoryAsync(
            Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().CoreRoot, "web-delayed"), "trunk");
        await SetNamedSourceManifestAsync(host, backendOrigin, webOrigin, "ready-for-work");

        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await IssueAsync(host, WorkspaceScopes));
        var input = new CanonicalWorkspacePrepare(Guid.NewGuid().ToString(), "retry-web", SourceApp,
            Guid.NewGuid().ToString(), "Prepare both source repositories");
        var partial = await PrepareNamedSourcesAsync(client, input);

        Assert.False(partial.Preparation.Complete);
        Assert.Equal("web", Assert.Single(Assert.Single(partial.Preparation.Failures).SourceIds));
        var backend = Assert.Single(partial.Preparation.Worktrees);
        var originalLease = Assert.Single(partial.Preparation.Leases);
        Assert.Equal(backend.Id, originalLease.WorktreeId);
        await File.WriteAllTextAsync(Path.Combine(backend.Path, "README.md"), "preserved partial workspace edit");

        await GitAsync(webOrigin, "branch", "ready-for-work");
        var releaseCommit = (await GitAsync(backendOrigin, "rev-parse", "HEAD")).Trim();
        await SetNamedSourceManifestAsync(host, backendOrigin, webOrigin, "ready-for-work", releaseCommit, "v1.1.0");
        var retried = await PrepareNamedSourcesAsync(client, input);

        Assert.True(retried.Preparation.Complete);
        Assert.Empty(retried.Preparation.Failures);
        Assert.Equal(partial.WorkspaceId, retried.WorkspaceId);
        Assert.Equal(backend.Id, retried.RepresentativeId);
        Assert.Equal(2, retried.Preparation.Worktrees.Length);
        Assert.Equal(backend.Path, Assert.Single(retried.Preparation.Worktrees, tree => tree.Id == backend.Id).Path);
        Assert.Equal("ready-for-work", Assert.Single(retried.Preparation.Worktrees, tree => tree.Id != backend.Id).TargetBranch);
        Assert.Contains(originalLease, retried.Preparation.Leases);
        Assert.Equal("preserved partial workspace edit", await File.ReadAllTextAsync(Path.Combine(backend.Path, "README.md")));
    }

    private sealed record NamedSourcePreparation(bool Complete, DevelopmentWorkspace[] Worktrees,
        WorkspacePreparationFailure[] Failures, WorkspacePreparationLease[] Leases);

    private static async Task<(string WorkspaceId, string RepresentativeId, NamedSourcePreparation Preparation)> PrepareNamedSourcesAsync(
        HttpClient client, CanonicalWorkspacePrepare input)
    {
        using var response = await client.PostAsJsonAsync("/api/workspaces/v1/prepare", input);
        var content = await ReadJsonAsync(response);
        Assert.True(response.StatusCode == HttpStatusCode.OK, content.GetRawText());
        return (content.GetProperty("workspaceId").GetString()!, content.GetProperty("id").GetString()!,
            content.GetProperty("preparation").Deserialize<NamedSourcePreparation>(JsonSerializerOptions.Web)!);
    }

    internal static async Task SetNamedSourceManifestAsync(CoreHttpHarness host, string backend, string web, string? webBranch = null,
        string? commit = null, string? tag = null)
    {
        var manifest = Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().CoreRoot, "installed-named-source.json");
        await File.WriteAllTextAsync(manifest, JsonSerializer.Serialize(new
        {
            schemaVersion = "app.0.1",
            id = SourceApp,
            name = "Named source fixture",
            version = "1.0.0",
            primarySource = "backend",
            sources = new
            {
                backend = new { type = "git", repository = backend, branch = "main", commit, tag },
                web = new { type = "git", repository = web, branch = webBranch },
            },
            runtimeProfiles = new[] { new { key = "docker", type = "docker" } },
            services = new[] { "api", "jobs", "web" }.Select(key => new
            {
                key,
                sourceRef = key == "web" ? "web" : "backend",
                runtimes = new { docker = new { type = "docker", image = "example/service:1.0.0" } },
            }),
        }));
        await host.Services.GetRequiredService<AppRegistryStore>().UpdateAppAsync(SourceApp,
            app => app with { ManifestPath = manifest, InstallManifestPath = manifest });
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AttachedSession_ContinuesRetainedSourceWithItsAuthenticatedMcpIdentity(bool external)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        var origin = await SeedSourceAsync(host);
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var assistant = AssistantMcpAccessHttpTests.Record("independent.source.assistant", now) with {
            ConfirmedRoles = ["assistant"], GrantedCorePermissions = [CoreAppPermissions.Sources],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> {
                ["assistant"] = [new("default", null, "/agent")] } };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(assistant);
        var grant = await BrowserAuthorityFixture.Grant(host, assistant.Id, "admin");
        await host.Services.GetRequiredService<AgentPolicyStore>().ChangeAsync("hosty:core", new(null, true,
            new Dictionary<string, string>(), new Dictionary<string, AssistantTargetGrant> {
                [assistant.Id] = new(now, "workspace-continuation") }));
        var serviceToken = host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(assistant.Id);
        var access = host.Services.GetRequiredService<AssistantMcpAccess>();
        const string currentSession = "replacement-session";
        var token = await access.IssueAsync(assistant.Id, "hosty:core", serviceToken, grant.AccessToken, default, currentSession);
        var actor = new WorkspaceOwner(assistant.Id, assistant.InstalledAt, "admin", currentSession);
        var creator = external ? WorkspaceOwner.ForExternal("admin", "manual:lost-client", "lost-external-task", "External client")
            : actor with { SessionId = "lost-hosted-session" };
        var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        var originalLease = Guid.NewGuid().ToString();
        var tree = await service.PrepareAsync(creator, new(Guid.NewGuid().ToString(), creator.SessionId, SourceApp,
            external ? null : "/sessions/lost-hosted-session", "main", originalLease, Name: "Retained work"), default);
        await File.WriteAllTextAsync(Path.Combine(tree.Path, "README.md"), "unfinished work survives the old session\n");
        await File.WriteAllTextAsync(Path.Combine(tree.Path, "notes.txt"), "unrelated uncommitted work\n");
        await service.CommandAsync(tree.Id, creator, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: originalLease), default);

        using var client = host.CreateClient();
        using var sessionClient = host.CreateClient();
        sessionClient.DefaultRequestHeaders.Authorization = new("Bearer", serviceToken);
        sessionClient.DefaultRequestHeaders.Add("X-Hosty-User-Token", grant.AccessToken);
        var root = $"/api/internal/apps/{assistant.Id}/sessions/{currentSession}";
        var participation = await service.ParticipationAsync(tree.WorkspaceId, "admin", default);
        using var attached = await sessionClient.PostAsJsonAsync(root + $"/workspace-association/{tree.WorkspaceId}/attach",
            new WorkspaceSessionCommand(Guid.NewGuid().ToString(), participation.Revision, "Continue retained work", "/sessions/replacement-session"));
        Assert.Equal(HttpStatusCode.OK, attached.StatusCode);
        var leaseId = Guid.NewGuid().ToString();
        using var leased = await sessionClient.PostAsJsonAsync(root + $"/workspaces/{tree.Id}/operations/lease",
            new WorkspaceCommand(Guid.NewGuid().ToString(), LeaseId: leaseId));
        Assert.Equal(HttpStatusCode.OK, leased.StatusCode);

        // MCP review and the session API must agree on the current actor, even though the
        // allocation still names a vanished external client or an earlier hosted conversation.
        var review = await ToolAsync(client, token.Token, "get_workspace_commit_review", new {
            workspaceId = tree.Id, input = new WorkspaceCommitReviewRequest(Guid.NewGuid().ToString(), tree.OriginalBase, ["README.md"]) });
        Assert.Equal(currentSession, review.GetProperty("actor").GetProperty("sessionId").GetString());
        var command = new WorkspaceCommand(Guid.NewGuid().ToString(), tree.OriginalBase, "Continue retained source",
            ["README.md"], "Test Author", "author@example.test", ReviewId: review.GetProperty("id").GetString());
        using var committed = await sessionClient.PostAsJsonAsync(root + $"/workspaces/{tree.Id}/operations/commit", command);
        Assert.Equal(HttpStatusCode.OK, committed.StatusCode);
        var saved = (await committed.Content.ReadFromJsonAsync<DevelopmentWorkspace>())!;
        Assert.Equal("succeeded", saved.Operations.Last().State);
        Assert.Equal("unrelated uncommitted work\n", await File.ReadAllTextAsync(Path.Combine(tree.Path, "notes.txt")));
        File.Delete(Path.Combine(tree.Path, "notes.txt"));
        await File.WriteAllTextAsync(Path.Combine(origin, "upstream.txt"), "new target content\n");
        await GitAsync(origin, "add", "upstream.txt");
        await GitAsync(origin, "-c", "user.name=Test Author", "-c", "user.email=author@example.test", "commit", "-m", "target update");
        var merge = new { workspaceId = tree.Id, requestId = Guid.NewGuid().ToString(), expectedHead = saved.Observation!.Head,
            message = "Integrate updated target", authorName = "Test Author", authorEmail = "author@example.test" };
        var other = await access.IssueAsync(assistant.Id, "hosty:core", serviceToken, grant.AccessToken, default, "other-session");
        var refused = await ToolAsync(client, other.Token, "merge_workspace_target", merge);
        Assert.Contains("other source writers", refused.GetProperty("error").GetString());
        var merged = await ToolAsync(client, token.Token, "merge_workspace_target", merge);
        Assert.False(merged.TryGetProperty("error", out var error), error.ToString());
        Assert.Equal("succeeded", merged.GetProperty("operations").EnumerateArray().Last().GetProperty("state").GetString());
        var observed = await service.Read(tree.Id, actor, default);
        Assert.Equal(actor, observed.Operations.Last().Actor);
        Assert.Equal(actor, Assert.Single(observed.LeaseClaims!).Session);
        Assert.Equal(creator, observed.Owner);
        Assert.Equal(tree.Path, observed.Path);
        Assert.Equal(tree.Branch, observed.Branch);
        Assert.Equal(tree.OriginalBase, observed.OriginalBase);
        Assert.Equal("unfinished work survives the old session\n", await File.ReadAllTextAsync(Path.Combine(tree.Path, "README.md")));
        Assert.Equal("new target content\n", await File.ReadAllTextAsync(Path.Combine(tree.Path, "upstream.txt")));
        var replay = await ToolAsync(client, token.Token, "merge_workspace_target", merge);
        Assert.Equal(merged.GetProperty("observation").GetProperty("head").GetString(), replay.GetProperty("observation").GetProperty("head").GetString());
        var listed = await ToolAsync(client, token.Token, "list_workspaces", new { summary = false });
        Assert.Equal(currentSession, Assert.Single(listed.GetProperty("workspaces").EnumerateArray())
            .GetProperty("operations").EnumerateArray().Last().GetProperty("actor").GetProperty("sessionId").GetString());
    }

    [Fact]
    public async Task CommitWorkspace_SharedSelectionRequiresCurrentReceiptAndPreservesUnrelatedFiles()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var prepared = await ToolAsync(client, token, "prepare_workspace", new {
            requestId = Guid.NewGuid().ToString(), taskId = "reviewed-commit", appId = SourceApp,
            leaseId = Guid.NewGuid().ToString(), targetBranch = "main", name = "Commit selected source changes" });
        var id = prepared.GetProperty("id").GetString()!;
        var directory = prepared.GetProperty("path").GetString()!;
        var head = prepared.GetProperty("originalBase").GetString()!;
        var workspaces = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        var participation = await workspaces.ParticipationAsync(prepared.GetProperty("workspaceId").GetString()!, "admin", default);
        var assistant = AssistantMcpAccessHttpTests.Record("independent.source.assistant", host.Services.GetRequiredService<IClock>().UtcNow)
            with { GrantedCorePermissions = [CoreAppPermissions.Sources] };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(assistant);
        participation = await workspaces.ChangeSessionAsync(participation.Id,
            new(assistant.Id, assistant.InstalledAt, "admin", "parallel-session"), "attach",
            new(Guid.NewGuid().ToString(), participation.Revision, "Parallel source work", "/sessions/parallel-session"), default);
        Assert.Equal(2, participation.Sessions.Length);
        await File.WriteAllTextAsync(Path.Combine(directory, "README.md"), "reviewed contents\n");
        await File.WriteAllTextAsync(Path.Combine(directory, "notes.txt"), "unrelated source work\n");

        var missing = await ToolAsync(client, token, "commit_workspace", new {
            workspaceId = id, requestId = Guid.NewGuid().ToString(), expectedHead = head,
            message = "test: commit selected source", paths = new[] { "README.md" }, authorName = "Test Author", authorEmail = "author@example.test" });
        Assert.Contains("Review the selected shared-workspace files", missing.GetProperty("error").GetString());
        Assert.Equal(head, (await GitAsync(directory, "rev-parse", "HEAD")).Trim());

        var review = await ToolAsync(client, token, "get_workspace_commit_review", new {
            workspaceId = id, input = new WorkspaceCommitReviewRequest(Guid.NewGuid().ToString(), head, ["README.md"]) });
        await File.WriteAllTextAsync(Path.Combine(directory, "README.md"), "changed after review\n");
        var stale = await ToolAsync(client, token, "commit_workspace", new {
            workspaceId = id, requestId = Guid.NewGuid().ToString(), expectedHead = head,
            message = "test: commit selected source", paths = new[] { "README.md" }, authorName = "Test Author", authorEmail = "author@example.test",
            reviewId = review.GetProperty("id").GetString() });
        Assert.Contains("Source or membership changed since review", stale.GetProperty("error").GetString());
        Assert.Equal(head, (await GitAsync(directory, "rev-parse", "HEAD")).Trim());

        review = await ToolAsync(client, token, "get_workspace_commit_review", new {
            workspaceId = id, input = new WorkspaceCommitReviewRequest(Guid.NewGuid().ToString(), head, ["README.md"]) });
        var command = new { workspaceId = id, requestId = Guid.NewGuid().ToString(), expectedHead = head,
            message = "test: commit selected source", paths = new[] { "README.md" }, authorName = "Test Author", authorEmail = "author@example.test",
            reviewId = review.GetProperty("id").GetString() };
        var committed = await ToolAsync(client, token, "commit_workspace", command);
        Assert.False(committed.TryGetProperty("error", out var error), error.ToString());
        Assert.Equal("succeeded", committed.GetProperty("operations").EnumerateArray().Last().GetProperty("state").GetString());
        Assert.NotEqual(head, committed.GetProperty("observation").GetProperty("head").GetString());
        Assert.Equal("changed after review\n", await GitAsync(directory, "show", "HEAD:README.md"));
        Assert.Equal("?? notes.txt", (await GitAsync(directory, "status", "--porcelain")).Trim());
        Assert.Equal("unrelated source work\n", await File.ReadAllTextAsync(Path.Combine(directory, "notes.txt")));
        var replay = await ToolAsync(client, token, "commit_workspace", command);
        Assert.Equal(committed.GetProperty("observation").GetProperty("head").GetString(), replay.GetProperty("observation").GetProperty("head").GetString());
    }

    [Theory]
    [InlineData("read-only")]
    [InlineData("browser")]
    [InlineData("full-role")]
    [InlineData("delegated")]
    [InlineData("device")]
    public async Task WorkspaceTools_DoNotInheritAuthorityFromOtherCredentials(string kind)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        using var client = host.CreateClient();
        var token = kind switch
        {
            "browser" => "browser-admin",
            "delegated" => host.Services.GetRequiredService<DelegatedTokenService>()
                .CreateToken(AccessTokenScopes.CoreAudience, "admin", "host.admin").Token,
            "read-only" => await IssueAsync(host, [AccessTokenScopes.McpRead]),
            "device" => await IssueAsync(host, WorkspaceScopes, AccessTokenKinds.Device),
            _ => await IssueAsync(host, null),
        };
        var preparation = await ToolAsync(client, token, "prepare_workspace", new
        {
            requestId = Guid.NewGuid().ToString(), taskId = "task", appId = "unknown", name = "Improve source application",
            leaseId = Guid.NewGuid().ToString(),
        });
        Assert.Contains("mcp:workspaces", preparation.GetProperty("error").GetString());
        Assert.DoesNotContain("unknown", preparation.GetProperty("error").GetString());
        var diff = await ToolAsync(client, token, "get_workspace_diff", new { workspaceId = new string('a', 64), path = "README.md" });
        Assert.Contains("mcp:workspaces", diff.GetProperty("error").GetString());
        var list = await ToolAsync(client, token, "list_workspaces", new { });
        Assert.Contains("mcp:workspaces", list.GetProperty("error").GetString());
        var progress = await ToolAsync(client, token, "workspace_progress_get", new { workspaceId = new string('a', 64) });
        Assert.Equal("workspace_authority_required", progress.GetProperty("code").GetString());
        Assert.Empty((await host.Services.GetRequiredService<DevelopmentWorkspaceService>().ListAsync(null, true, default)).Workspaces);
    }

    [Theory]
    [InlineData("start_app", "mcp:lifecycle")]
    [InlineData("plan_app_update", "mcp:update")]
    [InlineData("restart_core", "mcp:core-restart")]
    public async Task WorkspaceScope_DoesNotGrantAppLifecycleUpdatesOrCoreRestart(string tool, string scope)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var arguments = tool == "restart_core"
            ? (object)new { requestId = Guid.NewGuid().ToString("N"), instance = "unknown", sourceRevision = "unknown" }
            : new { appId = "unknown.app" };
        var result = await ToolAsync(client, token, tool, arguments);
        Assert.Contains(scope, result.GetProperty("error").GetString());
        Assert.DoesNotContain("unknown", result.GetProperty("error").GetString());
    }

    [Fact]
    public async Task WorkspaceActivation_UsesTypedMcpInputsAndRechecksLifecycleScope()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var tree = await ToolAsync(client, token, "prepare_workspace", new
        {
            requestId = Guid.NewGuid().ToString(), taskId = "activation", appId = SourceApp, name = "Improve source application",
            leaseId = Guid.NewGuid().ToString(), targetBranch = "main",
        });
        var input = new { workspaceId = tree.GetProperty("workspaceId").GetString(), kind = "plan", input = new { selection = new { coreSelected = false } } };
        var denied = await ToolAsync(client, token, "workspace_activation", input);
        Assert.Equal("activation_authority_required", denied.GetProperty("code").GetString());
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.UpdateAsync(state => state with { Sessions = state.Sessions.Select(s => s.Id == token
            ? s with { Scopes = [.. WorkspaceScopes, AccessTokenScopes.McpLifecycle] } : s).ToArray() });
        var review = await ToolAsync(client, token, "workspace_activation", input);
        Assert.False(string.IsNullOrWhiteSpace(review.GetProperty("planDigest").GetString()));
        Assert.True(review.GetProperty("consequences").GetArrayLength() > 0);
        Assert.DoesNotContain(token, review.GetRawText());
    }

    [Fact]
    public async Task ManualWorkspaceCredential_PreservesAllocationAcrossDisplayChangesAndFreshCredentials()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var arguments = new { requestId = Guid.NewGuid().ToString(), taskId = "first-task", appId = SourceApp, name = "Improve source application",
            leaseId = Guid.NewGuid().ToString(), targetBranch = "main" };
        var first = await ToolAsync(client, token, "prepare_workspace", arguments);
        var id = first.GetProperty("id").GetString()!;
        Assert.Equal("active", first.GetProperty("state").GetString());
        Assert.Equal(JsonValueKind.Null, first.GetProperty("sessionPath").ValueKind);
        Assert.True(Path.IsPathFullyQualified(first.GetProperty("path").GetString()!));
        Assert.DoesNotContain(token, first.GetRawText());
        Assert.Equal("manual:" + DevelopmentWorkspaceService.Hash(token),
            first.GetProperty("owner").GetProperty("external").GetProperty("principalId").GetString());
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.UpdateAsync(state => state with { Sessions = state.Sessions.Select(session => session.Id == token
            ? session with { Label = "Renamed agent" } : session).ToArray() });
        var repeated = await ToolAsync(client, token, "prepare_workspace", arguments);
        Assert.Equal(id, repeated.GetProperty("id").GetString());
        Assert.Single(repeated.GetProperty("operations").EnumerateArray());
        var conflict = await ToolAsync(client, token, "prepare_workspace", new { arguments.requestId, arguments.taskId,
            arguments.appId, name = "Improve source application", leaseId = Guid.NewGuid().ToString(), arguments.targetBranch });
        Assert.Contains("different preparation arguments", conflict.GetProperty("error").GetString());
        var secondTask = await ToolAsync(client, token, "prepare_workspace", new { requestId = Guid.NewGuid().ToString(),
            taskId = "second-task", appId = SourceApp, name = "Improve source application", leaseId = Guid.NewGuid().ToString(), targetBranch = "main" });
        Assert.NotEqual(id, secondTask.GetProperty("id").GetString());
        var listed = await ToolAsync(client, token, "list_workspaces", new { });
        Assert.Equal(2, listed.GetProperty("workspaces").GetArrayLength());
        Assert.All(listed.GetProperty("workspaces").EnumerateArray(), row =>
        {
            Assert.Equal("in-progress", row.GetProperty("workflowState").GetString());
            Assert.Equal(JsonValueKind.Null, row.GetProperty("completedAt").ValueKind);
        });
        var filtered = await ToolAsync(client, token, "list_workspaces", new { taskId = "first-task" });
        Assert.Equal(id, Assert.Single(filtered.GetProperty("workspaces").EnumerateArray()).GetProperty("id").GetString());
        var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        var tree = await service.Read(id, null, default);
        await service.CommandAsync(id, tree.Owner, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: arguments.leaseId), default);
        var completion = await service.ChangeWorkflowAsync(tree.Owner, tree.Owner.UserId, "complete",
            new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        var completed = await ToolAsync(client, token, "list_workspaces", new { workflowState = "completed" });
        var completedRow = Assert.Single(completed.GetProperty("workspaces").EnumerateArray());
        Assert.Equal(id, completedRow.GetProperty("id").GetString());
        Assert.Equal("active", completedRow.GetProperty("state").GetString());
        Assert.Equal("completed", completedRow.GetProperty("workflowState").GetString());
        Assert.Equal(completion.CompletedAt, completedRow.GetProperty("completedAt").GetDateTimeOffset());
        var active = await ToolAsync(client, token, "list_workspaces", new { workflowState = "in-progress" });
        Assert.Equal(secondTask.GetProperty("id").GetString(),
            Assert.Single(active.GetProperty("workspaces").EnumerateArray()).GetProperty("id").GetString());
        var excluded = await ToolAsync(client, token, "list_workspaces", new { taskId = "second-task", workflowState = "completed" });
        Assert.Empty(excluded.GetProperty("workspaces").EnumerateArray());
        await service.ChangeWorkflowAsync(tree.Owner, tree.Owner.UserId, "resume",
            new(Guid.NewGuid().ToString(), completion.Revision), new Dictionary<string, string>(), default);
        var other = await IssueAsync(host, WorkspaceScopes);
        Assert.NotEmpty((await ToolAsync(client, other, "list_workspaces", new { })).GetProperty("workspaces").EnumerateArray());
        var refused = await ToolAsync(client, other, "get_workspace", new { workspaceId = id });
        Assert.Equal(id, refused.GetProperty("id").GetString());
        await File.WriteAllTextAsync(Path.Combine(first.GetProperty("path").GetString()!, "README.md"), "continued by a new credential");
        var diffRefused = await ToolAsync(client, other, "get_workspace_diff", new { workspaceId = id, path = "README.md" });
        Assert.True(diffRefused.TryGetProperty("combined", out _));
    }

    [Fact]
    public async Task WorkspaceListingKeepsAuthorizedRowsWhenWorkflowRecordIsMalformed()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var arguments = new { requestId = Guid.NewGuid().ToString(), taskId = "malformed-workflow", appId = SourceApp,
            leaseId = Guid.NewGuid().ToString(), name = "Source with unreadable workflow", targetBranch = "main" };
        var malformed = await ToolAsync(client, token, "prepare_workspace", arguments);
        var healthy = await ToolAsync(client, token, "prepare_workspace", arguments with
        {
            requestId = Guid.NewGuid().ToString(), taskId = "healthy-workflow", leaseId = Guid.NewGuid().ToString(),
            name = "Source with readable workflow",
        });
        var malformedId = malformed.GetProperty("id").GetString()!;
        var healthyId = healthy.GetProperty("id").GetString()!;
        var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        var tree = await service.Read(malformedId, null, default);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var directory = Path.Combine(paths.CoreRoot, "development", "workflows");
        Directory.CreateDirectory(directory);
        await File.WriteAllTextAsync(Path.Combine(directory, DevelopmentWorkspaceService.Hash(DevelopmentWorkspaceService.OwnerIdentity(tree.Owner)) + ".json"), "{");

        var listed = await ToolAsync(client, token, "list_workspaces", new { });
        var rows = listed.GetProperty("workspaces").EnumerateArray();
        Assert.Equal(2, rows.Count());
        var malformedRow = Assert.Single(rows, row => row.GetProperty("id").GetString() == malformedId);
        Assert.Equal("active", malformedRow.GetProperty("state").GetString());
        Assert.Equal(JsonValueKind.Null, malformedRow.GetProperty("workflowState").ValueKind);
        Assert.Equal(JsonValueKind.Null, malformedRow.GetProperty("completedAt").ValueKind);
        Assert.Equal("in-progress", Assert.Single(rows, row => row.GetProperty("id").GetString() == healthyId)
            .GetProperty("workflowState").GetString());

        var filtered = await ToolAsync(client, token, "list_workspaces", new { workflowState = "in-progress" });
        Assert.Equal(healthyId, Assert.Single(filtered.GetProperty("workspaces").EnumerateArray())
            .GetProperty("id").GetString());
    }

    [Theory]
    [InlineData("revoked", false)]
    [InlineData("revoked", true)]
    [InlineData("cleared", false)]
    [InlineData("cleared", true)]
    [InlineData("rebound", false)]
    [InlineData("rebound", true)]
    public async Task WorkspaceListingRetainsLocalSourceAfterProviderGrantChangesWithoutExposingCredentials(string transition, bool released)
    {
        await using var host = await CoreHttpHarness.StartAsync(configure: services =>
            services.AddSingleton(new SourceProviderRegistry([new WorkspaceListingSourceProvider()])));
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var publicApp = (await apps.GetAppAsync(SourceApp))!;
        const string privateAppId = "com.example.private-source";
        await apps.UpsertAppAsync(publicApp with { Id = privateAppId });
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var healthyRequest = new { requestId = Guid.NewGuid().ToString(), taskId = "healthy-task", appId = SourceApp, name = "Improve source application",
            leaseId = Guid.NewGuid().ToString(), targetBranch = "main" };
        var healthy = await ToolAsync(client, token, "prepare_workspace", healthyRequest);
        var privateRequest = new { requestId = Guid.NewGuid().ToString(), taskId = "private-task", appId = privateAppId, name = "Improve source application",
            leaseId = Guid.NewGuid().ToString(), targetBranch = "main" };
        var prepared = await ToolAsync(client, token, "prepare_workspace", privateRequest);
        var workspace = JsonSerializer.Deserialize(prepared.GetRawText(), CoreJson.TypeInfo<DevelopmentWorkspace>())!;
        if (released)
        {
            var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
            await service.CommandAsync(workspace.Id, workspace.Owner, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: privateRequest.leaseId), default);
            workspace = await service.CommandAsync(workspace.Id, workspace.Owner, "cleanup", new(Guid.NewGuid().ToString(), ExpectedHead: workspace.Observation!.Head), default);
        }
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await users.UpdateAsync(state => state with { ProviderConnections =
            [new("private-connection", "admin", "Private source", "fixture", "", "", "admin", "Admin", "pat", "fixture", null, null, null,
                now, now, "connected", "1")] });
        var access = host.Services.GetRequiredService<PrivateSourceService>();
        var grant = await access.BindAsync("admin", "private-connection", workspace.Repository, false, default);
        await apps.UpdateAppAsync(privateAppId, app => app with { PrivateSources = new(Git: grant) });
        workspace = workspace with { SourceGrant = grant };
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        await JsonStorage.WriteAsync(Path.Combine(paths.CoreRoot, "development/workspaces", workspace.Id + ".json"), workspace);
        if (!released)
        {
            await File.WriteAllTextAsync(Path.Combine(workspace.Path, "README.md"), "private cached change\n");
            var observedPrivate = await ToolAsync(client, token, "get_workspace", new { workspaceId = workspace.Id });
            Assert.Contains("README.md", observedPrivate.GetProperty("observation").GetProperty("sessionFiles").EnumerateArray().Select(item => item.GetString()));
        }
        // Both active private source state and released grant/operation metadata are initially
        // authorized; the default catalog includes the released record before the transition.
        Assert.Equal(2, (await ToolAsync(client, token, "list_workspaces", new { })).GetProperty("workspaces").GetArrayLength());
        if (transition == "revoked")
            await users.UpdateAsync(state => state with { ProviderConnections = [] });
        else
            await apps.UpdateAppAsync(privateAppId, app => app with { PrivateSources = transition == "cleared"
                ? null : new(Git: grant with { OwnerId = "another-administrator" }) });

        var listed = await ToolAsync(client, token, "list_workspaces", new { });
        Assert.Equal(2, listed.GetProperty("workspaces").GetArrayLength());
        Assert.DoesNotContain("private-connection", listed.GetRawText());
        Assert.DoesNotContain("private cached change", listed.GetRawText());
        var filtered = await ToolAsync(client, token, "list_workspaces", new { taskId = privateRequest.taskId });
        Assert.Single(filtered.GetProperty("workspaces").EnumerateArray());
        var readable = await ToolAsync(client, token, "get_workspace", new { workspaceId = workspace.Id });
        Assert.Equal(workspace.Id, readable.GetProperty("id").GetString());
        var remote = await ToolAsync(client, token, "refresh_workspace", new { workspaceId = workspace.Id, requestId = Guid.NewGuid().ToString() });
        Assert.Equal(transition != "cleared" || released, remote.TryGetProperty("error", out _));
        Assert.True(Directory.Exists(healthy.GetProperty("path").GetString()));
    }

    [Fact]
    public async Task WorkspaceMcp_SeesNativeChangesAndRetainsLeasesUntilExplicitRelease()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        var source = await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var leaseId = Guid.NewGuid().ToString();
        var workspace = await ToolAsync(client, token, "prepare_workspace", new { requestId = Guid.NewGuid().ToString(),
            taskId = "edit-plan", appId = SourceApp, name = "Improve source application", leaseId, targetBranch = "main" });
        var id = workspace.GetProperty("id").GetString()!;
        var path = workspace.GetProperty("path").GetString()!;
        var head = workspace.GetProperty("originalBase").GetString()!;
        await File.WriteAllTextAsync(Path.Combine(path, "README.md"), "verified workspace progress\n");
        var observed = await ToolAsync(client, token, "get_workspace", new { workspaceId = id });
        Assert.Contains("README.md", observed.GetProperty("observation").GetProperty("sessionFiles").EnumerateArray().Select(x => x.GetString()));
        var diff = await ToolAsync(client, token, "get_workspace_diff", new { workspaceId = id, path = "README.md" });
        Assert.Contains("+verified workspace progress", diff.GetProperty("combined").GetString());
        Assert.Equal("source\n", await File.ReadAllTextAsync(Path.Combine(source, "README.md")));
        var other = await IssueAsync(host, WorkspaceScopes);
        var requestId = Guid.NewGuid().ToString();
        var deleted = await ToolAsync(client, other, "delete_workspace", new { workspaceId = workspace.GetProperty("workspaceId").GetString(), requestId });
        Assert.Equal("removed", deleted.GetProperty("state").GetString());
        Assert.False(Directory.Exists(path));
        Assert.True(Directory.Exists(source));
        var replay = await ToolAsync(client, other, "delete_workspace", new { workspaceId = workspace.GetProperty("workspaceId").GetString(), requestId });
        Assert.Equal("removed", replay.GetProperty("state").GetString());

    }

    [Fact]
    public async Task FullOAuthGrantCanPrepareAWorkspaceAndRevocationStopsItsNarrowedToken()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        string[] full = ["mcp:read", "mcp:full"];
        var (clientId, tokens) = await OAuthTokensAsync(host, client, selectedScopes: full, requestedScopes: full);
        var workspace = await ToolAsync(client, tokens.GetProperty("access_token").GetString()!, "prepare_workspace",
            new { requestId = Guid.NewGuid().ToString(), taskId = "full-grant-test", appId = SourceApp,
                name = "Review workspace changes", leaseId = Guid.NewGuid().ToString() });
        var id = workspace.GetProperty("id").GetString();
        using var refreshed = await client.PostAsync("/api/auth/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "refresh_token", ["client_id"] = clientId, ["refresh_token"] = tokens.GetProperty("refresh_token").GetString()!,
            ["scope"] = "mcp:read mcp:workspaces",
        }));
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
        var access = (await ReadJsonAsync(refreshed)).GetProperty("access_token").GetString()!;
        Assert.Equal(id, (await ToolAsync(client, access, "get_workspace", new { workspaceId = id })).GetProperty("id").GetString());

        // The narrowed access token is still live locally during the grant's revocation cascade.
        var oauth = host.Services.GetRequiredService<OAuthStore>();
        await oauth.UpdateAsync<object?>(state => (state with
        { Grants = [Assert.Single(state.Grants) with { RevokedAt = DateTimeOffset.UtcNow }] }, null));
        using var refused = await McpAsync(client, access, "tools/list", new { });
        Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
    }

    [Fact]
    public async Task OAuthWorkspaceGrant_RefreshKeepsAllocationAndNewGrantCanContinueIt()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var (clientId, tokens) = await OAuthTokensAsync(host, client);
        var access = tokens.GetProperty("access_token").GetString()!;
        var args = new { requestId = Guid.NewGuid().ToString(), taskId = "oauth-task", appId = SourceApp, name = "Improve source application",
            leaseId = Guid.NewGuid().ToString(), targetBranch = "main" };
        var first = await ToolAsync(client, access, "prepare_workspace", args);
        var id = first.GetProperty("id").GetString()!;
        var grant = Assert.Single((await host.Services.GetRequiredService<OAuthStore>().ReadAsync()).Grants);
        Assert.Equal("oauth:" + grant.Id, first.GetProperty("owner").GetProperty("external").GetProperty("principalId").GetString());
        using var refreshed = await client.PostAsync("/api/auth/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        { ["grant_type"] = "refresh_token", ["client_id"] = clientId, ["refresh_token"] = tokens.GetProperty("refresh_token").GetString()! }));
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
        var rotated = await ReadJsonAsync(refreshed);
        var refreshedToken = rotated.GetProperty("access_token").GetString()!;
        Assert.NotEqual(access, refreshedToken);
        Assert.Equal(id, (await ToolAsync(client, refreshedToken, "prepare_workspace", args)).GetProperty("id").GetString());
        var (_, otherTokens) = await OAuthTokensAsync(host, client, clientId);
        var other = otherTokens.GetProperty("access_token").GetString()!;
        Assert.NotEmpty((await ToolAsync(client, other, "list_workspaces", new { })).GetProperty("workspaces").EnumerateArray());
        Assert.Equal(id, (await ToolAsync(client, other, "get_workspace", new { workspaceId = id })).GetProperty("id").GetString());
        // Interrupt after durable OAuth revocation but before session cascade. Per-call grant
        // validation must refuse the otherwise-live access token immediately.
        await host.Services.GetRequiredService<OAuthStore>().UpdateAsync<object?>(state => (state with
        { Grants = state.Grants.Select(g => g.Id == grant.Id ? g with { RevokedAt = DateTimeOffset.UtcNow } : g).ToArray() }, null));
        var revoked = await ToolAsync(client, refreshedToken, "get_workspace", new { workspaceId = id });
        Assert.Contains("mcp:workspaces", revoked.GetProperty("error").GetString());
        var records = await host.Services.GetRequiredService<DevelopmentWorkspaceService>().ListAsync(null, true, default);
        Assert.Single(records.Workspaces);
        Assert.Single(records.Workspaces[0].Leases);
        Assert.True(Directory.Exists(records.Workspaces[0].Path));
    }

    [Theory]
    [InlineData("demoted")]
    [InlineData("disabled")]
    [InlineData("revoked")]
    [InlineData("expired")]
    public async Task WorkspaceCredential_RechecksCurrentUserAndSession(string change)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        Assert.Empty((await ToolAsync(client, token, "list_workspaces", new { })).GetProperty("workspaces").EnumerateArray());
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.UpdateAsync(state => state with
        {
            Users = state.Users.Select(user => user with { Role = change == "demoted" ? "host.user" : user.Role,
                Disabled = change == "disabled" }).ToArray(),
            Sessions = state.Sessions.Select(session => session.Id != token ? session : session with
            { RevokedAt = change == "revoked" ? DateTimeOffset.UtcNow : null,
                ExpiresAt = change == "expired" ? DateTimeOffset.UtcNow.AddMinutes(-1) : session.ExpiresAt }).ToArray(),
        });
        using var response = await McpAsync(client, token, "tools/call", new { name = "list_workspaces", arguments = new { } });
        Assert.Contains(response.StatusCode, new[] { HttpStatusCode.Unauthorized, HttpStatusCode.Forbidden });
    }

    [Fact]
    public async Task WorkspaceScope_IsAdvertisedAndRequiresCoreAudienceAndRead()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        using var metadataResponse = await client.GetAsync("/.well-known/oauth-protected-resource/api/mcp");
        var metadata = await ReadJsonAsync(metadataResponse);
        Assert.Contains(AccessTokenScopes.McpWorkspaces, metadata.GetProperty("scopes_supported").EnumerateArray().Select(x => x.GetString()));
        async Task<JsonElement> Issue(string audience, string[] scopes)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/auth/credentials")
            { Content = JsonContent.Create(new { label = "workspace", audience, scopes }) };
            request.Headers.Authorization = new("Bearer", "browser-admin");
            using var response = await client.SendAsync(request);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            return await ReadJsonAsync(response);
        }
        Assert.Equal("scope_invalid_for_audience", (await Issue(SourceApp, WorkspaceScopes)).GetProperty("code").GetString());
        Assert.Equal("scope_requires_read", (await Issue(AccessTokenScopes.CoreAudience, [AccessTokenScopes.McpWorkspaces])).GetProperty("code").GetString());
        var (_, readTokens) = await OAuthTokensAsync(host, client, selectedScopes: [AccessTokenScopes.McpRead]);
        Assert.Equal("mcp:read", readTokens.GetProperty("scope").GetString());
        Assert.Contains("mcp:workspaces", (await ToolAsync(client, readTokens.GetProperty("access_token").GetString()!,
            "list_workspaces", new { })).GetProperty("error").GetString());
    }

    [Fact]
    public async Task WorkspaceToolSchema_ContainsNoCallerSelectedAuthorityOrArbitraryCommand()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        using var client = host.CreateClient();
        using var response = await McpAsync(client, "browser-admin", "tools/list", new { });
        var allTools = (await McpResultAsync(response)).GetProperty("tools").EnumerateArray().ToArray();
        var tools = allTools.Where(tool => tool.GetProperty("name").GetString()!.Contains("workspace", StringComparison.Ordinal)).ToArray();
        string[] expected = ["get_workspace_participants", "get_workspace_commit_review", "merge_workspace_upstream", "workspace_activation", "prepare_workspace", "list_workspaces", "get_workspace", "rename_workspace",
            "get_workspace_diff", "refresh_workspace", "commit_workspace", "merge_workspace_target", "abort_workspace_merge",
            "acquire_workspace_lease", "release_workspace_lease", "record_workspace_pull_requests", "delete_workspace",
            "workspace_progress_get", "workspace_progress_create", "workspace_progress_update", "workspace_progress_step", "workspace_progress_complete",
            "select_workspace_execution", "get_workspace_execution_selection", "configure_workspace_runtime", "task_bind_workspace"];
        Assert.Equal(expected.Order(StringComparer.Ordinal), tools.Select(tool => tool.GetProperty("name").GetString()!).Order(StringComparer.Ordinal));
        var progressSchema = tools.Single(tool => tool.GetProperty("name").GetString() == "workspace_progress_step").GetProperty("inputSchema");
        var stepProperties = progressSchema.GetProperty("properties").GetProperty("input").GetProperty("properties");
        Assert.Equal(new[] { "expectedAllocation", "expectedStepRevision", "nextAction", "requestId", "result", "status", "stepId", "takeOver" },
            stepProperties.EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
        var commitSchema = tools.Single(tool => tool.GetProperty("name").GetString() == "commit_workspace").GetProperty("inputSchema");
        Assert.True(commitSchema.GetProperty("properties").TryGetProperty("reviewId", out _));
        Assert.DoesNotContain(commitSchema.GetProperty("required").EnumerateArray(), property => property.GetString() == "reviewId");
        var selectionProperties = allTools.Single(tool => tool.GetProperty("name").GetString() == "select_app_execution_target")
            .GetProperty("inputSchema").GetProperty("properties");
        Assert.Equal(new[] { "appId", "input" }, selectionProperties.EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
        Assert.Equal(new[] { "kind", "requestId", "runtime", "workspaceId", "worktreeId" }, selectionProperties.GetProperty("input")
            .GetProperty("properties").EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
        var groupProperties = tools.Single(tool => tool.GetProperty("name").GetString() == "select_workspace_execution")
            .GetProperty("inputSchema").GetProperty("properties");
        Assert.Equal(new[] { "input", "workspaceId" }, groupProperties.EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
        Assert.Equal(new[] { "kind", "requestId", "runtime", "workspaceId", "worktreeId" }, groupProperties.GetProperty("input")
            .GetProperty("properties").EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
        var recipeProperties = tools.Single(tool => tool.GetProperty("name").GetString() == "configure_workspace_runtime")
            .GetProperty("inputSchema").GetProperty("properties");
        Assert.Equal(new[] { "input", "workspaceId" }, recipeProperties.EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
        Assert.Equal(new[] { "appId", "requestId", "runtime", "worktreeId" }, recipeProperties.GetProperty("input")
            .GetProperty("properties").EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal));
        var activationInputs = tools.Single(tool => tool.GetProperty("name").GetString() == "workspace_activation")
            .GetProperty("inputSchema").GetProperty("properties").EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal);
        Assert.Equal(new[] { "input", "kind", "workspaceId" }, activationInputs);
        foreach (var tool in tools)
        {
            var names = tool.GetProperty("inputSchema").GetProperty("properties").EnumerateObject().Select(property => property.Name).ToArray();
            Assert.DoesNotContain(names, name => name is "userId" or "principalId" or "owner" or "installation" or "command" or "repository");
        }
    }

    // Exercise real grant validation/revocation using isolated local Git, with no provider secret
    // or network. Private-source reads use the production connection and ownership services.
    private sealed class WorkspaceListingSourceProvider : ISourceProvider
    {
        public SourceProviderDescriptor Descriptor => new("fixture", "Fixture", ["pat"], ["private-sources"]);
        public string? ClientId => null;
        public IPublicationProvider? Publication => null;
        public UserConnectionInput Validate(UserConnectionInput input) => input;
        public bool Owns(Uri uri) => uri.IsFile;
        public string NormalizeRepository(string value)
        {
            var local = value.StartsWith("file:", StringComparison.Ordinal) ? new Uri(value).LocalPath : value;
            return MountPathPolicy.ResolveRealPath(Directory.Exists(Path.Combine(local, ".git")) ? Path.Combine(local, ".git") : local);
        }
        public AuthenticationHeaderValue GitAuthorization(UserProviderConnection connection) => new("Bearer", "fixture");
        public SourceRepositoryFile ParseManifest(string url) => throw new NotSupportedException();
        public HttpRequestMessage FileRequest(UserProviderConnection connection, SourceRepositoryFile file) => throw new NotSupportedException();
        public Task<ProviderDevice> StartAsync(UserConnectionInput input, string clientId, CancellationToken ct) => throw new NotSupportedException();
        public Task<(ProviderToken? Token, string? Pending)> PollAsync(string clientId, string deviceCode, CancellationToken ct) => throw new NotSupportedException();
        public Task<ProviderToken> RefreshAsync(UserProviderConnection connection, CancellationToken ct) => throw new NotSupportedException();
        public Task<ProviderIdentity> IdentityAsync(string method, string token, CancellationToken ct) => throw new NotSupportedException();
    }

    private static async Task SeedAdminAsync(CoreHttpHarness host)
    {
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [],
            [new("browser-admin", "admin", now, now.AddHours(1), null, now)]));
    }

    private static async Task<string> IssueAsync(CoreHttpHarness host, IReadOnlyList<string>? scopes,
        string kind = AccessTokenKinds.Manual)
        => (await AccessTokenEndpoints.IssueAsync("admin", kind, "Codex", host.Services.GetRequiredService<UserDirectoryStore>(),
            host.Services.GetRequiredService<IClock>(), host.Services.GetRequiredService<AuthLifetimes>(), default,
            audience: scopes is null ? null : AccessTokenScopes.CoreAudience, scopes: scopes)).Id;

    internal static async Task<string> SeedSourceAsync(CoreHttpHarness host, string appId = SourceApp)
    {
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var origin = await CreateSourceRepositoryAsync(
            Path.Combine(paths.CoreRoot, appId == SourceApp ? "external-source" : appId), "main");
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(new AppRecord(appId, "Source", null,
            "1.0.0", "runtime", false, "installed", null, null, "docker", "installed", "stopped", null, null, [],
            new Dictionary<string, AppSettingValue>(), [], [], [], now, now)
            { SourceState = new("git", origin, "main", null, origin, null, now) });
        return origin;
    }

    private static async Task<string> CreateSourceRepositoryAsync(string origin, string branch)
    {
        Directory.CreateDirectory(origin);
        await GitAsync(origin, "init", "--initial-branch=" + branch);
        await File.WriteAllTextAsync(Path.Combine(origin, "README.md"), "source\n");
        await GitAsync(origin, "add", "README.md");
        await GitAsync(origin, "-c", "user.name=Test Author", "-c", "user.email=author@example.test", "commit", "-m", "initial");
        return origin;
    }

    private static async Task<string> GitAsync(string directory, params string[] arguments)
    {
        var start = new ProcessStartInfo("git") { WorkingDirectory = directory, RedirectStandardError = true,
            RedirectStandardOutput = true, UseShellExecute = false };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        using var process = Process.Start(start)!;
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        var output = await stdout;
        Assert.True(process.ExitCode == 0, await stderr);
        return output;
    }

    private static async Task<(string ClientId, JsonElement Tokens)> OAuthTokensAsync(CoreHttpHarness host, HttpClient client,
        string? existingClientId = null, string[]? selectedScopes = null, string[]? requestedScopes = null)
    {
        const string redirect = "http://127.0.0.1:9993/callback";
        var clientId = existingClientId ?? "external_client_" + Guid.NewGuid().ToString("N");
        if (existingClientId is null)
            await host.Services.GetRequiredService<OAuthStore>().UpdateAsync<object?>(state => (state with
            { Clients = state.Clients.Append(new(clientId, "Codex", [redirect], DateTimeOffset.UtcNow)).ToArray() }, null));
        var verifier = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var challenge = Convert.ToBase64String(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
        using var authorization = await client.GetAsync($"/api/auth/oauth/authorize?client_id={clientId}&redirect_uri={Uri.EscapeDataString(redirect)}" +
            $"&response_type=code&code_challenge={challenge}&code_challenge_method=S256&resource={Uri.EscapeDataString("http://localhost:7070/api/mcp")}" +
            $"&scope={Uri.EscapeDataString(string.Join(' ', requestedScopes ?? WorkspaceScopes))}");
        Assert.Equal(HttpStatusCode.Redirect, authorization.StatusCode);
        var requestId = authorization.Headers.Location!.ToString().Split("request=")[1];
        using var consent = new HttpRequestMessage(HttpMethod.Post, $"/api/auth/oauth/requests/{requestId}/decide")
        { Content = JsonContent.Create(new { decision = "approve", scopes = selectedScopes ?? WorkspaceScopes }) };
        consent.Headers.Add("Cookie", "hosty_session=browser-admin; hosty_csrf=csrf");
        consent.Headers.Add("X-Hosty-CSRF", "csrf");
        using var approved = await client.SendAsync(consent);
        Assert.Equal(HttpStatusCode.OK, approved.StatusCode);
        var code = (await ReadJsonAsync(approved)).GetProperty("redirectTo").GetString()!.Split("code=")[1].Split('&')[0];
        using var redeemed = await client.PostAsync("/api/auth/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        { ["grant_type"] = "authorization_code", ["client_id"] = clientId, ["code"] = code,
            ["code_verifier"] = verifier, ["redirect_uri"] = redirect }));
        Assert.Equal(HttpStatusCode.OK, redeemed.StatusCode);
        return (clientId, await ReadJsonAsync(redeemed));
    }

    [Fact]
    public async Task WorkspaceNames_ExternalToolsRequirePurposeAndKeepGrantOwnershipAndReplay()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var prepared = await ToolAsync(client, token, "prepare_workspace", new { requestId = Guid.NewGuid().ToString(),
            taskId = "runtime-switching", appId = SourceApp, leaseId = Guid.NewGuid().ToString(), name = "Simplify runtime switching" });
        var id = prepared.GetProperty("id").GetString()!;
        Assert.Equal("Simplify runtime switching", prepared.GetProperty("name").GetString());
        var before = CoreJson.Text(await host.Services.GetRequiredService<AppRegistryStore>().GetAppAsync(SourceApp));
        var input = new { requestId = Guid.NewGuid().ToString(), workspaceId = prepared.GetProperty("workspaceId").GetString(), name = "Unify package and workspace selection" };
        var named = await ToolAsync(client, token, "rename_workspace", input);
        Assert.Equal(input.name, named.GetProperty("name").GetString());
        Assert.Equal(named.GetRawText(), (await ToolAsync(client, token, "rename_workspace", input)).GetRawText());
        var observed = await ToolAsync(client, token, "get_workspace", new { workspaceId = id });
        Assert.Equal(input.name, observed.GetProperty("name").GetString());
        Assert.Equal(prepared.GetProperty("sourceStamp").GetString(), observed.GetProperty("sourceStamp").GetString());
        Assert.Equal(before, CoreJson.Text(await host.Services.GetRequiredService<AppRegistryStore>().GetAppAsync(SourceApp)));
        var conflict = await ToolAsync(client, token, "rename_workspace", new { input.requestId, input.workspaceId, name = "Different task" });
        Assert.Contains("original name", conflict.GetProperty("error").GetString());
        var otherToken = await IssueAsync(host, WorkspaceScopes);
        var denied = await ToolAsync(client, otherToken, "rename_workspace", input);
        Assert.Equal(input.name, denied.GetProperty("name").GetString());
        var readToken = await IssueAsync(host, [AccessTokenScopes.McpRead]);
        denied = await ToolAsync(client, readToken, "rename_workspace", input);
        Assert.Contains("mcp:workspaces", denied.GetProperty("error").GetString());
        var invalid = await ToolAsync(client, token, "rename_workspace", new { requestId = Guid.NewGuid().ToString(), input.workspaceId, name = "invalid\nname" });
        Assert.Contains("plain-text", invalid.GetProperty("error").GetString());
    }

    [Fact]
    public async Task WorkspaceProgress_McpAndCanonicalApiShareOneChecklistAndReplayReceipts()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var tree = await ToolAsync(client, token, "prepare_workspace", new {
            requestId = Guid.NewGuid().ToString(), taskId = "test-progress", appId = SourceApp,
            leaseId = Guid.NewGuid().ToString(), name = "Review workspace progress" });
        var workspaceId = tree.GetProperty("workspaceId").GetString()!;
        var route = $"/api/workspaces/v1/{workspaceId}/progress";
        var empty = await ToolAsync(client, token, "workspace_progress_get", new { workspaceId });
        var allocation = empty.GetProperty("allocation").GetString()!;
        Assert.Equal(0, empty.GetProperty("revision").GetInt64());
        Assert.Equal(JsonValueKind.Null, empty.GetProperty("progress").ValueKind);
        var wrongId = await ToolAsync(client, token, "workspace_progress_get", new { workspaceId = tree.GetProperty("id").GetString() });
        Assert.Equal("workspace_not_found", wrongId.GetProperty("code").GetString());

        async Task<JsonElement> Change<T>(string action, T input)
        {
            var result = await ToolAsync(client, token, "workspace_progress_" + action, new { workspaceId, input });
            Assert.False(result.TryGetProperty("code", out _), result.GetRawText());
            using var replay = await client.PostAsJsonAsync(route + "/" + action, input);
            Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
            Assert.True(JsonElement.DeepEquals(result, await ReadJsonAsync(replay)));
            return result;
        }

        var created = await Change("create", new WorkspaceProgressCreate(Guid.NewGuid().ToString(), allocation,
            "Ship the change", [new("check", "Run tests", "Verification")]));
        Assert.Equal(1, created.GetProperty("revision").GetInt64());
        var status = await ToolAsync(client, token, "workflow_status", new { input = new { workspaceId } });
        Assert.Equal(1, status.GetProperty("progressWarning").GetProperty("remainingSteps").GetInt32());
        var updated = await Change("update", new WorkspaceProgressUpdate(Guid.NewGuid().ToString(), allocation, 1, "Verify the change"));
        Assert.Equal("Verify the change", updated.GetProperty("progress").GetProperty("goal").GetString());
        var step = updated.GetProperty("progress").GetProperty("steps")[0];
        Assert.Equal("Verification", step.GetProperty("phase").GetString());
        var active = await Change("step", new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "check",
            step.GetProperty("revision").GetInt64(), "in_progress"));
        step = active.GetProperty("progress").GetProperty("steps")[0];
        Assert.Equal("in_progress", step.GetProperty("status").GetString());
        var actor = step.GetProperty("actor");
        Assert.False(actor.TryGetProperty("sessionId", out var session) && session.ValueKind != JsonValueKind.Null);
        Assert.DoesNotContain("manual:", actor.GetRawText());
        Assert.DoesNotContain(token, actor.GetRawText());
        using var refused = await client.PostAsJsonAsync(route + "/complete",
            new WorkspaceProgressComplete(Guid.NewGuid().ToString(), allocation, active.GetProperty("revision").GetInt64()));
        Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
        var verified = await Change("step", new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "check",
            step.GetProperty("revision").GetInt64(), "completed", "All tests passed"));
        var closed = await Change("complete", new WorkspaceProgressComplete(Guid.NewGuid().ToString(), allocation,
            verified.GetProperty("revision").GetInt64(), "Verified"));
        Assert.Equal("Verified", closed.GetProperty("progress").GetProperty("summary").GetString());
        status = await ToolAsync(client, token, "workflow_status", new { input = new { workspaceId } });
        Assert.False(status.TryGetProperty("progressWarning", out _));
        Assert.Equal("in-progress", status.GetProperty("state").GetString());
        Assert.True(JsonElement.DeepEquals(closed, await client.GetFromJsonAsync<JsonElement>(route)));
        Assert.True(JsonElement.DeepEquals(closed, await ToolAsync(client, token, "workspace_progress_get", new { workspaceId })));
    }

    [Fact]
    public async Task WorkspaceProgress_UsesTheSignedSessionAndRechecksSourcePermission()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var app = AssistantMcpAccessHttpTests.Record("independent.progress.editor", now) with {
            ConfirmedRoles = ["assistant"], GrantedCorePermissions = [CoreAppPermissions.Sources],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> {
                ["assistant"] = [new("default", null, "/agent")] } };
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(app);
        var grant = await BrowserAuthorityFixture.Grant(host, app.Id, "admin");
        await host.Services.GetRequiredService<AgentPolicyStore>().ChangeAsync("hosty:core", new(null, true,
            new Dictionary<string, string>(), new Dictionary<string, AssistantTargetGrant> {
                [app.Id] = new(now, "progress") }));
        var serviceToken = host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(app.Id);
        var access = host.Services.GetRequiredService<AssistantMcpAccess>();
        var first = await access.IssueAsync(app.Id, "hosty:core", serviceToken, grant.AccessToken, default, "first");
        var second = await access.IssueAsync(app.Id, "hosty:core", serviceToken, grant.AccessToken, default, "second");

        using var client = host.CreateClient();
        using var api = host.CreateClient();
        api.DefaultRequestHeaders.Authorization = new("Bearer", serviceToken);
        api.DefaultRequestHeaders.Add(AppManagementAuthorization.IdentityHeader, grant.AccessToken);
        var tree = await ToolAsync(client, await IssueAsync(host, WorkspaceScopes), "prepare_workspace", new {
            requestId = Guid.NewGuid().ToString(), taskId = "allocation", appId = SourceApp,
            leaseId = Guid.NewGuid().ToString(), name = "Track a shared change" });
        var workspaceId = tree.GetProperty("workspaceId").GetString()!;
        var route = $"/api/workspaces/v1/{workspaceId}/progress";
        var allocation = (await api.GetFromJsonAsync<WorkspaceProgressView>(route))!.Allocation;
        using var created = await api.PostAsJsonAsync(route + "/create", new WorkspaceProgressCreate(
            Guid.NewGuid().ToString(), allocation, "Review a change", [new("review", "Review the code")]));
        Assert.Equal(HttpStatusCode.OK, created.StatusCode);

        var claim = new WorkspaceProgressStep(Guid.NewGuid().ToString(), allocation, "review", 1, "in_progress");
        var active = await ToolAsync(client, first.Token, "workspace_progress_step", new { workspaceId, input = claim });
        var step = active.GetProperty("progress").GetProperty("steps")[0];
        Assert.Equal("first", step.GetProperty("actor").GetProperty("sessionId").GetString());
        Assert.Equal(app.Id, step.GetProperty("actor").GetProperty("appId").GetString());
        var transfer = claim with { RequestId = Guid.NewGuid().ToString(), ExpectedStepRevision = step.GetProperty("revision").GetInt64() };
        var denied = await ToolAsync(client, second.Token, "workspace_progress_step", new { workspaceId, input = transfer });
        Assert.Equal("workspace_step_conflict", denied.GetProperty("code").GetString());
        var resumed = await ToolAsync(client, second.Token, "workspace_progress_step", new {
            workspaceId, input = transfer with { RequestId = Guid.NewGuid().ToString(), TakeOver = true } });
        Assert.Equal("second", resumed.GetProperty("progress").GetProperty("steps")[0].GetProperty("actor").GetProperty("sessionId").GetString());
        Assert.True(JsonElement.DeepEquals(resumed, await api.GetFromJsonAsync<JsonElement>(route)));
        await apps.UpsertAppAsync(app with { GrantedCorePermissions = [] });
        Assert.Equal(HttpStatusCode.Forbidden, (await api.GetAsync(route)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await api.PostAsJsonAsync(route + "/step", claim)).StatusCode);
    }

    private static async Task<JsonElement> ToolAsync(HttpClient client, string token, string name, object arguments)
    {
        using var response = await McpAsync(client, token, "tools/call", new { name, arguments });
        var result = await McpResultAsync(response);
        return JsonDocument.Parse(result.GetProperty("content").EnumerateArray().First().GetProperty("text").GetString()!).RootElement.Clone();
    }

    private static Task<HttpResponseMessage> McpAsync(HttpClient client, string token, string method, object parameters)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/mcp")
        { Content = JsonContent.Create(new { jsonrpc = "2.0", id = 2, method, @params = parameters }) };
        request.Headers.Authorization = new("Bearer", token);
        request.Headers.Accept.Add(new("application/json"));
        request.Headers.Accept.Add(new("text/event-stream"));
        return client.SendAsync(request);
    }

    private static async Task<JsonElement> McpResultAsync(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadAsStringAsync();
        var json = body.TrimStart().StartsWith('{') ? body : body.Split('\n').Select(line => line.Trim())
            .First(line => line.StartsWith("data:", StringComparison.Ordinal))["data:".Length..];
        var envelope = JsonDocument.Parse(json).RootElement;
        Assert.False(envelope.TryGetProperty("error", out var error), error.ToString());
        return envelope.GetProperty("result").Clone();
    }

    private static async Task<JsonElement> ReadJsonAsync(HttpResponseMessage response)
        => JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement.Clone();
}
