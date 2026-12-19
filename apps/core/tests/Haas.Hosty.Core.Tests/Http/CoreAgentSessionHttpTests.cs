using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Haas.Hosty.Core;
using HostySdk.App;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class CoreAgentSessionHttpTests
{
    [Fact]
    public async Task IndependentExecutorSeparatesReadAndControlAndSupportsSubjectBoundRunStreams()
    {
        using var source = new Executor();
        await using var host = await CoreHttpHarness.StartAsync(configure: services => services.AddSingleton<IHttpClientFactory>(source));
        source.Services = host.Services; var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1, [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        source.App = new("independent.execution", "Independent executor", null, "1.0.0", "runtime", false, "installed", null, null, "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now)
        {
            ConfirmedRoles = ["agent-sessions"], Endpoints = [new("api", "http", "http://executor.invalid", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent-sessions"] = [new("custom", "api", "/v1", 1, ["session.read", "session.list", "run.cancel", "run.events"])] },
        };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(source.App);
        var provider = new HostyProviderRef(source.App.Id, PanelIdentity.Installation(source.App), "custom");
        source.Run = new(new(provider, "run-separate"), "1", "running", now, "current", false, new(provider, "native-separate"), new(provider, "conversation-separate"));
        async Task<string> Token(params string[] scopes) => (await AccessTokenEndpoints.IssueAsync("owner", AccessTokenKinds.Manual, "Execution test", host.Services.GetRequiredService<UserDirectoryStore>(), host.Services.GetRequiredService<IClock>(), host.Services.GetRequiredService<AuthLifetimes>(), default, audience: AccessTokenScopes.CoreAudience, scopes: scopes)).Id;
        using var client = host.CreateClient(); var token = await Token(AccessTokenScopes.McpRead, AccessTokenScopes.McpHistoryRead);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/agent-sessions/v1/runs/get", new CoreAgentRunGet(source.Run.Ref))).StatusCode);
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state => state with { Sessions = state.Sessions.Select(s => s.Id == token ? s with { Scopes = [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead] } : s).ToArray() });
        var result = await DirectEnvironmentHttpTests.Tool(client, "agent_run_get", new { input = new CoreAgentRunGet(source.Run.Ref) });
        Assert.Equal("running", result.GetProperty("structuredContent").GetProperty("state").GetString());
        var cancel = new CoreAgentRunCancel(source.Run.Ref, Guid.NewGuid().ToString(), "1");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/agent-sessions/v1/runs/cancel", cancel)).StatusCode);
        using var created = await client.PostAsJsonAsync("/api/agent-sessions/v1/runs/subscriptions", new CoreAgentRunSubscriptionCreate(source.Run.Ref));
        var subscription = await created.Content.ReadFromJsonAsync<CoreAgentRunSubscription>(); Assert.Equal(HttpStatusCode.OK, created.StatusCode);
        using var other = host.CreateClient(); other.DefaultRequestHeaders.Authorization = new("Bearer", await Token(AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead));
        Assert.Equal(HttpStatusCode.Gone, (await other.GetAsync("/api/agent-sessions/v1/runs/subscriptions/" + subscription!.Handle)).StatusCode);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/agent-sessions/v1/runs/subscriptions/" + subscription!.Handle);
        using var stream = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        Assert.Equal("text/event-stream", stream.Content.Headers.ContentType!.MediaType);
        using var reader = new StreamReader(await stream.Content.ReadAsStreamAsync(timeout.Token));
        Assert.Equal("event: run.changed", await reader.ReadLineAsync(timeout.Token));
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state => state with { Sessions = state.Sessions.Select(s => s.Id == token ? s with { Scopes = [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead, AccessTokenScopes.McpAgentSessionsControl] } : s).ToArray() });
        using var cancelled = await client.PostAsJsonAsync("/api/agent-sessions/v1/runs/cancel", cancel);
        Assert.Equal(HttpStatusCode.OK, cancelled.StatusCode);
        var receipt = await cancelled.Content.ReadFromJsonAsync<HostyRunCancelReceipt>(); Assert.True(receipt!.Run.StopConfirmed);
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state => state with { Sessions = state.Sessions.Select(s => s.Id == token ? s with { Scopes = [AccessTokenScopes.McpRead] } : s).ToArray() });
        string? line; do { line = await reader.ReadLineAsync(timeout.Token); } while (line is not null && line != "event: stream.closed");
        Assert.Equal("event: stream.closed", line);
    }

    [Fact]
    public async Task BrowserEnvironmentConsumersRetainTheSamePrincipalThroughProviderMediation()
    {
        using var source = new Executor();
        await using var host = await CoreHttpHarness.StartAsync(configure: services => services.AddSingleton<IHttpClientFactory>(source));
        source.Services = host.Services; var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1, [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        source.App = new("independent.execution", "Independent executor", null, "1.0.0", "runtime", false, "installed", null, null, "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now)
        {
            ConfirmedRoles = ["agent-sessions"], Endpoints = [new("api", "http", "http://executor.invalid", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent-sessions"] = [new("custom", "api", "/v1", 1, ["session.read", "session.list", "run.cancel", "run.events"])] },
        };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(source.App);
        var provider = new HostyProviderRef(source.App.Id, PanelIdentity.Installation(source.App), "custom");
        source.Run = new(new(provider, "run-separate"), "1", "running", now, "current", false, new(provider, "native-separate"), new(provider, "conversation-separate"));
        const string session = "browser-consumer";
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state => state with { Sessions = [new(session, "owner", now, now.AddHours(1), null, now)] });
        using var client = host.CreateClient();
        using var created = await CoreReviewFixture.AsUserAsync(client, HttpMethod.Post, "/api/core-environments", session,
            new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "Browser consumer"));
        created.EnsureSuccessStatusCode();
        var environment = (await created.Content.ReadFromJsonAsync<CoreEnvironmentView>())!;
        var root = "/api/core-environments/" + environment.Id + "/consumers";
        var registration = new CoreEnvironmentConsumerRegister(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), environment.Revision, source.Run.Ref);
        using var unsupported = await CoreReviewFixture.AsUserAsync(client, HttpMethod.Post, root + "/register", session, registration);
        Assert.False(unsupported.IsSuccessStatusCode);
        Assert.Contains("environment_consumer_scope_unavailable", await unsupported.Content.ReadAsStringAsync());
        source.Run = source.Run with { WriterScopeClosed = false };
        using var registered = await CoreReviewFixture.AsUserAsync(client, HttpMethod.Post, root + "/register", session, registration);
        registered.EnsureSuccessStatusCode();
        var consumer = (await registered.Content.ReadFromJsonAsync<CoreEnvironmentConsumerResult>())!.Consumer;
        Assert.Equal(CoreCapabilityAuthorization.OperatorPrincipal("owner", AppIdentityService.HashToken(session)), consumer.PrincipalId);
        source.Run = source.Run with { Revision = "2", State = "cancelled", StopConfirmed = true };
        var release = new CoreEnvironmentConsumerRelease(consumer.ConsumerId, Guid.NewGuid().ToString(), consumer.Revision,
            new("provider-confirmed-stop", DateTimeOffset.UtcNow, "Provider confirmed exit"));
        using var rootOnly = await CoreReviewFixture.AsUserAsync(client, HttpMethod.Post, root + "/release", session, release);
        Assert.False(rootOnly.IsSuccessStatusCode);
        Assert.Contains("environment_consumer_stop_unconfirmed", await rootOnly.Content.ReadAsStringAsync());
        source.Run = source.Run with { Revision = "3", WriterScopeClosed = true };
        using var released = await CoreReviewFixture.AsUserAsync(client, HttpMethod.Post, root + "/release", session, release);
        released.EnsureSuccessStatusCode();
        Assert.Equal("released", (await released.Content.ReadFromJsonAsync<CoreEnvironmentConsumerResult>())!.Consumer.State);
    }

    private static async Task<(HostyProviderRef Provider, string Token, AppRecord Native)> ConfigureStartsAsync(
        CoreHttpHarness host, Executor source, bool named)
    {
        source.Services = host.Services;
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.WriteAsync(new(1, [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        source.App = new("independent.execution", "Independent executor", null, "1.0.0", "runtime", false, "installed", null, null, "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now)
        {
            ConfirmedRoles = ["agent-sessions", "conversation-history"], Endpoints = [new("api", "http", "http://executor.invalid", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> {
                ["agent-sessions"] = [new("custom", "api", "/v1", 1, ["session.start", "session.profiles", "session.launch-options",
                    .. named ? new[] { NamedProviderImplementations.Capability } : []])],
                ["conversation-history"] = [new("transcript", "api", "/history", 1, ["history.read"])],
            },
        };
        source.App = source.App with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders] };
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        await registry.UpsertAppAsync(source.App);
        if (named)
            await registry.PublishImplementationsAsync(source.App, "agent-sessions", new("custom", 1, [new("personal", "Personal", true)]), default);
        var native = source.App with
        {
            Id = "independent.native", ConfirmedRoles = ["agent"],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("coding", "api", "/native", 2, [])] },
        };
        await registry.UpsertAppAsync(native);
        source.Native = new(native.Id, PanelIdentity.Installation(native), "coding");
        var provider = new HostyProviderRef(source.App.Id, PanelIdentity.Installation(source.App), "custom")
        { ImplementationId = named ? "personal" : null };
        var token = (await AccessTokenEndpoints.IssueAsync("owner", AccessTokenKinds.Manual, "External start test", users,
            host.Services.GetRequiredService<IClock>(), host.Services.GetRequiredService<AuthLifetimes>(), default,
            audience: AccessTokenScopes.CoreAudience, scopes: [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead])).Id;
        return (provider, token, native);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExternalStartRequiresItsOwnScopeAndBindsReplayToTheOriginalInput(bool named)
    {
        using var source = new Executor();
        await using var host = await CoreHttpHarness.StartAsync(configure: services => services.AddSingleton<IHttpClientFactory>(source));
        var (provider, token, native) = await ConfigureStartsAsync(host, source, named);
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var input = new CoreAgentSessionStart(provider, "Opening prompt", Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), 1);
        var profiles = await DirectEnvironmentHttpTests.Tool(client, "agent_session_profiles", new { input = new CoreAgentProfiles(provider) });
        Assert.Empty(profiles.GetProperty("structuredContent").GetProperty("profiles").EnumerateArray());
        var options = await DirectEnvironmentHttpTests.Tool(client, "agent_session_launch_options", new { input = new CoreAgentProfiles(provider) });
        Assert.Empty(options.GetProperty("structuredContent").GetProperty("connections").EnumerateArray());
        var denied = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input });
        Assert.True(denied.GetProperty("isError").GetBoolean());
        Assert.Empty(source.StartScopes);

        await users.UpdateAsync(state => state with { Sessions = state.Sessions.Select(s => s.Id == token
            ? s with { Scopes = [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead, AccessTokenScopes.McpAgentSessionsStart] } : s).ToArray() });
        var started = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input });
        var replay = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input });
        Assert.Equal(started.GetProperty("structuredContent").GetRawText(), replay.GetProperty("structuredContent").GetRawText());
        Assert.Equal(2, source.StartScopes.Count);
        Assert.Equal(source.StartScopes[0], source.StartScopes[1]);
        var conflict = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = input with { Prompt = "Changed" } });
        Assert.True(conflict.GetProperty("isError").GetBoolean());
        Assert.Contains("request_conflict", conflict.ToString());
        Assert.Equal(2, source.StartScopes.Count);

        var direct = new CoreAgentDirectLaunch("agent-account", new string('a', 64));
        foreach (var invalid in new[] { input with { Direct = direct }, input with { ProfileId = null, ProfileRevision = null, Direct = direct with { BindingRevision = "stale" } } })
        {
            var rejected = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = invalid });
            Assert.True(rejected.ToString().Contains("invalid_input"), rejected.ToString());
        }
        Assert.Equal(2, source.StartScopes.Count);
        var catalog = await DirectEnvironmentHttpTests.Mcp(client, "tools/list", new { });
        var schema = catalog.GetProperty("tools").EnumerateArray().Single(t => t.GetProperty("name").GetString() == "start_session")
            .GetProperty("inputSchema").GetProperty("properties").GetProperty("input");
        Assert.Equal(new[] { "prompt", "provider", "requestId" },
            schema.GetProperty("required").EnumerateArray().Select(p => p.GetString()).Order().ToArray());
        var legacy = JsonSerializer.SerializeToElement(new { input.Provider, input.ProfileId, input.ProfileRevision, input.Prompt, input.RequestId },
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal(CoreProviderMediation.RequestBody(legacy, input.RequestId), CoreProviderMediation.RequestBody(input, input.RequestId));

        var directInput = new { provider, direct, prompt = "Standalone prompt", requestId = Guid.NewGuid().ToString() };
        var connectionOnly = JsonSerializer.SerializeToElement(new { provider, directInput.prompt, directInput.requestId, direct = new { direct.ConnectionId, direct.BindingRevision } },
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal(CoreProviderMediation.RequestBody(connectionOnly, directInput.requestId),
            CoreProviderMediation.RequestBody(new CoreAgentSessionStart(provider, directInput.prompt, directInput.requestId, Direct: direct), directInput.requestId));
        var standalone = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = directInput });
        Assert.Equal(3, source.StartScopes.Count);
        Assert.Equal(source.StartScopes[^1], standalone.GetProperty("structuredContent").GetProperty("run").GetProperty("id").GetString());

        if (!named)
        {
            var original = source.App;
            var interfaces = original.Interfaces.ToDictionary();
            interfaces["agent-sessions"] = [new("custom", "api", "/v1", 1, ["session.start", "session.profiles"])];
            await registry.UpsertAppAsync(original with { Interfaces = interfaces });
            var unsupported = await DirectEnvironmentHttpTests.Tool(client, "start_session",
                new { input = new { provider, direct, prompt = "Standalone prompt", requestId = Guid.NewGuid().ToString() } });
            Assert.Contains("provider_capability_required", unsupported.ToString());
            Assert.Equal(3, source.StartScopes.Count);
            var oldProfile = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = input with { RequestId = Guid.NewGuid().ToString() } });
            Assert.True(oldProfile.TryGetProperty("structuredContent", out _), oldProfile.ToString());
            await registry.UpsertAppAsync(original);
        }

        var selection = direct with { Provider = source.Native, Model = "model-v2", Effort = "high" };
        var chosen = new CoreAgentSessionStart(provider, "Review", Guid.NewGuid().ToString(), Direct: selection);
        foreach (var bad in new[] {
            direct with { Effort = "high" }, direct with { Model = "model-v2" },
            selection with { Model = null }, selection with { Model = "  " },
            selection with { Effort = "a\nb" }, selection with { Effort = new string('x', 129) },
            selection with { Model = new string('é', 257) }
        })
        {
            var rejected = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = chosen with { Direct = bad } });
            Assert.Contains("invalid_input", rejected.ToString());
        }
        var startedDirect = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = chosen });
        Assert.True(startedDirect.TryGetProperty("structuredContent", out _), startedDirect.ToString());
        Assert.Equal(selection, source.Direct);
        foreach (var changed in new[] { selection with { Model = "another" }, selection with { Effort = "low" },
            selection with { Provider = source.Native! with { Key = "another" } } })
        {
            var changedInput = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = chosen with { Direct = changed } });
            Assert.Contains("request_conflict", changedInput.ToString());
        }
        var implicitEffort = chosen with { RequestId = Guid.NewGuid().ToString(), Direct = selection with { Effort = null } };
        var withoutEffort = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = implicitEffort });
        Assert.True(withoutEffort.TryGetProperty("structuredContent", out _), withoutEffort.ToString());
        Assert.Equal(implicitEffort.Direct, source.Direct);

        source.HistoryKey = "undeclared";
        var invalidHistory = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input = input with { RequestId = Guid.NewGuid().ToString() } });
        Assert.Contains("provider_response_invalid", invalidHistory.ToString());
        if (named)
        {
            await registry.PublishImplementationsAsync(source.App, "agent-sessions", new("custom", 2, []), default);
            await registry.PublishImplementationsAsync(source.App, "agent-sessions", new("custom", 3, [new("personal", "Personal", true)]), default);
            var execution = host.Services.GetRequiredService<CoreAgentExecution>();
            var current = (await registry.GetAppAsync(source.App.Id))!;
            var installedNative = (await registry.GetAppAsync(native.Id))!;
            var old = await Assert.ThrowsAsync<AppIdentityException>(() => execution.ValidateRecord(installedNative, source.NativeAdmission!, default, admitted: false));
            Assert.Equal("permission_denied", old.Code);
            await Assert.ThrowsAsync<AppIdentityException>(() => host.Services.GetRequiredService<CoreProviderMediation>()
                .SessionStartClaimsAsync(current, source.LaunchCredential!, default));
            var changed = await DirectEnvironmentHttpTests.Tool(client, "start_session", new { input });
            Assert.Contains("request_conflict", changed.ToString());
        }
    }

    [Fact]
    public async Task ExternalContinuationRequiresStartScopeAndCapabilityAndBindsRetryToOneSessionRevision()
    {
        using var source = new Executor();
        await using var host = await CoreHttpHarness.StartAsync(configure: services => services.AddSingleton<IHttpClientFactory>(source));
        var (provider, token, _) = await ConfigureStartsAsync(host, source, named: false);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var target = new CoreAgentSessionContinuation("a013ecc9-bad3-4362-bcf0-5d11bdff072d", "17");
        var follow = new CoreAgentSessionStart(provider, "Follow up", Guid.NewGuid().ToString(), Continuation: target);
        Task<JsonElement> Start(CoreAgentSessionStart input) => DirectEnvironmentHttpTests.Tool(client, "start_session", new { input });
        Assert.Contains("scope_required", (await Start(follow)).ToString());
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state => state with {
            Sessions = state.Sessions.Select(s => s.Id == token ? s with {
                Scopes = [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead, AccessTokenScopes.McpAgentSessionsStart]
            } : s).ToArray()
        });
        Assert.Contains("provider_capability_required", (await Start(follow with { RequestId = Guid.NewGuid().ToString() })).ToString());
        var interfaces = source.App.Interfaces.ToDictionary();
        interfaces["agent-sessions"] = [new("custom", "api", "/v1", 1, ["session.start", "session.continue"])];
        source.App = source.App with { Interfaces = interfaces };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(source.App);
        foreach (var invalid in new[] {
            follow with { ProfileId = Guid.NewGuid().ToString(), ProfileRevision = 1 },
            follow with { Direct = new("agent-account", new string('a', 64)) },
            follow with { Continuation = target with { SessionId = target.SessionId.ToUpperInvariant() } },
            follow with { Continuation = target with { SessionId = "not-a-session" } }
        })
            Assert.Contains("invalid_input", (await Start(invalid)).ToString());
        foreach (var revision in new[] { "", "latest", new string('9', 41) })
            Assert.Contains("invalid_revision", (await Start(follow with { Continuation = target with { ExpectedRevision = revision } })).ToString());
        Assert.Empty(source.StartScopes);

        var started = await Start(follow);
        Assert.True(started.TryGetProperty("structuredContent", out var receipt), started.ToString());
        Assert.Equal(target, source.Continuation);
        Assert.Equal(target.SessionId, receipt.GetProperty("conversation").GetProperty("id").GetString());
        var run = receipt.GetProperty("run").GetProperty("id").GetString()!;
        Assert.Equal(Assert.Single(source.StartScopes), run);
        Assert.NotEqual(target.SessionId, run);
        Assert.Equal(receipt.GetRawText(), (await Start(follow)).GetProperty("structuredContent").GetRawText());
        foreach (var changed in new[] { target with { ExpectedRevision = "18" }, target with { SessionId = Guid.NewGuid().ToString() }, target with { SessionId = run } })
            Assert.Contains("request_conflict", (await Start(follow with { Continuation = changed })).ToString());
        Assert.Equal(2, source.StartScopes.Count);
    }

    private sealed class Executor : HttpMessageHandler, IHttpClientFactory
    {
        internal IServiceProvider Services = null!; internal AppRecord App = null!; internal HostyAgentRun Run = null!;
        internal HostyProviderRef? Native { get; set; }
        internal string HistoryKey { get; set; } = "transcript";
        internal string? LaunchCredential { get; private set; }
        internal CoreAgentAuthorization? NativeAdmission { get; private set; }
        internal CoreAgentDirectLaunch? Direct { get; private set; }
        internal CoreAgentSessionContinuation? Continuation { get; private set; }
        internal List<string> StartScopes { get; } = [];
        public HttpClient CreateClient(string name) => new(this, false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath[3..]; var operation = path.Trim('/').Replace('/', '.');
            var bytes = await request.Content!.ReadAsByteArrayAsync(ct);
            var actor = await Services.GetRequiredService<CoreProviderMediation>().IntrospectAsync(App,
                new(request.Headers.Authorization!.Parameter!, "agent-sessions", "custom", operation, request.Method.Method, path, CoreProviderMediation.Hash(bytes)), ct);
            Assert.Equal("owner", actor.UserId); Assert.Null(actor.CallerAppId);
            using var input = JsonDocument.Parse(bytes);
            if (path is "/profiles/list" or "/launch/options")
            {
                var credential = request.Headers.Authorization!.Parameter!;
                var execution = Services.GetRequiredService<CoreAgentExecution>();
                await execution.Authorize(App, credential, new(Native!, "connections.list", "GET", "/connections", new string('0', 64)), ct);
                var models = new CoreAgentAuthorizeRequest(Native!, "connections.models", "GET", "/connections/account/models", new string('0', 64));
                if (path == "/launch/options")
                    await execution.Authorize(App, credential, models, ct);
                else
                    await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(App, credential, models, ct));
                await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(App, credential,
                    new(Native!, "connections.usage", "GET", "/connections/account/usage", new string('0', 64)), ct));
            }
            HostyProviderRef? launcher = null;
            if (path == "/sessions/start")
            {
                Direct = input.RootElement.TryGetProperty("direct", out var direct)
                    ? direct.Deserialize(CoreJson.TypeInfo<CoreAgentDirectLaunch>()) : null;
                var claims = await Services.GetRequiredService<CoreProviderMediation>().SessionStartClaimsAsync(App, request.Headers.Authorization.Parameter!, ct);
                launcher = claims.Provider;
                Assert.Equal(actor.UserId, claims.UserId);
                var id = claims.ResourceIds[0];
                StartScopes.Add(id);
                if (input.RootElement.TryGetProperty("continuation", out var continuation))
                {
                    Continuation = new(continuation.GetProperty("sessionId").GetString()!, continuation.GetProperty("expectedRevision").GetString()!);
                    Assert.Equal(new[] { id, Continuation.SessionId }, claims.ResourceIds);
                    return Response(new CoreAgentSessionStartReceipt(
                        new(new(App.Id, PanelIdentity.Installation(App), HistoryKey), Continuation.SessionId), new(launcher, id)));
                }
                Assert.Single(claims.ResourceIds);
                var credential = request.Headers.Authorization.Parameter!;
                var execution = Services.GetRequiredService<CoreAgentExecution>();
                CoreAgentAuthorizeRequest Submit(string runId) => new(Native!, "runs.start", "PUT",
                    $"/sessions/{id}/runs/{runId}", new string('0', 64), SessionId: id, RunId: runId,
                    Conversation: new(id, $"/assistant?session={id}", "Ordinary chat"));
                await Assert.ThrowsAsync<AppIdentityException>(() => execution.Authorize(App, credential, Submit(Guid.NewGuid().ToString()), ct));
                var binding = await execution.Authorize(App, credential, Submit(id), ct);
                Assert.Equal(Native, binding.Provider);
                Assert.Empty(binding.SupportedWorkflowCapabilities);
                LaunchCredential = credential;
                NativeAdmission = await Services.GetRequiredService<CoreAgentAuthorizationStore>().Get(binding.AdmissionRef, ct);
            }
            if (path == "/runs/notifications" && input.RootElement.GetProperty("waitSeconds").GetInt32() > 0) await Task.Delay(100, ct);
            if (path == "/runs/cancel") Run = Run with { Revision = "2", State = "cancelled", StopConfirmed = true };
            object result = path switch
            {
                "/profiles/list" => new { profiles = Array.Empty<object>() },
                "/launch/options" => new { profiles = Array.Empty<object>(), connections = Array.Empty<object>() },
                "/sessions/start" => new CoreAgentSessionStartReceipt(
                    new(new(App.Id, PanelIdentity.Installation(App), HistoryKey), StartScopes[^1]),
                    new(launcher!, StartScopes[^1])),
                "/runs/get" => Run,
                "/runs/cancel" => new HostyRunCancelReceipt(input.RootElement.GetProperty("requestId").GetString()!, "completed", Run),
                "/runs/notifications" => new HostyAgentRunNotification(Run, "opaque-run-" + Run.Revision, false),
                _ => throw new InvalidOperationException(path),
            };
            return Response(result);
        }

        private static HttpResponseMessage Response(object result) => new(HttpStatusCode.OK)
        {
            Content = new StringContent(JsonSerializer.Serialize(result, result.GetType(), JsonSerializerOptions.Web), System.Text.Encoding.UTF8, "application/json")
        };
    }
}
