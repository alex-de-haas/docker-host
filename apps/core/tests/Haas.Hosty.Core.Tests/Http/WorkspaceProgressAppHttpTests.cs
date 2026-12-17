using System.Net;
using System.Net.Http.Json;
using Haas.Hosty.Core;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class WorkspaceProgressAppHttpTests
{
    private const string Api = "/api/internal/apps/example.worker";
    private const string First = Api + "/sessions/first/workspaces/progress";
    private const string Second = Api + "/sessions/second/workspaces/progress";
    private static string Id() => Guid.NewGuid().ToString();
    private static WorkspaceProgressCreate Create() => new(Id(), "Verify delivery", [new("D1", "Run checks", "Verification")]);

    [Fact]
    public async Task SessionsShareOneChecklistButClaimStepsAsTheAuthenticatedSession()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var (app, tree) = await Prepare(host);
        using var client = host.CreateClient();
        await Authorize(host, client, app);
        var inspection = $"{Api}/workspace-inspection/{tree.WorkspaceId}/progress";
        var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        var second = tree.Owner with { SessionId = "second" };

        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(Second)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsJsonAsync(Second + "/create", Create())).StatusCode);
        var initial = await Read(client, First);
        Assert.Equal(tree.WorkspaceId, initial.WorkspaceId);
        Assert.Equal(0, initial.Revision);
        Assert.Null(initial.Progress);

        var participation = await service.ParticipationAsync(tree.WorkspaceId, second.UserId, default);
        await service.ChangeSessionAsync(tree.WorkspaceId, second, "attach",
            new(Id(), participation.Revision, "Second session", "/chat/second"), default);
        var created = await Send(client, First + "/create", Create());
        Assert.Equal(created.Revision, (await Read(client, Second)).Revision);
        var started = await Send(client, Second + "/step", new WorkspaceProgressStep(Id(), "D1", 1, "in_progress"));
        var step = Assert.Single(started.Progress!.Steps);
        Assert.Equal(second.SessionId, step.Actor!.SessionId);
        Assert.Equal(app.Id, step.Actor.AppId);
        Assert.Equal(step, Assert.Single((await Read(client, inspection)).Progress!.Steps));

        var finish = new WorkspaceProgressStep(Id(), step.Id, step.Revision, "completed", "All checks passed.");
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(First + "/step", finish)).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(inspection + "/step", finish)).StatusCode);
        var taken = await Send(client, First + "/step", finish with { RequestId = Id(), TakeOver = true });
        var actor = Assert.Single(taken.Progress!.Steps).Actor!;
        Assert.Equal(tree.Owner.SessionId, actor.SessionId);
        Assert.NotEqual(step.Actor.Id, actor.Id);

        participation = await service.ParticipationAsync(tree.WorkspaceId, second.UserId, default);
        await service.ChangeSessionAsync(tree.WorkspaceId, tree.Owner, "detach", new(Id(), participation.Revision), default);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(First)).StatusCode);
        var complete = new WorkspaceProgressComplete(Id(), taken.Revision, "Verified.");
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsJsonAsync(First + "/complete", complete)).StatusCode);
        await Send(client, Second + "/complete", complete);
        Assert.NotNull((await Read(client, inspection)).Progress!.CompletedAt);
    }

    [Fact]
    public async Task InspectionSeparatesReadAndManagementAndNeverActsAsTheAllocatingSession()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var (app, tree) = await Prepare(host);
        using var client = host.CreateClient();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var inspection = $"{Api}/workspace-inspection/{tree.WorkspaceId}/progress";
        var create = Create();
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(inspection)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync(First + "/create", create)).StatusCode);
        await Authorize(host, client, app);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync($"{Api}/workspace-inspection/{tree.Id}/progress")).StatusCode);

        var created = await Send(client, inspection + "/create", create);
        var update = new WorkspaceProgressUpdate(Id(), created.Revision, "Verify both providers");
        await Send(client, inspection + "/update", update);
        var claimed = await Send(client, inspection + "/step", new WorkspaceProgressStep(Id(), "D1", 1, "in_progress"));
        var actor = Assert.Single(claimed.Progress!.Steps).Actor!;
        Assert.Null(actor.SessionId);
        Assert.Null(actor.AppId);
        Assert.Equal(app.Id, actor.Label);

        await apps.UpsertAppAsync(app with { GrantedCorePermissions = [CoreAppPermissions.WorkspacesRead] });
        var visible = await Read(client, inspection);
        Assert.Equal(update.Goal, visible.Progress!.Goal);
        Assert.Equal(claimed.Revision, visible.Revision);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync(First)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(First + "/create", create)).StatusCode);
        // Even a replay of a successful mutation must require the current grant.
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(inspection + "/create", create)).StatusCode);
        await apps.UpsertAppAsync(app with { GrantedCorePermissions = [CoreAppPermissions.SourcesRead] });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync(inspection)).StatusCode);
    }

    private static async Task<WorkspaceProgressView> Send<T>(HttpClient client, string path, T input)
    {
        using var response = await client.PostAsJsonAsync(path, input, CoreJson.TypeInfo<T>());
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return (await response.Content.ReadFromJsonAsync(CoreJson.TypeInfo<WorkspaceProgressView>()))!;
    }

    private static async Task<WorkspaceProgressView> Read(HttpClient client, string path)
    {
        using var response = await client.GetAsync(path);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.True(response.Headers.CacheControl?.NoStore);
        return (await response.Content.ReadFromJsonAsync(CoreJson.TypeInfo<WorkspaceProgressView>()))!;
    }

    private static async Task Authorize(CoreHttpHarness host, HttpClient client, AppRecord app)
    {
        client.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(app.Id));
        client.DefaultRequestHeaders.Add("X-Hosty-User-Token", (await BrowserAuthorityFixture.Grant(host, app.Id, "admin")).AccessToken);
    }

    private static async Task<(AppRecord App, DevelopmentWorkspace Tree)> Prepare(CoreHttpHarness host)
    {
        var services = host.Services;
        var now = services.GetRequiredService<IClock>().UtcNow;
        await services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [], []));
        var apps = services.GetRequiredService<AppRegistryStore>();
        var app = AssistantMcpAccessHttpTests.Record("example.worker", now) with
        {
            ConfirmedRoles = ["assistant"], GrantedCorePermissions = [CoreAppPermissions.Sources],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["assistant"] = [new("default", null, "/chat")] }
        };
        await apps.UpsertAppAsync(app);
        var origin = Path.Combine(services.GetRequiredService<CoreDataPaths>().CoreRoot, "progress-source");
        Directory.CreateDirectory(origin);
        await DevelopmentWorkspaceService.Git(origin, ["init", "--initial-branch=main"], default);
        await DevelopmentWorkspaceService.Git(origin, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "initial"], default);
        await apps.UpsertAppAsync(AssistantMcpAccessHttpTests.Record("example.source", now) with
            { ManifestPath = null, SourceState = new("git", origin, "main", null, origin, null, now) });
        var owner = new WorkspaceOwner(app.Id, app.InstalledAt, "admin", "first");
        var tree = await services.GetRequiredService<DevelopmentWorkspaceService>().PrepareAsync(owner,
            new(Id(), owner.SessionId, "example.source", "/chat/first", Name: "Verify progress"), default);
        return (app, tree);
    }
}
