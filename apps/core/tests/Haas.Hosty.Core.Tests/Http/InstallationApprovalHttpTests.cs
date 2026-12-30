using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class InstallationApprovalHttpTests
{
    [Theory]
    [InlineData("/api/installations")]
    [InlineData("/api/internal/apps/example.market/installations")]
    public async Task MarketplaceCannotPreselectOptionalPermissionsOnCorePage(string route)
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        using var app = await AppManagementHttpTests.CreateAppClient(harness, "example.market", [CoreAppPermissions.Install]);
        await harness.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(s => s with {
            Sessions = s.Sessions.Select(session => session with { BrowserOrigin = "http://localhost" }).ToArray(),
        });
        var path = Path.Combine(harness.Services.GetRequiredService<CoreDataPaths>().DataRoot, "optional-fixture.json");
        await File.WriteAllTextAsync(path, """
            {"schemaVersion":"app.0.1","id":"example.consumer","name":"Consumer","version":"1.0.0",
             "optionalCorePermissions":["apps.sources.full"],
             "runtimeProfiles":[{"key":"dev","type":"localCommand","default":true}],"defaultRuntime":"dev",
             "services":[{"key":"app","runtimes":{"dev":{"type":"localCommand","command":"echo unused","workingDirectory":"."}}}]}
            """);
        using var prepared = await app.PostAsJsonAsync(route, new { manifestPath = path, optionalPermissions = new[] { "apps.sources.full" } });
        prepared.EnsureSuccessStatusCode();
        var id = (await prepared.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        (await app.PostAsJsonAsync($"{route}/{id}/submit", new {
            optionalPermissions = new[] { "apps.sources.full" }, selectedOptionalPermissions = new[] { "apps.sources.full" },
        })).EnsureSuccessStatusCode();
        using var browser = harness.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", "hosty_session=operator");
        var html = await browser.GetStringAsync($"/install/confirm/{id}");
        Assert.Contains("value=\"apps.sources.full\"", html);
        Assert.DoesNotContain("value=\"apps.sources.full\" checked", html);
        Assert.Null(harness.Services.GetRequiredService<InstallationApprovalStore>().Get(id).SelectedOptionalPermissions);
        Assert.Null(await harness.Services.GetRequiredService<AppRegistryStore>().GetAppAsync("example.consumer"));
    }

    [Fact]
    public async Task CorePermissionRecovery_WorksWithoutRunningShell_AndRequiresCoreAdminCookie()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var session = await SeedAdmin(harness);
        var apps = harness.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(new AppRecord("example.shell", "Shell", null, "1.0.0", "runtime", false,
            "manifest", null, null, "dev", "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(),
            [], [], [], DateTimeOffset.UtcNow, DateTimeOffset.UtcNow,
            GrantedCorePermissions: [], RequiredCorePermissions: [CoreAppPermissions.Install], OptionalCorePermissions: []));
        using var browser = harness.CreateClient();
        using var anonymous = await browser.GetAsync("/install/permissions/example.shell");
        Assert.Equal(HttpStatusCode.Redirect, anonymous.StatusCode);
        Assert.StartsWith("/login?returnTo=", anonymous.Headers.Location!.OriginalString);
        browser.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        using var response = await browser.GetAsync("/install/permissions/example.shell");
        Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
        Assert.StartsWith("/install/confirm/", response.Headers.Location!.OriginalString);
        var html = await browser.GetStringAsync(response.Headers.Location);
        Assert.Contains(CoreAppPermissions.Install, html);
        Assert.Contains("name=nonce", html);
        Assert.Empty((await apps.GetAppAsync("example.shell"))!.GrantedCorePermissions!);
        browser.DefaultRequestHeaders.Add("Sec-Fetch-Mode", "cors");
        using var fetch = await browser.GetAsync("/install/permissions/example.shell");
        Assert.Equal(HttpStatusCode.Forbidden, fetch.StatusCode);
    }

    [Theory]
    [InlineData("approve")]
    [InlineData("deny")]
    public async Task CorePermissionRecovery_ReviewsActiveDevelopmentSourceOnIsolatedPage(string decision)
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var session = await SeedAdmin(harness);
        var paths = harness.Services.GetRequiredService<CoreDataPaths>();
        var apps = harness.Services.GetRequiredService<AppRegistryStore>();
        var source = Path.Combine(paths.DataRoot, "review-source");
        Directory.CreateDirectory(source);
        await File.WriteAllTextAsync(Path.Combine(source, "manifest.json"), """
            {"schemaVersion":"app.0.1","id":"example.dev","name":"Dev","version":"1.0.1",
             "corePermissions":["apps.read"],"optionalCorePermissions":["apps.logs"],
             "runtimeProfiles":[{"key":"dev","type":"localCommand","development":true,"default":true}],"defaultRuntime":"dev",
             "services":[{"key":"app","runtimes":{"dev":{"type":"localCommand","command":"echo unused","workingDirectory":"."}}}]}
            """);
        var now = DateTimeOffset.UtcNow;
        var op = new AppDevOperation(Guid.NewGuid().ToString(), "example.dev", now, new("admin", "manual"),
            "dev", source, null, "digest", "previous.json", "docker", null, null, true, "configuration", "active");
        await AppDevStore.SaveAsync(paths, op, default);
        await apps.UpsertAppAsync(new AppRecord(op.AppId, "Dev", null, "1.0.0", "runtime", false,
            "manifest", null, null, "dev", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(),
            [], [], [], now, now, RuntimeProfiles: [new("dev", "localCommand", true, true)],
            SourceState: new("local", null, null, null, null, source, now), DevModeId: op.Id,
            GrantedCorePermissions: [], RequiredCorePermissions: [], OptionalCorePermissions: []));
        using var browser = harness.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        using var response = await browser.GetAsync("/install/permissions/example.dev");
        Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
        var location = response.Headers.Location!;
        Assert.StartsWith("/install/confirm/", location.OriginalString);
        var html = await browser.GetStringAsync(location);
        Assert.Contains("Development mode", html);
        Assert.Contains("apps.read", html);
        Assert.Contains("value=\"apps.logs\"", html);
        Assert.DoesNotContain("value=\"apps.logs\" checked", html);
        Assert.Empty((await apps.GetAppAsync(op.AppId))!.GrantedCorePermissions!);
        var nonce = Regex.Match(html, "name=nonce value=\"([^\"]+)\"").Groups[1].Value;
        using var request = new HttpRequestMessage(HttpMethod.Post, location)
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string>
                { ["nonce"] = nonce, ["decision"] = decision, ["optionalPermission"] = "apps.logs" }),
            Headers = { { "Origin", "http://localhost" } },
        };
        using var result = await browser.SendAsync(request);
        result.EnsureSuccessStatusCode();
        var entry = harness.Services.GetRequiredService<InstallationApprovalStore>().Get(location.OriginalString.Split('/')[^1]);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (entry.Status == "executing") await Task.Delay(10, timeout.Token);
        Assert.Equal(decision == "approve" ? "succeeded" : "denied", entry.Status);
        var actual = (await apps.GetAppAsync(op.AppId))!;
        Assert.Equal(decision == "approve" ? new[] { "apps.logs", "apps.read" } : [], actual.GrantedCorePermissions);
        Assert.Equal("running", actual.RuntimeState);
    }

    [Theory]
    [InlineData("approve")]
    [InlineData("deny")]
    public async Task AuditFailure_TerminatesDecision_ClearsSecrets_AndReleasesCapacity(string decision)
    {
        var clock = new DecisionClock();
        await using var harness = await CoreHttpHarness.StartAsync(clock);
        var session = await SeedAdmin(harness);
        var store = harness.Services.GetRequiredService<InstallationApprovalStore>();
        var entry = store.Add(new InstallationApproval
        {
            UserId = "admin", CallerName = "Test", IdentityToken = "private-identity",
            ExpiresAt = clock.UtcNow.AddMinutes(15),
        });
        store.Submit(entry, new(new Dictionary<string, string?> { ["secret"] = "private-setting" }));
        for (var i = 1; i < InstallationApprovalStore.Capacity; i++)
            store.Add(new InstallationApproval { UserId = "admin", CallerName = "Test", ExpiresAt = clock.UtcNow.AddMinutes(15) });
        var nonce = store.IssueNonce(entry, session);
        // A directory at the log's file path reliably fails append on every OS, including as root.
        Directory.CreateDirectory(harness.Services.GetRequiredService<CoreDataPaths>().AuditLogPath);
        using var client = harness.CreateClient();
        client.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        HttpRequestMessage DecisionRequest() => new(HttpMethod.Post, $"/install/confirm/{entry.Id}")
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = decision }),
            Headers = { { "Origin", "http://localhost" } },
        };
        using var request = DecisionRequest();
        using var response = await client.SendAsync(request);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        Assert.Equal("failed", entry.Status);
        Assert.Null(entry.IdentityToken);
        Assert.Null(entry.Settings);
        var body = await response.Content.ReadAsStringAsync();
        Assert.Contains("No operation was started", body);
        Assert.DoesNotContain("window.close()", body);
        Assert.DoesNotContain("private-", body);
        using var replay = DecisionRequest();
        using var replayed = await client.SendAsync(replay);
        Assert.Equal(HttpStatusCode.Conflict, replayed.StatusCode);

        clock.UtcNow += TimeSpan.FromMinutes(16);
        for (var i = 0; i < InstallationApprovalStore.Capacity; i++)
            store.Add(new InstallationApproval { UserId = "admin", CallerName = "Test", ExpiresAt = clock.UtcNow.AddMinutes(15) });
        Assert.Equal("approval_expired", Assert.Throws<AppLifecycleException>(() => store.Get(entry.Id)).Code);
    }

    [Fact]
    public async Task OptionalReviewGrantsRevokesAndRejectsStaleConsent()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var session = await SeedAdmin(harness);
        var apps = harness.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(new AppRecord("example.consumer", "Consumer", null, "1.0.0", "runtime", false,
            "manifest", null, null, "dev", "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(),
            [], [], [], DateTimeOffset.UtcNow, DateTimeOffset.UtcNow,
            GrantedCorePermissions: [], RequiredCorePermissions: [], OptionalCorePermissions: [CoreAppPermissions.SpeechProviders], PermissionRevision: "initial"));
        using var api = harness.CreateClient();
        api.DefaultRequestHeaders.Authorization = new("Bearer", session);
        using var browser = harness.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        async Task<(string Id, string Nonce)> Prepare()
        {
            var response = await api.PostAsJsonAsync("/api/installations", new { permissionsAppId = "example.consumer" });
            Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
            var id = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
            var granted = (await apps.GetAppAsync("example.consumer"))!.GrantedCorePermissions!.Contains(CoreAppPermissions.SpeechProviders);
            // An old or hostile caller tries to set the opposite of the persisted grant.
            (await api.PostAsJsonAsync($"/api/installations/{id}/submit", new {
                optionalPermissions = granted ? Array.Empty<string>() : new[] { CoreAppPermissions.SpeechProviders },
                selectedOptionalPermissions = new[] { CoreAppPermissions.SpeechProviders },
            })).EnsureSuccessStatusCode();
            var html = await browser.GetStringAsync($"/install/confirm/{id}");
            Assert.Equal(granted, html.Contains($"value=\"{CoreAppPermissions.SpeechProviders}\" checked"));
            return (id, Regex.Match(html, "name=nonce value=\"([^\"]+)\"").Groups[1].Value);
        }
        async Task Decide((string Id, string Nonce) entry, bool allow, string status)
        {
            var fields = new Dictionary<string, string> { ["nonce"] = entry.Nonce, ["decision"] = "approve" };
            if (allow) fields["optionalPermission"] = CoreAppPermissions.SpeechProviders;
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/install/confirm/{entry.Id}")
                { Content = new FormUrlEncodedContent(fields), Headers = { { "Origin", "http://localhost" } } };
            (await browser.SendAsync(request)).EnsureSuccessStatusCode();
            var approvals = harness.Services.GetRequiredService<InstallationApprovalStore>();
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while (approvals.Get(entry.Id).Status == "executing") await Task.Delay(10, timeout.Token);
            Assert.Equal(status, approvals.Get(entry.Id).Status);
        }
        var first = await Prepare(); var stale = await Prepare();
        await Decide(first, true, "succeeded");
        Assert.Contains(CoreAppPermissions.SpeechProviders, (await apps.GetAppAsync("example.consumer"))!.GrantedCorePermissions!);
        await Decide(stale, false, "failed");
        Assert.Contains(CoreAppPermissions.SpeechProviders, (await apps.GetAppAsync("example.consumer"))!.GrantedCorePermissions!);
        await Decide(await Prepare(), false, "succeeded");
        Assert.Empty((await apps.GetAppAsync("example.consumer"))!.GrantedCorePermissions!);
    }

    private sealed class DecisionClock : IClock { public DateTimeOffset UtcNow { get; set; } = DateTimeOffset.UtcNow; }

    [Fact]
    public async Task CorePageIsTheOnlyDecisionSurface_AndDenialLeavesTheHostUnchanged()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var session = await SeedAdmin(harness);
        var store = harness.Services.GetRequiredService<InstallationApprovalStore>();
        var entry = store.Add(new InstallationApproval
        {
            UserId = "admin", CallerName = "Third-party marketplace", ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(15),
        });
        store.Submit(entry, new());
        using var client = harness.CreateClient();
        client.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        var path = $"/install/confirm/{entry.Id}";
        using var page = await client.GetAsync(path);
        Assert.Equal(HttpStatusCode.OK, page.StatusCode);
        Assert.Equal("DENY", page.Headers.GetValues("X-Frame-Options").Single());
        Assert.Equal("same-origin", page.Headers.GetValues("Referrer-Policy").Single());
        Assert.Contains("frame-ancestors 'none'", page.Headers.GetValues("Content-Security-Policy").Single());
        Assert.Contains("font-src 'self'", page.Headers.GetValues("Content-Security-Policy").Single());
        Assert.DoesNotContain("script-src", page.Headers.GetValues("Content-Security-Policy").Single());
        var html = await page.Content.ReadAsStringAsync();
        var nonce = Regex.Match(html, "name=nonce value=\"([^\"]+)\"").Groups[1].Value;
        Assert.NotEmpty(nonce);

        using var hostile = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = "approve" }),
        };
        hostile.Headers.Add("Origin", "https://marketplace.example");
        using var rejected = await client.SendAsync(hostile);
        Assert.Equal(HttpStatusCode.Forbidden, rejected.StatusCode);
        Assert.Equal("pending", entry.Status);

        using var decision = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = "deny" }),
        };
        decision.Headers.Add("Origin", "http://localhost");
        using var denied = await client.SendAsync(decision);
        Assert.Equal(HttpStatusCode.OK, denied.StatusCode);
        await AssertClosesAcceptedDecisionWindow(denied);
        Assert.Equal("denied", entry.Status);
        using var replay = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = "approve" }),
        };
        replay.Headers.Add("Origin", "http://localhost");
        using var replayed = await client.SendAsync(replay);
        Assert.Equal(HttpStatusCode.Conflict, replayed.StatusCode);
    }

    [Fact]
    public async Task InstallationCannotUseTheLegacyApplyRoute_EvenWithAnAdminCredential()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var session = await SeedAdmin(harness);
        using var client = harness.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", session);
        using var response = await client.PostAsJsonAsync("/api/apps/install", new { manifestPath = "/unused", planId = "stolen-plan" });
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Contains("approval_required", await response.Content.ReadAsStringAsync());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AppCredentialsNeedAnApprovedGrant_AndCannotReadTheDecisionPage(bool granted)
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        _ = await SeedAdmin(harness);
        var apps = harness.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(new AppRecord("example.market", "Other marketplace", null, "1.0.0", "runtime", false,
            "manifest", null, null, "dev", "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(),
            [], [], [], DateTimeOffset.UtcNow, DateTimeOffset.UtcNow,
            GrantedCorePermissions: granted ? [CoreAppPermissions.Install] : []));
        var identity = harness.Services.GetRequiredService<AppIdentityService>();
        var grant = await identity.CreateLaunchTokenAsync("example.market", "admin");
        using var client = harness.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", harness.Services.GetRequiredService<AppServiceTokenService>().CreateToken("example.market"));
        client.DefaultRequestHeaders.Add("X-Hosty-App-Identity", grant.AccessToken);
        using var response = await client.PostAsJsonAsync("/api/internal/apps/example.market/installations", new { });
        Assert.Equal(granted ? HttpStatusCode.Conflict : HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Contains(granted ? "manifest_path_required" : "app_permission_required", await response.Content.ReadAsStringAsync());
        using var otherPermissions = await client.PostAsJsonAsync("/api/internal/apps/example.market/installations", new { permissionsAppId = "other.app" });
        Assert.Equal(HttpStatusCode.Forbidden, otherPermissions.StatusCode);
        using var browserPermissions = await client.GetAsync("/api/apps/example.market/permissions");
        Assert.Equal(HttpStatusCode.Forbidden, browserPermissions.StatusCode);
        using var page = await client.GetAsync("/install/confirm/" + new string('a', 48));
        Assert.Equal(HttpStatusCode.Forbidden, page.StatusCode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CoreConfirmationInstallsOnlyTheFrozenManifest_AndRecordsApprovedPermissions(bool unknownPermissions)
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var session = await SeedAdmin(harness);
        var paths = harness.Services.GetRequiredService<CoreDataPaths>();
        var manifestPath = Path.Combine(paths.DataRoot, "fixture.json");
        var manifest = """
            {"schemaVersion":"app.0.1","id":"example.fixture","name":"Fixture","version":"1.0.0",
             "provides":[],"corePermissions":["apps.install"],
             "runtimeProfiles":[{"key":"dev","type":"localCommand","default":true}],"defaultRuntime":"dev",
             "services":[{"key":"app","runtimes":{"dev":{"type":"localCommand","command":"echo unused","workingDirectory":"."}}}]}
            """;
        if (unknownPermissions) manifest = manifest.Replace("\"apps.install\"", "\"apps.install\",\"future.required\"")
            .Replace("\"provides\":[]", "\"provides\":[],\"optionalCorePermissions\":[\"retired.optional\"]");
        await File.WriteAllTextAsync(manifestPath, manifest);
        using var api = harness.CreateClient();
        api.DefaultRequestHeaders.Authorization = new("Bearer", session);
        using var prepared = await api.PostAsJsonAsync("/api/installations", new { manifestPath });
        Assert.True(prepared.IsSuccessStatusCode, await prepared.Content.ReadAsStringAsync());
        var draft = await prepared.Content.ReadFromJsonAsync<JsonElement>();
        var id = draft.GetProperty("id").GetString()!;
        using var submitted = await api.PostAsJsonAsync($"/api/installations/{id}/submit", new { autostart = false });
        Assert.True(submitted.IsSuccessStatusCode, await submitted.Content.ReadAsStringAsync());
        // The publisher changes its source while the user reads the plan. This cannot add rights.
        await File.WriteAllTextAsync(manifestPath, manifest.Replace("\"apps.install\"", "\"apps.install\",\"apps.read\"").Replace("\"provides\":[]", "\"provides\":[\"assistant\"]"));
        using var browser = harness.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        var path = $"/install/confirm/{id}";
        using var page = await browser.GetAsync(path);
        var html = await page.Content.ReadAsStringAsync();
        Assert.DoesNotContain("Request updates", html);
        Assert.DoesNotContain("Provide an assistant", html);
        if (unknownPermissions)
        {
            Assert.Contains("Unknown required permission (not granted)", html);
            Assert.Contains("Unsupported optional permission (not granted)", html);
            Assert.Contains("app features may not work", html);
            Assert.DoesNotContain("value=\"retired.optional\"", html);
        }
        var nonce = Regex.Match(html, "name=nonce value=\"([^\"]+)\"").Groups[1].Value;
        Assert.NotEmpty(nonce);
        using var decision = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = "approve" }),
        };
        decision.Headers.Add("Origin", "http://localhost");
        using var applied = await browser.SendAsync(decision);
        Assert.Equal(HttpStatusCode.OK, applied.StatusCode);
        await AssertClosesAcceptedDecisionWindow(applied);
        var approvals = harness.Services.GetRequiredService<InstallationApprovalStore>();
        using var completionTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (approvals.Get(id).Status == "executing")
            await Task.Delay(10, completionTimeout.Token);
        Assert.Equal("succeeded", approvals.Get(id).Status);
        var installed = await harness.Services.GetRequiredService<AppRegistryStore>().GetAppAsync("example.fixture");
        Assert.NotNull(installed);
        Assert.Equal([CoreAppPermissions.Install], installed.GrantedCorePermissions);
        Assert.Empty(installed.ConfirmedRoles!);
        Assert.False(installed.Autostart);
        using var status = await api.GetAsync($"/api/installations/{id}");
        Assert.Contains("succeeded", await status.Content.ReadAsStringAsync());

        var lifecycle = harness.Services.GetRequiredService<CoreLifecycleService>();
        var update = await lifecycle.CreateUpdatePlanAsync("example.fixture", new(manifestPath));
        Assert.Contains(CoreAppPermissions.ReadApps, update.TargetCorePermissions);
        Assert.Equal([PlatformCapabilities.Assistant], update.TargetRoles);
        var refused = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            lifecycle.EnqueueUpdateAsync("example.fixture", new(update.PlanDigest)));
        Assert.Equal("approval_required", refused.Code);
        Assert.Equal([CoreAppPermissions.Install], (await harness.Services.GetRequiredService<AppRegistryStore>().GetAppAsync("example.fixture"))!.GrantedCorePermissions);
    }

    [Fact]
    public async Task SharedCookieHostIsRefusedEvenWhenTheAppUsesAnotherPort()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var apps = harness.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(new AppRecord("example.app", "App", null, "1.0.0", "runtime", false,
            "manifest", null, null, "dev", "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(),
            [], [], [new AppEndpointContract("web", "http", "http://localhost:3200", true)], DateTimeOffset.UtcNow, DateTimeOffset.UtcNow));
        var request = new Microsoft.AspNetCore.Http.DefaultHttpContext().Request;
        request.Host = new Microsoft.AspNetCore.Http.HostString("localhost", 7070);
        Assert.False(await InstallationApprovalEndpoints.HasIsolatedCookieHostAsync(request, apps, default));
        request.Host = new Microsoft.AspNetCore.Http.HostString("core.hosty.localhost", 7070);
        Assert.True(await InstallationApprovalEndpoints.HasIsolatedCookieHostAsync(request, apps, default));
    }

    [Fact]
    public async Task BrowserSessionIssuedOnAnotherOriginCannotReadTheConfirmationNonce()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var session = await SeedAdmin(harness);
        using var browser = harness.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", $"hosty_session={session}");
        using var request = new HttpRequestMessage(HttpMethod.Get, "http://core.example/install/confirm/" + new string('a', 48));
        using var response = await browser.SendAsync(request);
        Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
        Assert.StartsWith("/login?", response.Headers.Location!.ToString());
    }

    private static async Task AssertClosesAcceptedDecisionWindow(HttpResponseMessage response)
    {
        var html = await response.Content.ReadAsStringAsync();
        var script = Regex.Match(html, "<script>(.*?)</script>").Groups[1].Value;
        Assert.Equal("window.close();", script);
        var hash = Convert.ToBase64String(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(script)));
        var csp = response.Headers.GetValues("Content-Security-Policy").Single();
        Assert.Contains($"script-src 'sha256-{hash}'", csp);
        Assert.DoesNotContain("script-src 'unsafe-inline'", csp);
        Assert.Contains("frame-ancestors 'none'", csp);
        Assert.Contains("You can close this window.", html);
    }

    private static async Task<string> SeedAdmin(CoreHttpHarness harness)
    {
        var now = DateTimeOffset.UtcNow;
        var user = new HostUserRecord("admin", "admin@example.test", "Admin", "host.admin", false, now, now);
        var session = new AuthSessionRecord("operator-session", user.Id, now, now.AddHours(1), null, now, BrowserOrigin: "http://localhost");
        await harness.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new UserDirectoryState(1, [user], [], [], [session]));
        return session.Id;
    }
}
