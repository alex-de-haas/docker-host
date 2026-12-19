using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed partial class ExternalWorkspaceMcpHttpTests
{
    private static Task<CoreHttpHarness> CoreSourceHost() => CoreHttpHarness.StartAsync(configure: services =>
        services.AddSingleton<ISourceGitAccess>(provider => new CoreLifecycleServiceTests.RemoteGitFixture(
            Path.Combine(provider.GetRequiredService<CoreDataPaths>().CoreRoot, "engine-remote"))));

    private static async Task<string> ConfigureCoreTarget(CoreHttpHarness host)
    {
        await SeedAdminAsync(host);
        var origin = Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().CoreRoot, "engine-remote");
        await CreateSourceRepositoryAsync(origin, "main");
        await File.WriteAllTextAsync(Path.Combine(origin, "Engine.csproj"), "<Project />");
        await GitAsync(origin, "add", "Engine.csproj");
        await GitAsync(origin, "-c", "user.name=Test", "-c", "user.email=t@example.test", "commit", "-m", "engine");
        var development = host.Services.GetRequiredService<CoreDevelopmentService>();
        var source = await development.SaveAsync(new(null, (await development.SourceSettingsAsync(default)).Revision,
            new(CoreLifecycleServiceTests.RemoteGitFixture.Url, "main", "Engine.csproj", "connection")), default, "admin");
        return source.Revision;
    }

    [Fact]
    public async Task CoreComponent_McpWorksWithoutAppsAndChecksTheConditionalScope()
    {
        await using var host = await CoreSourceHost();
        var revision = await ConfigureCoreTarget(host);
        using var client = host.CreateClient();
        var args = new { requestId = Guid.NewGuid(), leaseId = Guid.NewGuid(), taskId = "engine-only",
            name = "Review engine", target = new { kind = "core", sourceRevision = revision } };
        var denied = await ToolAsync(client, await IssueAsync(host, WorkspaceScopes), "prepare_workspace", args);
        Assert.Contains("mcp:core-source", denied.GetProperty("error").GetString());
        var token = await IssueAsync(host, [.. WorkspaceScopes, AccessTokenScopes.McpCoreSource]);
        var result = await ToolAsync(client, token, "prepare_workspace", args);
        Assert.False(result.TryGetProperty("error", out var error), error.ToString());
        var tree = result.Deserialize<DevelopmentWorkspace>(JsonSerializerOptions.Web)!;
        Assert.Empty(tree.Apps);
        Assert.Equal("Engine.csproj", tree.Core!.ProjectPath);
        Assert.Contains(args.leaseId.ToString(), tree.Leases);
        Assert.Equal(tree.Id, (await ToolAsync(client, token, "prepare_workspace", args)).GetProperty("id").GetString());
        Assert.Empty((await ToolAsync(client, token, "list_workspaces", new { hasCore = false })).GetProperty("workspaces").EnumerateArray());
        var match = Assert.Single((await ToolAsync(client, token, "list_workspaces", new { hasCore = true, summary = false })).GetProperty("workspaces").EnumerateArray());
        Assert.Equal(tree.Id, match.GetProperty("id").GetString());
        Assert.Equal(revision, match.GetProperty("core").GetProperty("sourceRevision").GetString());
        var query = new { hasCore = true, summary = true, taskId = args.taskId };
        var row = Assert.Single((await ToolAsync(client, token, "list_workspaces", query)).GetProperty("workspaces").EnumerateArray());
        var defaults = await ToolAsync(client, token, "list_workspaces", new { hasCore = true });
        Assert.Equal(row.GetRawText(), Assert.Single(defaults.GetProperty("workspaces").EnumerateArray()).GetRawText());
        Assert.True(row.GetProperty("hasCore").GetBoolean());
        Assert.Equal(tree.WorkspaceId, row.GetProperty("workspaceId").GetString());
        Assert.Empty(row.GetProperty("appIds").EnumerateArray());
        foreach (var key in new[] { "operations", "path", "observation", "leases", "sourceGrant", "core" })
            Assert.False(row.TryGetProperty(key, out _));
        Assert.Empty(await host.Services.GetRequiredService<AppRegistryStore>().ListAppRecordsAsync());
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var inventory = await client.PostAsJsonAsync("/api/workspaces/v1/query", query);
        var summary = Assert.Single((await ReadJsonAsync(inventory)).GetProperty("workspaces").EnumerateArray());
        Assert.Equal(row.GetRawText(), summary.GetRawText());
        var replay = await client.PostAsJsonAsync("/api/workspaces/v1/prepare", args);
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.Equal(tree.Id, (await ReadJsonAsync(replay)).GetProperty("id").GetString());
    }

    [Fact]
    public async Task CoreComponent_SessionClientDiscoversBindsAndResolvesTheProjectOnTheHost()
    {
        await using var host = await CoreSourceHost();
        var revision = await ConfigureCoreTarget(host);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var caller = AssistantMcpAccessHttpTests.Record("example.workspace.client", DateTimeOffset.UtcNow) with
        {
            GrantedCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.PrepareCoreSource],
            ConfirmedRoles = ["assistant"],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["assistant"] = [new("default", null, "/assistant")] }
        };
        await apps.UpsertAppAsync(caller);
        var root = $"/api/internal/apps/{caller.Id}";
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(caller.Id));
        client.DefaultRequestHeaders.Add("X-Hosty-User-Token", (await BrowserAuthorityFixture.Grant(host, caller.Id, "admin")).AccessToken);
        var target = await client.GetFromJsonAsync<WorkspaceCoreTarget>(root + "/workspace-core-target");
        Assert.True(target!.Available);
        Assert.Equal(revision, target.SourceRevision);
        const string session = "edit-engine";
        var args = new { requestId = Guid.NewGuid(), sessionId = session, name = "Edit engine",
            target = new { kind = "core", sourceRevision = revision } };
        var url = root + "/sessions/" + session + "/workspaces";
        using (Haas.Hosty.Launch.CoreLaunchFiles.Lock(host.Services.GetRequiredService<CoreDataPaths>().DataRoot))
        {
            var busy = await client.PostAsJsonAsync(url, args);
            Assert.Equal(HttpStatusCode.Conflict, busy.StatusCode);
            Assert.Contains("workspace_core_source_busy", await busy.Content.ReadAsStringAsync());
        }
        Assert.Empty((await host.Services.GetRequiredService<DevelopmentWorkspaceService>().ListAsync(null, false, default)).Workspaces);
        var reply = await client.PostAsJsonAsync(url, args);
        Assert.True(reply.IsSuccessStatusCode, await reply.Content.ReadAsStringAsync());
        var tree = (await reply.Content.ReadFromJsonAsync<DevelopmentWorkspace>())!;
        Assert.Empty(tree.Apps);
        Assert.Equal(session, tree.Owner.SessionId);
        Assert.Equal(revision, tree.Core!.SourceRevision);
        Assert.Empty(tree.Leases);
        var inspection = await host.Services.GetRequiredService<WorkspaceInspectionService>().ListAsync("admin", default);
        Assert.True(Assert.Single(Assert.Single(inspection.Workspaces).Worktrees).Core);
        var environments = host.Services.GetRequiredService<CoreEnvironmentService>();
        var input = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "Workspace preview", "source",
            Context: new(WorkspaceId: tree.WorkspaceId, SessionId: session), WorktreeIds: [tree.Id], CoreWorktreeId: tree.Id);
        var actor = new SandboxActor("admin", caller.Id, caller.InstalledAt);
        var validated = await environments.ValidateCreateAsync(actor, input, default);
        Assert.Equal(Path.Combine(tree.Path, "Engine.csproj"), validated.ProjectPath);
        await Assert.ThrowsAsync<SandboxException>(() => environments.ValidateCreateAsync(actor, input with { WorktreeIds = [] }, default));
        await Assert.ThrowsAsync<SandboxException>(() => environments.ValidateCreateAsync(actor, input with { ProjectPath = validated.ProjectPath }, default));
        await apps.UpsertAppAsync(caller with { GrantedCorePermissions = [CoreAppPermissions.Sources] });
        Assert.False((await client.GetFromJsonAsync<WorkspaceCoreTarget>(root + "/workspace-core-target"))!.Available);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(url, args)).StatusCode);
    }

    [Fact]
    public void CoreComponent_DisallowsAmbiguousInputsAndPreservesAppRequests()
    {
        var input = new WorkspacePrepare("request", "session", "third.party");
        Assert.Equal(input, (input with { AppId = "", Target = new("app", input.AppId) }).NormalizeTarget());
        Assert.Throws<AppLifecycleException>(() => (input with { Target = new("core") }).NormalizeTarget());
        Assert.Throws<AppLifecycleException>(() => (input with { AppId = "", Target = new("core", "third.party") }).NormalizeTarget());
        Assert.Throws<AppLifecycleException>(() => (input with { WorkspaceId = new string('a', 64) }).NormalizeTarget());
    }
}
