using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record McpAskRequest(string Token, string Name, JsonElement Arguments);
internal sealed record McpAskResponse(string Token);
internal sealed record McpCallTicket(string Id, string Name, string ArgumentHash, bool RelayOnly = false);

// A pending approval never changes a stored rule. Only the waiting provider receives a
// short-lived signed credential. Introspection and dispatch share the same single-use fence.
internal sealed class McpCallTickets(AssistantMcpAccess access, McpInvocationApproval approvals, IClock clock)
{
    private readonly Dictionary<string, long> tickets = new(StringComparer.Ordinal);

    internal async Task<McpAskResponse> IssueAsync(AppRecord provider, McpAskRequest request,
        CoreAgentExecution execution, CancellationToken ct)
    {
        static AppIdentityException Denied() => new("permission_denied", "This MCP call cannot be approved.");
        if (string.IsNullOrEmpty(request.Token) || request.Arguments.ValueKind != JsonValueKind.Object
            || access.ReadVerifiedClaims(request.Token) is not { AgentAdmissionRef: not null, Ticket: null } claims
            || claims.Caller != provider.Id || claims.CallerInstallation != provider.InstalledAt) throw Denied();
        var actor = await access.ValidateClaimsAsync(claims, claims.Audience, ct);
        if (actor?.PermissionSource is not { } source ||
            actor.ToolScope?.Rules.Any(r => r.Name == request.Name && r.Mode == "ask") != true) throw Denied();
        var ticket = new McpCallTicket(Guid.NewGuid().ToString("N"), request.Name, McpToolAccess.ArgumentHash(request.Arguments),
            claims.Audience != AgentMcpDirectory.CoreId);
        await approvals.RequireApprovalAsync(actor.UserId, source.AppId, claims.Audience, claims.AgentTargetKey ?? "default",
            request.Name, request.Arguments, ct);
        // An approval may outlast the original bearer. Validate the original execution, exact
        // policy revision and the user's current authority again before releasing the call.
        var expires = clock.UtcNow.AddSeconds(30).ToUnixTimeSeconds();
        var approved = claims with { Expires = expires, Ticket = ticket };
        var current = await access.ValidateClaimsAsync(approved, claims.Audience, ct);
        if (current?.AllowedTools?.Contains(request.Name) != true || current.PermissionSource != source) throw Denied();
        Register(ticket, expires);
        return new(access.Sign(approved, claims.Audience == AgentMcpDirectory.CoreId ? execution.CoreMcpCatalogRevision : null));
    }

    internal void Register(McpCallTicket ticket, long expires)
    {
        lock (tickets)
        {
            var now = clock.UtcNow.ToUnixTimeSeconds();
            foreach (var id in tickets.Where(t => t.Value <= now).Select(t => t.Key).ToArray())
                tickets.Remove(id);
            tickets.Add(ticket.Id, expires);
        }
    }

    internal bool Consume(McpCallTicket ticket, string name, JsonElement? arguments)
    {
        if (ticket.Name != name || (arguments is { } args && McpToolAccess.ArgumentHash(args) != ticket.ArgumentHash)) return false;
        lock (tickets) return tickets.Remove(ticket.Id, out var expires) && expires > clock.UtcNow.ToUnixTimeSeconds();
    }
}

internal static class McpToolEndpoints
{
    internal static void Map(WebApplication app)
    {
        const string root = "/api/internal/apps/{appId}/mcp";
        app.MapGet(root + "/sources", (string appId, HttpRequest request, InstallationApprovalService auth,
            AppRegistryStore apps, McpToolAccess tools, CancellationToken ct) => Handle(async () =>
        {
            await Authorize(appId, request, auth, ct);
            var consumer = await apps.GetAppAsync(appId, ct) ?? throw new AppIdentityException("app_access_denied", "The application is unavailable.");
            var sources = new List<McpToolSource>();
            async Task Add(AppRecord? target, string key, bool ready)
            {
                var scope = await tools.ScopeAsync(consumer, target, key, ct);
                sources.Add(new(target?.Id ?? AgentMcpDirectory.CoreId, target is null ? null : PanelIdentity.Installation(target),
                    key, target?.DisplayName ?? "Core", scope.Rules.Length > 0, scope.Revision, ready,
                    scope.Rules.Select(r => r.Name).ToArray()));
            }
            await Add(null, "default", true);
            foreach (var target in await apps.ListAppRecordsAsync(ct))
            {
                if (target.Interfaces?.ContainsKey("mcp") != true) continue;
                foreach (var source in AppSummary.BuildInterfaceSummaries(target.Interfaces, target.Endpoints, useTransportUrls: true)?
                    .GetValueOrDefault("mcp") ?? [])
                    await Add(target, source.Key, target.RuntimeState == "running" && source.Url is not null);
            }
            return CoreJson.Json(new McpToolSources(sources.ToArray()));
        }));
        app.MapPost(root + "/call", (string appId, HttpRequest request, McpDirectCall input,
            InstallationApprovalService auth, McpToolInvoker invoker, CancellationToken ct) => Handle(async () =>
        {
            var caller = await Authorize(appId, request, auth, ct);
            return CoreJson.Json(await invoker.DirectAsync(caller, input, ct));
        }));
        app.MapGet(root + "/tools/{targetId}", (string appId, string targetId, string? key, HttpRequest request,
            InstallationApprovalService auth, McpToolAccess tools, CancellationToken ct) => Handle(async () =>
        {
            var caller = await Authorize(appId, request, auth, ct);
            return CoreJson.Json(new McpToolCatalog((await tools.CatalogAsync(appId, caller.UserId, targetId, key ?? "default", ct)).ToArray()));
        }));
    }

    private static async Task<InstallationCaller> Authorize(string id, HttpRequest request, InstallationApprovalService auth, CancellationToken ct)
    {
        var caller = await auth.AuthenticateAppAsync(id, request, ct);
        await auth.RequirePermissionAsync(caller, CoreAppPermissions.UseMcp, ct);
        return caller;
    }

    private static async Task<IResult> Handle(Func<Task<IResult>> action)
    {
        try { return await action(); }
        catch (AppIdentityException ex) { return CoreJson.Json(new ErrorResponse(ex.Code, ex.Message), AuthEndpoints.MapIdentityErrorStatus(ex.Code)); }
        catch (AppLifecycleException ex) { return CoreJson.Json(new ErrorResponse(ex.Code, ex.Message), ex.Code == "mcp_catalog_unavailable" ? 503 : 409); }
    }
}
