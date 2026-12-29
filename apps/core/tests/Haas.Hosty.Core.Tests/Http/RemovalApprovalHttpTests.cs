using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class RemovalApprovalHttpTests
{
    private const string Target = "example.target";
    private const string Caller = "example.market";
    private const string Internal = "/api/internal/apps/example.market/installations";

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DirectAppRemoval_IsForbidden_RegardlessOfCleanupFlags(bool destructive)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        using var response = await app.PostAsJsonAsync($"/api/apps/{Target}/remove", Options(destructive));
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Contains("app_operation_forbidden", await response.Content.ReadAsStringAsync());
        await AssertIntact(host);
    }

    [Theory]
    [InlineData(Internal, false)]
    [InlineData(Internal, true)]
    [InlineData("/api/installations", true)]
    public async Task Removal_RequiresCoreDecision_AndUsesOnlyFrozenOptions(string route, bool destructive)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, route, destructive);
        // Neither the submit JSON nor decision form may replace the reviewed target or flags.
        (await app.PostAsJsonAsync($"{route}/{id}/submit", new {
            removeAppId = Caller, removalOptions = Options(!destructive), deleteData = !destructive,
        })).EnsureSuccessStatusCode();
        await AssertIntact(host);
        using var browser = Browser(host);
        var html = await browser.GetStringAsync($"/install/confirm/{id}");
        Assert.Contains("Remove app · Step 1 of 2", WebUtility.HtmlDecode(html));
        Assert.Contains(Target, html);
        Assert.Contains("&lt;Target&gt;", html);
        Assert.DoesNotContain("<Target>", html);
        // Even a caller requesting every granular flag cannot opt the user into deleting the folder.
        Assert.Contains("type=checkbox name=deleteAll value=true>", html);
        foreach (var name in new[] { "deleteData", "deleteBackups", "deleteSource" })
            Assert.DoesNotContain($"name={name}", html);
        Assert.Contains("type=checkbox name=ignoreRuntimeErrors value=true>", html);
        Assert.Contains("Runtime state is deleted.", html);
        var nonce = Nonce(html);
        using var wrongOrigin = await Decide(browser, id, nonce, "approve", "http://market.example");
        Assert.Equal(HttpStatusCode.Forbidden, wrongOrigin.StatusCode);
        using var wrongNonce = await Decide(browser, id, "invalid", "approve");
        Assert.False(wrongNonce.IsSuccessStatusCode);
        await AssertIntact(host);
        using var accepted = await Decide(browser, id, nonce, "approve");
        accepted.EnsureSuccessStatusCode();
        Assert.Equal("succeeded", await Wait(host, id));
        Assert.Null(await Apps(host).GetAppAsync(Target));
        Assert.NotNull(await Apps(host).GetAppAsync(Caller));
        foreach (var file in DataFiles(host)) Assert.Equal(!destructive, File.Exists(file));
        Assert.True(File.Exists(ExtraFile(host)));
        using var replay = await Decide(browser, id, nonce, "approve");
        Assert.Equal(HttpStatusCode.Conflict, replay.StatusCode);
    }

    [Theory]
    [InlineData("deny")]
    [InlineData("reinstall")]
    [InlineData("missing")]
    [InlineData("grant-revoked")]
    [InlineData("session-revoked")]
    public async Task DeniedOrStaleRequest_CannotDeleteData(string change)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, true);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var nonce = Nonce(await browser.GetStringAsync($"/install/confirm/{id}"));
        if (change == "reinstall")
            await Apps(host).UpsertAppAsync((await Apps(host).GetAppAsync(Target))! with { InstalledAt = DateTimeOffset.UtcNow.AddDays(1) });
        if (change == "missing")
            File.Delete(Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().AppsRoot, Target, "state.json"));
        if (change == "grant-revoked")
            await Apps(host).UpsertAppAsync((await Apps(host).GetAppAsync(Caller))! with { GrantedCorePermissions = [] });
        if (change == "session-revoked")
            await host.Services.GetRequiredService<AppSessionGrantStore>().RevokeByAuthorizingSessionAsync("operator", DateTimeOffset.UtcNow);
        using var decision = await Decide(browser, id, nonce, change == "deny" ? "deny" : "approve");
        decision.EnsureSuccessStatusCode();
        Assert.Equal(change == "deny" ? "denied" : "failed", await Wait(host, id));
        foreach (var file in DataFiles(host)) Assert.True(File.Exists(file), file);
        if (change != "missing") Assert.NotNull(await Apps(host).GetAppAsync(Target));
    }

    [Fact]
    public async Task Preparation_RequiresInstallPermission_ExistingTarget_AndSingleOperation()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        using var combined = await app.PostAsJsonAsync(Internal, new { removeAppId = Target, updateAppId = Caller });
        Assert.Contains("removal_request_invalid", await combined.Content.ReadAsStringAsync());
        using var missing = await app.PostAsJsonAsync(Internal, new { removeAppId = "absent.app" });
        Assert.False(missing.IsSuccessStatusCode);
        await Apps(host).UpsertAppAsync((await Apps(host).GetAppAsync(Caller))! with { GrantedCorePermissions = [] });
        using var forbidden = await app.PostAsJsonAsync(Internal, new { removeAppId = Target });
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        await AssertIntact(host);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TrustedOperator_CanStillRemoveDirectly(bool control)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        using var client = host.CreateClient();
        if (control) client.DefaultRequestHeaders.Add("X-Hosty-Control-Secret", host.Services.GetRequiredService<ControlSecret>().Value);
        else client.DefaultRequestHeaders.Authorization = new("Bearer", "operator");
        var route = $"{(control ? "/control/v1" : "/api")}/apps/{Target}/remove";
        (await client.PostAsJsonAsync(route, Options(false))).EnsureSuccessStatusCode();
        Assert.Null(await Apps(host).GetAppAsync(Target));
        foreach (var file in DataFiles(host)) Assert.True(File.Exists(file));
        // Operator cleanup of retained data remains possible after the app is absent.
        (await client.PostAsJsonAsync(route, Options(true))).EnsureSuccessStatusCode();
        foreach (var file in DataFiles(host)) Assert.False(File.Exists(file));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task FullRemoval_WarnsAboutUncommittedChangesAndAllowsConfirmation(bool hasCommit)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var source = host.Services.GetRequiredService<CoreDataPaths>().ResolveManagedCheckoutPath(Target);
        await DevelopmentWorkspaceService.Git(source, ["init"], default);
        if (hasCommit)
        {
            await DevelopmentWorkspaceService.Git(source, ["add", "keep.txt"], default);
            await DevelopmentWorkspaceService.Git(source,
                ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial"], default);
            await File.WriteAllTextAsync(Path.Combine(source, "keep.txt"), "unsaved draft");
        }
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var original = await browser.GetStringAsync($"/install/confirm/{id}");
        Assert.DoesNotContain("permanently delete uncommitted changes", original);
        using var changed = await DecideChoices(browser, id, original, "removal-options", deleteAll: true);
        var review = await AssertRemovalForm(changed, "Removing app…");
        Assert.Contains("permanently delete uncommitted changes", review);
        Assert.Contains("Confirm removal", review);
        Assert.True(Directory.Exists(source));

        using var confirmed = await DecideChoices(browser, id, review, "approve", deleteAll: true);
        confirmed.EnsureSuccessStatusCode();
        Assert.Equal("succeeded", await Wait(host, id));
        Assert.False(Directory.Exists(source));
        Assert.Null(await Apps(host).GetAppAsync(Target));
    }

    [Fact]
    public async Task RemovalReview_ShowsNoGitSourceAndRefusesEditsAfterConfirmation()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var original = await browser.GetStringAsync($"/install/confirm/{id}");
        using var changed = await DecideChoices(browser, id, original, "removal-options", deleteAll: true);
        var html = await changed.Content.ReadAsStringAsync();
        Assert.Contains("Source and workspace state", html);
        Assert.Contains("No Git history", html);
        var source = host.Services.GetRequiredService<CoreDataPaths>().ResolveManagedCheckoutPath(Target);
        await File.WriteAllTextAsync(Path.Combine(source, "keep.txt"), "changed after review");
        (await DecideChoices(browser, id, html, "approve", deleteAll: true)).EnsureSuccessStatusCode();
        Assert.Equal("failed", await Wait(host, id));
        Assert.Equal("changed after review", await File.ReadAllTextAsync(Path.Combine(source, "keep.txt")));
        Assert.NotNull(await Apps(host).GetAppAsync(Target));
        using var repeated = await Decide(browser, id, Nonce(html), "approve");
        Assert.Equal(HttpStatusCode.Conflict, repeated.StatusCode);
    }

    [Theory]
    [InlineData("approve", false, false)]
    [InlineData("approve", true, false)]
    [InlineData("removal-options", false, false)]
    [InlineData("removal-options", true, false)]
    [InlineData("removal-options", false, true)]
    public async Task CoreCleanupChoices_RequireNewReviewBeforeExecution(string decision, bool deleteAll, bool callerRequestedCleanup)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, callerRequestedCleanup);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        Task<HttpResponseMessage> Submit(string html, string action) => DecideChoices(browser, id, html, action, deleteAll);
        using var page = await browser.GetAsync($"/install/confirm/{id}");
        var original = await AssertRemovalForm(page, "Reviewing choices…");
        Assert.Contains("value=removal-options", original);
        Assert.Contains("Continue", original);
        Assert.DoesNotContain("value=approve", original);
        Assert.DoesNotContain("Review cleanup choices", original);
        var advanced = Regex.Match(original, @"<details>\s*<summary>Advanced options</summary>.*?</details>", RegexOptions.Singleline).Value;
        Assert.Contains("name=ignoreRuntimeErrors", advanced);
        Assert.Single(Regex.Matches(original.Replace(advanced, ""), "<input type=checkbox"));
        Assert.Contains("type=checkbox name=deleteAll value=true>", original);
        Assert.Contains("Delete all app data", original);
        Assert.DoesNotContain("name=deleteRuntimeState", original);
        using var changed = await Submit(original, decision);
        var review = await AssertRemovalForm(changed, "Removing app…");
        Assert.Contains("value=approve", review);
        Assert.Contains("Confirm removal", review);
        Assert.DoesNotContain("<input type=checkbox", review);
        Assert.DoesNotContain("value=removal-options", review);
        Assert.Equal(deleteAll, review.Contains("type=hidden name=deleteAll value=true"));
        Assert.Equal(deleteAll, review.Contains("This cannot be undone"));
        Assert.NotEqual(Nonce(original), Nonce(review));
        Assert.Equal("pending", host.Services.GetRequiredService<InstallationApprovalStore>().Get(id).Status);
        await AssertIntact(host);
        using var stale = await Submit(original, "approve");
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        using var confirmed = await Submit(review, "approve");
        confirmed.EnsureSuccessStatusCode();
        Assert.Equal("succeeded", await Wait(host, id));
        Assert.Null(await Apps(host).GetAppAsync(Target));
        using var replay = await Submit(review, "approve");
        Assert.Equal(HttpStatusCode.Conflict, replay.StatusCode);
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        foreach (var file in DataFiles(host).Append(ExtraFile(host))) Assert.Equal(!deleteAll, File.Exists(file));
        Assert.Equal(!deleteAll, Directory.Exists(Path.Combine(paths.AppsRoot, Target)));
    }

    [Fact]
    public async Task RemovalWithoutManagedSource_OmitsCheckoutFromBothSteps()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host, withSource: false);
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var original = await browser.GetStringAsync($"/install/confirm/{id}");
        Assert.DoesNotContain("source checkout", original, StringComparison.OrdinalIgnoreCase);
        using var changed = await DecideChoices(browser, id, original, "removal-options", deleteAll: true);
        var review = await AssertRemovalForm(changed, "Removing app…");
        Assert.Contains("Confirm removal", review);
        Assert.DoesNotContain("source checkout", review, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task FullRemoval_RequiresConfirmationOfTheExactFolderDecision()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, true);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var original = await browser.GetStringAsync($"/install/confirm/{id}");
        var entry = host.Services.GetRequiredService<InstallationApprovalStore>().Get(id);
        var granular = entry.RemovalPlan!;
        Assert.False(granular.Options.DeleteAppDirectory);
        using var changed = await DecideChoices(browser, id, original, "removal-options", deleteAll: true);
        var review = await changed.Content.ReadAsStringAsync();
        Assert.Contains("apps/example.target", review);
        Assert.Contains("Local source checkout", review);
        Assert.True(entry.RemovalPlan!.Options.DeleteAppDirectory);
        Assert.NotEqual(granular.DecisionDigest, entry.RemovalPlan.DecisionDigest);
        using var forged = await Decide(browser, id, Nonce(review), "approve");
        Assert.Equal(HttpStatusCode.Conflict, forged.StatusCode);
        await AssertIntact(host);
    }

    [Fact]
    public async Task EditingReviewedRemoval_PreservesSelectionsAndInvalidatesConfirmation()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var path = $"/install/confirm/{id}";
        var original = await browser.GetStringAsync(path);
        using var changed = await DecideChoices(browser, id, original, "removal-options", deleteAll: true);
        var review = await changed.Content.ReadAsStringAsync();
        Assert.Contains($"href=\"{path}\"", review);
        Assert.Contains("Edit choices", review);
        var edit = await browser.GetStringAsync(path);
        Assert.Contains("name=deleteAll value=true checked", edit);
        Assert.DoesNotContain("value=approve", edit);
        using var stale = await DecideChoices(browser, id, review, "approve", deleteAll: true);
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        using var again = await DecideChoices(browser, id, edit, "approve", deleteAll: true);
        var updated = await again.Content.ReadAsStringAsync();
        Assert.Contains("Confirm removal", updated);
        using var cancel = await DecideChoices(browser, id, updated, "deny", deleteAll: true);
        cancel.EnsureSuccessStatusCode();
        Assert.Equal("denied", await Wait(host, id));
        using var replay = await DecideChoices(browser, id, updated, "approve", deleteAll: true);
        Assert.Equal(HttpStatusCode.Conflict, replay.StatusCode);
        await AssertIntact(host);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("Could not stop <service>")]
    public async Task ExecutingRemoval_RefreshesUntilSuccessOrReadableFailure(string? error)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var path = $"/install/confirm/{id}";
        // Hold the real store in the executing state without racing a fast background removal.
        var store = host.Services.GetRequiredService<InstallationApprovalStore>();
        var entry = store.Get(id);
        store.Decide(entry, Nonce(await browser.GetStringAsync(path)), "operator", true);
        using var running = await browser.GetAsync(path);
        var progress = await running.Content.ReadAsStringAsync();
        Assert.Contains("Removing app…", WebUtility.HtmlDecode(progress));
        Assert.Contains("spinner", progress);
        Assert.Contains(path, running.Headers.GetValues("Refresh").Single());
        Assert.DoesNotContain("<form", progress);
        Assert.DoesNotContain("window.close()", progress);
        store.Complete(entry, error);
        using var result = await browser.GetAsync(path);
        var html = await result.Content.ReadAsStringAsync();
        Assert.False(result.Headers.Contains("Refresh"));
        Assert.Equal(error is null, html.Contains("window.close()"));
        if (error is not null) Assert.Contains(WebUtility.HtmlEncode(error), html);
    }

    [Theory]
    [InlineData("digest")]
    [InlineData("origin")]
    [InlineData("reinstall")]
    [InlineData("deleteAll")]
    [InlineData("deleteData")]
    [InlineData("deleteBackups")]
    [InlineData("deleteSource")]
    public async Task CleanupChoiceChanges_RejectStaleOrUntrustedForms(string change)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var review = await browser.GetStringAsync($"/install/confirm/{id}");
        if (change == "reinstall")
            await Apps(host).UpsertAppAsync((await Apps(host).GetAppAsync(Target))! with { InstalledAt = DateTimeOffset.UtcNow.AddDays(1) });
        using var response = await DecideChoices(browser, id, review, "removal-options", deleteAll: true,
            digest: change == "digest" ? "forged" : null,
            origin: change == "origin" ? "http://market.example" : "http://localhost",
            extraChoice: change.StartsWith("delete", StringComparison.Ordinal) ? change : null);
        Assert.Equal(change == "origin" ? HttpStatusCode.Forbidden : HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal("pending", host.Services.GetRequiredService<InstallationApprovalStore>().Get(id).Status);
        await AssertIntact(host);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("false")]
    [InlineData("true")]
    public async Task MalformedRemovalMarker_CannotApproveFrozenOptions(string? marker)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, true);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var path = $"/install/confirm/{id}";
        var html = await browser.GetStringAsync(path);
        var values = new List<KeyValuePair<string, string>> {
            new("nonce", Nonce(html)), new("decision", "approve"), new("removalDigest", "invalid"),
        };
        if (marker is not null) values.Add(new("removalOptions", marker));
        if (marker == "true") values.Add(new("removalOptions", marker));
        using var result = await browser.SendAsync(new HttpRequestMessage(HttpMethod.Post, path) {
            Content = new FormUrlEncodedContent(values), Headers = { { "Origin", "http://localhost" } },
        });
        Assert.Equal(HttpStatusCode.Conflict, result.StatusCode);
        await AssertIntact(host);
    }

    [Fact]
    public async Task CleanupChoices_CancelDoesNotApplyEditsOrDeleteFiles()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var review = await browser.GetStringAsync($"/install/confirm/{id}");
        (await DecideChoices(browser, id, review, "deny", deleteAll: true)).EnsureSuccessStatusCode();
        Assert.Equal("denied", await Wait(host, id));
        await AssertIntact(host);
    }

    [Fact]
    public async Task FullRemovalAndIgnoredRuntimeErrors_CannotBeApprovedTogether()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        var id = await Prepare(app, Internal, false);
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var original = await browser.GetStringAsync($"/install/confirm/{id}");
        using var changed = await DecideChoices(browser, id, original, "removal-options", deleteAll: true, ignoreRuntimeErrors: true);
        changed.EnsureSuccessStatusCode();
        var review = await changed.Content.ReadAsStringAsync();
        Assert.Contains("Full removal requires a successful runtime shutdown.", review);
        Assert.Contains("<details open>", review);
        Assert.Contains("name=ignoreRuntimeErrors value=true checked", review);
        Assert.Contains("value=removal-options", review);
        Assert.DoesNotContain("value=approve", review);
        using var forged = await DecideChoices(browser, id, review, "approve", deleteAll: true, ignoreRuntimeErrors: true);
        forged.EnsureSuccessStatusCode();
        Assert.DoesNotContain("value=approve", await forged.Content.ReadAsStringAsync());
        Assert.Equal("pending", host.Services.GetRequiredService<InstallationApprovalStore>().Get(id).Status);
        await AssertIntact(host);
    }

    [Fact]
    public async Task ExplicitLegacyRuntimeStateChoice_IsPreservedWhenCoreEditsCleanup()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        using var app = await Setup(host);
        using var prepared = await app.PostAsJsonAsync(Internal, new { removeAppId = Target,
            removalOptions = new { deleteRuntimeState = false } });
        prepared.EnsureSuccessStatusCode();
        var id = JsonDocument.Parse(await prepared.Content.ReadAsStringAsync()).RootElement.GetProperty("id").GetString()!;
        (await app.PostAsJsonAsync($"{Internal}/{id}/submit", new { })).EnsureSuccessStatusCode();
        using var browser = Browser(host);
        var original = await browser.GetStringAsync($"/install/confirm/{id}");
        Assert.Contains("Runtime state is kept for this request.", original);
        Assert.DoesNotContain("name=deleteAll", original);
        using var forged = await DecideChoices(browser, id, original, "removal-options", deleteAll: true);
        Assert.Equal(HttpStatusCode.Conflict, forged.StatusCode);
        using var changed = await DecideChoices(browser, id, original, "removal-options");
        changed.EnsureSuccessStatusCode();
        var review = await changed.Content.ReadAsStringAsync();
        Assert.Contains("Runtime state is kept for this request.", review);
        Assert.DoesNotContain("name=deleteAll", review);
        Assert.False(host.Services.GetRequiredService<InstallationApprovalStore>().Get(id).RemovalPlan!.Options.DeleteRuntimeState);
        (await DecideChoices(browser, id, review, "approve")).EnsureSuccessStatusCode();
        Assert.Equal("succeeded", await Wait(host, id));
        await AssertIntact(host);
    }

    private static async Task<string> AssertRemovalForm(HttpResponseMessage response, string busyLabel)
    {
        response.EnsureSuccessStatusCode();
        var html = await response.Content.ReadAsStringAsync();
        Assert.Contains(busyLabel, WebUtility.HtmlDecode(html));
        var script = Assert.Single(Regex.Matches(html, "<script>(.*?)</script>", RegexOptions.Singleline)).Groups[1].Value;
        var hash = Convert.ToBase64String(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(script.ReplaceLineEndings("\n"))));
        var csp = response.Headers.GetValues("Content-Security-Policy").Single();
        Assert.Contains($"script-src 'sha256-{hash}'", csp);
        Assert.DoesNotContain("script-src 'unsafe-inline'", csp);
        Assert.DoesNotContain("window.close()", html);
        return html;
    }

    private static Task<HttpResponseMessage> DecideChoices(HttpClient client, string id, string review, string decision,
        bool deleteAll = false, bool ignoreRuntimeErrors = false, string? digest = null,
        string origin = "http://localhost", string? extraChoice = null)
    {
        var values = new List<KeyValuePair<string, string>> {
            new("nonce", Nonce(review)), new("decision", decision), new("removalOptions", "true"),
            new("removalDigest", digest ?? Regex.Match(review, "name=removalDigest value=\"([^\"]+)\"").Groups[1].Value),
            // A Core review never accepts a replacement target or an editable runtime-state flag.
            new("removeAppId", Caller), new("deleteRuntimeState", "false"),
        };
        if (deleteAll) values.Add(new("deleteAll", "true"));
        if (extraChoice is not null) values.Add(new(extraChoice, "true"));
        if (ignoreRuntimeErrors) values.Add(new("ignoreRuntimeErrors", "true"));
        return client.SendAsync(new HttpRequestMessage(HttpMethod.Post, $"/install/confirm/{id}") {
            Content = new FormUrlEncodedContent(values), Headers = { { "Origin", origin } },
        });
    }

    private static object Options(bool destructive) => new { deleteRuntimeState = true, deleteData = destructive,
        // A caller cannot opt into full folder deletion, even by sending the server-only field.
        deleteBackups = destructive, deleteSource = destructive, deleteAppDirectory = destructive, ignoreRuntimeErrors = false };
    private static AppRegistryStore Apps(CoreHttpHarness host) => host.Services.GetRequiredService<AppRegistryStore>();
    private static string ExtraFile(CoreHttpHarness host) =>
        Path.Combine(host.Services.GetRequiredService<CoreDataPaths>().AppsRoot, Target, "other.txt");
    private static IEnumerable<string> DataFiles(CoreHttpHarness host, bool withSource = true)
    {
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        yield return Path.Combine(paths.AppsRoot, Target, "data", "keep.txt");
        yield return Path.Combine(paths.AppsRoot, Target, "cache", "keep.txt");
        yield return Path.Combine(paths.BackupsRoot, Target, "keep.txt");
        if (withSource) yield return Path.Combine(paths.ResolveManagedCheckoutPath(Target), "keep.txt");
    }
    private static async Task<HttpClient> Setup(CoreHttpHarness host, bool withSource = true)
    {
        var client = await AppManagementHttpTests.CreateAppClient(host, Caller, [CoreAppPermissions.Install]);
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(s => s with {
            Sessions = s.Sessions.Select(session => session with { BrowserOrigin = "http://localhost" }).ToArray(),
        });
        // A stopped local service exercises real runtime removal without starting any process.
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var root = Directory.CreateDirectory(Path.Combine(paths.AppsRoot, Target)).FullName;
        var manifest = Path.Combine(root, "manifest.json");
        await File.WriteAllTextAsync(manifest, """
            {"schemaVersion":"app.0.1","id":"example.target","name":"Target","version":"1.0.0",
             "runtimeProfiles":[{"key":"local","type":"localCommand","default":true}],"defaultRuntime":"local",
             "services":[{"key":"app","runtimes":{"local":{"type":"localCommand","command":"echo unused","workingDirectory":"."}}}]}
            """);
        var now = DateTimeOffset.UtcNow;
        await Apps(host).UpsertAppAsync(new AppRecord(Target, "<Target>", null, "1.0.0", "runtime", false,
            "manifest", manifest, null, "local", "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(),
            [], [], [], now, now));
        await File.WriteAllTextAsync(ExtraFile(host), "original");
        foreach (var file in DataFiles(host, withSource)) { Directory.CreateDirectory(Path.GetDirectoryName(file)!); await File.WriteAllTextAsync(file, "original"); }
        return client;
    }
    private static HttpClient Browser(CoreHttpHarness host)
    {
        var client = host.CreateClient();
        client.DefaultRequestHeaders.Add("Cookie", "hosty_session=operator");
        return client;
    }
    private static async Task<string> Prepare(HttpClient app, string route, bool destructive)
    {
        using var response = await app.PostAsJsonAsync(route, new { removeAppId = Target, removalOptions = Options(destructive) });
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        var text = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain("\"identity\"", text);
        return JsonDocument.Parse(text).RootElement.GetProperty("id").GetString()!;
    }
    private static string Nonce(string html) => Regex.Match(html, "name=nonce value=\"([^\"]+)\"").Groups[1].Value;
    private static Task<HttpResponseMessage> Decide(HttpClient client, string id, string nonce, string decision, string origin = "http://localhost")
        => client.SendAsync(new HttpRequestMessage(HttpMethod.Post, $"/install/confirm/{id}") {
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = decision,
                ["deleteData"] = "true", ["removeAppId"] = Caller }), Headers = { { "Origin", origin } },
        });
    private static async Task<string> Wait(CoreHttpHarness host, string id)
    {
        var approvals = host.Services.GetRequiredService<InstallationApprovalStore>();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (approvals.Get(id).Status == "executing") await Task.Delay(10, timeout.Token);
        return approvals.Get(id).Status;
    }
    private static async Task AssertIntact(CoreHttpHarness host)
    {
        Assert.NotNull(await Apps(host).GetAppAsync(Target));
        foreach (var file in DataFiles(host).Append(ExtraFile(host))) Assert.Equal("original", await File.ReadAllTextAsync(file));
    }
}
