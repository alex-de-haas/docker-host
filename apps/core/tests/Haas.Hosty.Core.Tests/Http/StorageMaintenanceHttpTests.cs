using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Haas.Hosty.Core;
using HostySdk.App;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class StorageMaintenanceHttpTests
{
    private const string App = "example.independent.cache-owner";
    private const string Group = "derived-previews";
    private const string Api = "/api/storage/policies";
    private const string Route = $"/api/storage/apps/{App}/policies/{Group}";
    private static readonly StorageCleanupPolicy Policy = new(60, 4, 4096, MinAgeHours: 24);

    [Fact]
    public async Task List_EmptyRegistry_PolicyApiRemainsAvailable()
    {
        using var transport = new OwnerTransportStub();
        await using var host = await CoreHttpHarness.StartAsync(configure: services => services.AddSingleton<IHttpClientFactory>(transport));
        using var client = host.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(Api)).StatusCode);
        await Login(host, client);
        var current = (await client.GetFromJsonAsync<StoragePoliciesResponse>(Api))!;
        Assert.True(current.CanManage);
        Assert.Equal(1, current.Version);
        Assert.Empty(current.Policies);
        Assert.Empty(transport.Calls);
    }

    [Fact]
    public async Task PutAndPreview_IndependentReviewedOwner_RequireAuthorityScopeAndRevision()
    {
        using var transport = new OwnerTransportStub();
        await using var host = await CoreHttpHarness.StartAsync(configure: services => services.AddSingleton<IHttpClientFactory>(transport));
        using var client = host.CreateClient();
        await Login(host, client);
        var owner = await AddOwner(host, transport);
        var input = new StoragePolicyInput(PanelIdentity.Installation(owner), "0", Policy);
        var original = Assert.Single((await client.GetFromJsonAsync<StoragePoliciesResponse>(Api))!.Policies);
        Assert.Null(original.Policy);
        Assert.Equal(["age"], original.Triggers);

        Assert.Equal(HttpStatusCode.Conflict, (await client.PutAsJsonAsync(Route, input with { InstallationId = "other" })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PutAsJsonAsync(Route, input with
            { Policy = Policy with { MinAgeHours = null, LowBytes = 1, HighBytes = 2 } })).StatusCode);

        using var preview = await client.PostAsJsonAsync(Route + "/preview", input);
        preview.EnsureSuccessStatusCode();
        var observed = (await preview.Content.ReadFromJsonAsync<StoragePolicyPreviewResponse>())!;
        Assert.NotNull(observed.MeasuredAt);
        Assert.Equal(new StoragePolicyPreviewResponse("eligible", 2, 90,
            ProtectedFiles: 1, BusyFiles: 1, WantedFiles: 1, MeasuredAt: observed.MeasuredAt), observed);
        var call = Assert.Single(transport.Calls);
        Assert.Equal("policy-preview", call.Operation);
        Assert.Equal("admin", call.UserId);
        Assert.Equal(["policy-preview"], transport.Calls.Select(item => item.Operation));
        Assert.Empty(await host.Services.GetRequiredService<StorageMaintenanceStore>().ReadAsync(default));

        using var savedResponse = await client.PutAsJsonAsync(Route, input);
        savedResponse.EnsureSuccessStatusCode();
        var saved = (await savedResponse.Content.ReadFromJsonAsync<StoragePolicyRow>())!;
        Assert.Equal(Policy, saved.Policy);
        Assert.NotEqual("0", saved.Revision);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PutAsJsonAsync(Route, input)).StatusCode);
        // A signed administrator request reaches preview only. No route can apply this draft.
        Assert.Equal(HttpStatusCode.NotFound,
            (await client.PostAsJsonAsync(Route + "/apply", input with { Revision = saved.Revision })).StatusCode);
        Assert.Single(transport.Calls);
    }

    [Fact]
    public async Task PolicyEditAndDisable_WaitForTheExactPendingOwnerRequest()
    {
        var clock = new TestClock();
        using var transport = new OwnerTransportStub { FailFirstApply = true };
        await using var host = await CoreHttpHarness.StartAsync(clock, services => services.AddSingleton<IHttpClientFactory>(transport));
        using var client = host.CreateClient();
        await Login(host, client);
        var app = await AddOwner(host, transport);
        var store = host.Services.GetRequiredService<StorageMaintenanceStore>();
        var scheduler = host.Services.GetRequiredService<AppStorageMaintenance>();
        var input = new StoragePolicyInput(PanelIdentity.Installation(app), "0", Policy);
        using var enabled = await client.PutAsJsonAsync(Route, input);
        enabled.EnsureSuccessStatusCode();
        clock.UtcNow = clock.UtcNow.AddHours(1);
        await scheduler.RunDueAsync(default);
        var pending = Assert.Single(await store.ReadAsync(default));
        Assert.NotNull(pending.Pending);

        var change = input with { Revision = pending.Revision, Policy = Policy with { MaxFiles = 3 } };
        using var edited = await client.PutAsJsonAsync(Route, change);
        using var disabled = await client.PutAsJsonAsync(Route, change with { Policy = null });
        Assert.Equal(HttpStatusCode.Conflict, edited.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, disabled.StatusCode);
        Assert.Contains("storage_policy_apply_pending", await disabled.Content.ReadAsStringAsync());
        Assert.Equal(pending, Assert.Single(await store.ReadAsync(default)));

        clock.UtcNow = clock.UtcNow.AddMinutes(15);
        await scheduler.RunDueAsync(default);
        Assert.Equal(3, transport.Bodies.Count);
        Assert.Equal(transport.Bodies[1], transport.Bodies[2]);
        Assert.Null(Assert.Single(await store.ReadAsync(default)).Pending);
        using var stopped = await client.PutAsJsonAsync(Route, change with { Policy = null });
        stopped.EnsureSuccessStatusCode();
        Assert.Null(Assert.Single(await store.ReadAsync(default)).NextRunAt);
    }

    [Fact]
    public async Task Scheduler_UncertainApply_ReplaysSamePayloadAndObservesCurrentAdministrator()
    {
        var clock = new TestClock();
        using var transport = new OwnerTransportStub { FailFirstApply = true };
        await using var host = await CoreHttpHarness.StartAsync(clock, services => services.AddSingleton<IHttpClientFactory>(transport));
        using var client = host.CreateClient();
        await Login(host, client);
        var owner = await AddOwner(host, transport);
        var store = host.Services.GetRequiredService<StorageMaintenanceStore>();
        var scheduler = host.Services.GetRequiredService<AppStorageMaintenance>();
        var input = new StoragePolicyInput(PanelIdentity.Installation(owner), "0", Policy);
        (await client.PutAsJsonAsync(Route, input)).EnsureSuccessStatusCode();
        await scheduler.RunDueAsync(default);
        Assert.Empty(transport.Calls);
        clock.UtcNow = clock.UtcNow.AddHours(1);
        await scheduler.RunDueAsync(default);
        var pending = Assert.Single(await store.ReadAsync(default));
        Assert.Equal("pending", pending.LastRun?.State);
        Assert.NotNull(pending.Pending);
        Assert.Equal(2, transport.Calls.Count);
        Assert.All(transport.Calls, call => Assert.StartsWith("storage-policy:", call.PrincipalId));

        // The current persisted approval permits this exact pending operation only.
        var authorization = host.Services.GetRequiredService<CoreCapabilityAuthorization>();
        var caller = await authorization.StoragePolicyCallerAsync(pending, default);
        var plan = pending.Pending!;
        var forged = plan.Payload(input.InstallationId, Group) with { Policy = Policy with { MaxFiles = 10 } };
        var mediation = host.Services.GetRequiredService<CoreProviderMediation>();
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.IssueAsync(caller,
            new(App, input.InstallationId, "owner"), CoreProviderPolicy.For(PlatformCapabilities.StorageMaintenance, "policy-apply"),
            "POST", "/policy-apply", CoreProviderMediation.RequestBody(forged, forged.RequestId), [Group, "cache", pending.Stamp], default));

        var reopenedStore = new StorageMaintenanceStore(host.Services.GetRequiredService<CoreDataPaths>());
        Assert.Equal(pending, Assert.Single(await reopenedStore.ReadAsync(default)));
        var resumed = ActivatorUtilities.CreateInstance<AppStorageMaintenance>(host.Services, reopenedStore);
        clock.UtcNow = clock.UtcNow.AddMinutes(15);
        await resumed.RunDueAsync(default);
        Assert.Equal(3, transport.Calls.Count);
        Assert.Equal(transport.Bodies[1], transport.Bodies[2]);
        using var replayed = JsonDocument.Parse(transport.Bodies[2]);
        Assert.Equal(pending.Pending!.RequestId, replayed.RootElement.GetProperty("requestId").GetString());
        var settled = Assert.Single(await store.ReadAsync(default));
        Assert.Null(settled.Pending);
        Assert.Equal("partial", settled.LastRun?.State);
        Assert.Equal(1, settled.LastRun?.RemovedFiles);
        Assert.Equal(60, settled.LastRun?.RemovedBytes);

        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.UpdateAsync(state => state with { Users = state.Users.Select(user => user with { Disabled = true }).ToArray() });
        clock.UtcNow = clock.UtcNow.AddHours(1);
        await scheduler.RunDueAsync(default);
        Assert.Equal(3, transport.Calls.Count);
        var retired = Assert.Single(await store.ReadAsync(default));
        Assert.Equal("storage_policy_authority_unavailable", retired.LastRun?.Reason);
        Assert.Null(retired.NextRunAt);
    }

    [Fact]
    public async Task AppCaller_RequiresSeparatePolicyGrantAndLosesScheduledAuthorityWhenItIsRevoked()
    {
        var clock = new TestClock();
        using var transport = new OwnerTransportStub();
        await using var host = await CoreHttpHarness.StartAsync(clock, services => services.AddSingleton<IHttpClientFactory>(transport));
        using var operatorClient = host.CreateClient();
        await Login(host, operatorClient);
        var owner = await AddOwner(host, transport);
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var manager = owner with { Id = "example.independent.manager", ConfirmedRoles = [], Interfaces = null, StorageGroups = null,
            GrantedCorePermissions = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage, CoreAppPermissions.CleanupStorage] };
        await registry.UpsertAppAsync(manager);
        var identity = await BrowserAuthorityFixture.Grant(host, manager.Id, "admin");
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(manager.Id));
        client.DefaultRequestHeaders.Add(AppManagementAuthorization.IdentityHeader, identity.AccessToken);
        var input = new StoragePolicyInput(PanelIdentity.Installation(owner), "0", Policy);

        Assert.False((await client.GetFromJsonAsync<StoragePoliciesResponse>(Api))!.CanManage);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PutAsJsonAsync(Route, input)).StatusCode);
        var approvedManager = manager with { GrantedCorePermissions = AppStorageMaintenance.ManagePermissions, PermissionRevision = "policy-approved" };
        await registry.UpsertAppAsync(approvedManager);
        Assert.True((await client.GetFromJsonAsync<StoragePoliciesResponse>(Api))!.CanManage);
        var approve = await client.PutAsJsonAsync(Route, input);
        Assert.True(approve.IsSuccessStatusCode, await approve.Content.ReadAsStringAsync());
        Assert.Empty(transport.Calls);

        await registry.UpsertAppAsync(manager with { PermissionRevision = "policy-revoked" });
        clock.UtcNow = clock.UtcNow.AddHours(1);
        await host.Services.GetRequiredService<AppStorageMaintenance>().RunDueAsync(default);
        Assert.Empty(transport.Calls);
        var scheduled = Assert.Single(await host.Services.GetRequiredService<StorageMaintenanceStore>().ReadAsync(default));
        Assert.Equal("storage_policy_authority_unavailable", scheduled.LastRun?.Reason);
        Assert.Null(scheduled.NextRunAt);
    }

    [Fact]
    public void Manifest_RejectsPolicyOnNonDisposableOrUnboundGroups()
    {
        var good = new StorageGroupDeclaration(Group, "Preview cache", "cache", "Derived previews.", ["cache/previews"],
            CleanupInterface: "owner", Maintenance: new(1, ["age"], Policy));
        Assert.Null(new StorageGroupLayout(1, [good]).ValidationError());
        foreach (var wrong in new[]
        {
            good with { Kind = "recoverable", Recovery = "Rebuilds." },
            good with { Paths = ["data/previews"] },
            good with { Paths = ["cache"] },
            good with { CleanupInterface = null },
            good with { Maintenance = new(1, ["age", "age"]) },
            good with { Maintenance = new(1, ["size"], Policy) },
        })
            Assert.NotNull(new StorageGroupLayout(1, [wrong]).ValidationError());
    }

    private static async Task Login(CoreHttpHarness host, HttpClient client)
    {
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.WriteAsync(new(1, [new("admin", "admin@example.test", "Administrator", "host.admin", false, now, now)],
            [], [], [new("policy-session", "admin", now, now.AddHours(4), null, now)]));
        client.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=policy-session; {CoreSessionAuthorization.CsrfCookieName}=csrf");
        client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, "csrf");
    }

    private static async Task<AppRecord> AddOwner(CoreHttpHarness host, OwnerTransportStub transport)
    {
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var app = new AppRecord(App, "Independent cache owner", null, "1.0.0", "runtime", false, "installed", null, null,
            "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(), [], [],
            [new("api", "http", "http://storage-owner.invalid", true)], now, now)
        {
            ConfirmedRoles = [PlatformCapabilities.StorageMaintenance],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { [PlatformCapabilities.StorageMaintenance] =
                [new("owner", "api", "/v1", 1, ["preview", "apply", "policy-preview", "policy-apply"])] },
            PermissionRevision = "reviewed",
            StorageGroups = new(1, [new(Group, "Preview cache", "cache", "Derived previews.", ["cache/previews"],
                CleanupInterface: "owner", Maintenance: new(1, ["age"]))]),
        };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(app);
        transport.Owner = app;
        transport.Services = host.Services;
        return app;
    }

    private sealed class TestClock : IClock { public DateTimeOffset UtcNow { get; set; } = DateTimeOffset.UtcNow; }

    private sealed class OwnerTransportStub : HttpMessageHandler, IHttpClientFactory
    {
        internal IServiceProvider? Services;
        internal AppRecord? Owner;
        internal bool FailFirstApply;
        internal List<string> Bodies { get; } = [];
        internal List<CoreProviderInvocation> Calls { get; } = [];
        public HttpClient CreateClient(string name) => new(this, false);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("storage-owner.invalid", request.RequestUri!.Host);
            var suffix = request.RequestUri.AbsolutePath["/v1".Length..];
            var bytes = await request.Content!.ReadAsByteArrayAsync(ct);
            var invocation = await Services!.GetRequiredService<CoreProviderMediation>().IntrospectAsync(Owner!,
                new(request.Headers.Authorization!.Parameter!, PlatformCapabilities.StorageMaintenance, "owner", suffix[1..],
                    request.Method.Method, suffix, CoreProviderMediation.Hash(bytes)), ct);
            Calls.Add(invocation);
            Bodies.Add(System.Text.Encoding.UTF8.GetString(bytes));
            Assert.Equal(Group, invocation.ResourceIds[0]);
            Assert.Equal("cache", invocation.ResourceIds[1]);
            if (suffix == "/policy-preview")
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { groupId = Group, state = "eligible",
                    planDigest = new string('a', 64), eligibleFiles = 2, eligibleBytes = 90, protectedFiles = 1, busyFiles = 1, wantedFiles = 1 }) };
            Assert.Equal("/policy-apply", suffix);
            if (FailFirstApply)
            {
                FailFirstApply = false;
                // Invalid provider error envelopes still leave the same durable operation pending.
                return new(HttpStatusCode.ServiceUnavailable) { Content = JsonContent.Create(new[] { "unavailable" }) };
            }
            using var body = JsonDocument.Parse(bytes);
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { groupId = Group,
                requestId = body.RootElement.GetProperty("requestId").GetString(), removedFiles = 1, removedBytes = 60, skippedFiles = 1 }) };
        }
    }
}
