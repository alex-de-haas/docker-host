using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Haas.Hosty.Launch;

namespace Haas.Hosty.Core;

internal sealed record AssistantMcpTokenRequest(string TargetAppId, string? SessionId = null);
internal sealed record AssistantMcpClaims(string Caller, string Audience, string UserId, string GrantHash,
    DateTimeOffset CallerInstallation, DateTimeOffset? TargetInstallation, string GrantRevision, long Expires, string? SessionId = null, string? LeaseRevision = null, bool DiscoveryOnly = false, CoreTaskMcpBinding? Task = null, string? AgentAdmissionRef = null, string? AgentTargetKey = null, string[]? AgentAllowedTools = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] McpCallTicket? Ticket = null);
internal sealed record AssistantMcpActor(string UserId, string Role, AppRecord Caller, bool DiscoveryOnly = false, IReadOnlyList<string>? AllowedTools = null, IReadOnlyList<string>? DeniedTools = null, IReadOnlyList<string>? EffectivePermissions = null, string? AgentExecution = null, CoreAppPermissionSource? PermissionSource = null, McpToolScope? ToolScope = null, McpCallTicket? Ticket = null)
{
    // Project the reviewed capability only inside this tool's own MCP execution.
    internal IReadOnlyList<string>? PermissionsFor(string? name) =>
        ToolScope is not null && name is not null && AllowedTools?.Contains(name) == true
            && CoreMcpCatalog.Tools.GetValueOrDefault(name) is { AppPermission: { } permission } tool
            ? [.. EffectivePermissions ?? [], .. tool.InvocationPermissions ?? [permission]] : EffectivePermissions;
}

