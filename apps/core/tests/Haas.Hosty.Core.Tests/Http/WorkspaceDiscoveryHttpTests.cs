using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed partial class ExternalWorkspaceMcpHttpTests
{
    [Fact]
    public async Task WorkspaceDiscovery_PagesRegistryWithoutRefreshingOrSerializingLargeObservations()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var root = Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().CoreRoot, "development");
        var records = Path.Combine(root, "workspaces");
        Directory.CreateDirectory(records);
        var now = DateTimeOffset.UtcNow;
        var owner = WorkspaceOwner.ForExternal("admin", "example", "bulk", "Example");
        var trees = Enumerable.Range(0, 12).Select(i =>
        {
            var repository = $"https://example.test/repo-{i}.git";
            var repositoryId = DevelopmentWorkspaceService.Hash(repository);
            var id = DevelopmentWorkspaceService.Hash(DevelopmentWorkspaceService.OwnerIdentity(owner) + "\n" + repositoryId);
            return new DevelopmentWorkspace
            {
                Id = id, Owner = owner, Repository = repository, RepositoryId = repositoryId,
                Path = Path.Combine(root, "trees", id), Branch = "hosty/session/" + id, TargetBranch = "main",
                OriginalBase = new string('a', 40), IntegrationBase = new string('a', 40), SessionPath = null,
                Apps = [new(SourceApp, now, null)]
            };
        }).OrderBy(tree => tree.Id, StringComparer.Ordinal).ToArray();

        // A live observation of these absent checkouts would overwrite the stored status.
        var files = Enumerable.Range(0, 8000).Select(i => $"private/long-directory/source-{i}.cs").ToArray();
        trees[0] = trees[0] with { Observation = new(now, "ok", SessionFiles: files) };
        trees[1] = trees[1] with { State = "released" };
        trees[^1] = trees[^1] with { Apps = Enumerable.Range(0, 8).Select(i => new WorkspaceApp($"org.example.app{i}", now, null)).ToArray() };
        foreach (var tree in trees.Reverse())
            await JsonStorage.WriteAsync(Path.Combine(records, tree.Id + ".json"), tree);

        Task<JsonElement> List(object args) => ToolAsync(client, token, "list_workspaces", args);
        static string[] Ids(JsonElement page) => page.GetProperty("workspaces").EnumerateArray()
            .Select(row => row.GetProperty("id").GetString()!).ToArray();

        var first = await List(new { });
        Assert.Equal(trees.Take(10).Select(t => t.Id), Ids(first));
        Assert.True(Encoding.UTF8.GetByteCount(first.GetRawText()) < 6000);
        var cursor = first.GetProperty("nextCursor").GetString();
        Assert.Equal(trees[9].Id, cursor);
        var second = await List(new { cursor, limit = 2 });
        Assert.Equal(trees.Skip(10).Select(t => t.Id), Ids(second));
        Assert.False(second.TryGetProperty("nextCursor", out _));
        var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        Assert.Equal(files.Length, (await service.Read(trees[0].Id, null, default)).Observation!.SessionFiles!.Length);
        Assert.Null((await service.Read(trees[2].Id, null, default)).Observation);

        var filtered = await List(new { taskId = "bulk", workspaceId = trees[0].WorkspaceId, appId = SourceApp,
            includeReleased = false, hasCore = false, workflowState = "in-progress" });
        Assert.Equal(trees.Where(t => t.State != "released" && t.Apps.Any(app => app.AppId == SourceApp)).Select(t => t.Id), Ids(filtered));
        Assert.False(filtered.TryGetProperty("nextCursor", out _));
        Assert.Empty(Ids(await List(new { workspaceId = trees[0].Id })));
        var last = await List(new { appId = "org.example.app7", limit = 1 });
        var match = Assert.Single(last.GetProperty("workspaces").EnumerateArray());
        Assert.Equal(5, match.GetProperty("appIds").GetArrayLength());
        Assert.Contains("org.example.app7", match.GetProperty("appIds").EnumerateArray().Select(id => id.GetString()));
        Assert.Equal(3, match.GetProperty("additionalAppCount").GetInt32());
        Assert.False(last.TryGetProperty("nextCursor", out _));

        // HTTP callers still get the whole collection and the complete set of app IDs.
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        using var response = await client.PostAsJsonAsync("/api/workspaces/v1/query", new { summary = true });
        var inventory = await ReadJsonAsync(response);
        Assert.Equal(12, Ids(inventory).Length);
        Assert.Contains(inventory.GetProperty("workspaces").EnumerateArray(), row => row.GetProperty("appIds").GetArrayLength() == 8);
    }

    [Fact]
    public async Task WorkspaceDiscovery_ExplicitDetailsObserveOnlyTheSelectedPage()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        await SeedSourceAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        var service = host.Services.GetRequiredService<DevelopmentWorkspaceService>();
        foreach (var task in new[] { "first", "second" })
        {
            var prepared = await ToolAsync(client, token, "prepare_workspace", new
            {
                taskId = task, appId = SourceApp, name = "Check discovery", requestId = Guid.NewGuid(), leaseId = Guid.NewGuid()
            });
            await File.WriteAllTextAsync(Path.Combine(prepared.GetProperty("path").GetString()!, "pending.txt"), "new file");
        }

        var trees = (await service.ListAsync(null, true, default)).Workspaces.OrderBy(t => t.Id, StringComparer.Ordinal).ToArray();
        var first = await ToolAsync(client, token, "list_workspaces", new { summary = false, limit = 1 });
        var row = Assert.Single(first.GetProperty("workspaces").EnumerateArray());
        Assert.Equal(trees[0].Id, row.GetProperty("id").GetString());
        Assert.Contains("pending.txt", row.GetProperty("observation").GetProperty("sessionFiles").EnumerateArray().Select(f => f.GetString()));
        var other = await service.Read(trees[1].Id, null, default);
        Assert.DoesNotContain("pending.txt", other.Observation?.SessionFiles ?? []);
        var cursor = first.GetProperty("nextCursor").GetString();
        var last = await ToolAsync(client, token, "list_workspaces", new { summary = false, limit = 1, cursor });
        Assert.Equal(other.Id, Assert.Single(last.GetProperty("workspaces").EnumerateArray()).GetProperty("id").GetString());
        Assert.False(last.TryGetProperty("nextCursor", out _));
    }

    [Fact]
    public async Task WorkspaceDiscovery_RejectsInvalidPageArgumentsEvenWhenEmpty()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await SeedAdminAsync(host);
        using var client = host.CreateClient();
        var token = await IssueAsync(host, WorkspaceScopes);
        foreach (var args in new object[] { new { limit = 0 }, new { limit = 26 }, new { cursor = "../" }, new { cursor = new string('z', 64) } })
            Assert.True((await ToolAsync(client, token, "list_workspaces", args)).TryGetProperty("error", out _));
    }
}
