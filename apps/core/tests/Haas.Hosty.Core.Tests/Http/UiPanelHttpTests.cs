using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed partial class UiPanelHttpTests
{
    [Fact]
    public async Task AssistantBindingIsProjectedPerPanelForAnUnrelatedApp()
    {
        await using var host = await Setup();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Panels = [
            new("/conversation", "web", "Discussion", "message-circle", "tool", AssistantKey: "conversation"),
            new("/reviews", "web", "Reviews", "git-pull-request", "reviews") ] } });
        using var client = await Client(host);
        var catalog = (await client.GetFromJsonAsync<UiPanelCatalog>("/api/internal/apps/consumer/ui/panels"))!;
        Assert.Equal("conversation", catalog.Panels.Single(p => p.Panel.PanelId == "tool").AssistantKey);
        Assert.Null(catalog.Panels.Single(p => p.Panel.PanelId == "reviews").AssistantKey);
    }

    [Fact]
    public async Task ComposerCapabilityFollowsDeclaredPanelAndResolvedInstallation()
    {
        await using var host = await Setup();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Panels = [
            new("/reports", "web", "Reports", "message-square", "reports", FeedbackComposer: true),
            new("/normal", "web", "Normal", "star", "normal") ] } });
        using var client = await Client(host);
        var catalog = (await client.GetFromJsonAsync<UiPanelCatalog>("/api/internal/apps/consumer/ui/panels"))!;
        var composer = Assert.Single(catalog.Panels, p => p.FeedbackComposer);
        Assert.Equal("target", composer.Panel.AppId);
        using var response = await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/panels/resolve", new UiPanelTarget(composer.Panel));
        response.EnsureSuccessStatusCode();
        Assert.True((await response.Content.ReadFromJsonAsync<UiResolvedPanel>())!.Surface!.FeedbackComposer);
        Assert.False(catalog.Panels.Single(p => p.Panel.PanelId == "normal").FeedbackComposer);
    }

    [Fact]
    public async Task OwnNavigationNeedsNoCatalogGrant_AndKeepsStableKeysAcrossLabels()
    {
        await using var host = await Setup();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Navigation = [
            new("Overview", "/", "web", "assets/home.svg"), new("People", "/people?sort=name#list", "web"),
            new("Duplicate", "/people?sort=name#list", "web") ] } });
        using var client = await Client(host, "target");
        var first = await client.GetFromJsonAsync<UiNavigationCatalog>("/api/internal/apps/target/ui/navigation");
        Assert.Equal(["Overview", "People"], first!.Entries.Select(e => e.Label));
        Assert.Equal("/people?sort=name#list", first.Entries[1].Route);
        Assert.NotNull(first.Entries[1].Origin);
        Assert.StartsWith("http", first.Entries[0].Icon);
        Assert.Equal(new Uri(first.Entries[0].StandaloneHref!).Authority, new Uri(first.Entries[0].Icon!).Authority);
        Assert.Contains("/api/apps/target/assets/assets/home.svg", first.Entries[0].Icon);
        Assert.Contains("installationId=", first.Entries[1].StandaloneHref);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/internal/apps/target/ui/panels")).StatusCode);
        var target = new UiNavigationTarget("target", first.InstallationId, first.Entries[1].Key);
        using var resolved = await client.PostAsJsonAsync("/api/internal/apps/target/ui/navigation/resolve", target);
        resolved.EnsureSuccessStatusCode();
        Assert.Equal(first.Entries[1].Route, (await resolved.Content.ReadFromJsonAsync<UiResolvedNavigation>())!.Surface!.Route);
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Navigation = [new("Members", "/people?sort=name#list", "web"), new("Home", "/", "web")] } });
        var changed = await client.GetFromJsonAsync<UiNavigationCatalog>("/api/internal/apps/target/ui/navigation");
        Assert.Equal(first.Entries[1].Key, changed!.Entries[0].Key);
        Assert.NotEqual(first.Revision, changed.Revision);
    }

    [Fact]
    public async Task NavigationResolutionRechecksHostGrantAssignmentAndInstallation()
    {
        await using var host = await Setup();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Navigation = [new("People", "/people", "web")] } });
        using var own = await Client(host, "target");
        var catalog = (await own.GetFromJsonAsync<UiNavigationCatalog>("/api/internal/apps/target/ui/navigation"))!;
        var target = new UiNavigationTarget("target", catalog.InstallationId, catalog.Entries[0].Key);
        using var client = await Client(host);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/navigation/resolve", target)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await own.PostAsJsonAsync("/api/internal/apps/target/ui/navigation/resolve", target with { AppId = "consumer" })).StatusCode);
        await apps.UpdateAppAsync("consumer", a => a with { GrantedCorePermissions = [] });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/navigation/resolve", target)).StatusCode);
        await apps.UpdateAppAsync("consumer", a => a with { GrantedCorePermissions = [CoreAppPermissions.ReadPanels] });
        await apps.UpdateAppAsync("target", a => a with { InstalledAt = a.InstalledAt.AddSeconds(1) });
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/navigation/resolve", target)).StatusCode);
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state => state with { Assignments = state.Assignments.Where(a => a.AppId != "target").ToArray() });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/navigation/resolve", target)).StatusCode);
    }

    [Fact]
    public async Task EmptyNavigationDoesNotInventPages_AndInvalidLegacyDestinationsCannotResolve()
    {
        await using var host = await Setup();
        using var client = await Client(host, "target");
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Navigation = [] } });
        var empty = await client.GetFromJsonAsync<UiNavigationCatalog>("/api/internal/apps/target/ui/navigation");
        Assert.Empty(empty!.Entries);
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Navigation = [new("Unsafe", "//foreign.test", "web")] } });
        var invalid = (await client.GetFromJsonAsync<UiNavigationCatalog>("/api/internal/apps/target/ui/navigation"))!;
        var entry = Assert.Single(invalid.Entries);
        Assert.Null(entry.Route); Assert.Null(entry.StandaloneHref); Assert.False(entry.Available);
        using var rejected = await client.PostAsJsonAsync("/api/internal/apps/target/ui/navigation/resolve", new UiNavigationTarget("target", invalid.InstallationId, entry.Key));
        Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
    }

    [Fact]
    public async Task CatalogUsesActorAssignmentsAndTargetGrants_AndResolveRechecksRevocation()
    {
        await using var host = await Setup();
        using var client = await Client(host);
        var catalog = await client.GetFromJsonAsync<JsonElement>("/api/internal/apps/consumer/ui/panels");
        var panel = Assert.Single(catalog.GetProperty("panels").EnumerateArray());
        Assert.Equal("target", panel.GetProperty("panel").GetProperty("appId").GetString());
        Assert.True(panel.GetProperty("framePolicy").GetProperty("microphone").GetBoolean());
        Assert.False(panel.GetProperty("framePolicy").GetProperty("popupEscape").GetBoolean());
        Assert.False(panel.GetProperty("canStart").GetBoolean());
        Assert.DoesNotContain("grantedCorePermissions", catalog.ToString());
        var target = await Target(host);
        using var opened = await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/panels/resolve", target);
        opened.EnsureSuccessStatusCode();
        var resolved = await opened.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("/panel/session-1", resolved.GetProperty("surface").GetProperty("route").GetString());
        Assert.Contains("installationId=", resolved.GetProperty("standaloneHref").GetString());
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.UpdateAsync(s => s with { Assignments = s.Assignments.Where(a => a.AppId != "target").ToArray() });
        using var denied = await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/panels/resolve", target);
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        var fresh = await client.GetFromJsonAsync<JsonElement>("/api/internal/apps/consumer/ui/panels");
        Assert.Empty(fresh.GetProperty("panels").EnumerateArray());
    }

    [Fact]
    public async Task BootstrapDoesNotNeedCatalogPermission_ButOnlyResolvesAnUnambiguousAuthorizedHost()
    {
        await using var host = await Setup();
        using var client = await Client(host, "target");
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var consumer = (await apps.GetAppAsync("consumer"))!;
        var origin = UiPanelService.Peer(consumer).Origins.First();
        var bootstrap = await client.GetFromJsonAsync<JsonElement>("/api/internal/apps/target/ui/bootstrap?parentOrigin=" + Uri.EscapeDataString(origin));
        Assert.False(bootstrap.GetProperty("canHost").GetBoolean());
        Assert.Equal((await apps.GetAppAsync("target"))!.DisplayName,
            bootstrap.GetProperty("app").GetProperty("displayName").GetString());
        Assert.Equal("target", bootstrap.GetProperty("app").GetProperty("appId").GetString());
        Assert.Equal("consumer", bootstrap.GetProperty("peer").GetProperty("appId").GetString());
        Assert.Equal("member", bootstrap.GetProperty("userId").GetString());
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/internal/apps/target/ui/panels")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/internal/apps/target/ui/bootstrap?parentOrigin=https%3A%2F%2Fforeign.test")).StatusCode);
        await apps.UpsertAppAsync(consumer with { Id = "collision" });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/internal/apps/target/ui/bootstrap?parentOrigin=" + Uri.EscapeDataString(origin))).StatusCode);
    }

    [Theory]
    [InlineData("assets/app.svg", "/api/apps/target/assets/assets/app.svg")]
    [InlineData("https://cdn.example.test/icon.svg", "https://cdn.example.test/icon.svg")]
    [InlineData(null, null)]
    public async Task BootstrapProjectsOnlyCallerDisplayMetadataWithoutCatalogAuthority(string? icon, string? expected)
    {
        await using var host = await Setup();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpdateAppAsync("target", app => app with {
            DisplayName = "Independent Application",
            CatalogMetadata = new(null, null, [], icon, [], null, null, null, null, null, null)
        });
        using var client = await Client(host, "target");
        var bootstrap = (await client.GetFromJsonAsync<UiBootstrap>("/api/internal/apps/target/ui/bootstrap"))!;
        Assert.Equal("Independent Application", bootstrap.App.DisplayName);
        Assert.Equal("target", bootstrap.App.AppId);
        if (expected is null) Assert.Null(bootstrap.App.IconUrl);
        else
        {
            var actual = new Uri(bootstrap.App.IconUrl!);
            if (expected.StartsWith("/", StringComparison.Ordinal))
            {
                Assert.Equal(bootstrap.CoreOrigin, actual.GetLeftPart(UriPartial.Authority));
                Assert.Equal(expected, actual.AbsolutePath);
            }
            else Assert.Equal(expected, actual.AbsoluteUri);
        }
        Assert.False(bootstrap.CanHost);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/internal/apps/target/ui/panels")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/internal/apps/consumer/ui/bootstrap")).StatusCode);
    }

    [Fact]
    public async Task AdminCanOpenOwnDeclaredSettingsOnAnotherEndpointWithoutCatalogAuthority()
    {
        await using var host = await Setup();
        await AddAdmin(host);
        const string route = "/configuration?tab=accounts#roles";
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpdateAppAsync("target", app => app with {
            Endpoints = [.. app.Endpoints, new("config", "http", "http://127.0.0.1:3104", true, Service: "config")],
            Ui = app.Ui! with { Settings = new(route, "config", null) }
        });
        using var member = await Client(host, "target");
        using var admin = await Client(host, "target", "admin");
        const string bootstrap = "/api/internal/apps/target/ui/bootstrap";
        Assert.Null((await member.GetFromJsonAsync<UiBootstrap>(bootstrap))!.SettingsHref);
        var result = (await admin.GetFromJsonAsync<UiBootstrap>(bootstrap))!;
        Assert.False(result.CanHost);
        var href = Assert.IsType<string>(result.SettingsHref);

        using var browser = host.CreateClient();
        browser.BaseAddress = new Uri(result.CoreOrigin);
        Assert.StartsWith("/login?returnTo=", (await browser.GetAsync(href)).Headers.Location!.OriginalString);
        await BrowserAuthorityFixture.Grant(host, "target", "admin");
        browser.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");
        var opened = await browser.GetAsync(href);
        Assert.Equal(HttpStatusCode.Redirect, opened.StatusCode);
        Assert.Equal(3104, opened.Headers.Location!.Port);
        var shellSurface = AppSummary.From((await apps.GetAppAsync("target"))!).SettingsSurface!;
        var shellUrl = new Uri(shellSurface.EmbeddedUrl!);
        Assert.Equal(route, shellUrl.PathAndQuery + shellUrl.Fragment);
        Assert.Equal(shellUrl.Authority, opened.Headers.Location.Authority);
        Assert.Equal("/configuration?tab=accounts&hosty_launch=standalone#roles",
            opened.Headers.Location.PathAndQuery + opened.Headers.Location.Fragment);

        await BrowserAuthorityFixture.Grant(host, "target", "member");
        Assert.Equal(HttpStatusCode.Forbidden, (await browser.GetAsync(href)).StatusCode);
    }

    [Fact]
    public async Task SettingsLinkRechecksTheExactDeclarationAndAvailabilityDespiteOverlappingEntryPage()
    {
        await using var host = await Setup();
        await AddAdmin(host);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        using var admin = await Client(host, "target", "admin");
        const string bootstrap = "/api/internal/apps/target/ui/bootstrap";
        Assert.Null((await admin.GetFromJsonAsync<UiBootstrap>(bootstrap))!.SettingsHref);
        await apps.UpdateAppAsync("target", app => app with { Ui = app.Ui! with { Settings = new("/options", "web", null) } });
        var href = Assert.IsType<string>((await admin.GetFromJsonAsync<UiBootstrap>(bootstrap))!.SettingsHref);
        using var browser = host.CreateClient();
        browser.BaseAddress = new Uri("http://localhost:7070");
        await BrowserAuthorityFixture.Grant(host, "target", "admin");
        browser.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");

        await apps.UpdateAppAsync("target", app => app with { RuntimeState = "stopped" });
        Assert.Null((await admin.GetFromJsonAsync<UiBootstrap>(bootstrap))!.SettingsHref);
        Assert.Equal(HttpStatusCode.Conflict, (await browser.GetAsync(href)).StatusCode);
        await apps.UpdateAppAsync("target", app => app with {
            RuntimeState = "running", Ui = app.Ui! with { Settings = new("/new-options", "web", null) }
        });
        Assert.Equal(HttpStatusCode.Conflict, (await browser.GetAsync(href)).StatusCode);
        await apps.UpdateAppAsync("target", app => app with { Ui = app.Ui! with { Settings = new("//foreign.test", "web", null) } });
        Assert.Null((await admin.GetFromJsonAsync<UiBootstrap>(bootstrap))!.SettingsHref);
    }

    [Fact]
    public async Task OwnIconRequiresServiceAndCurrentUserWithoutCoreBrowserCookie()
    {
        await using var host = await Setup();
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        await apps.UpdateAppAsync("target", a => a with { CatalogMetadata = new(null, null, [], "assets/icon.svg", [], null, null, null, null, null, null) });
        var icon = Path.Combine(paths.AppsRoot, "target", "assets", "icon.svg");
        Directory.CreateDirectory(Path.GetDirectoryName(icon)!);
        await File.WriteAllTextAsync(icon, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
        using var client = await Client(host, "target");
        using var response = await client.GetAsync("/api/internal/apps/target/ui/icon");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("image/svg+xml", response.Content.Headers.ContentType!.MediaType);
        Assert.Contains("sandbox", response.Headers.GetValues("Content-Security-Policy").Single());
        Assert.Equal(await File.ReadAllTextAsync(icon), await response.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/apps/target/assets/assets/icon.svg")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/internal/apps/consumer/ui/icon")).StatusCode);
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(s => s with { Assignments = s.Assignments.Where(a => a.AppId != "target").ToArray() });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/internal/apps/target/ui/icon")).StatusCode);
    }

    [Fact]
    public async Task UiRequiresOwnServiceAndUserGrant_AndHostGrantRevocationIsImmediate()
    {
        await using var host = await Setup();
        using var client = await Client(host);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/internal/apps/target/ui/bootstrap")).StatusCode);
        var credential = client.DefaultRequestHeaders.GetValues("X-Hosty-User-Token").Single();
        client.DefaultRequestHeaders.Remove("X-Hosty-User-Token");
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/internal/apps/consumer/ui/bootstrap")).StatusCode);
        client.DefaultRequestHeaders.Add("X-Hosty-User-Token", credential);
        await host.Services.GetRequiredService<AppRegistryStore>().UpdateAppAsync("consumer", a => a with { GrantedCorePermissions = [] });
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/internal/apps/consumer/ui/panels")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/internal/apps/consumer/ui/bootstrap")).StatusCode);
    }

    [Fact]
    public async Task TargetsSurvivePresentationUpdatesButNotReinstall_AndLegacyDuplicatesCoalesce()
    {
        await using var host = await Setup();
        using var client = await Client(host);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var target = await Target(host);
        await apps.UpdateAppAsync("target", a => a with { Ui = a.Ui! with { Panels = [
            new("/other", "web", "Other"), new("/panel", "web", "New label", "star", "tool"),
            new("/other", "web", "Same legacy route") ] } });
        using var success = await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/panels/resolve", target);
        success.EnsureSuccessStatusCode();
        var catalog = await client.GetFromJsonAsync<JsonElement>("/api/internal/apps/consumer/ui/panels");
        Assert.Equal(2, catalog.GetProperty("panels").GetArrayLength());
        await apps.UpdateAppAsync("target", a => a with { InstalledAt = a.InstalledAt.AddSeconds(1) });
        using var changed = await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/panels/resolve", target);
        Assert.Equal(HttpStatusCode.Conflict, changed.StatusCode);
        Assert.Equal("installation_changed", (await changed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
    }

    [Theory]
    [InlineData("healthy", true, "running")]
    [InlineData("unhealthy", true, "degraded")]
    [InlineData("starting", false, "unavailable")]
    public async Task PanelUsesItsOwnServiceReadinessDuringAPartialOutage(string health, bool available, string state)
    {
        await using var host = await Setup();
        using var client = await Client(host);
        await host.Services.GetRequiredService<AppRegistryStore>().UpdateAppAsync("target", a => a with {
            RuntimeState = "unknown", Endpoints = [a.Endpoints[0] with { Service = "web" }],
            Health = new("degraded", [new("web", "running", health), new("sidecar", "exited", null)], DateTimeOffset.UtcNow)
        });
        var catalog = await client.GetFromJsonAsync<JsonElement>("/api/internal/apps/consumer/ui/panels");
        var panel = Assert.Single(catalog.GetProperty("panels").EnumerateArray());
        Assert.Equal(available, panel.GetProperty("available").GetBoolean());
        Assert.Equal(state, panel.GetProperty("state").GetString());
    }

    [Theory]
    [InlineData("/panel-other")]
    [InlineData("/panel/../admin")]
    [InlineData("/panel/%2e%2e/admin")]
    [InlineData("/panel/%255c")]
    [InlineData("//foreign.test/")]
    public async Task ResolutionRejectsUndeclaredAndAmbiguousRoutes(string route)
    {
        await using var host = await Setup();
        using var client = await Client(host);
        using var response = await client.PostAsJsonAsync("/api/internal/apps/consumer/ui/panels/resolve", (await Target(host)) with { Route = route });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task SeparateOpenKeepsItsInstallationThroughLoginAndRefusesReinstall()
    {
        await using var host = await Setup();
        using var client = host.CreateClient();
        client.BaseAddress = new Uri("http://localhost:7070");
        var target = await Target(host);
        var link = UiPanelService.BuildOpenUrl(client.BaseAddress.GetLeftPart(UriPartial.Authority), "target", target.Panel.InstallationId, "web", target.Route!);
        using var login = await client.GetAsync(link);
        Assert.StartsWith("/login?returnTo=", login.Headers.Location!.OriginalString);
        await BrowserAuthorityFixture.Grant(host, "consumer", "member");
        client.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");
        using var opened = await client.GetAsync(link);
        Assert.Equal(HttpStatusCode.Redirect, opened.StatusCode);
        Assert.Equal("/panel/session-1", opened.Headers.Location!.AbsolutePath);
        Assert.Contains("hosty_launch=standalone", opened.Headers.Location.Query);
        await host.Services.GetRequiredService<AppRegistryStore>().UpdateAppAsync("target", a => a with { InstalledAt = a.InstalledAt.AddSeconds(1) });
        using var changed = await client.GetAsync(link);
        Assert.Equal(HttpStatusCode.Conflict, changed.StatusCode);
        Assert.Null(changed.Headers.Location);
    }

    [Theory]
    [InlineData("/panel/session-1", "unknown", "running", "healthy", true)]
    [InlineData("/navigation/session-1", "unknown", "running", "healthy", true)]
    [InlineData("/entry/session-1", "unknown", "running", "healthy", true)]
    [InlineData("/panel/session-1", "unknown", "running", "unhealthy", true)]
    [InlineData("/panel/session-1", "running", "exited", null, false)]
    [InlineData("/panel/session-1", "running", "running", "starting", false)]
    [InlineData("/panel/session-1", "starting", "running", "healthy", false)]
    [InlineData("/panel/session-1", "stopping", "running", "healthy", false)]
    public async Task SeparateOpenUsesTheMatchedSurfaceServiceReadiness(string route, string runtime,
        string serviceStatus, string? serviceHealth, bool available)
    {
        await using var host = await Setup();
        using var client = host.CreateClient();
        client.BaseAddress = new Uri("http://localhost:7070");
        await BrowserAuthorityFixture.Grant(host, "consumer", "member");
        client.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");
        await host.Services.GetRequiredService<AppRegistryStore>().UpdateAppAsync("target", a => a with {
            RuntimeState = runtime, Endpoints = [a.Endpoints[0] with { Service = "web" }],
            Health = new("degraded", [new("web", serviceStatus, serviceHealth), new("sidecar", "exited", null)], DateTimeOffset.UtcNow),
            Ui = a.Ui! with { EntryPath = "/entry", Navigation = [new("Navigation", "/navigation", "web")] }
        });
        var target = await Target(host);
        var link = UiPanelService.BuildOpenUrl(client.BaseAddress.GetLeftPart(UriPartial.Authority),
            "target", target.Panel.InstallationId, "web", route);
        using var opened = await client.GetAsync(link);
        Assert.Equal(available ? HttpStatusCode.Redirect : HttpStatusCode.Conflict, opened.StatusCode);
        if (available)
        {
            Assert.Equal(route, opened.Headers.Location!.AbsolutePath);
            Assert.Contains("hosty_launch=standalone", opened.Headers.Location.Query);
        }
        else Assert.Null(opened.Headers.Location);
    }

    [Theory]
    [InlineData("/panel")]
    [InlineData("/navigation")]
    [InlineData("/entry")]
    public async Task SeparateOpen_WithQueryAndFragment_PreservesRouteThroughLogin(string path)
    {
        await using var host = await Setup();
        await host.Services.GetRequiredService<AppRegistryStore>().UpdateAppAsync("target", a => a with {
            Ui = a.Ui! with { EntryPath = "/entry", Navigation = [new("Navigation", "/navigation", "web")] }
        });
        using var client = host.CreateClient();
        client.BaseAddress = new Uri("http://localhost:7070");
        var route = path + "?session=one%20two#turn%2F3";
        var target = (await Target(host)) with { Route = route };
        var link = UiPanelService.BuildOpenUrl(client.BaseAddress.GetLeftPart(UriPartial.Authority),
            "target", target.Panel.InstallationId, "web", route);
        if (path == "/panel")
        {
            using var consumer = await Client(host);
            using var response = await consumer.PostAsJsonAsync("/api/internal/apps/consumer/ui/panels/resolve", target);
            response.EnsureSuccessStatusCode();
            var resolved = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(route, resolved.GetProperty("surface").GetProperty("route").GetString());
            link = resolved.GetProperty("standaloneHref").GetString()!;
        }
        using var login = await client.GetAsync(link);
        Assert.Equal(HttpStatusCode.Redirect, login.StatusCode);
        var returnTo = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(login.Headers.Location!.OriginalString.Split('?', 2)[1])["returnTo"].ToString();
        Assert.Equal(new Uri(link).PathAndQuery, returnTo);
        await BrowserAuthorityFixture.Grant(host, "consumer", "member");
        client.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");
        using var opened = await client.GetAsync(returnTo);
        Assert.Equal(HttpStatusCode.Redirect, opened.StatusCode);
        var destination = opened.Headers.Location!;
        Assert.Equal("http://atargetz.hosty.localhost:3102", destination.GetLeftPart(UriPartial.Authority));
        Assert.Equal(path, destination.AbsolutePath);
        var query = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(destination.Query);
        Assert.Equal("one two", query["session"].ToString());
        Assert.Equal("standalone", query["hosty_launch"].ToString());
        Assert.Equal("#turn%2F3", destination.Fragment);
    }

    [Theory]
    [InlineData("hosty_launch=embedded")]
    [InlineData("hosty_launch=native")]
    [InlineData("hosty_launch=embedded&hosty_launch=native")]
    [InlineData("hosty%5Flaunch=embedded&hosty_launch=native")]
    public async Task SeparateOpen_ReplacesExistingLaunchModeWithoutChangingAppQuery(string launchQuery)
    {
        await using var host = await Setup();
        using var client = host.CreateClient();
        client.BaseAddress = new Uri("http://localhost:7070");
        await BrowserAuthorityFixture.Grant(host, "consumer", "member");
        client.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");
        var target = await Target(host);
        var route = $"/panel?session=one%20two&{launchQuery}&Session=other&session=three+four#turn%2F3";
        var link = UiPanelService.BuildOpenUrl(client.BaseAddress.GetLeftPart(UriPartial.Authority),
            "target", target.Panel.InstallationId, "web", route);
        using var opened = await client.GetAsync(link);
        Assert.Equal(HttpStatusCode.Redirect, opened.StatusCode);
        Assert.Equal("?session=one%20two&Session=other&session=three+four&hosty_launch=standalone", opened.Headers.Location!.Query);
        Assert.Equal("#turn%2F3", opened.Headers.Location.Fragment);
    }

    private static async Task<UiPanelTarget> Target(CoreHttpHarness host)
        => new(new("target", PanelIdentity.Installation((await host.Services.GetRequiredService<AppRegistryStore>().GetAppAsync("target"))!), "tool"), "/panel/session-1");

    private static async Task AddAdmin(CoreHttpHarness host)
    {
        var now = DateTimeOffset.UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state => state with {
            Users = [.. state.Users, new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)]
        });
    }

    private static async Task<HttpClient> Client(CoreHttpHarness host, string appId = "consumer", string userId = "member")
    {
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(appId));
        var token = await host.Services.GetRequiredService<AppIdentityService>().CreateLaunchTokenAsync(appId, userId);
        client.DefaultRequestHeaders.Add("X-Hosty-User-Token", token.AccessToken);
        return client;
    }

    private static async Task<CoreHttpHarness> Setup(IClock? clock = null)
    {
        var host = await CoreHttpHarness.StartAsync(clock);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var now = DateTimeOffset.UtcNow;
        AppRecord App(string id, int port) => new(id, id, null, "1.0.0", "runtime", false, "installed", null, null,
            "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(),
            [], [], [new("web", "http", $"http://127.0.0.1:{port}", true)], now, now,
            Ui: new(null, null, "web", "/", []));
        await apps.UpsertAppAsync(App("consumer", 3101) with { GrantedCorePermissions = [CoreAppPermissions.ReadPanels, CoreAppPermissions.Install] });
        await apps.UpsertAppAsync(App("target", 3102) with { GrantedCorePermissions = [CoreAppPermissions.SpeechProviders],
            Ui = new(null, null, "web", "/", [], Panels: [new("/panel", "web", "Tool", "bot", "tool")]) });
        await apps.UpsertAppAsync(App("hidden", 3103) with { Ui = new(null, null, "web", "/", [], Panels: [new("/", "web", "Hidden")]) });
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("member", "member@example.test", "Member", "host.user", false, now, now)], [],
            [new("consumer", "member", now), new("target", "member", now)], []));
        return host;
    }
}