// A separate signed format is never accepted by session, delegated-token or app API validators.
// Receiving MCP handlers introspect every call, so policy and parent-session revocation apply online.
internal sealed class AssistantMcpAccess(AppRegistryStore apps, AppServiceTokenService services,
    AgentPolicyStore policies, AppIdentityService identity, AppSessionGrantStore grants, DelegatedTokenSigningKey signing, IClock clock, AuditStore audit, AssistantSessionAuthority authority, IServiceProvider? runtime = null)
{
    internal const string Prefix = "hosty_mcp.1.";

    internal string Sign(AssistantMcpClaims claims, string? catalog = null)
    {
        var data = Prefix + Encode(JsonSerializer.SerializeToUtf8Bytes(claims, CoreJson.TypeInfo<AssistantMcpClaims>()));
        if (catalog is not null) data += "." + catalog;
        return data + "." + Encode(signing.Sign(Encoding.UTF8.GetBytes(data)));
    }

    internal string CatalogToken(AppRecord caller, AppRecord target, string userId, string key) =>
        Sign(new(caller.Id, target.Id, userId, "", caller.InstalledAt, target.InstalledAt,
            "catalog-only", clock.UtcNow.AddSeconds(30).ToUnixTimeSeconds(), DiscoveryOnly: true, AgentTargetKey: key));

    private async Task<(AppRecord Caller, AppRecord? Target, AssistantTargetGrant Grant)> RequireLinkAsync(
        string callerId, string targetId, CancellationToken ct, bool preview = false)
    {
        var caller = await apps.GetAppAsync(callerId, ct);
        if (caller is not null && McpToolAccess.Managed(caller))
        {
            throw new AppIdentityException("mcp_access_denied", "Use the reviewed MCP tool interface.");
        }
        if (caller is null || !AgentMcpDirectory.IsAssistant(caller))
            throw new AppIdentityException("mcp_assistant_required", "An installed, confirmed assistant is required.");
        var target = targetId == AgentMcpDirectory.CoreId ? null : await apps.GetAppAsync(targetId, ct);
        if (targetId != AgentMcpDirectory.CoreId && (target is null || target.Interfaces?.ContainsKey("mcp") != true))
            throw new AppIdentityException("mcp_target_invalid", "The target does not expose MCP.");
        var policy = (await policies.ReadAsync(ct)).Targets.GetValueOrDefault(targetId);
        var grant = policy?.Assistants?.GetValueOrDefault(callerId);
        if (preview)
        {
            if (caller.GrantedCorePermissions?.Contains(CoreAppPermissions.RequestMcpAccess, StringComparer.Ordinal) != true)
                throw new AppIdentityException("app_permission_required", "The assistant needs permission to configure MCP access.");
            return (caller, target, new(caller.InstalledAt, "preview"));
        }
        if (grant is null || !(grant.Enabled ?? policy!.Offered) || policy!.InstalledAt != target?.InstalledAt || grant.InstalledAt != caller.InstalledAt)
            throw new AppIdentityException("mcp_access_denied", "Core has not granted this assistant access to the target MCP.");
        return (caller, target, grant);
    }

    private async Task RequireTargetUserAsync(string targetId, AppSessionValidationResult actor, CancellationToken ct)
    {
        if (targetId == AgentMcpDirectory.CoreId)
        {
            if (actor.HostRole != "host.admin") throw new AppIdentityException("admin_required", "Core MCP requires an administrator.");
        }
        else await identity.RequireAccessibleUserAsync(targetId, actor.UserId, ct);
    }

    internal async Task<DelegatedTokenResponse> IssueAsync(string callerId, string targetId, string? serviceToken,
        string userToken, CancellationToken ct, string? sessionId = null, bool discoveryOnly = false)
    {
        if (!services.ValidateToken(callerId, serviceToken ?? ""))
            throw new AppIdentityException("token_invalid", "The assistant's service token is required.");
        var hash = AppIdentityService.HashToken(userToken);
        var source = await grants.TryResolveAsync(hash, ct);
        var isBackground = source?.BackgroundGrantId is not null;
        if (!discoveryOnly && !isBackground && string.IsNullOrWhiteSpace(sessionId)) throw new AppIdentityException("reauth_required", "An assistant session ID is required.");
        var actor = isBackground
            ? await identity.RequireOperationHashAsync(hash, callerId, s => s.Kind == "mcp" && s.TargetAppId == targetId, ct)
            : discoveryOnly ? await identity.RequireActivityAsync(userToken, callerId, ct)
            : await authority.RequireAsync(callerId, sessionId!, hash, ct);
        if (discoveryOnly && actor.HostRole != "host.admin")
            throw new AppIdentityException("admin_required", "Catalog settings require an administrator.");
        var link = await RequireLinkAsync(callerId, targetId, ct, discoveryOnly);
        var grantHash = AppIdentityService.HashToken(userToken);
        var parent = await grants.TryResolveAsync(grantHash, ct);
        if (parent is null || parent.CreatedAt < link.Caller.InstalledAt)
            throw new AppIdentityException("token_invalid", "Sign in again after reinstalling the assistant.");
        await RequireTargetUserAsync(targetId, actor, ct);
        var expires = clock.UtcNow.AddMinutes(5);
        if (actor.ActiveUntil is { } activeUntil && activeUntil < expires) expires = activeUntil;
        if (discoveryOnly) expires = clock.UtcNow.AddSeconds(30);
        if (parent.AbsoluteExpiresAt < expires) expires = parent.AbsoluteExpiresAt;
        var claims = new AssistantMcpClaims(callerId, targetId, actor.UserId, grantHash,
            link.Caller.InstalledAt, link.Target?.InstalledAt, link.Grant.Revision, expires.ToUnixTimeSeconds(), sessionId, DiscoveryOnly: discoveryOnly);
        var data = Prefix + Encode(JsonSerializer.SerializeToUtf8Bytes(claims, CoreJson.TypeInfo<AssistantMcpClaims>()));
        await audit.AppendAsync(new AuditRecord($"audit_{Guid.NewGuid():N}", "auth.assistant-mcp.issue", "app", targetId,
            "succeeded", actor.UserId, clock.UtcNow, new Dictionary<string, string> { ["callerAppId"] = callerId }), ct);
        return new(data + "." + Encode(signing.Sign(Encoding.UTF8.GetBytes(data))), "Bearer", targetId, expires, Math.Max(0, (int)(expires - clock.UtcNow).TotalSeconds));
    }

    internal async Task<DelegatedTokenResponse> IssueTaskAsync(string callerId, string targetId, string grantHash, CoreTaskMcpBinding binding, CancellationToken ct)
    {
        var link = await RequireLinkAsync(callerId, targetId, ct);
        var actor = await identity.RequireOperationHashAsync(grantHash, callerId, scope => scope.Kind == "mcp" && scope.TargetAppId == targetId, ct, requireActivity: false);
        if (actor.UserId != binding.Dispatch.UserId) throw new AppIdentityException("permission_denied", "The task's initiating user changed.");
        await RequireTargetUserAsync(targetId, actor, ct);
        var parent = await grants.TryResolveAsync(grantHash, ct);
        if (parent is null || parent.CreatedAt < link.Caller.InstalledAt) throw new AppIdentityException("token_invalid", "The original app authorization is unavailable.");
        var expires = clock.UtcNow.AddMinutes(5); if (parent.AbsoluteExpiresAt < expires) expires = parent.AbsoluteExpiresAt;
        var claims = new AssistantMcpClaims(callerId, targetId, actor.UserId, grantHash, link.Caller.InstalledAt,
            link.Target?.InstalledAt, link.Grant.Revision, expires.ToUnixTimeSeconds(), binding.SessionId, Task: binding);
        var data = Prefix + Encode(JsonSerializer.SerializeToUtf8Bytes(claims, CoreJson.TypeInfo<AssistantMcpClaims>()));
        await audit.AppendAsync(new AuditRecord($"audit_{Guid.NewGuid():N}", "auth.task-mcp.issue", "app", targetId, "succeeded", actor.UserId,
            clock.UtcNow, new Dictionary<string, string> { ["callerAppId"] = callerId, ["executionId"] = binding.ExecutionId }), ct);
        return new(data + "." + Encode(signing.Sign(Encoding.UTF8.GetBytes(data))), "Bearer", targetId, expires, Math.Max(0, (int)(expires - clock.UtcNow).TotalSeconds));
    }

    internal async Task<AssistantMcpActor?> ValidateAsync(string token, string audience, CancellationToken ct)
    {
        var claims = ReadVerifiedClaims(token);
        return claims is null ? null : await ValidateClaimsAsync(claims, audience, ct);
    }

    internal AssistantMcpClaims? ReadVerifiedClaims(string token)
    {
        try
        {
            if (token.Length > 8192 || !token.StartsWith(Prefix, StringComparison.Ordinal)) return null;
            var parts = token[Prefix.Length..].Split('.');
            if (parts.Length is not (2 or 3)
                || !signing.Verify(Encoding.UTF8.GetBytes(token[..token.LastIndexOf('.')]), Decode(parts[^1]))) return null;
            var claims = JsonSerializer.Deserialize(Decode(parts[0]), CoreJson.TypeInfo<AssistantMcpClaims>());
            if (parts.Length == 3 && (claims?.AgentAdmissionRef is null || claims.Audience != AgentMcpDirectory.CoreId
                || parts[1] != runtime?.GetService<CoreAgentExecution>()?.CoreMcpCatalogRevision)) return null;
            return claims;
        }
        catch (Exception ex) when (ex is FormatException or JsonException or CryptographicException or ArgumentException)
        { return null; }
    }

    internal async Task<AssistantMcpActor?> ValidateClaimsAsync(AssistantMcpClaims claims, string audience, CancellationToken ct, bool retainedOperation = false)
    {
        try
        {
            if (claims.Audience != audience || !retainedOperation && claims.Expires <= clock.UtcNow.ToUnixTimeSeconds()) return null;
            if (claims.AgentAdmissionRef is not null)
                return runtime is null ? null : await runtime.GetRequiredService<CoreAgentExecution>().ValidateMcp(claims, ct);
            if (claims.DiscoveryOnly && claims.GrantRevision == "catalog-only")
            {
                var consumer = await apps.GetAppAsync(claims.Caller, ct);
                var target = await apps.GetAppAsync(audience, ct);
                if (consumer is null || consumer.InstalledAt != claims.CallerInstallation || !McpToolAccess.HasAccess(consumer)
                    || target is null || target.InstalledAt != claims.TargetInstallation || target.Interfaces?.ContainsKey("mcp") != true) return null;
                var (user, _) = await identity.RequireAccessibleUserAsync(audience, claims.UserId, ct);
                return AppAccessPolicy.IsAdmin(user) ? new(claims.UserId, user.Role, consumer, DiscoveryOnly: true) : null;
            }
            if (claims.GrantRevision.StartsWith("direct:", StringComparison.Ordinal) && runtime is not null)
                return await runtime.GetRequiredService<McpToolInvoker>().ValidateDirectAsync(claims, ct);
            var link = await RequireLinkAsync(claims.Caller, audience, ct, claims.DiscoveryOnly);
            if (link.Caller.InstalledAt != claims.CallerInstallation || link.Target?.InstalledAt != claims.TargetInstallation
                || link.Grant.Revision != claims.GrantRevision) return null;
            if (claims.Task is { } task)
            {
                if (runtime is null || task.SessionId != claims.SessionId || task.Dispatch.UserId != claims.UserId) return null;
                var original = await runtime.GetRequiredService<CoreTaskMcp>().Validate(link.Caller, task, ct);
                if (original != claims.GrantHash) return null;
            }
            var source = await grants.TryResolveAsync(claims.GrantHash, ct);
            BackgroundScope? scope = null;
            AppSessionValidationResult actor;
            if (source?.BackgroundGrantId is not null)
                actor = await identity.RequireOperationHashAsync(claims.GrantHash, claims.Caller,
                    s => { scope = s; return s.Kind == "mcp" && s.TargetAppId == audience; }, ct, requireActivity: !retainedOperation && claims.Task is null);
            else
            {
                if (claims.DiscoveryOnly)
                {
                    var active = await identity.RequireActivityHashAsync(claims.GrantHash, claims.Caller, ct);
                    if (active.HostRole != "host.admin") return null;
                }
                else
                {
                    if (claims.SessionId is null || claims.LeaseRevision is not null) return null;
                    await authority.RequireAsync(claims.Caller, claims.SessionId, claims.GrantHash, ct, retainedOperation || claims.Task is not null);
                }
                actor = await identity.RevalidateHashAsync(claims.GrantHash, claims.Caller, ct);
            }
            if (actor.UserId != claims.UserId) return null;
            await RequireTargetUserAsync(audience, actor, ct);
            return new(actor.UserId, actor.HostRole ?? "", link.Caller, claims.DiscoveryOnly, scope?.Actions, link.Grant.DeniedTools);
        }
        catch (Exception ex) when (ex is FormatException or JsonException or CryptographicException or ArgumentException or AppIdentityException or CoreProviderException)
        { return null; }
    }

    private static string Encode(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    private static byte[] Decode(string value)
    {
        var text = value.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(text.PadRight(text.Length + (4 - text.Length % 4) % 4, '='));
    }
}

internal static class AssistantMcpEndpoints
{
    internal static void Map(WebApplication app) => app.MapPost("/api/internal/apps/{appId}/mcp/token", async (
        string appId, AssistantMcpTokenRequest? input, HttpRequest request, AssistantMcpAccess access, AppServiceTokenService services, CancellationToken ct) =>
    {
        try
        {
            if (!services.ValidateToken(appId, CoreSessionAuthorization.ReadBearerToken(request) ?? ""))
                return CoreJson.Json(new ErrorResponse("token_invalid", "The assistant's service token is required."), 401);
            if (string.IsNullOrWhiteSpace(input?.TargetAppId)) return CoreJson.Json(new ErrorResponse("mcp_target_required", "Select an MCP target."), 400);
            return CoreJson.Json(await access.IssueAsync(appId, input.TargetAppId, CoreSessionAuthorization.ReadBearerToken(request),
                request.Headers["X-Hosty-User-Token"].ToString(), ct, input.SessionId));
        }
        catch (AppIdentityException ex) { return CoreJson.Json(new ErrorResponse(ex.Code, ex.Message), AuthEndpoints.MapIdentityErrorStatus(ex.Code)); }
    });
}
