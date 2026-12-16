using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class McpAppToolHttpTests
{
    // Same definition vectors as the managed provider discovery tests in mcp.test.ts.
    [Theory]
    [InlineData("[1.0,-0,1e-3,1e-7,1e21,5e-324,1.7976931348623157e308,-12.5]", "81e0d15676f73b6ad0620c9e9c6f0d9124d4b056ff67fd8f2998418f475b5153")]
    [InlineData("[1e0,0.000001,1e20,-1e+23,9007199254740992]", "caa053336e6915e82c23ea5f370430159cfa26bf083b095f429b8f70a38368fe")]
    public void DefinitionNumbersMatchTheProvider(string numbers, string digest)
    {
        var tool = JsonElement.Parse("{\"name\":\"write\",\"inputSchema\":{\"type\":\"object\",\"enum\":" + numbers + "}}");
        Assert.Equal(digest, McpToolAccess.Hash(tool));
    }

    [Fact]
    public void OnlyDefinitionNumbersUseBinary64()
    {
        var first = JsonElement.Parse("""{"nested":[9007199254740992]}""");
        var second = JsonElement.Parse("""{"nested":[9007199254740993]}""");
        Assert.NotEqual(McpToolAccess.ArgumentHash(first), McpToolAccess.ArgumentHash(second));
        Assert.NotEqual(McpToolAccess.Hash(first), McpToolAccess.Hash(JsonElement.Parse("""{"nested":["#4340000000000000"]}""")));
    }

    [Fact]
    public async Task DiscoveryGrantsNoExecutionAndDirectCallsRequireTheReviewedAppToolDefinition()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var service = host.Services.GetRequiredService<McpToolAccess>();
        var tokens = host.Services.GetRequiredService<AppServiceTokenService>();
        var now = DateTimeOffset.UtcNow;
        const string consumerId = "example.reader", sourceId = "example.catalog", tool = "read_items";
        var consumer = AssistantMcpAccessHttpTests.Record(consumerId, now) with { GrantedCorePermissions = [CoreAppPermissions.UseMcp] };
        await apps.UpsertAppAsync(consumer);
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [], []));
        var grant = await BrowserAuthorityFixture.Grant(host, consumerId, "admin");
        using var app = host.CreateClient();
        app.DefaultRequestHeaders.Authorization = new("Bearer", tokens.CreateToken(consumerId));
        app.DefaultRequestHeaders.Add("X-Hosty-App-Identity", grant.AccessToken);
        using var source = host.CreateClient();
        source.DefaultRequestHeaders.Authorization = new("Bearer", tokens.CreateToken(sourceId));
        async Task<TokenIntrospectionResponse> Inspect(string token, string? name)
        {
            using var response = await source.PostAsJsonAsync($"/api/internal/apps/{sourceId}/token/introspect",
                new { token, tool = name, purpose = "mcp" });
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<TokenIntrospectionResponse>())!;
        }

        var description = "Read a public catalog";
        var schema = JsonElement.Parse("""{"type":"object"}""");
        var calls = 0;
        string? discoveryToken = null, invocationToken = null;
        await using var server = LoopbackHttpServer.Start(async ctx =>
        {
            if (ctx.Request.HttpMethod != "POST") { ctx.Response.StatusCode = 405; return; }
            Assert.Equal("/mcp", ctx.Request.Url!.AbsolutePath);
            using var message = await JsonDocument.ParseAsync(ctx.Request.InputStream);
            var rpc = message.RootElement;
            var method = rpc.GetProperty("method").GetString();
            if (method == "notifications/initialized") { ctx.Response.StatusCode = 202; return; }
            var auth = ctx.Request.Headers["Authorization"];
            Assert.StartsWith("Bearer " + AssistantMcpAccess.Prefix, auth);
            var token = auth!["Bearer ".Length..];
            object result;
            if (method == "initialize")
                result = new { protocolVersion = "2025-06-18", capabilities = new { tools = new { } }, serverInfo = new { name = sourceId, version = "1" } };
            else if (method == "tools/list")
            {
                var identity = await Inspect(token, null);
                Assert.True(identity.Active);
                Assert.Contains("mcp:read", identity.Scopes);
                discoveryToken ??= token;
                result = new { tools = new[] { new { name = tool, description, inputSchema = schema } } };
            }
            else
            {
                Assert.Equal("tools/call", method);
                Assert.Equal(tool, rpc.GetProperty("params").GetProperty("name").GetString());
                invocationToken = token;
                var identity = await Inspect(token, tool);
                Assert.True(identity.Active);
                Assert.Contains("mcp:invoke", identity.Scopes);
                Assert.Equal("admin", identity.Sub);
                Assert.Equal(consumerId, identity.CallerAppId);
                Interlocked.Increment(ref calls);
                result = new { content = new[] { new { type = "text", text = "one item" } } };
            }
            ctx.Response.ContentType = "application/json";
            await JsonSerializer.SerializeAsync(ctx.Response.OutputStream, new { jsonrpc = "2.0", id = rpc.GetProperty("id"), result });
        });
        var target = AssistantMcpAccessHttpTests.Record(sourceId, now) with {
            Endpoints = [new("api", "http", $"http://127.0.0.1:{server.Port}", false)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["mcp"] = [new("default", "api", "/mcp")] } };
        await apps.UpsertAppAsync(target);
        var root = $"/api/internal/apps/{consumerId}/mcp";
        async Task<McpToolStatus> Catalog() => Assert.Single((await app.GetFromJsonAsync<McpToolCatalog>($"{root}/tools/{sourceId}"))!.Tools);
        Task<HttpResponseMessage> Call() => app.PostAsJsonAsync($"{root}/call", new { targetId = sourceId, key = "default", name = tool, arguments = new { } });
        var original = await Catalog();
        Assert.Equal(tool, original.Name);
        Assert.True(original.IsNew);
        Assert.Equal("disabled", original.Mode);
        Assert.NotNull(discoveryToken);
        Assert.False((await Inspect(discoveryToken, tool)).Active);
        using var blocked = await Call();
        Assert.Equal(HttpStatusCode.Forbidden, blocked.StatusCode);
        Assert.Equal(0, calls);
        var request = new McpToolChangeRequest(Guid.NewGuid().ToString(), [new(sourceId, "default", tool, original.Digest, "run")]);
        var review = await service.ReviewAsync(consumerId, "admin", request, default);
        await service.ApplyAsync(review, "admin", default);
        Assert.Equal("run", (await Catalog()).Mode);
        Assert.False((await Inspect(discoveryToken, tool)).Active);
        using var allowed = await Call();
        allowed.EnsureSuccessStatusCode();
        var result = (await allowed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("result");
        Assert.Equal("one item", result.GetProperty("content")[0].GetProperty("text").GetString());
        Assert.Equal(1, calls);
        Assert.NotNull(invocationToken);
        Assert.False((await Inspect(invocationToken, tool)).Active);

        description = "Read private records";
        using var changed = await Call();
        Assert.True(changed.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Conflict);
        var fresh = await Catalog();
        Assert.True(fresh.IsNew);
        Assert.Equal("disabled", fresh.Mode);
        Assert.NotEqual(original.Digest, fresh.Digest);
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ReviewAsync(consumerId, "admin", request, default));
        description = "Read a public catalog";
        await apps.UpsertAppAsync(target with { InstalledAt = now.AddSeconds(1) });
        var replaced = await Catalog();
        Assert.True(replaced.IsNew);
        Assert.NotEqual(original.Digest, replaced.Digest);
        using var reinstalled = await Call();
        Assert.Equal(HttpStatusCode.Forbidden, reinstalled.StatusCode);
        Assert.Equal(1, calls);
        schema = JsonElement.Parse("""{"type":"object","minimum":1e309}""");
        using var malformed = await app.GetAsync($"{root}/tools/{sourceId}");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, malformed.StatusCode);
    }
}
