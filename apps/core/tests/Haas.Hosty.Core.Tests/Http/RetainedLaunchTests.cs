using Haas.Hosty.Core;
using HostySdk.App;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class RetainedLaunchTests
{
    private sealed class Clock : IClock
    {
        public DateTimeOffset UtcNow { get; set; } = DateTimeOffset.UtcNow;
    }

    private static async Task<(AppRecord Consumer, AppRecord Native, AppRecord Other)> InstallAsync(CoreHttpHarness host)
    {
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await users.WriteAsync(new(1, [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = new AppRecord("test.consumer", "Consumer", null, "1.0.0", "runtime", false, "installed", null, null,
            "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now)
        {
            GrantedCorePermissions = [CoreAppPermissions.AgentProviders],
            ConfirmedRoles = ["agent-sessions"], Endpoints = [new("api", "http", "http://executor.invalid", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>>
                { ["agent-sessions"] = [new("custom", "api", "/v1", 1, ["session.start", "session.continue"])] }
        };
        var native = consumer with
        {
            Id = "test.native", ConfirmedRoles = ["agent"],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("coding", "api", "/native", 2, [])] }
        };
        var other = native with { Id = "test.other" };
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        foreach (var app in new[] { consumer, native, other }) await registry.UpsertAppAsync(app);
        return (consumer, native, other);
    }

    private static async Task<CoreCapabilityCaller> NewCallerAsync(CoreHttpHarness host)
    {
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        var clock = host.Services.GetRequiredService<IClock>();
        var authorization = host.Services.GetRequiredService<CoreCapabilityAuthorization>();
        string[] scopes = [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead, AccessTokenScopes.McpAgentSessionsStart];
        var credential = await AccessTokenEndpoints.IssueAsync("owner", AccessTokenKinds.Manual, "External start", users,
            clock, host.Services.GetRequiredService<AuthLifetimes>(), default, audience: AccessTokenScopes.CoreAudience, scopes: scopes);
        var http = new DefaultHttpContext();
        http.Request.Headers.Authorization = "Bearer " + credential.Id;
        return await authorization.RequireAsync(http.Request, scopes, [], default);
    }

    [Fact]
    public async Task ContinuationRetainsOnlyTheAdmittedCallersSessionAndExecutorForANewRun()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var (consumer, native, other) = await InstallAsync(host);
        var caller = await NewCallerAsync(host);
        var provider = new HostyProviderRef(consumer.Id, PanelIdentity.Installation(consumer), "custom");
        var executor = new HostyProviderRef(native.Id, PanelIdentity.Installation(native), "coding");
        var alternate = new HostyProviderRef(other.Id, PanelIdentity.Installation(other), "coding");
        var mediation = host.Services.GetRequiredService<CoreProviderMediation>();
        var execution = host.Services.GetRequiredService<CoreAgentExecution>();
        var policy = CoreProviderPolicy.For("agent-sessions", "sessions.start");
        var session = Guid.NewGuid().ToString();
        var run = Guid.NewGuid().ToString();
        var digest = new string('0', 64);
        CoreAgentAuthorizeRequest Submit(string sessionId, string runId) => new(executor, "runs.start", "PUT",
            $"/sessions/{sessionId}/runs/{runId}", digest, SessionId: sessionId, RunId: runId,
            Conversation: new(session, $"/chat/{session}", "Chat"));
        async Task<RetainAgentLaunch> Follow(CoreCapabilityCaller actor) => new(
            (await mediation.IssueAsync(actor, provider, policy, "POST", "/sessions/start", [2], [run, session], default)).Token,
            run, executor);

        var opening = await mediation.IssueAsync(caller, provider, policy, "POST", "/sessions/start", [1], [session], default);
        var first = await mediation.RetainLaunchAsync(consumer, new(opening.Token, session), default);
        var initial = await mediation.RenewLaunchAsync(consumer, first, default);
        var admission = await execution.Authorize(consumer, initial.Token, Submit(session, session), default);
        var follow = await Follow(caller);
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RetainLaunchAsync(consumer, follow, default));
        await execution.Admit(native, admission.AdmissionRef, default);
        Assert.True((await mediation.ReleaseLaunchAsync(consumer, first, default)).Released);

        var foreign = await Follow(await NewCallerAsync(host));
        foreach (var denied in new[] { foreign, follow with { Executor = null }, follow with { Executor = alternate } })
            await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RetainLaunchAsync(consumer, denied, default));
        var handle = await mediation.RetainLaunchAsync(consumer, follow, default);
        Assert.Equal(handle, await mediation.RetainLaunchAsync(consumer, await Follow(caller), default));
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RetainLaunchAsync(consumer, follow with { Executor = alternate }, default));
        var fresh = await mediation.RenewLaunchAsync(consumer, handle, default);
        var read = new CoreAgentAuthorizeRequest(executor, "sessions.read", "GET", $"/sessions/{session}", digest);
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, follow.Token, read, default));
        await execution.Authorize(consumer, fresh.Token, read, default);
        CoreAgentAuthorizeRequest Observe(string id) => new(executor, "runs.read", "GET", $"/runs/{id}", digest, RunId: id);
        CoreAgentAuthorizeRequest Stop(string id) => new(executor, "runs.cancel", "PUT", $"/runs/{id}/stop", digest, RunId: id);
        var submit = Submit(session, run);
        foreach (var denied in new[] {
            read with { Provider = alternate }, read with { Path = $"/sessions/{run}" },
            new CoreAgentAuthorizeRequest(executor, "sessions.create", "PUT", $"/sessions/{session}", digest, SessionId: session),
            Submit(run, run), Submit(session, session), submit with { Conversation = new(run, $"/chat/{run}", "Chat") },
            submit with { Provider = alternate }, Observe(session), Stop(session)
        })
            await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, fresh.Token, denied, default));
        var continued = await execution.Authorize(consumer, fresh.Token, submit, default);
        await execution.Admit(native, continued.AdmissionRef, default);
        await execution.Authorize(consumer, fresh.Token, Observe(run), default);
        await execution.Authorize(consumer, fresh.Token, Stop(run), default);
        Assert.True((await mediation.ReleaseLaunchAsync(consumer, handle, default)).Released);
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RenewLaunchAsync(consumer, handle, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, fresh.Token, Observe(run), default));
    }

    [Fact]
    public async Task QueuedLaunchOutlivesTheRequestAndRetainsOnlyOneRunUntilReleased()
    {
        var clock = new Clock();
        var now = clock.UtcNow;
        await using var host = await CoreHttpHarness.StartAsync(configure: s => s.AddSingleton<IClock>(clock));
        var (consumer, native, other) = await InstallAsync(host);
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var provider = new HostyProviderRef(consumer.Id, PanelIdentity.Installation(consumer), "custom");
        var executor = new HostyProviderRef(native.Id, PanelIdentity.Installation(native), "coding");
        var mediation = host.Services.GetRequiredService<CoreProviderMediation>();
        var execution = host.Services.GetRequiredService<CoreAgentExecution>();
        var caller = await NewCallerAsync(host);
        var id = Guid.NewGuid().ToString();
        var wrong = Guid.NewGuid().ToString();
        var policy = CoreProviderPolicy.For("agent-sessions", "sessions.start");
        var ticket = await mediation.IssueAsync(caller, provider, policy, "POST", "/sessions/start", [1], [id], default);
        var request = new RetainAgentLaunch(ticket.Token, id);
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RetainLaunchAsync(consumer, request with { RunId = wrong }, default));
        var catalog = new CoreAgentAuthorizeRequest(executor, "connections.models", "GET",
            "/connections/account/models", new string('0', 64));
        await execution.Authorize(consumer, ticket.Token, catalog, default);
        var handle = await mediation.RetainLaunchAsync(consumer, request, default);
        // Losing the receipt after retain must not strand the same direct launch.
        var retryTicket = await mediation.IssueAsync(caller, provider, policy, "POST", "/sessions/start", [1], [id], default);
        await execution.Authorize(consumer, retryTicket.Token, catalog, default);
        var changed = await mediation.IssueAsync(caller, provider, policy, "POST", "/sessions/start", [2], [id], default);
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, changed.Token, catalog, default));
        var opening = new CoreAgentAuthorizeRequest(executor, "runs.start", "PUT",
            $"/sessions/{id}/runs/{id}", new string('0', 64), SessionId: id, RunId: id, Conversation: new(id, $"/chat/{id}", "Chat"));
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, retryTicket.Token, opening, default));
        Assert.Equal(handle, await mediation.RetainLaunchAsync(consumer, request, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RenewLaunchAsync(other, handle, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RenewLaunchAsync(consumer, handle with { RunId = wrong }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RenewLaunchAsync(consumer with { PermissionRevision = "changed" }, handle, default));
        clock.UtcNow = now.AddHours(1);
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RetainLaunchAsync(consumer, request, default));
        var restarting = consumer with { RuntimeState = "starting" };
        await registry.UpsertAppAsync(restarting);
        var retryLater = await Assert.ThrowsAsync<CoreProviderException>(() => mediation.RenewLaunchAsync(restarting, handle, default));
        Assert.Equal(503, retryLater.Status);
        await registry.UpsertAppAsync(consumer);
        var fresh = await mediation.RenewLaunchAsync(consumer, handle, default);
        var digest = new string('0', 64);
        var submit = new CoreAgentAuthorizeRequest(executor, "runs.start", "PUT",
            $"/sessions/{id}/runs/{id}", digest, SessionId: id, RunId: id, Conversation: new(id, $"/chat/{id}", "Chat"));
        var read = new CoreAgentAuthorizeRequest(executor, "runs.read", "GET", $"/runs/{id}", digest, RunId: id);
        var stop = new CoreAgentAuthorizeRequest(executor, "runs.cancel", "PUT", $"/runs/{id}/stop", digest, RunId: id);
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, fresh.Token, read, default));
        var binding = await execution.Authorize(consumer, fresh.Token, submit, default);
        var store = host.Services.GetRequiredService<CoreAgentAuthorizationStore>();
        await store.Change(binding.AdmissionRef, r => r with { ExpiresAt = now }, default);
        await Assert.ThrowsAsync<CoreProviderException>(() => execution.Authorize(consumer, fresh.Token,
            submit with { BodyHash = new string('1', 64) }, default));
        var retry = await execution.Authorize(consumer, fresh.Token, submit, default);
        Assert.Equal(binding.AdmissionRef, retry.AdmissionRef);
        Assert.NotEqual(binding.Token, retry.Token);
        Assert.Equal("owner", (await execution.Admit(native, binding.AdmissionRef, default)).UserId);
        clock.UtcNow = clock.UtcNow.AddMinutes(5);
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, fresh.Token, read, default));
        var after = await mediation.RenewLaunchAsync(consumer, handle, default);
        Assert.Equal(binding.AdmissionRef, (await execution.Authorize(consumer, after.Token, submit, default)).AdmissionRef);
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, after.Token,
            stop with { RunId = wrong, Path = $"/runs/{wrong}/stop" }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, after.Token,
            read with { Provider = executor with { AppId = other.Id } }, default));
        await execution.Authorize(consumer, after.Token, read, default);
        var stopping = await execution.Authorize(consumer, after.Token, stop, default);
        var check = new CoreAgentIntrospection(stopping.Token, stop.Operation, stop.Method, stop.Path, stop.BodyHash);
        Assert.Equal(id, (await execution.Introspect(native, check, default)).RunId);
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.ReleaseLaunchAsync(other, handle, default));
        Assert.True((await mediation.ReleaseLaunchAsync(consumer, handle, default)).Released);
        Assert.True((await mediation.ReleaseLaunchAsync(consumer, handle, default)).Released);
        var replay = await mediation.IssueAsync(caller, provider, policy, "POST", "/sessions/start", [1], [id], default);
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, replay.Token, catalog, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RetainLaunchAsync(consumer, new(replay.Token, id), default));
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Introspect(native, check, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.RenewLaunchAsync(consumer, handle, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(consumer, after.Token, read, default));
    }
}
