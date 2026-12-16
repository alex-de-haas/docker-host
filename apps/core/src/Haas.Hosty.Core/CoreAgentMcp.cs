using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

internal sealed record CoreAgentMcpTarget(string Kind, string? AppId = null, string? InstallationId = null, string? Key = null);
internal sealed record CoreAgentMcpRequest(string AdmissionRef, CoreAgentMcpTarget Target, string[]? Tools = null, int? ToolPolicyVersion = null);
internal sealed record CoreAgentMcpToken(string Url, string Token, DateTimeOffset ExpiresAt,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? CatalogRevision = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ToolRevision = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] McpToolRule[]? ToolRules = null);

internal sealed partial class CoreAgentExecution
{
    // Core's tool catalog is fixed for the lifetime of this singleton.
    internal string CoreMcpCatalogRevision { get; } = Guid.NewGuid().ToString("N");

    private async Task<(CoreAgentAuthorization Record, CoreCapabilityCaller Origin, AppRecord? Target,
        AssistantTargetGrant Grant, string[]? Allowed, McpToolScope? Rules)> McpScope(AppRecord provider, string reference,
        string targetId, string? installation, string key, string[]? requested, CancellationToken ct)
    {
        var (record, origin) = await ValidateRecord(provider, await store.Get(reference, ct), ct);
        if (record.ExternalSessionProvider is not null)
            throw new AppIdentityException("permission_denied", "An external chat launch grants no additional MCP targets.");
        if (record.Authority is not null && (origin.App?.Id != record.CallerAppId || origin.App.InstalledAt != record.CallerInstallation))
            throw new CoreProviderException("mcp_origin_unsupported", "Configured MCP connections require the retained task's originating consumer grant.", 422);
        JsonElement selected = default;
        if (record.Request.Ceiling is { } ceiling && ceiling.TryGetProperty("mcp", out var mcp)
            && mcp.ValueKind == JsonValueKind.Object && mcp.TryGetProperty("targets", out var targets) && targets.ValueKind == JsonValueKind.Array)
            foreach (var entry in targets.EnumerateArray())
            {
                if (!entry.TryGetProperty("target", out var target)) continue;
                var kind = target.GetProperty("kind").GetString();
                if (targetId == AgentMcpDirectory.CoreId ? kind == "core" : kind == "app"
                    && target.GetProperty("appId").GetString() == targetId
                    && target.GetProperty("installationId").GetString() == installation
                    && target.GetProperty("key").GetString() == key) { selected = entry; break; }
            }
        if (selected.ValueKind == JsonValueKind.Undefined) throw new AppIdentityException("permission_denied", "This MCP target is outside the accepted execution ceiling.");
        var targetApp = targetId == AgentMcpDirectory.CoreId ? null : await apps.GetAppAsync(targetId, ct);
        if (targetId != AgentMcpDirectory.CoreId && (targetApp is null || PanelIdentity.Installation(targetApp) != installation
            || targetApp.Interfaces?.ContainsKey("mcp") != true)) throw new AppIdentityException("permission_denied", "The selected MCP installation changed.");
        McpToolScope? rules = null;
        AssistantTargetGrant? grant;
        if (origin.App is { } consumer && McpToolAccess.Managed(consumer))
        {
            if (consumer.Id != record.CallerAppId || consumer.InstalledAt != record.CallerInstallation
                || origin.EffectivePermissions?.Contains(CoreAppPermissions.UseMcp) == false)
                throw new AppIdentityException("mcp_access_denied", "A current originating MCP consumer is required.");
            rules = await toolAccess.ScopeAsync(consumer, targetApp, key, ct);
            grant = new(consumer.InstalledAt, "tools:" + rules.Revision);
        }
        else
        {
            var policy = (await policies.ReadAsync(ct)).Targets.GetValueOrDefault(targetId);
            grant = policy?.Assistants?.GetValueOrDefault(record.CallerAppId);
            if (grant is null || !(grant.Enabled ?? policy!.Offered) || policy!.InstalledAt != targetApp?.InstalledAt
                || grant.InstalledAt != record.CallerInstallation) throw new AppIdentityException("mcp_access_denied", "The originating consumer has no current target grant.");
        }
        if (targetApp is not null) await identity.RequireAccessibleUserAsync(targetId, record.UserId, ct);
        string[]? allowed = selected.TryGetProperty("tools", out var tools) && tools.ValueKind != JsonValueKind.Null ? tools.EnumerateArray().Select(t => t.GetString() ?? "").ToArray() : null;
        // The admission already stores the complete ceiling. Avoid duplicating hundreds
        // of names in a bounded bearer when the provider simply echoes that ceiling.
        var narrowed = requested is not null && (allowed is null || !allowed.SequenceEqual(requested));
        if (requested is not null)
        {
            if (requested.Length > 1000 || requested.Any(t => string.IsNullOrWhiteSpace(t) || allowed is not null && !allowed.Contains(t)))
                throw new AppIdentityException("permission_denied", "The requested tool subset exceeds the execution ceiling.");
            allowed = requested;
        }
        if (selected.TryGetProperty("policy", out var policySelection) && policySelection.ValueKind == JsonValueKind.Object
            && policySelection.TryGetProperty("tools", out var toolPolicies) && toolPolicies.ValueKind == JsonValueKind.Object)
        {
            var disabled = toolPolicies.EnumerateObject().Where(p => p.Value.GetProperty("mode").GetString() == "disabled").Select(p => p.Name);
            grant = grant with { DeniedTools = (grant.DeniedTools ?? []).Concat(disabled).Distinct(StringComparer.Ordinal).ToArray() };
        }
        if (rules is not null)
            rules = rules with { Rules = rules.Rules.Where(r => (allowed is null || allowed.Contains(r.Name))
                && grant.DeniedTools?.Contains(r.Name) != true).ToArray() };
        return (record, origin, targetApp, grant, rules is not null && !narrowed ? null : allowed, rules);
    }
    internal async Task<CoreAgentMcpToken> McpToken(AppRecord provider, CoreAgentMcpRequest input, CancellationToken ct)
    {
        if (input.Target.Kind is not ("core" or "app")) throw Invalid("Select a declared Core or app MCP target.");
        var targetId = input.Target.Kind == "core" ? AgentMcpDirectory.CoreId : input.Target.AppId ?? "";
        var key = input.Target.Key ?? "default";
        var (record, _, target, grant, allowed, rules) = await McpScope(provider, input.AdmissionRef, targetId,
            input.Target.InstallationId, key, input.Tools, ct);
        if (rules is not null && input.ToolPolicyVersion != 1)
            throw new AppIdentityException("mcp_access_denied", "The agent provider must support reviewed MCP tools.");
        var url = target is null ? config.ListenUrl.TrimEnd('/') + "/api/mcp"
            : AppSummary.BuildInterfaceSummaries(target.Interfaces, target.Endpoints, useTransportUrls: true)?.GetValueOrDefault("mcp")?.SingleOrDefault(i => i.Key == key)?.Url;
        if (url is null) throw new CoreProviderException("provider_unavailable", "The MCP endpoint is unavailable.", 503, true);
        var expires = clock.UtcNow.AddMinutes(5); if (record.ExpiresAt < expires) expires = record.ExpiresAt;
        var claims = new AssistantMcpClaims(provider.Id, targetId, record.UserId, "", provider.InstalledAt,
            target?.InstalledAt, grant.Revision, expires.ToUnixTimeSeconds(), record.Request.SessionId,
            AgentAdmissionRef: record.Id, AgentTargetKey: key, AgentAllowedTools: allowed);
        var data = AssistantMcpAccess.Prefix + Encode(JsonSerializer.SerializeToUtf8Bytes(claims, CoreJson.TypeInfo<AssistantMcpClaims>()));
        // Bind only the bearer to this catalog. Retained workflows persist the
        // claims and must still revalidate their grant across Core restarts.
        // Older Core releases reject the extra signed segment on rollback.
        var catalogRevision = targetId == AgentMcpDirectory.CoreId ? CoreMcpCatalogRevision : null;
        if (catalogRevision is not null) data += "." + catalogRevision;
        return new(url, data + "." + Encode(signing.Sign(Encoding.UTF8.GetBytes(data))), expires, catalogRevision, rules?.Revision, rules?.Rules);
    }
    internal async Task<AssistantMcpActor?> ValidateMcp(AssistantMcpClaims claims, CancellationToken ct)
    {
        var provider = await apps.GetAppAsync(claims.Caller, ct);
        if (provider is null || provider.InstalledAt != claims.CallerInstallation || claims.AgentAdmissionRef is null) return null;
        var target = claims.Audience == AgentMcpDirectory.CoreId ? null : await apps.GetAppAsync(claims.Audience, ct);
        var (record, origin, _, grant, allowed, rules) = await McpScope(provider, claims.AgentAdmissionRef, claims.Audience,
            target is null ? null : PanelIdentity.Installation(target), claims.AgentTargetKey ?? "default", claims.AgentAllowedTools, ct);
        if (claims.UserId != record.UserId || claims.TargetInstallation != target?.InstalledAt || claims.GrantRevision != grant.Revision
            || claims.SessionId != record.Request.SessionId) return null;
        // Keep the same provenance as the permissions, including when the originating task
        // was itself admitted through a provider. Never substitute an intermediate provider.
        var permissionSource = origin.EffectivePermissions is null && origin.App is { } app
            ? new CoreAppPermissionSource(app.Id, app.InstalledAt) : origin.PermissionSource;
        if (permissionSource is null) return null;
        var permissions = (origin.EffectivePermissions ?? origin.App?.GrantedCorePermissions ?? []).ToArray();
        if (rules is not null) allowed = rules.Rules.Where(r => claims.Ticket is { } ticket
            ? r.Mode == "ask" && ticket.Name == r.Name : r.Mode == "run").Select(r => r.Name).ToArray();
        return new(record.UserId, origin.User.Role, provider, AllowedTools: allowed, DeniedTools: grant.DeniedTools,
            EffectivePermissions: permissions, AgentExecution: record.Id,
            PermissionSource: permissionSource, ToolScope: rules, Ticket: claims.Ticket);
    }
}
