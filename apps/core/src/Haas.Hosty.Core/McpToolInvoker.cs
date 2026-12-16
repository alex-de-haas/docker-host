using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Haas.Hosty.Launch;
using ModelContextProtocol;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;

namespace Haas.Hosty.Core;

internal sealed record McpDirectCall(string TargetId, string Key, string Name, JsonElement Arguments);
internal sealed record McpInvocationResult(JsonElement Result);

// Targets introspect names, not arguments. For approved app calls only Core receives
// the invocable bearer and sends the exact reviewed arguments to the registered URL.
internal sealed class McpToolInvoker(McpToolAccess tools, AssistantMcpAccess access, McpCallTickets tickets,
    AppRegistryStore apps, AppIdentityService identity, IClock clock, HostyCoreRuntimeConfig config, McpInvocationApproval approvals)
{
    private static AppIdentityException Denied() => new("permission_denied", "The requested MCP invocation is not authorized.");

    internal async Task<McpInvocationResult> DispatchAsync(AppRecord provider, McpAskRequest input, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(input.Token) || input.Arguments.ValueKind != JsonValueKind.Object
            || access.ReadVerifiedClaims(input.Token) is not { AgentAdmissionRef: not null, Ticket: { RelayOnly: true } ticket } claims
            || claims.Audience == AgentMcpDirectory.CoreId || claims.Caller != provider.Id || claims.CallerInstallation != provider.InstalledAt
            || !tickets.Consume(ticket, input.Name, input.Arguments)) throw Denied();
        var actor = await access.ValidateClaimsAsync(claims, claims.Audience, ct);
        if (actor?.PermissionSource is not { } source || actor.AllowedTools?.Contains(input.Name) != true) throw Denied();
        var consumer = await apps.GetAppAsync(source.AppId, ct);
        if (consumer is null || consumer.InstalledAt != source.Installation) throw Denied();
        return await Forward(consumer, claims, input.Arguments, ct);
    }

    internal async Task<McpInvocationResult> DirectAsync(InstallationCaller caller, McpDirectCall input, CancellationToken ct)
    {
        if (caller.AppId is null || caller.Token is null || string.IsNullOrWhiteSpace(input.TargetId)
            || string.IsNullOrWhiteSpace(input.Key) || input.Arguments.ValueKind != JsonValueKind.Object) throw Denied();
        var consumer = await apps.GetAppAsync(caller.AppId, ct) ?? throw Denied();
        var target = await tools.Target(input.TargetId, input.Key, caller.UserId, ct);
        var scope = await tools.ScopeAsync(consumer, target, input.Key, ct);
        var rule = scope.Rules.SingleOrDefault(r => r.Name == input.Name) ?? throw Denied();
        var hash = AppIdentityService.HashToken(caller.Token);
        var actor = await identity.RequireActivityHashAsync(hash, consumer.Id, ct);
        if (actor.UserId != caller.UserId || actor.HostRole != "host.admin") throw Denied();
        if (rule.Mode == "ask")
            await approvals.RequireApprovalAsync(actor.UserId, consumer.Id, input.TargetId, input.Key, input.Name, input.Arguments, ct);
        var ticket = new McpCallTicket(Guid.NewGuid().ToString("N"), input.Name, McpToolAccess.ArgumentHash(input.Arguments));
        var claims = new AssistantMcpClaims(consumer.Id, input.TargetId, actor.UserId, hash, consumer.InstalledAt,
            target?.InstalledAt, "direct:" + scope.Revision, clock.UtcNow.AddSeconds(30).ToUnixTimeSeconds(),
            AgentTargetKey: input.Key, Ticket: ticket);
        return await Forward(consumer, claims, input.Arguments, ct);
    }

    internal async Task<AssistantMcpActor?> ValidateDirectAsync(AssistantMcpClaims claims, CancellationToken ct)
    {
        if (claims.Ticket is not { } ticket || claims.AgentTargetKey is not { } key) return null;
        var actor = await identity.RequireActivityHashAsync(claims.GrantHash, claims.Caller, ct);
        var consumer = await apps.GetAppAsync(claims.Caller, ct);
        if (actor.UserId != claims.UserId || actor.HostRole != "host.admin" || consumer?.InstalledAt != claims.CallerInstallation) return null;
        var target = claims.Audience == AgentMcpDirectory.CoreId ? null : await apps.GetAppAsync(claims.Audience, ct);
        if (target?.InstalledAt != claims.TargetInstallation || claims.Audience != AgentMcpDirectory.CoreId && target is null) return null;
        if (target is not null) await identity.RequireAccessibleUserAsync(target.Id, claims.UserId, ct);
        var scope = await tools.ScopeAsync(consumer, target, key, ct);
        if (claims.GrantRevision != "direct:" + scope.Revision || !scope.Rules.Any(t => t.Name == ticket.Name)) return null;
        return new(actor.UserId, actor.HostRole, consumer, AllowedTools: [ticket.Name], EffectivePermissions: consumer.GrantedCorePermissions,
            PermissionSource: new(consumer.Id, consumer.InstalledAt), ToolScope: scope, Ticket: ticket);
    }

    private async Task<McpInvocationResult> Forward(AppRecord consumer, AssistantMcpClaims claims, JsonElement arguments, CancellationToken ct)
    {
        var key = claims.AgentTargetKey!;
        var target = await tools.Target(claims.Audience, key, claims.UserId, ct);
        var ticket = claims.Ticket! with { Id = Guid.NewGuid().ToString("N"), RelayOnly = false };
        if (target?.InstalledAt != claims.TargetInstallation) throw Denied();
        var endpoint = target is null ? config.ListenUrl.TrimEnd('/') + "/api/mcp"
            : AppSummary.BuildInterfaceSummaries(target.Interfaces, target.Endpoints, useTransportUrls: true)?
                .GetValueOrDefault("mcp")?.SingleOrDefault(i => i.Key == key)?.Url;
        if (endpoint is null) throw Denied();
        var definitions = await tools.Definitions(consumer, claims.UserId, target, key, ct);
        var actor = await access.ValidateClaimsAsync(claims, claims.Audience, ct);
        if (actor?.ToolScope is not { } scope || actor.AllowedTools?.Contains(ticket.Name) != true
            || !definitions.TryGetValue(ticket.Name, out var tool)
            || !scope.Rules.Any(t => t.Name == ticket.Name && t.Digest == McpToolAccess.Hash(tool))) throw Denied();
        var token = access.Sign(claims with { Ticket = ticket });
        tickets.Register(ticket, claims.Expires);
        try
        {
            using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false });
            await using var transport = new HttpClientTransport(new()
            {
                Endpoint = new Uri(endpoint), TransportMode = HttpTransportMode.StreamableHttp,
                AdditionalHeaders = new Dictionary<string, string> { ["Authorization"] = "Bearer " + token }
            }, client);
            await using var mcp = await McpClient.CreateAsync(transport,
                new McpClientOptions { ProtocolVersion = "2025-06-18" }, cancellationToken: ct);
            var result = await mcp.CallToolAsync(new CallToolRequestParams
            {
                Name = ticket.Name,
                Arguments = arguments.EnumerateObject().ToDictionary(p => p.Name, p => p.Value, StringComparer.Ordinal)
            }, ct);
            return new(JsonSerializer.SerializeToElement(result,
                (JsonTypeInfo<CallToolResult>)McpJsonUtilities.DefaultOptions.GetTypeInfo(typeof(CallToolResult))));
        }
        catch (Exception ex) when (ex is HttpRequestException or McpException or JsonException or InvalidOperationException or ArgumentException)
        { throw new AppLifecycleException("mcp_call_failed", "The MCP source did not return a valid result. Check the operation before retrying."); }
        finally { tickets.Consume(ticket, ticket.Name, null); }
    }
}
