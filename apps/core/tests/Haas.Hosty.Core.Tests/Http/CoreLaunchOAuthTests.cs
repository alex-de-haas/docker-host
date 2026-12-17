using System.Text.Json;
using Haas.Hosty.Core;
using HostySdk.App;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class CoreLaunchOAuthTests
{
    [Fact]
    public async Task RetainedOpeningSurvivesRotationButStillRequiresTheSameLiveGrantAndLaunchScope()
    {
        await using var host = await CoreHttpHarness.StartAsync();
        var clock = host.Services.GetRequiredService<IClock>();
        var now = clock.UtcNow;
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        await users.WriteAsync(new(1, [new("owner", "owner@example.test", "Owner", "host.admin", false, now, now)], [], [], []));
        var app = new AppRecord("independent.sessions", "Independent", null, "1.0.0", "runtime", false, "installed", null, null,
            "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now)
        {
            ConfirmedRoles = ["agent-sessions"], Endpoints = [new("api", "http", "http://executor.invalid", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>>
                { ["agent-sessions"] = [new("custom", "api", "/v1", 1, ["session.start"])] }
        };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(app);
        var provider = new HostyProviderRef(app.Id, PanelIdentity.Installation(app), "custom");
        var oauth = host.Services.GetRequiredService<OAuthStore>();
        var grant = new OAuthGrantRecord("fixture-grant", "fixture-client", "owner", AccessTokenScopes.CoreAudience,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpFull], "old-refresh-hash", now, now.AddHours(24));
        await oauth.UpdateAsync<object?>(state => (state with
        {
            Grants = [grant], Clients = [new(grant.ClientId, "Fixture", [], now)]
        }, null));
        string[] scopes = [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead, AccessTokenScopes.McpAgentSessionsStart];
        var credential = await AccessTokenEndpoints.IssueAsync(grant.UserId, AccessTokenKinds.OAuth, "Fixture", users,
            clock, host.Services.GetRequiredService<AuthLifetimes>(), default,
            audience: grant.Audience, scopes: scopes, grantId: grant.Id);
        var http = new DefaultHttpContext();
        http.Request.Headers.Authorization = "Bearer " + credential.Id;
        var authorization = host.Services.GetRequiredService<CoreCapabilityAuthorization>();
        var caller = await authorization.RequireAsync(http.Request, scopes, [], default);
        var claims = new CoreProviderClaims(2, grant.UserId, caller.PrincipalId, caller.Authority!, provider, app.PermissionRevision,
            "agent-sessions", "sessions.start", "POST", "/sessions/start", new string('0', 64), [Guid.NewGuid().ToString("D")],
            now.AddMinutes(2).ToUnixTimeSeconds());
        Assert.DoesNotContain("launchOAuth", CoreJson.Text(claims));
        Assert.Same(caller.Authority, await authorization.RetainLaunchOriginAsync(claims with { Operation = "profiles.list" }, default));
        var serialized = CoreJson.Text(claims with { Origin = await authorization.RetainLaunchOriginAsync(claims, default) });
        Assert.DoesNotContain(credential.Id, serialized);
        Assert.DoesNotContain(caller.Authority!.CredentialHash!, serialized);
        var origin = JsonSerializer.Deserialize(serialized, CoreJson.TypeInfo<CoreProviderClaims>())!.Origin;
        Task<CoreCapabilityCaller> Current(string operation = "start_session", HostyProviderRef? target = null)
            => authorization.RevalidateAsync(origin, grant.UserId, caller.PrincipalId, "agent-sessions", target ?? provider, operation, default);

        await users.UpdateAsync(state => state with { Sessions = [] });
        await oauth.UpdateAsync<object?>(state => (state with
        {
            Grants = [grant with { RefreshTokenHash = "new-refresh-hash", RotatedAt = now }]
        }, null));
        await Assert.ThrowsAsync<AppIdentityException>(() => authorization.RetainLaunchOriginAsync(claims, default));
        var retained = await Current();
        retained.Require(AccessTokenScopes.McpAgentSessionsStart, "");
        Assert.Throws<AppIdentityException>(() => retained.Require(AccessTokenScopes.McpAgentSessionsControl, ""));
        await Assert.ThrowsAsync<AppIdentityException>(() => Current("agent_run_cancel"));
        await Assert.ThrowsAsync<AppIdentityException>(() => Current(target: provider with { Key = "other" }));
        await oauth.UpdateAsync<object?>(state => (state with { Grants = [grant with { Scopes = [AccessTokenScopes.McpRead] }] }, null));
        await Assert.ThrowsAsync<AppIdentityException>(() => Current());
        await oauth.UpdateAsync<object?>(state => (state with { Grants = [grant with { RevokedAt = now }] }, null));
        await Assert.ThrowsAsync<AppIdentityException>(() => Current());
    }
}
