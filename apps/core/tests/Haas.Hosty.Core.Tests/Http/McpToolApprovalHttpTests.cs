using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class McpToolApprovalHttpTests
{
    [Theory]
    [InlineData("approve", "succeeded")]
    [InlineData("deny", "denied")]
    [InlineData("revoke", "failed")]
    [InlineData("reinstall", "failed")]
    public async Task OnlyCoreCanApproveTheReviewedToolsForThisInstallation(string decision, string expected)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        var access = host.Services.GetRequiredService<McpToolAccess>();
        var now = DateTimeOffset.UtcNow;
        var consumer = AssistantMcpAccessHttpTests.Record("example.consumer", now) with {
            GrantedCorePermissions = [CoreAppPermissions.UseMcp] };
        await apps.UpsertAppAsync(consumer);
        await users.WriteAsync(new(1, [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [], []));
        var grant = await BrowserAuthorityFixture.Grant(host, consumer.Id, "admin");
        using var app = host.CreateClient();
        app.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(consumer.Id));
        app.DefaultRequestHeaders.Add("X-Hosty-App-Identity", grant.AccessToken);
        var route = $"/api/internal/apps/{consumer.Id}/installations";
        const string core = AgentMcpDirectory.CoreId;
        var mcp = $"/api/internal/apps/{consumer.Id}/mcp";
        var sources = await app.GetFromJsonAsync<McpToolSources>($"{mcp}/sources");
        Assert.Contains(sources!.Sources, source => source.TargetId == core && source.Key == "default");
        var catalog = (await app.GetFromJsonAsync<McpToolCatalog>($"{mcp}/tools/{core}"))!.Tools;
        Assert.All(catalog, t => { Assert.True(t.IsNew); Assert.Equal("disabled", t.Mode); });
        McpToolChange Change(string name, string mode) => new(core, "default", name, catalog.Single(t => t.Name == name).Digest, mode);
        var requestId = Guid.NewGuid().ToString();
        McpToolChangeRequest Request(string mode) => new(requestId,
            [Change("list_apps", mode), Change("get_app", "ask"), Change("restart_app", "disabled"),
                Change("actions_list_runs", "run"), Change("actions_get_run", "run"),
                Change("actions_get_logs", "disabled"), Change("actions_rerun_failed", "ask")]);
        var input = new { mcpTools = Request("run") };
        using var mixed = await app.PostAsJsonAsync(route, new { input.mcpTools, updateAppId = consumer.Id });
        Assert.Equal(HttpStatusCode.Conflict, mixed.StatusCode);
        using var prepared = await app.PostAsJsonAsync(route, input);
        prepared.EnsureSuccessStatusCode();
        var id = (await prepared.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        using var duplicate = await app.PostAsJsonAsync(route, input);
        Assert.Equal(id, (await duplicate.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString());
        using var conflict = await app.PostAsJsonAsync(route, new { mcpTools = Request("ask") });
        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
        (await app.PostAsJsonAsync($"{route}/{id}/submit", new { })).EnsureSuccessStatusCode();
        Assert.DoesNotContain("nonce", await app.GetStringAsync($"{route}/{id}"), StringComparison.OrdinalIgnoreCase);
        var confirm = "/install/confirm/" + id;
        Assert.Equal(HttpStatusCode.Forbidden, (await app.GetAsync(confirm)).StatusCode);
        Assert.True((await access.CatalogAsync(consumer.Id, "admin", core, "default", default)).Single(t => t.Name == "list_apps").IsNew);

        await users.UpdateAsync(s => s with {
            Sessions = s.Sessions.Select(v => v with { BrowserOrigin = "http://localhost" }).ToArray() });
        using var browser = host.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");
        var html = await browser.GetStringAsync(confirm);
        Assert.Contains("Confirm MCP access", html);
        Assert.Contains(consumer.Id, html);
        Assert.Contains(core, html);
        Assert.Contains("list_apps", html);
        Assert.Contains("Disabled (new)", html);
        Assert.Contains("Always allow", html);
        Assert.Contains("Ask each time", html);
        Assert.DoesNotContain("stop_app", html);
        var nonce = Regex.Match(html, "name=nonce value=\"([^\"]+)\"").Groups[1].Value;
        Assert.NotEmpty(nonce);
        if (decision == "revoke") await apps.UpsertAppAsync(consumer with { GrantedCorePermissions = [] });
        if (decision == "reinstall") await apps.UpsertAppAsync(consumer with { InstalledAt = now.AddSeconds(1) });
        async Task<HttpResponseMessage> Decide()
        {
            using var post = new HttpRequestMessage(HttpMethod.Post, confirm) {
                Content = new FormUrlEncodedContent(new Dictionary<string, string> {
                    ["nonce"] = nonce, ["decision"] = decision == "deny" ? "deny" : "approve" }) };
            post.Headers.Add("Origin", "http://localhost");
            return await browser.SendAsync(post);
        }
        (await Decide()).EnsureSuccessStatusCode();
        var entry = host.Services.GetRequiredService<InstallationApprovalStore>().Get(id);
        for (var i = 0; entry.Status == "executing" && i < 200; i++) await Task.Delay(10);
        Assert.Equal(expected, entry.Status);
        Assert.Equal(HttpStatusCode.Conflict, (await Decide()).StatusCode);
        if (decision == "revoke")
        {
            Assert.Equal(HttpStatusCode.Forbidden, (await app.PostAsJsonAsync(route, input)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await app.GetAsync($"{mcp}/tools/{core}")).StatusCode);
            return;
        }
        var updated = await access.CatalogAsync(consumer.Id, "admin", core, "default", default);
        foreach (var change in input.mcpTools.Changes)
        {
            var tool = updated.Single(t => t.Name == change.Name);
            Assert.Equal(decision != "approve", tool.IsNew);
            Assert.Equal(decision == "approve" ? change.Mode : "disabled", tool.Mode);
        }
        if (decision != "approve") return;
        var followUp = await access.ReviewAsync(consumer.Id, "admin", Request("ask") with { RequestId = Guid.NewGuid().ToString() }, default);
        var diff = Assert.Single(followUp.Changes);
        Assert.Equal("list_apps", diff.Tool.Name);
        Assert.Equal("run", diff.Before);
    }
}
