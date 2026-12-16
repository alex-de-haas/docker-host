using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class McpInvocationApprovalHttpTests
{
    private sealed class Clock : IClock { public DateTimeOffset UtcNow { get; set; } = DateTimeOffset.UtcNow; }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OnlyAnExplicitOneTimeChoiceFromTheRequestingUsersCoreBrowserCanAllow(bool allow)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        await Seed(host);
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var (waiting, path) = await Start(host, cancellation.Token);
        Assert.True(AuthEndpoints.IsAllowedLoginReturnTo(path));
        Assert.False(AuthEndpoints.IsAllowedLoginReturnTo(path + "/other"));
        using var anonymous = host.CreateClient();
        using var login = await anonymous.GetAsync(path);
        Assert.Equal(HttpStatusCode.Redirect, login.StatusCode);
        Assert.StartsWith("/login?returnTo=", login.Headers.Location!.OriginalString);
        using var other = Browser(host, "other-admin");
        Assert.Equal(HttpStatusCode.Forbidden, (await other.GetAsync(path)).StatusCode);
        using var browser = Browser(host, "first");
        using var fetch = new HttpRequestMessage(HttpMethod.Get, path) { Headers = { { "Sec-Fetch-Mode", "cors" } } };
        Assert.Equal(HttpStatusCode.Forbidden, (await browser.SendAsync(fetch)).StatusCode);
        using var page = await browser.GetAsync(path);
        page.EnsureSuccessStatusCode();
        Assert.Contains("frame-ancestors 'none'", page.Headers.GetValues("Content-Security-Policy").Single());
        Assert.True(page.Headers.CacheControl!.NoStore);
        var html = await page.Content.ReadAsStringAsync();
        Assert.Contains("example.consumer", html);
        Assert.Contains("hosty:core", html);
        Assert.Contains("list_apps", html);
        Assert.Contains("private-value", html);
        Assert.DoesNotContain("<script>", html);
        var nonce = Regex.Match(html, "name=\"nonce\" value=\"([A-F0-9]+)\"").Groups[1].Value;
        Assert.NotEmpty(nonce);
        using var second = Browser(host, "second");
        Assert.Equal(HttpStatusCode.Forbidden, await Reply(second, path, nonce, true));
        Assert.Equal(HttpStatusCode.Forbidden, await Reply(browser, path, nonce, true, "https://app.test"));
        Assert.Equal(HttpStatusCode.Forbidden, await Reply(browser, path, "incorrect", true));
        Assert.False(waiting.IsCompleted);
        Assert.Equal(HttpStatusCode.OK, await Reply(browser, path, nonce, allow));
        if (allow) await waiting;
        else await Assert.ThrowsAsync<AppIdentityException>(() => waiting);
        Assert.Equal(HttpStatusCode.Gone, await Reply(browser, path, nonce, true));
    }

    [Fact]
    public async Task ExpirationAndCancellationPreventLateDecisionsAndOversizedCallsCannotBeApproved()
    {
        var clock = new Clock();
        await using var host = await CoreHttpHarness.StartAsync(clock);
        await Seed(host);
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var (waiting, path) = await Start(host, cancellation.Token);
        using var browser = Browser(host, "first");
        clock.UtcNow += TimeSpan.FromMinutes(2);
        Assert.Equal(HttpStatusCode.Gone, (await browser.GetAsync(path)).StatusCode);
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
        Assert.Empty((await host.Services.GetRequiredService<NotificationStore>().ReadAsync()).Notifications);
        clock.UtcNow -= TimeSpan.FromMinutes(2);
        Assert.Equal(HttpStatusCode.Gone, (await browser.GetAsync(path)).StatusCode);
        var service = host.Services.GetRequiredService<McpInvocationApproval>();
        await Assert.ThrowsAsync<AppIdentityException>(() => service.RequireApprovalAsync("admin", "example.consumer",
            AgentMcpDirectory.CoreId, "default", "list_apps", JsonSerializer.SerializeToElement(new { data = new string('a', 20000) }), default));
    }

    private static async Task<(Task Waiting, string Path)> Start(CoreHttpHarness host, CancellationToken ct)
    {
        using var events = host.Services.GetRequiredService<CoreEventHub>().Subscribe("admin", true);
        var waiting = host.Services.GetRequiredService<McpInvocationApproval>().RequireApprovalAsync("admin",
            "example.consumer", AgentMcpDirectory.CoreId, "default", "list_apps",
            JsonSerializer.SerializeToElement(new { query = "private-value </pre><script>" }), ct);
        var notice = events.Reader.ReadAsync(ct).AsTask();
        if (await Task.WhenAny(waiting, notice) == waiting) await waiting;
        var message = await notice;
        Assert.Equal(CoreEventHub.NotificationEvent, message.Name);
        Assert.DoesNotContain("private-value", message.Data);
        using var json = JsonDocument.Parse(message.Data);
        return (waiting, new Uri(json.RootElement.GetProperty("link").GetString()!).AbsolutePath);
    }

    private static async Task<HttpStatusCode> Reply(HttpClient client, string path, string nonce, bool approve,
        string origin = "http://localhost")
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Headers = { { "Origin", origin } },
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = approve ? "approve" : "deny" }),
        };
        using var result = await client.SendAsync(request);
        return result.StatusCode;
    }

    private static HttpClient Browser(CoreHttpHarness host, string session)
    {
        var browser = host.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        return browser;
    }

    private static async Task Seed(CoreHttpHarness host)
    {
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        HostUserRecord User(string id) => new(id, $"{id}@example.test", id, "host.admin", false, now, now);
        AuthSessionRecord Session(string id, string user = "admin") => new(id, user, now, now.AddHours(1), null, now, BrowserOrigin: "http://localhost");
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new UserDirectoryState(1,
            [User("admin"), User("other")], [], [], [Session("first"), Session("second"), Session("other-admin", "other")]));
    }
}
