using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using Haas.Hosty.Core;
using HostySdk.App;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class CoreAgentProviderHttpTests
{
    [Fact]
    public async Task ExactAgentAdmissionIsInstallationBoundRetainedWithoutConsumerAndLiveRevocable()
    {
        var clock = new TestClock(DateTimeOffset.UtcNow);
        await using var host = await CoreHttpHarness.StartAsync(clock);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var now = clock.UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = Record("unrelated.consumer", now) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders, CoreAppPermissions.ReadSkills, CoreAppPermissions.ReadCore, CoreAppPermissions.Sources] };
        var provider = Record("independent.provider", now) with { RuntimeState = "running", ConfirmedRoles = ["agent"],
            GrantedCorePermissions = [],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/api/agent/v2", 2, [])] } };
        await apps.UpsertAppAsync(consumer); await apps.UpsertAppAsync(provider);
        var discovery = await host.Services.GetRequiredService<ProviderAccessService>().ListAsync(consumer, "agent", default);
        Assert.Equal(PanelIdentity.Installation(provider), Assert.Single(discovery.Providers).InstallationId);
        Assert.Contains("agent", PlatformCapabilities.RequestedRoles(["agent"]));
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        var service = host.Services.GetRequiredService<CoreAgentExecution>();
        await host.Services.GetRequiredService<AgentPolicyStore>().ChangeAsync(AgentMcpDirectory.CoreId,
            new(null, true, new Dictionary<string, string>(), new Dictionary<string, AssistantTargetGrant> { [consumer.Id] = new(consumer.InstalledAt, "reviewed") }));
        var session = Guid.NewGuid().ToString(); var run = Guid.NewGuid().ToString();
        var input = new CoreAgentAuthorizeRequest(new(provider.Id, PanelIdentity.Installation(provider), "native"),
            "runs.start", "PUT", $"/sessions/{session}/runs/{run}", Convert.ToHexStringLower(SHA256.HashData("exact bytes"u8)), SessionId: session, RunId: run, ConfigurationDigest: new string('b', 64),
            Ceiling: JsonSerializer.SerializeToElement(new { mcp = new { targets = new[] { new { target = new { kind = "core" }, tools = new[] { "get_host_status", "get_core_development" }, policy = new { @default = "ask", autoAllowReadOnly = true,
                tools = new Dictionary<string, object> { ["get_host_status"] = new { mode = "run", definition = new string('a', 64) }, ["get_core_development"] = new { mode = "disabled" } } } } } } }));
        using var http = host.CreateClient();
        http.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(consumer.Id));
        http.DefaultRequestHeaders.Add("X-Hosty-User-Token", credential.AccessToken);
        var response = await http.PostAsJsonAsync($"/api/internal/apps/{consumer.Id}/agent/authorize", input);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var binding = (await response.Content.ReadFromJsonAsync<JsonElement>()).Deserialize(CoreJson.TypeInfo<CoreAgentBinding>())!;
        var actor = await service.Introspect(provider, new(binding.Token, input.Operation, input.Method, input.Path, input.BodyHash), default);
        Assert.Equal(consumer.Id, actor.CallerAppId); Assert.Equal("owner", actor.UserId);
        Assert.Equal(input.ConfigurationDigest, actor.ConfigurationDigest);
        await Assert.ThrowsAsync<AppIdentityException>(() => service.Introspect(provider, new(binding.Token, input.Operation, input.Method, input.Path, new string('0', 64)), default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.Renew(provider, binding.AdmissionRef, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.Introspect(provider with { Id = "other.provider" }, new(binding.Token, input.Operation, input.Method, input.Path, input.BodyHash), default));
        var preAdmissionRun = Guid.NewGuid().ToString();
        var pending = input with { RunId = preAdmissionRun, Path = $"/sessions/{session}/runs/{preAdmissionRun}" };
        var priorLogin = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner", "prior-browser");
        var beforeLogin = await service.Authorize(consumer, priorLogin.AccessToken, pending, default);
        var freshLogin = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner", "fresh-browser");
        await service.Authorize(consumer, freshLogin.AccessToken, pending, default);
        var oldRequest = new CoreAgentIntrospection(beforeLogin.Token, pending.Operation, pending.Method, pending.Path, pending.BodyHash);
        Assert.Equal(preAdmissionRun, (await service.Introspect(provider, oldRequest, default)).RunId);
        await host.Services.GetRequiredService<AppSessionGrantStore>().RevokeByAuthorizingSessionAsync("prior-browser", now);
        var afterLogin = await service.Authorize(consumer, freshLogin.AccessToken, pending, default);
        Assert.Equal(beforeLogin.AdmissionRef, afterLogin.AdmissionRef);
        var exact = new CoreAgentIntrospection(afterLogin.Token, pending.Operation, pending.Method, pending.Path, pending.BodyHash);
        Assert.Equal(preAdmissionRun, (await service.Introspect(provider, exact, default)).RunId);
        await Assert.ThrowsAsync<AppIdentityException>(() => service.Introspect(provider, exact with { Token = beforeLogin.Token }, default));
        var cleanup = new CoreAgentCleanupRequest(binding.AdmissionRef, input.Provider, "runs.cancel", "PUT",
            $"/runs/{run}/stop", new string('c', 64), SessionId: session, RunId: run);
        using var serviceClient = host.CreateClient();
        serviceClient.DefaultRequestHeaders.Authorization = http.DefaultRequestHeaders.Authorization;
        var replay = new CoreAgentCleanupRequest(binding.AdmissionRef, input.Provider, input.Operation, input.Method,
            input.Path, input.BodyHash, input.SessionId, input.RunId);
        var replayPath = $"/api/internal/apps/{consumer.Id}/agent/replay/token";
        using var exactReplay = await serviceClient.PostAsJsonAsync(replayPath, replay);
        Assert.Equal(HttpStatusCode.OK, exactReplay.StatusCode);
        Assert.Equal(binding.AdmissionRef, (await service.AuthorizeReplay(consumer, replay, default)).AdmissionRef);
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeReplay(consumer, replay with { BodyHash = new string('d', 64) }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeReplay(provider, replay, default));
        var cleanupPath = $"/api/internal/apps/{consumer.Id}/agent/cleanup/token";
        using var mixed = await http.PostAsJsonAsync(cleanupPath, cleanup);
        Assert.False(mixed.IsSuccessStatusCode);
        using var cleanupResponse = await serviceClient.PostAsJsonAsync(cleanupPath, cleanup);
        Assert.Equal(HttpStatusCode.OK, cleanupResponse.StatusCode);
        var cleanupBinding = (await cleanupResponse.Content.ReadFromJsonAsync<JsonElement>()).Deserialize(CoreJson.TypeInfo<CoreAgentBinding>())!;
        var exactStop = new CoreAgentIntrospection(cleanupBinding.Token, "runs.cancel", "PUT", cleanup.Path, cleanup.BodyHash);
        var stoppedOwner = await service.Introspect(provider, exactStop, default);
        Assert.Equal(run, stoppedOwner.RunId);
        var recoverStart = new CoreAgentCleanupRequest(null, input.Provider, "runs.start", input.Method, input.Path, input.BodyHash,
            input.SessionId, input.RunId, stoppedOwner.UserId);
        var recovered = await service.AuthorizeReplay(consumer, recoverStart, default);
        Assert.Equal(binding.AdmissionRef, recovered.AdmissionRef);
        var missing = await Assert.ThrowsAsync<CoreProviderException>(() => service.AuthorizeReplay(consumer,
            recoverStart with { ActorUserId = "another-owner" }, default));
        Assert.Equal("original_authorization_not_found", missing.Error.Code);
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeReplay(consumer,
            recoverStart with { BodyHash = new string('c', 64) }, default));
        Assert.Equal(input.BodyHash, stoppedOwner.OriginalStartDigest);
        Assert.True(stoppedOwner.CleanupOnly);
        var discard = cleanup with { Operation = "runs.discard", Path = $"/runs/{run}/discard" };
        var discardToken = await service.AuthorizeCleanup(consumer, discard, default);
        var discardOwner = await service.Introspect(provider, new(discardToken.Token, "runs.discard", "PUT", discard.Path, discard.BodyHash), default);
        Assert.True(discardOwner.CleanupOnly);
        Assert.Equal(binding.AdmissionRef, discardOwner.AdmissionRef);
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeCleanup(provider, discard, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.Introspect(provider, exactStop with { BodyHash = new string('d', 64) }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeCleanup(consumer, cleanup with { RunId = Guid.NewGuid().ToString() }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeCleanup(consumer, cleanup with { Operation = "runs.respond" }, default));
        var outputPath = $"/runs/{run}/outputs/{Guid.NewGuid():D}";
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeCleanup(consumer,
            cleanup with { Operation = "runs.outputs.read", Method = "GET", Path = outputPath, BodyHash = Convert.ToHexStringLower(SHA256.HashData([])) }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeCleanup(consumer,
            cleanup with { Operation = "runs.outputs.ack", Path = outputPath + "/ack" }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeCleanup(provider, cleanup, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.AuthorizeCleanup(consumer with { InstalledAt = now.AddDays(1) }, cleanup, default));
        await Assert.ThrowsAsync<CoreProviderException>(() => service.Authorize(consumer, credential.AccessToken, input with { BodyHash = new string('d', 64) }, default));
        var sessionAuthorization = await service.Authorize(consumer, credential.AccessToken, input with {
            Operation = "sessions.create", Path = "/sessions/" + session, RunId = null, Ceiling = null }, default);
        var snapshot = await service.Skills(provider, new(sessionAuthorization.AdmissionRef, Guid.NewGuid().ToString(), [new(CoreAgentSkills.PlatformId)]), default);
        Assert.Single(snapshot.Skills);
        await apps.UpsertAppAsync(consumer with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders, CoreAppPermissions.ReadCore] });
        var skillDenied = await Assert.ThrowsAsync<AppIdentityException>(() => service.Skills(provider, new(sessionAuthorization.AdmissionRef, Guid.NewGuid().ToString(), [new(CoreAgentSkills.PlatformId)]), default));
        Assert.Equal("app_permission_required", skillDenied.Code);
        await apps.UpsertAppAsync(consumer);
        await service.Admit(provider, binding.AdmissionRef, default);
        var contextDenied = await Assert.ThrowsAsync<AppIdentityException>(() => service.Workspace(provider,
            new(binding.AdmissionRef, "resolve", new("another-worktree")), default));
        Assert.Contains("declared worktree context", contextDenied.Message);
        await Assert.ThrowsAsync<AppIdentityException>(() => service.McpToken(provider, new(binding.AdmissionRef, new("core"), ["list_apps"]), default));
        var mcp = await service.McpToken(provider, new(binding.AdmissionRef, new("core"), ["get_host_status"]), default);
        var mcpActor = await host.Services.GetRequiredService<AssistantMcpAccess>().ValidateAsync(mcp.Token, AgentMcpDirectory.CoreId, default);
        Assert.NotNull(mcpActor); Assert.Contains(CoreAppPermissions.ReadCore, mcpActor.EffectivePermissions!);
        Assert.DoesNotContain(CoreAppPermissions.ReadCore, provider.GrantedCorePermissions!);
        var policyToken = await service.McpToken(provider, new(binding.AdmissionRef, new("core"), ["get_core_development"]), default);
        var policyActor = await host.Services.GetRequiredService<AssistantMcpAccess>().ValidateAsync(policyToken.Token, AgentMcpDirectory.CoreId, default);
        Assert.Contains("get_core_development", policyActor!.AllowedTools!); Assert.Contains("get_core_development", policyActor.DeniedTools!);
        using var toolClient = host.CreateClient(); toolClient.DefaultRequestHeaders.Authorization = new("Bearer", mcp.Token);
        var forbiddenTool = await toolClient.PostAsJsonAsync("/api/mcp", new { jsonrpc = "2.0", id = 1, method = "tools/call", @params = new { name = "get_core_development", arguments = new { } } });
        Assert.Equal(HttpStatusCode.Forbidden, forbiddenTool.StatusCode);
        var context = new Microsoft.AspNetCore.Http.DefaultHttpContext(); context.Request.Path = "/api/mcp";
        context.Request.Headers.Authorization = "Bearer " + mcp.Token;
        var delegated = await host.Services.GetRequiredService<CoreCapabilityAuthorization>().RequireAsync(context.Request,
            [AccessTokenScopes.McpRead], [CoreAppPermissions.ReadCore], default);
        Assert.Equal(provider.Id, delegated.App!.Id);
        await Assert.ThrowsAsync<AppIdentityException>(() => host.Services.GetRequiredService<CoreCapabilityAuthorization>().RequireAsync(context.Request,
            [AccessTokenScopes.McpRead], [CoreAppPermissions.AppLifecycle], default));
        await apps.UpsertAppAsync(consumer with { RuntimeState = "stopped" });
        clock.UtcNow = now.AddMinutes(3); // The request bearer expires; admitted authority has its original lifetime.
        var expired = await Assert.ThrowsAsync<AppIdentityException>(() => service.Introspect(provider,
            new(binding.Token, input.Operation, input.Method, input.Path, input.BodyHash), default));
        Assert.Equal("token_invalid", expired.Code);
        var renewed = await service.Renew(provider, binding.AdmissionRef, default);
        Assert.Equal(run, renewed.RunId); Assert.Equal(input.ConfigurationDigest, renewed.ConfigurationDigest);
        Assert.Equal(binding.AuthorityExpiresAt, renewed.ExpiresAt);
        var renewedMcp = await service.McpToken(provider, new(binding.AdmissionRef, new("core"), ["get_host_status"]), default);
        Assert.True(renewedMcp.ExpiresAt > mcp.ExpiresAt);
        var retainedActor = await host.Services.GetRequiredService<AssistantMcpAccess>().ValidateAsync(renewedMcp.Token, AgentMcpDirectory.CoreId, default);
        Assert.NotNull(retainedActor); Assert.Contains(CoreAppPermissions.ReadCore, retainedActor.EffectivePermissions!);
        context.Request.Headers.Authorization = "Bearer " + renewedMcp.Token;
        Assert.Equal(provider.Id, (await host.Services.GetRequiredService<CoreCapabilityAuthorization>().RequireAsync(context.Request,
            [AccessTokenScopes.McpRead], [CoreAppPermissions.ReadCore], default)).App!.Id);
        await Assert.ThrowsAsync<AppIdentityException>(() => service.Renew(provider with { InstalledAt = now.AddSeconds(1) }, binding.AdmissionRef, default));
        await apps.UpsertAppAsync(consumer with { PermissionRevision = "revoked", GrantedCorePermissions = [] });
        await Assert.ThrowsAsync<AppIdentityException>(() => service.Renew(provider, binding.AdmissionRef, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => service.McpToken(provider, new(binding.AdmissionRef, new("core"), ["get_host_status"]), default));
        Assert.Null(await host.Services.GetRequiredService<AssistantMcpAccess>().ValidateAsync(renewedMcp.Token, AgentMcpDirectory.CoreId, default));
    }

    [Fact]
    public async Task OnlyCoreAgentTokensAreBoundToTheCurrentCatalogAndAllUsesRecheckTheGrant()
    {
        var now = DateTimeOffset.UtcNow;
        await using var host = await CoreHttpHarness.StartAsync(new TestClock(now));
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = Record("independent.consumer", now) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders, CoreAppPermissions.ReadCore] };
        var provider = Record("independent.agent", now) with { RuntimeState = "running", ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/agent", 2, [])] } };
        var app = Record("independent.tools", now) with { RuntimeState = "running",
            Endpoints = [new("api", "http", "http://127.0.0.1:3998", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["mcp"] = [new("default", "api", "/mcp")] } };
        await apps.UpsertAppAsync(consumer); await apps.UpsertAppAsync(provider); await apps.UpsertAppAsync(app);
        var policies = host.Services.GetRequiredService<AgentPolicyStore>();
        var policy = new AgentTargetPolicy(null, true, new Dictionary<string, string>(),
            new Dictionary<string, AssistantTargetGrant> { [consumer.Id] = new(consumer.InstalledAt, "reviewed") });
        await policies.ChangeAsync(AgentMcpDirectory.CoreId, policy);
        await policies.ChangeAsync(app.Id, policy with { InstalledAt = app.InstalledAt });
        var session = Guid.NewGuid().ToString(); var run = Guid.NewGuid().ToString();
        var coreTarget = new CoreAgentMcpTarget("core");
        var appTarget = new CoreAgentMcpTarget("app", app.Id, PanelIdentity.Installation(app), "default");
        var input = new CoreAgentAuthorizeRequest(new(provider.Id, PanelIdentity.Installation(provider), "native"),
            "runs.start", "PUT", $"/sessions/{session}/runs/{run}", new string('a', 64), SessionId: session, RunId: run,
            Ceiling: JsonSerializer.SerializeToElement(new { mcp = new { targets = new[] { new { target = coreTarget }, new { target = appTarget } } } }, JsonSerializerOptions.Web));
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        var agents = host.Services.GetRequiredService<CoreAgentExecution>();
        var binding = await agents.Authorize(consumer, credential.AccessToken, input, default);
        await agents.Admit(provider, binding.AdmissionRef, default);
        using var http = host.CreateClient();
        http.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(provider.Id));
        async Task<JsonElement> Issue(CoreAgentMcpTarget target)
        {
            using var response = await http.PostAsJsonAsync($"/api/internal/apps/{provider.Id}/agent/mcp/token",
                new CoreAgentMcpRequest(binding.AdmissionRef, target));
            response.EnsureSuccessStatusCode();
            return await response.Content.ReadFromJsonAsync<JsonElement>();
        }

        var core = await Issue(coreTarget);
        var revision = core.GetProperty("catalogRevision").GetString();
        Assert.Matches("^[a-f0-9]{32}$", revision);
        Assert.Equal(revision, (await Issue(coreTarget)).GetProperty("catalogRevision").GetString());
        Assert.EndsWith("/api/mcp", core.GetProperty("url").GetString());
        Assert.Equal(now.AddMinutes(5), core.GetProperty("expiresAt").GetDateTimeOffset());
        var token = core.GetProperty("token").GetString()!;
        var access = host.Services.GetRequiredService<AssistantMcpAccess>();
        var claims = access.ReadVerifiedClaims(token)!;
        Assert.Equal("reviewed", claims.GrantRevision);
        var parts = token[AssistantMcpAccess.Prefix.Length..].Split('.');
        Assert.Equal(3, parts.Length);
        Assert.Equal(revision, parts[1]);
        Assert.NotNull(await access.ValidateAsync(token, AgentMcpDirectory.CoreId, default));

        string Sign(string body) => body + "." + Microsoft.AspNetCore.WebUtilities.WebEncoders.Base64UrlEncode(
            host.Services.GetRequiredService<DelegatedTokenSigningKey>().Sign(System.Text.Encoding.UTF8.GetBytes(body)));
        var legacyBody = AssistantMcpAccess.Prefix + parts[0];
        Assert.Null(access.ReadVerifiedClaims(legacyBody + "." + parts[2]));
        Assert.NotNull(await access.ValidateAsync(Sign(legacyBody), AgentMcpDirectory.CoreId, default));

        var external = await Issue(appTarget);
        Assert.False(external.TryGetProperty("catalogRevision", out _));
        var appToken = external.GetProperty("token").GetString()!;
        Assert.Equal(2, appToken[AssistantMcpAccess.Prefix.Length..].Split('.').Length);
        Assert.Null(access.ReadVerifiedClaims(Sign(appToken[..appToken.LastIndexOf('.')] + "." + revision)));

        var restarted = ActivatorUtilities.CreateInstance<CoreAgentExecution>(host.Services);
        await using var runtime = new ServiceCollection().AddSingleton(restarted).BuildServiceProvider();
        var restartedAccess = ActivatorUtilities.CreateInstance<AssistantMcpAccess>(host.Services, runtime);
        Assert.Null(restartedAccess.ReadVerifiedClaims(token));
        Assert.Null(await restartedAccess.ValidateAsync(token, AgentMcpDirectory.CoreId, default));
        Assert.NotNull(await restartedAccess.ValidateAsync(appToken, app.Id, default));
        Assert.NotNull(await restartedAccess.ValidateClaimsAsync(claims, AgentMcpDirectory.CoreId, default, retainedOperation: true));
        var fresh = await restarted.McpToken(provider, new(binding.AdmissionRef, coreTarget), default);
        Assert.NotEqual(revision, fresh.CatalogRevision);
        Assert.NotNull(await restartedAccess.ValidateAsync(fresh.Token, AgentMcpDirectory.CoreId, default));

        await policies.ChangeAsync(AgentMcpDirectory.CoreId, policy with
        { Assistants = new Dictionary<string, AssistantTargetGrant> { [consumer.Id] = new(consumer.InstalledAt, "reapproved") } });
        Assert.Null(await access.ValidateAsync(token, AgentMcpDirectory.CoreId, default));
        Assert.Null(await restartedAccess.ValidateClaimsAsync(claims, AgentMcpDirectory.CoreId, default, retainedOperation: true));
    }

    [Fact]
    public async Task ManagedMcpRulesOverrideAgentAllowDefaultsAndRevokeLiveBearers()
    {
        var now = DateTimeOffset.UtcNow;
        await using var host = await CoreHttpHarness.StartAsync(new TestClock(now));
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = Record("managed.consumer", now) with {
            GrantedCorePermissions = [CoreAppPermissions.AgentProviders, CoreAppPermissions.UseMcp] };
        var provider = Record("managed.agent", now) with { RuntimeState = "running", ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/agent", 2, [])] } };
        await apps.UpsertAppAsync(consumer);
        await apps.UpsertAppAsync(provider);
        // A pre-migration blanket grant must never turn on an unreviewed tool.
        await host.Services.GetRequiredService<AgentPolicyStore>().ChangeAsync(AgentMcpDirectory.CoreId,
            new(null, true, new Dictionary<string, string>(), new Dictionary<string, AssistantTargetGrant> {
                [consumer.Id] = new(consumer.InstalledAt, "legacy") }));
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        var access = host.Services.GetRequiredService<McpToolAccess>();
        var catalog = await access.CatalogAsync(consumer.Id, "owner", AgentMcpDirectory.CoreId, "default", default);
        string Definition(string name) => McpToolAccess.Hash(catalog.Single(t => t.Name == name).Definition);
        McpToolChange Change(string name, string mode) => new(AgentMcpDirectory.CoreId, "default", name,
            catalog.Single(t => t.Name == name).Digest, mode);
        async Task Approve(params McpToolChange[] changes)
        {
            var review = await access.ReviewAsync(consumer.Id, "owner", new(Guid.NewGuid().ToString(), changes), default);
            await access.ApplyAsync(review, "owner", default);
        }

        var session = Guid.NewGuid().ToString();
        var run = Guid.NewGuid().ToString();
        var target = new { kind = "core" };
        var tools = new[] { "list_apps", "get_host_status", "get_app", "task_list", "workspace_activation", "environment_consent" };
        var policy = new { @default = "run", autoAllowReadOnly = true,
            tools = tools.ToDictionary(name => name, name => new { mode = "run", definition = Definition(name) }) };
        var input = new CoreAgentAuthorizeRequest(new(provider.Id, PanelIdentity.Installation(provider), "native"),
            "runs.start", "PUT", $"/sessions/{session}/runs/{run}", new string('a', 64), SessionId: session, RunId: run,
            Ceiling: JsonSerializer.SerializeToElement(new { mcp = new { targets = new[] { new { target, tools, policy } } } }));
        var agents = host.Services.GetRequiredService<CoreAgentExecution>();
        var binding = await agents.Authorize(consumer, credential.AccessToken, input, default);
        await agents.Admit(provider, binding.AdmissionRef, default);
        var services = host.Services.GetRequiredService<AppServiceTokenService>();
        using var http = host.CreateClient();
        http.DefaultRequestHeaders.Authorization = new("Bearer", services.CreateToken(provider.Id));
        var route = $"/api/internal/apps/{provider.Id}/agent/mcp/token";
        async Task<JsonElement> Issue()
        {
            using var response = await http.PostAsJsonAsync(route, new { binding.AdmissionRef, target, toolPolicyVersion = 1 });
            response.EnsureSuccessStatusCode();
            return await response.Content.ReadFromJsonAsync<JsonElement>();
        }
        async Task<HttpResponseMessage> Call(JsonElement issued, string name, object? arguments = null)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/mcp") {
                Content = JsonContent.Create(new { jsonrpc = "2.0", id = 1, method = "tools/call", @params = new { name, arguments = arguments ?? new { } } }) };
            request.Headers.Authorization = new("Bearer", issued.GetProperty("token").GetString());
            request.Headers.Accept.ParseAdd("application/json, text/event-stream");
            return await http.SendAsync(request);
        }

        using var legacy = await http.PostAsJsonAsync(route, new { binding.AdmissionRef, target });
        Assert.InRange((int)legacy.StatusCode, 400, 499);
        var empty = await Issue();
        Assert.Empty(empty.GetProperty("toolRules").EnumerateArray());
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(empty, "list_apps")).StatusCode);
        await Approve(Change("list_apps", "run"), Change("get_host_status", "ask"), Change("get_app", "disabled"),
            Change("task_list", "run"), Change("workspace_activation", "ask"), Change("environment_consent", "run"));
        var issued = await Issue();
        Assert.NotEqual(empty.GetProperty("toolRevision").GetString(), issued.GetProperty("toolRevision").GetString());
        var rules = issued.GetProperty("toolRules").EnumerateArray().ToDictionary(t => t.GetProperty("name").GetString()!);
        Assert.Equal("run", rules["list_apps"].GetProperty("mode").GetString());
        Assert.Equal(Definition("list_apps"), rules["list_apps"].GetProperty("digest").GetString());
        Assert.False(rules.ContainsKey("get_app"));
        Assert.Equal("ask", rules["get_host_status"].GetProperty("mode").GetString());
        var assistant = host.Services.GetRequiredService<AssistantMcpAccess>();
        var claims = assistant.ReadVerifiedClaims(issued.GetProperty("token").GetString()!)!;
        foreach (var retained in new[] { false, true })
        {
            var actor = await assistant.ValidateClaimsAsync(claims, AgentMcpDirectory.CoreId, default, retained);
            Assert.NotNull(actor);
            var permissions = actor.PermissionsFor("task_list")!;
            Assert.Contains(CoreAppPermissions.TaskProviders, permissions);
            Assert.Contains(CoreAppPermissions.TasksRead, permissions);
            Assert.DoesNotContain(CoreAppPermissions.TasksWrite, permissions);
            Assert.DoesNotContain(CoreAppPermissions.TaskProviders, actor.PermissionsFor("list_apps")!);
            Assert.DoesNotContain(CoreAppPermissions.TasksRead, actor.PermissionsFor("task_edit")!);
        }
        using var preview = await Call(issued, "environment_consent",
            new { input = new CoreEnvironmentCreate(Guid.NewGuid().ToString(), "MCP preview") });
        preview.EnsureSuccessStatusCode();
        Assert.Contains("current-caller", await preview.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(issued, "environment_create")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(issued, "get_host_status")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(issued, "get_app")).StatusCode);
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(s => s with {
            Sessions = s.Sessions.Select(v => v with { BrowserOrigin = "http://localhost" }).ToArray() });
        var askRoute = $"/api/internal/apps/{provider.Id}/agent/mcp/ask";
        var altered = await ApproveManagedCall(host, http, askRoute, issued);
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(altered, "get_host_status", new { changed = true })).StatusCode);
        var once = await ApproveManagedCall(host, http, askRoute, issued);
        using var status = await Call(once, "get_host_status");
        status.EnsureSuccessStatusCode();
        Assert.Contains("coreVersion", await status.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(once, "get_host_status")).StatusCode);
        // An admitted activation must survive durable revalidation without admitting another invocation.
        const string activate = "workspace_activation";
        var approved = await ApproveManagedCall(host, http, askRoute, issued, activate);
        var activationClaims = assistant.ReadVerifiedClaims(approved.GetProperty("token").GetString()!)!;
        var tickets = host.Services.GetRequiredService<McpCallTickets>();
        Assert.True(tickets.Consume(activationClaims.Ticket!, activate, JsonElement.Parse("{}")));
        var caller = new ExternalWorkspaceMcpCaller("owner", "app:" + provider.Id, "Agent", provider,
            new("assistant", Mcp: activationClaims, InvokedTool: activate));
        var info = CoreJson.TypeInfo<Haas.Hosty.Launch.WorkspaceActivationActor>();
        var retainedActor = JsonSerializer.Deserialize(JsonSerializer.Serialize(caller.ActivationActor(), info), info)!;
        var activation = host.Services.GetRequiredService<WorkspaceActivationAccess>();
        await activation.ValidateAsync(retainedActor, false, default);
        await Assert.ThrowsAsync<AppIdentityException>(() => activation.ValidateAsync(retainedActor, true, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => activation.ValidateAsync(
            retainedActor with { Mcp = retainedActor.Mcp! with { Ticket = null } }, false, default));
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(approved, activate)).StatusCode);
        using var listed = await Call(issued, "list_apps");
        listed.EnsureSuccessStatusCode();
        Assert.Contains(consumer.Id, await listed.Content.ReadAsStringAsync());
        // Tool approval conveys neither the underlying REST permission nor access to another
        // MCP tool (get_app) that happens to use that same permission.
        using var direct = new HttpRequestMessage(HttpMethod.Get, "/api/apps");
        direct.Headers.Authorization = new("Bearer", services.CreateToken(consumer.Id));
        direct.Headers.Add(AppManagementAuthorization.IdentityHeader, credential.AccessToken);
        Assert.Equal(HttpStatusCode.Forbidden, (await http.SendAsync(direct)).StatusCode);
        await Approve(Change("list_apps", "disabled"), Change(activate, "disabled"));
        await Assert.ThrowsAsync<AppIdentityException>(() => activation.ValidateAsync(retainedActor, false, default));
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(issued, "list_apps")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Call(await Issue(), "list_apps")).StatusCode);
    }

    private static async Task<JsonElement> ApproveManagedCall(CoreHttpHarness host, HttpClient provider, string route, JsonElement issued,
        string name = "get_host_status")
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        using var events = host.Services.GetRequiredService<CoreEventHub>().Subscribe("owner", true);
        var request = new { token = issued.GetProperty("token").GetString(), name, arguments = new { } };
        var pending = provider.PostAsJsonAsync(route, request, timeout.Token);
        var notice = events.Reader.ReadAsync(timeout.Token).AsTask();
        if (await Task.WhenAny(pending, notice) == pending)
        {
            using var unexpected = await pending;
            Assert.Fail($"MCP approval did not wait for a decision ({unexpected.StatusCode}).");
        }
        var message = await notice;
        Assert.Equal(CoreEventHub.NotificationEvent, message.Name);
        using var notification = JsonDocument.Parse(message.Data);
        var path = new Uri(notification.RootElement.GetProperty("link").GetString()!).AbsolutePath;
        using var browser = host.CreateClient();
        browser.DefaultRequestHeaders.Add("Cookie", "hosty_session=browser-session");
        var page = await browser.GetStringAsync(path, timeout.Token);
        Assert.Contains(request.name, page);
        var nonce = System.Text.RegularExpressions.Regex.Match(page, "name=\"nonce\" value=\"([^\"]+)\"").Groups[1].Value;
        Assert.NotEmpty(nonce);
        using var post = new HttpRequestMessage(HttpMethod.Post, path) {
            Headers = { { "Origin", "http://localhost" } },
            Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["nonce"] = nonce, ["decision"] = "approve" }) };
        using var decision = await browser.SendAsync(post, timeout.Token);
        decision.EnsureSuccessStatusCode();
        using var response = await pending;
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>(timeout.Token);
    }

    [Fact]
    public async Task AgentAuthorizationBindsNamedImplementationAndExactOperationWithoutCategoryToken()
    {
        var now = DateTimeOffset.UtcNow;
        await using var host = await CoreHttpHarness.StartAsync(new TestClock(now));
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var tokens = host.Services.GetRequiredService<AppServiceTokenService>();
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = Record("other.consumer", now) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders] };
        var provider = Record("thirdparty.agent", now) with { RuntimeState = "running", ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> {
                ["agent"] = [new("native", "api", "/agent", 2, [NamedProviderImplementations.Capability])] } };
        await apps.UpsertAppAsync(consumer); await apps.UpsertAppAsync(provider);
        await apps.PublishImplementationsAsync(provider, "agent", new("native", 1, [new("x", "First", true), new("y", "Second", true)]), default);
        using var caller = host.CreateClient();
        caller.DefaultRequestHeaders.Authorization = new("Bearer", tokens.CreateToken(consumer.Id));
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        caller.DefaultRequestHeaders.Add("X-Hosty-User-Token", credential.AccessToken);
        var reference = new HostyProviderRef(provider.Id, PanelIdentity.Installation(provider), "native") { ImplementationId = "x" };
        var input = new CoreAgentAuthorizeRequest(reference, "capabilities", "GET", "/capabilities", Convert.ToHexStringLower(SHA256.HashData([])));
        var prefix = $"/api/internal/apps/{consumer.Id}";
        Assert.Equal(HttpStatusCode.Forbidden, (await caller.PostAsJsonAsync(prefix + "/providers/agent/token",
            new ProviderTokenRequest(provider.Id, "native", reference.InstallationId, "x"))).StatusCode);
        var result = await caller.PostAsJsonAsync(prefix + "/agent/authorize", input);
        result.EnsureSuccessStatusCode();
        var binding = (await result.Content.ReadFromJsonAsync<JsonElement>()).Deserialize(CoreJson.TypeInfo<CoreAgentBinding>())!;
        var agent = host.Services.GetRequiredService<CoreAgentExecution>();
        var target = (await apps.GetAppAsync(provider.Id))!;
        var check = new CoreAgentIntrospection(binding.Token, input.Operation, input.Method, input.Path, input.BodyHash);
        Assert.Equal(reference, (await agent.Introspect(target, check, default)).Provider);
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.Introspect(target, check with { BodyHash = new string('0', 64) }, default));
        await apps.PublishImplementationsAsync(provider, "agent", new("native", 2, [new("y", "Second", true)]), default);
        await apps.PublishImplementationsAsync(provider, "agent", new("native", 3, [new("x", "First", true)]), default);
        target = (await apps.GetAppAsync(provider.Id))!;
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.Introspect(target, check, default));
    }

    [Fact]
    public async Task RunEventPollsShareOneDurableGrantAndKeepExactCursorCredentialsAcrossRestart()
    {
        var now = DateTimeOffset.UtcNow;
        var clock = new TestClock(now);
        await using var host = await CoreHttpHarness.StartAsync(clock);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = Record("event.consumer", now) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders] };
        var provider = Record("event.provider", now) with
        {
            RuntimeState = "running", ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/agent", 2, [])] },
        };
        await apps.UpsertAppAsync(consumer);
        await apps.UpsertAppAsync(provider);
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        var service = host.Services.GetRequiredService<CoreAgentExecution>();
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var run = Guid.NewGuid().ToString();
        var events = new CoreAgentAuthorizeRequest(new(provider.Id, PanelIdentity.Installation(provider), "native"),
            "runs.events", "GET", $"/runs/{run}/events", CoreProviderMediation.Hash([]), RunId: run);
        var requests = new[] { "", "?after=1", "?after=%31", "?after=2", "?after=" + new string('x', 2048) }
            .Select(query => events with { Path = events.Path + query }).ToArray();
        var bindings = await Task.WhenAll(requests.Select(request => service.Authorize(consumer, credential.AccessToken, request, default)));
        var id = bindings[0].AdmissionRef;
        Assert.All(bindings, binding => Assert.Equal(id, binding.AdmissionRef));
        Assert.Single(Directory.EnumerateFiles(Path.Combine(paths.CoreRoot, "agent-authorizations"), "*.json"));

        var store = new CoreAgentAuthorizationStore(paths);
        var saved = await store.Get(id, default);
        Assert.Equal(events.Path, saved.Request.Path);
        var signing = DelegatedTokenSigningKey.LoadOrCreate(paths);
        var restarted = ActivatorUtilities.CreateInstance<CoreAgentExecution>(host.Services, store, signing);
        CoreAgentIntrospection Inspect(int index) => new(bindings[index].Token, events.Operation, events.Method, requests[index].Path, events.BodyHash);
        for (var i = 0; i < requests.Length; i++)
        {
            var exact = Inspect(i);
            Assert.Equal(run, (await restarted.Introspect(provider, exact, default)).RunId);
            var swapped = exact with { Path = requests[(i + 1) % requests.Length].Path };
            await Assert.ThrowsAsync<AppIdentityException>(() => restarted.Introspect(provider, swapped, default));
        }
        await Assert.ThrowsAsync<AppIdentityException>(() => restarted.Introspect(provider, Inspect(1) with { Path = events.Path }, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => restarted.Introspect(provider, Inspect(0) with { BodyHash = new string('0', 64) }, default));
        await Assert.ThrowsAsync<CoreProviderException>(() => restarted.Admit(provider, id, default));
        await Assert.ThrowsAsync<CoreProviderException>(() => restarted.Authorize(consumer, credential.AccessToken,
            events with { Path = events.Path + "?after=1&after=2" }, default));

        // A pre-upgrade token carries no path digest. It must still match its original stored path literally.
        var legacyId = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        await store.Put(saved with { Id = legacyId, Request = requests[1] }, default);
        var payload = CoreAgentExecution.Prefix + Microsoft.AspNetCore.WebUtilities.WebEncoders.Base64UrlEncode(
            JsonSerializer.SerializeToUtf8Bytes(new CoreAgentToken(legacyId, bindings[1].ExpiresAt.ToUnixTimeSeconds()),
                CoreJson.TypeInfo<CoreAgentToken>()));
        var legacy = Inspect(1) with { Token = payload + "." + Microsoft.AspNetCore.WebUtilities.WebEncoders.Base64UrlEncode(
            signing.Sign(System.Text.Encoding.UTF8.GetBytes(payload))) };
        Assert.Equal(legacyId, (await restarted.Introspect(provider, legacy, default)).AdmissionRef);
        await Assert.ThrowsAsync<AppIdentityException>(() => restarted.Introspect(provider, legacy with { Path = events.Path }, default));

        var another = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner", "other-browser");
        Assert.NotEqual(id, (await restarted.Authorize(consumer, another.AccessToken, events, default)).AdmissionRef);
        clock.UtcNow = bindings[0].ExpiresAt;
        await Assert.ThrowsAsync<AppIdentityException>(() => restarted.Introspect(provider, Inspect(0), default));
        var fresh = await restarted.Authorize(consumer, credential.AccessToken, requests[1], default);
        Assert.Equal(id, fresh.AdmissionRef);
        var current = Inspect(1) with { Token = fresh.Token };
        Assert.Equal(run, (await restarted.Introspect(provider, current, default)).RunId);
        await store.Change(id, row => row with { GrantEpoch = Guid.NewGuid().ToString("N") }, default);
        await Assert.ThrowsAsync<AppIdentityException>(() => restarted.Introspect(provider, current, default));
    }

    [Fact]
    public async Task OptionalPermissionReviewsPreserveOnlyAdmittedRunsAndNeverExpandTheirAuthority()
    {
        var now = DateTimeOffset.UtcNow;
        await using var host = await CoreHttpHarness.StartAsync(new TestClock(now));
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var lifecycle = host.Services.GetRequiredService<CoreLifecycleService>();
        var agents = host.Services.GetRequiredService<CoreAgentExecution>();
        var store = host.Services.GetRequiredService<CoreAgentAuthorizationStore>();
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        const string agent = CoreAppPermissions.AgentProviders;
        const string prepare = CoreAppPermissions.PrepareCoreSource;
        const string activate = CoreAppPermissions.WorkspaceCore;
        var consumer = Record("review.consumer", now) with
        {
            RequiredCorePermissions = [CoreAppPermissions.Sources, CoreAppPermissions.UseMcp, CoreAppPermissions.ReadSkills],
            OptionalCorePermissions = [agent, activate, prepare],
            GrantedCorePermissions = [CoreAppPermissions.UseMcp, CoreAppPermissions.Sources, CoreAppPermissions.ReadSkills, activate, agent],
            PermissionRevision = Guid.NewGuid().ToString("N"),
        };
        var provider = Record("review.provider", now) with
        {
            RuntimeState = "running", ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/agent", 2, [])] },
        };
        await apps.UpsertAppAsync(consumer);
        await apps.UpsertAppAsync(provider);
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        var target = new HostyProviderRef(provider.Id, PanelIdentity.Installation(provider), "native");
        var ceiling = JsonSerializer.SerializeToElement(new { mcp = new { targets = new[] { new { target = new { kind = "core" } } } } });
        var session = Guid.NewGuid().ToString();
        async Task Review(params string[] selected)
        {
            var plan = await lifecycle.CreatePermissionPlanAsync(consumer.Id, default);
            await lifecycle.ApplyOptionalPermissionsAsync(plan, selected, default);
            consumer = (await apps.GetAppAsync(consumer.Id))!;
        }
        async Task<CoreAgentBinding> Start(bool admit = true)
        {
            var run = Guid.NewGuid().ToString();
            var binding = await agents.Authorize(consumer, credential.AccessToken, new(target,
                "runs.start", "PUT", $"/sessions/{session}/runs/{run}", new string('a', 64), SessionId: session, RunId: run, Ceiling: ceiling), default);
            if (admit) await agents.Admit(provider, binding.AdmissionRef, default);
            return binding;
        }
        async Task<CoreCapabilityCaller> Origin(CoreAgentBinding binding)
        {
            var record = await store.Get(binding.AdmissionRef, default);
            return (await agents.ValidateRecord(provider, record, default)).Origin;
        }

        var original = await Start();
        var mcp = await agents.McpToken(provider, new(original.AdmissionRef, new("core"), ToolPolicyVersion: 1), default);
        var pending = await Start(admit: false);
        var read = new CoreAgentAuthorizeRequest(target, "capabilities", "GET", "/capabilities", CoreProviderMediation.Hash([]));
        var ticket = await agents.Authorize(consumer, credential.AccessToken, read, default);
        var check = new CoreAgentIntrospection(ticket.Token, read.Operation, read.Method, read.Path, read.BodyHash);
        var revision = consumer.PermissionRevision;
        await Review(agent, activate);
        Assert.Equal(revision, consumer.PermissionRevision);
        await agents.Introspect(provider, check, default);

        await Review(agent, activate, prepare);
        Assert.NotEqual(revision, consumer.PermissionRevision);
        var renewed = await agents.Renew(provider, original.AdmissionRef, default);
        Assert.Equal(original.AuthorityExpiresAt, renewed.ExpiresAt);
        await agents.Skills(provider, new(original.AdmissionRef, Guid.NewGuid().ToString(), []), default);
        var origin = await Origin(original);
        origin.Require("", activate);
        Assert.Throws<AppIdentityException>(() => origin.Require("", prepare));
        await Assert.ThrowsAsync<AppIdentityException>(() => agents.Admit(provider, pending.AdmissionRef, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => agents.Introspect(provider, check, default));

        // A new run can use the addition. Withdrawing another tool affects both live runs.
        var later = await Start();
        (await Origin(later)).Require("", prepare);
        await Review(agent, prepare);
        foreach (var binding in new[] { original, later })
        {
            await agents.Renew(provider, binding.AdmissionRef, default);
            var current = await Origin(binding);
            current.Require("", CoreAppPermissions.Sources);
            Assert.Throws<AppIdentityException>(() => current.Require("", activate));
        }
        origin = await Origin(original);
        Assert.Throws<AppIdentityException>(() => origin.Require("", prepare));
        var caller = await host.Services.GetRequiredService<AssistantMcpAccess>().ValidateAsync(mcp.Token, AgentMcpDirectory.CoreId, default);
        Assert.NotNull(caller);
        Assert.Contains(CoreAppPermissions.Sources, caller.EffectivePermissions!);
        Assert.DoesNotContain(prepare, caller.EffectivePermissions!);
        Assert.DoesNotContain(activate, caller.EffectivePermissions!);

        // An update ends continuity even when the granted names stay identical.
        await apps.UpdateAppAsync(consumer.Id, app => app with { PermissionRevision = Guid.NewGuid().ToString("N") });
        await Assert.ThrowsAsync<AppIdentityException>(() => agents.Renew(provider, original.AdmissionRef, default));
        await Review(agent);
        await Assert.ThrowsAsync<AppIdentityException>(() => agents.Renew(provider, later.AdmissionRef, default));
        var afterUpdate = await Start();
        await Review();
        await Assert.ThrowsAsync<AppIdentityException>(() => agents.Renew(provider, afterUpdate.AdmissionRef, default));
        await Review(agent);
        await Assert.ThrowsAsync<AppIdentityException>(() => agents.Renew(provider, afterUpdate.AdmissionRef, default));
    }

    [Fact]
    public async Task ProviderRevisionChangeAllowsFreshOperationsAndKeepsOldRunAdmissionFenced()
    {
        var now = DateTimeOffset.UtcNow;
        await using var host = await CoreHttpHarness.StartAsync(new TestClock(now));
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = Record("unrelated.consumer", now) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders] };
        var provider = Record("independent.provider", now) with
        {
            PermissionRevision = Guid.NewGuid().ToString("N"),
            RuntimeState = "running",
            ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/api/agent/v2", 2, [])] },
        };
        await apps.UpsertAppAsync(consumer);
        await apps.UpsertAppAsync(provider);
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        var tokens = host.Services.GetRequiredService<AppServiceTokenService>();
        using var callerHttp = host.CreateClient();
        callerHttp.DefaultRequestHeaders.Authorization = new("Bearer", tokens.CreateToken(consumer.Id));
        callerHttp.DefaultRequestHeaders.Add("X-Hosty-User-Token", credential.AccessToken);
        using var providerHttp = host.CreateClient();
        providerHttp.DefaultRequestHeaders.Authorization = new("Bearer", tokens.CreateToken(provider.Id));
        var callerRoute = $"/api/internal/apps/{consumer.Id}/agent/authorize";
        var providerRoute = $"/api/internal/apps/{provider.Id}/agent";
        var reference = new HostyProviderRef(provider.Id, PanelIdentity.Installation(provider), "native");
        var bodyHash = Convert.ToHexStringLower(SHA256.HashData([]));
        var outputRun = Guid.NewGuid().ToString();
        var outputPath = $"/runs/{outputRun}/outputs/{Guid.NewGuid():D}";
        var output = new CoreAgentAuthorizeRequest(reference, "runs.outputs.read", "GET", outputPath, bodyHash, RunId: outputRun);
        var ack = new CoreAgentAuthorizeRequest(reference, "runs.outputs.ack", "PUT", outputPath + "/ack", new string('b', 64), RunId: outputRun);
        var operations = new CoreAgentAuthorizeRequest[]
        {
            new(reference, "capabilities", "GET", "/capabilities", bodyHash),
            new(reference, "connections.list", "GET", "/connections?limit=100", bodyHash),
            new(reference, "runs.events", "GET", $"/runs/{outputRun}/events?after=1", bodyHash, RunId: outputRun),
            output, ack,
        };
        async Task<CoreAgentBinding> Authorize(CoreAgentAuthorizeRequest request)
        {
            using var response = await callerHttp.PostAsJsonAsync(callerRoute, request);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            return (await response.Content.ReadFromJsonAsync<JsonElement>()).Deserialize(CoreJson.TypeInfo<CoreAgentBinding>())!;
        }
        Task<HttpResponseMessage> Introspect(CoreAgentAuthorizeRequest request, CoreAgentBinding binding) => providerHttp.PostAsJsonAsync(
            providerRoute + "/introspect", new CoreAgentIntrospection(binding.Token, request.Operation, request.Method, request.Path, request.BodyHash));
        var session = Guid.NewGuid().ToString();
        CoreAgentAuthorizeRequest StartRun(string run) => new(reference, "runs.start", "PUT", $"/sessions/{session}/runs/{run}",
            new string('b', 64), SessionId: session, RunId: run);

        var originals = await Task.WhenAll(operations.Select(Authorize));
        foreach (var invalid in new[]
        {
            output with { RunId = Guid.NewGuid().ToString() },
            output with { Path = outputPath + "/ack" },
            output with { Path = outputPath + "?" },
            output with { Path = $"/runs/{outputRun}/outputs/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" },
            ack with { Method = "POST" },
            ack with { Path = outputPath },
        })
        {
            using var rejected = await callerHttp.PostAsJsonAsync(callerRoute, invalid);
            Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
        }
        using var swapped = await Introspect(output with { Path = $"/runs/{outputRun}/outputs/{Guid.NewGuid():D}" }, await Authorize(output));
        Assert.Equal(HttpStatusCode.Forbidden, swapped.StatusCode);
        using var changedDigest = await Introspect(ack with { BodyHash = bodyHash }, await Authorize(ack));
        Assert.Equal(HttpStatusCode.Forbidden, changedDigest.StatusCode);
        var originalRun = StartRun(Guid.NewGuid().ToString());
        var originalAdmission = await Authorize(originalRun);
        using var admit = await providerHttp.PostAsJsonAsync(providerRoute + "/admit", new CoreAgentReference(originalAdmission.AdmissionRef));
        Assert.Equal(HttpStatusCode.OK, admit.StatusCode);

        await apps.UpsertAppAsync(provider with { Version = "0.1.1", PermissionRevision = Guid.NewGuid().ToString("N") });
        foreach (var (request, original) in operations.Zip(originals))
        {
            using var stale = await Introspect(request, original);
            Assert.Equal(HttpStatusCode.Forbidden, stale.StatusCode);
            var current = await Authorize(request);
            Assert.NotEqual(original.AdmissionRef, current.AdmissionRef);
            Assert.Equal(current.AdmissionRef, (await Authorize(request)).AdmissionRef);
            using var accepted = await Introspect(request, current);
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        }

        using var replay = await callerHttp.PostAsJsonAsync(callerRoute, originalRun);
        Assert.Equal(HttpStatusCode.Forbidden, replay.StatusCode);
        foreach (var operation in new[] { "admit", "renew" })
        {
            using var stale = await providerHttp.PostAsJsonAsync(providerRoute + "/" + operation, new CoreAgentReference(originalAdmission.AdmissionRef));
            Assert.Equal(HttpStatusCode.Forbidden, stale.StatusCode);
        }
        var freshAdmission = await Authorize(StartRun(Guid.NewGuid().ToString()));
        using var fresh = await providerHttp.PostAsJsonAsync(providerRoute + "/admit", new CoreAgentReference(freshAdmission.AdmissionRef));
        Assert.Equal(HttpStatusCode.OK, fresh.StatusCode);
    }

    [Fact]
    public async Task MetadataCannotRelayPromptsAndNativeExecutionRequiresCurrentAdministrator()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var service = host.Services.GetRequiredService<CoreAgentExecution>();
        var now = DateTimeOffset.UtcNow; var caller = Record("unrelated.consumer", now);
        var provider = new HostyProviderRef("unrelated.provider", now.ToString("O"), "native");
        var invalid = new CoreAgentAuthorizeRequest(provider, "capabilities", "GET", "/capabilities", new string('0', 64),
            Ceiling: JsonSerializer.SerializeToElement(new { prompt = "content must stay with provider" }));
        var error = await Assert.ThrowsAsync<CoreProviderException>(() => service.Authorize(caller, "", invalid, default));
        Assert.Equal("invalid_input", error.Error.Code);
        foreach (var digest in new[] { "prompt content", new string('A', 64), new string('a', 65) })
        {
            var digestError = await Assert.ThrowsAsync<CoreProviderException>(() => service.Authorize(caller, "",
                invalid with { Ceiling = null, ConfigurationDigest = digest }, default));
            Assert.Equal("invalid_input", digestError.Error.Code);
        }
        await Assert.ThrowsAsync<CoreProviderException>(() => service.Authorize(caller, "", invalid with { Ceiling = null, Operation = "runs.start" }, default));
    }

    [Theory]
    [InlineData("connections.usage", "usage")]
    [InlineData("connections.models", "models")]
    public async Task ConnectionMetadataAuthorizesTheBoundedPublicOpaqueIdContract(string operation, string suffix)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var now = DateTimeOffset.UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
            [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var consumer = Record("unrelated.consumer", now) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders] };
        var provider = Record("independent.provider", now) with { RuntimeState = "running", ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/api/agent/v2", 2, [])] } };
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(consumer); await apps.UpsertAppAsync(provider);
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, "owner");
        using var http = host.CreateClient();
        http.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(consumer.Id));
        http.DefaultRequestHeaders.Add("X-Hosty-User-Token", credential.AccessToken);
        foreach (var id in new[] { "account_one-A9", "_", new string('a', 256), "", new string('a', 257), "account/one", "account%2Fone", "account.one", "account one", "аккаунт" })
        {
            var valid = id is "account_one-A9" or "_" || id.Length == 256;
            var input = new CoreAgentAuthorizeRequest(new(provider.Id, PanelIdentity.Installation(provider), "native"),
                operation, "GET", $"/connections/{id}/{suffix}", new string('0', 64));
            using var response = await http.PostAsJsonAsync($"/api/internal/apps/{consumer.Id}/agent/authorize", input);
            Assert.Equal(valid ? HttpStatusCode.OK : HttpStatusCode.BadRequest, response.StatusCode);
            if (valid)
            {
                var binding = (await response.Content.ReadFromJsonAsync<JsonElement>()).Deserialize(CoreJson.TypeInfo<CoreAgentBinding>())!;
                var actor = await host.Services.GetRequiredService<CoreAgentExecution>().Introspect(provider,
                    new(binding.Token, operation, "GET", input.Path, input.BodyHash), default);
                Assert.Equal(consumer.Id, actor.CallerAppId);
            }
            else
                Assert.Contains("invalid_input", await response.Content.ReadAsStringAsync());
        }
    }

    [Theory]
    [InlineData("cancelled")]
    [InlineData("failed")]
    [InlineData("completed")]
    public async Task ExpiredExecutionCanSettleOwnDecisionMetadataWithoutAdmittingNewEffects(string terminalState)
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var apps = host.Services.GetRequiredService<AppRegistryStore>(); var now = DateTimeOffset.UtcNow;
        var user = new HostUserRecord("owner", "owner@example.test", "Owner", "host.admin", false, now, now);
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1, [user], [], [], []));
        var consumer = Record("other.consumer", now) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders] };
        var provider = Record("other.provider", now) with { RuntimeState = "running", ConfirmedRoles = ["agent"],
            GrantedCorePermissions = [CoreAppPermissions.DecisionsRead, CoreAppPermissions.DecisionsRequest, CoreAppPermissions.DecisionsRespond],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/api/agent/v2", 2, [])] } };
        await apps.UpsertAppAsync(consumer); await apps.UpsertAppAsync(provider);
        var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, user.Id);
        var agent = host.Services.GetRequiredService<CoreAgentExecution>();
        var sessionId = Guid.NewGuid().ToString(); var runId = Guid.NewGuid().ToString();
        var request = new CoreAgentAuthorizeRequest(new(provider.Id, PanelIdentity.Installation(provider), "native"), "runs.start", "PUT",
            $"/sessions/{sessionId}/runs/{runId}", new string('d', 64), SessionId: sessionId, RunId: runId);
        var binding = await agent.Authorize(consumer, credential.AccessToken, request, default);
        await agent.Admit(provider, binding.AdmissionRef, default);
        var decisions = host.Services.GetRequiredService<CoreDecisionService>();
        var decisionInput = new HostyDecisionCreate(Guid.NewGuid().ToString(), new("original-question", "Input required", [new("q", "Continue?")]));
        var created = await decisions.CreateAsync(await agent.DecisionCaller(provider, binding.AdmissionRef, default), decisionInput);
        var other = await decisions.CreateAsync(new(user, "another-source", provider, null), decisionInput with { RequestId = Guid.NewGuid().ToString(), Input = decisionInput.Input with { CorrelationKey = "another-question" } });
        var source = await agent.DecisionCaller(provider, binding.AdmissionRef, default);
        var running = await decisions.CreateAsync(source, decisionInput with { RequestId = Guid.NewGuid().ToString(), Input = decisionInput.Input with { CorrelationKey = "running-question" } });
        running = await decisions.ResolveAsync(new(user, "operator", null, null, true), running.Id,
            new(Guid.NewGuid().ToString(), running.Revision, new Dictionary<string, HostyDecisionAnswer> { ["q"] = new(Text: "Yes") }));
        running = await decisions.AckAsync(source, running.Id, new(Guid.NewGuid().ToString(), running.Resolution!.Revision));
        var continuation = Guid.NewGuid().ToString();
        running = await decisions.ContinueAsync(source, running.Id, new(Guid.NewGuid().ToString(), continuation, running.Continuation!.Revision, "admitted"));
        running = await decisions.ContinueAsync(source, running.Id, new(Guid.NewGuid().ToString(), continuation, running.Continuation!.Revision, "running"));
        await host.Services.GetRequiredService<CoreAgentAuthorizationStore>().Change(binding.AdmissionRef, row => row with { ExpiresAt = now.AddMinutes(-1) }, default);
        var retained = await agent.DecisionCaller(provider, binding.AdmissionRef, default, metadataOnly: true);
        Assert.Equal(created.Id, (await decisions.GetAsync(retained, created.Id)).Id);
        await Assert.ThrowsAsync<CoreProviderException>(() => decisions.GetAsync(retained, other.Id));
        await Assert.ThrowsAsync<AppIdentityException>(() => decisions.CreateAsync(retained, decisionInput));
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.DecisionCaller(provider, binding.AdmissionRef, default));
        using var http = host.CreateClient();
        http.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(provider.Id));
        http.DefaultRequestHeaders.Add(CoreAgentExecution.ExecutionHeader, binding.AdmissionRef);
        var root = $"/api/internal/apps/{provider.Id}/decisions/v1";
        Assert.Equal(HttpStatusCode.OK, (await http.GetAsync(root + "/requests/" + created.Id)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await http.PostAsJsonAsync(root + "/requests", decisionInput)).StatusCode);
        var resolved = await decisions.ResolveAsync(new(user, "operator", null, null, true), created.Id,
            new(Guid.NewGuid().ToString(), created.Revision, new Dictionary<string, HostyDecisionAnswer> { ["q"] = new(Text: "Yes") }));
        var ack = await http.PostAsJsonAsync(root + "/responses/" + created.Id + "/ack", new HostyDecisionAck(Guid.NewGuid().ToString(), resolved.Resolution!.Revision));
        Assert.Equal(HttpStatusCode.OK, ack.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await http.PostAsJsonAsync(root + "/requests/" + created.Id + "/resolve",
            new HostyDecisionResolve(Guid.NewGuid().ToString(), resolved.Revision, new Dictionary<string, HostyDecisionAnswer> { ["q"] = new(Text: "Again") }))).StatusCode);
        var late = new HostyDecisionContinue(Guid.NewGuid().ToString(), continuation, running.Continuation!.Revision, terminalState,
            terminalState == "cancelled" ? "cancelled" : terminalState == "failed" ? "provider_failed" : null);
        var reportRoute = root + "/requests/" + running.Id + "/continuation";
        var report = await http.PostAsJsonAsync(reportRoute, late);
        Assert.Equal(HttpStatusCode.OK, report.StatusCode);
        var reportedJson = await report.Content.ReadAsStringAsync();
        var settled = JsonSerializer.Deserialize(reportedJson, CoreJson.TypeInfo<HostyDecisionRecord>());
        Assert.Equal(terminalState, settled!.Continuation!.State);
        Assert.Equal(reportedJson, await (await http.PostAsJsonAsync(reportRoute, late)).Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.NotFound, (await http.PostAsJsonAsync(root + "/requests/" + other.Id + "/continuation", late)).StatusCode);
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.DecisionCaller(provider with { Id = "different.provider" }, binding.AdmissionRef, default, metadataOnly: true));
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.DecisionCaller(provider with { InstalledAt = now.AddSeconds(1) }, binding.AdmissionRef, default, metadataOnly: true));
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.Admit(provider, binding.AdmissionRef, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.Renew(provider, binding.AdmissionRef, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.McpToken(provider, new(binding.AdmissionRef, new("core")), default));
    }

    [Fact]
    public async Task HistoryDeliveryAuthenticatesBothInstallationsIndependentlyOfBrowserSessions()
    {
        var clock = new TestClock(DateTimeOffset.UtcNow);
        await using var host = await CoreHttpHarness.StartAsync(clock);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var tokens = host.Services.GetRequiredService<AppServiceTokenService>();
        var consumer = Record("consumer.one", clock.UtcNow) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders] };
        var otherConsumer = consumer with { Id = "consumer.two" };
        var provider = Record("independent.runtime", clock.UtcNow) with
        {
            RuntimeState = "running", ConfirmedRoles = ["agent"],
            Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/api/agent/v2", 2, [])] },
        };
        var otherProvider = provider with { Id = "other.runtime" };
        foreach (var app in new[] { consumer, otherConsumer, provider, otherProvider }) await apps.UpsertAppAsync(app);
        using var http = host.CreateClient();
        var reference = new HostyProviderRef(provider.Id, PanelIdentity.Installation(provider), "native");
        async Task<HttpResponseMessage> Post(string targetApp, string serviceApp, string operation, object body)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/internal/apps/{targetApp}/agent/{operation}")
                { Content = JsonContent.Create(body) };
            request.Headers.Authorization = new("Bearer", tokens.CreateToken(serviceApp));
            return await http.SendAsync(request);
        }
        async Task<CoreAgentHistoryBinding> Issue(AppRecord caller)
        {
            using var response = await Post(caller.Id, caller.Id, "history/token", new CoreAgentHistoryRequest(reference));
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<CoreAgentHistoryBinding>())!;
        }
        Task<HttpResponseMessage> Inspect(CoreAgentHistoryBinding binding, string key = "native") =>
            Post(provider.Id, provider.Id, "history/introspect", new CoreAgentHistoryIntrospection(binding.Token, key));

        var first = await Issue(consumer);
        var second = await Issue(otherConsumer);
        foreach (var (caller, binding) in new[] { (consumer, first), (otherConsumer, second) })
        {
            using var response = await Inspect(binding);
            response.EnsureSuccessStatusCode();
            var identity = (await response.Content.ReadFromJsonAsync<CoreAgentHistoryInvocation>())!;
            Assert.Equal(caller.Id, identity.CallerAppId);
            Assert.Equal(caller.InstalledAt.ToString("O"), identity.CallerInstallation);
            Assert.Equal(reference, identity.Provider);
            Assert.Equal(clock.UtcNow.AddHours(4), identity.ExpiresAt);
            Assert.Equal(binding.ExpiresAt, identity.ExpiresAt);
            Assert.Equal("http://127.0.0.1:3999/api/agent/v2", binding.Endpoint);
        }
        using var impersonation = await Post(consumer.Id, otherConsumer.Id, "history/token", new CoreAgentHistoryRequest(reference));
        Assert.Equal(HttpStatusCode.Unauthorized, impersonation.StatusCode);
        using var wrongAudience = await Post(otherProvider.Id, otherProvider.Id, "history/introspect", new CoreAgentHistoryIntrospection(first.Token, "native"));
        Assert.Equal(HttpStatusCode.Unauthorized, wrongAudience.StatusCode);
        using var wrongKey = await Inspect(first, "another");
        Assert.Equal(HttpStatusCode.Unauthorized, wrongKey.StatusCode);
        using var execution = await Post(provider.Id, provider.Id, "introspect",
            new CoreAgentIntrospection(first.Token, "runs.cancel", "POST", $"/runs/{Guid.NewGuid()}/cancel", new string('0', 64)));
        Assert.Equal(HttpStatusCode.Unauthorized, execution.StatusCode);

        await apps.UpsertAppAsync(consumer with { GrantedCorePermissions = [] });
        using var revoked = await Inspect(first);
        Assert.Equal(HttpStatusCode.Forbidden, revoked.StatusCode);
        using var cannotRenew = await Post(consumer.Id, consumer.Id, "history/token", new CoreAgentHistoryRequest(reference));
        Assert.Equal(HttpStatusCode.Forbidden, cannotRenew.StatusCode);
        using var unrelated = await Inspect(second);
        Assert.Equal(HttpStatusCode.OK, unrelated.StatusCode);
        await apps.UpsertAppAsync(consumer with { InstalledAt = clock.UtcNow.AddMinutes(1) });
        using var reinstalled = await Inspect(first);
        Assert.Equal(HttpStatusCode.Forbidden, reinstalled.StatusCode);
        await apps.UpsertAppAsync(provider with { PermissionRevision = "changed" });
        using var staleProvider = await Inspect(second);
        Assert.Equal(HttpStatusCode.Unauthorized, staleProvider.StatusCode);
        var current = await Issue(otherConsumer);
        clock.UtcNow = current.ExpiresAt;
        using var expired = await Inspect(current);
        Assert.Equal(HttpStatusCode.Unauthorized, expired.StatusCode);
    }

    private sealed class TestClock(DateTimeOffset now) : IClock
    {
        public DateTimeOffset UtcNow { get; set; } = now;
    }

    private static AppRecord Record(string id, DateTimeOffset now) => new(id, id, null, "0.1.0", "runtime", false, "installed", null, null,
        "local", "installed", "stopped", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now);
}
