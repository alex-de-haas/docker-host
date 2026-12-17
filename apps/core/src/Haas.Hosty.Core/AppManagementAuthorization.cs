using Microsoft.AspNetCore.Routing;

namespace Haas.Hosty.Core;

// App management uses the existing app-bound user grant plus the server's service credential.
// This allowlist is deliberately independent of host roles: the endpoint still checks the user.
// New routes are unavailable to app callers until their authority is explicitly mapped here.
internal static class AppManagementAuthorization
{
    public const string IdentityHeader = "X-Hosty-App-Identity";
    private static readonly object CallerKey = new();
    private static readonly IReadOnlyDictionary<string, string[]> Policies = BuildPolicies();

    public static AppManagementCaller? Caller(HttpRequest request)
        => request.HttpContext.Items.TryGetValue(CallerKey, out var value) ? value as AppManagementCaller : null;

    public static async Task InvokeAsync(HttpContext context, RequestDelegate next)
    {
        var request = context.Request;
        // Internal service APIs already authenticate the same pair and enforce their own contracts.
        if (!request.Headers.ContainsKey(IdentityHeader) || request.Path.StartsWithSegments("/api/internal"))
        {
            await next(context);
            return;
        }

        var result = await ResolveAsync(request, context.RequestAborted);
        if (result.Error is not null)
        {
            await result.Error.ExecuteAsync(context);
            return;
        }

        context.Items[CallerKey] = result.Caller;
        context.Response.Headers.CacheControl = "no-store";
        await next(context);
    }

    public static async Task<(AppManagementCaller? Caller, IResult? Error)> ResolveAsync(
        HttpRequest request, CancellationToken ct)
    {
        var route = (request.HttpContext.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText;
        if (route is null || !Policies.TryGetValue($"{request.Method} {route}", out var permissions))
            return Denied("app_operation_forbidden", "This operation requires the direct Core operator interface.");
        // Never accept a simultaneous cookie as an alternative authority for this app request.
        if (request.Cookies.ContainsKey(CoreSessionAuthorization.SessionCookieName))
            return Denied("app_credential_mixed", "Do not send a Core session cookie with app credentials.");
        var services = request.HttpContext.RequestServices;
        var bearer = CoreSessionAuthorization.ReadBearerToken(request);
        var appId = bearer is null ? null : services.GetRequiredService<AppServiceTokenService>().ResolveAppId(bearer);
        if (appId is null)
            return Denied("app_service_token_invalid", "An app service token is required.", 401);
        try
        {
            var identity = services.GetRequiredService<AppIdentityService>();
            var authority = await identity.RevalidateAuthorityAsync(
                AppIdentityService.HashToken(request.Headers[IdentityHeader].ToString()), appId, ct, allowBackground: true);
            var actor = authority.Actor;
            var app = await services.GetRequiredService<AppRegistryStore>().GetAppAsync(appId, ct);
            if (app is null) return Denied("app_access_denied", "The calling app is no longer installed.");
            var connectionSelection = request.Method == "GET" && route is "/api/source-connections" or "/api/source-connections/" or "/api/apps/{appId}/source-access";
            var missing = permissions.Where(p => !HasPermission(app, p) &&
                !(p == CoreAppPermissions.Sources && connectionSelection && HasPermission(app, CoreAppPermissions.SourceConnections))).ToArray();
            if (missing.Length > 0)
                return Denied("app_permission_required", $"The calling app requires: {string.Join(", ", missing.Select(p => p == CoreAppPermissions.Sources && connectionSelection ? "sources.connections or apps.sources.full" : p))}.");

            if (authority.Background is { } background)
                await identity.RequireBackgroundOperationAsync(background, scope => BackgroundGrantService.AllowsRoute(scope, request), ct);
            else if (permissions.Length > 0)
                await identity.RequireActivityAsync(request.Headers[IdentityHeader].ToString(), appId, ct);
            var state = await services.GetRequiredService<UserDirectoryStore>().ReadAsync(ct);
            var user = state.Users.FirstOrDefault(u => u.Id == actor.UserId && !u.Disabled);
            if (user is null) return Denied("user_disabled", "The acting user is unavailable.");
            return (new AppManagementCaller(app, user), null);
        }
        catch (AppIdentityException ex)
        {
            return Denied(ex.Code, ex.Message, AuthEndpoints.MapIdentityErrorStatus(ex.Code));
        }
    }

    internal static async Task<IResult?> RevalidateCallerAsync(HttpRequest request, CancellationToken ct)
    {
        var resolved = await ResolveAsync(request, ct);
        if (resolved.Error is null) request.HttpContext.Items[CallerKey] = resolved.Caller;
        return resolved.Error;
    }

    public static bool HasPermission(AppRecord app, string permission)
        => app.GrantedCorePermissions?.Contains(permission, StringComparer.Ordinal) == true;

    public static IResult? RequireAdditional(HttpRequest request, string permission)
        => Caller(request) is { } caller && !HasPermission(caller.App, permission)
            ? CoreJson.Json(new ErrorResponse("app_permission_required", $"The calling app requires '{permission}'."), 403)
            : null;

    internal static IResult? RequirePrivateSourceAccess(HttpRequest request, PrivateSourceAccess? access)
    {
        if (Caller(request) is not { } caller || (access?.Manifest is null && access?.Git is null)) return null;
        if (!HasPermission(caller.App, CoreAppPermissions.Sources) && !HasPermission(caller.App, CoreAppPermissions.SourceConnections))
            return CoreJson.Json(new ErrorResponse("app_permission_required", "Source selection requires apps.sources.full or sources.connections."), 403);
        return new[] { access?.Manifest, access?.Git }.OfType<SourceReadGrant>().Any(g => g.OwnerId != caller.User.Id)
            ? CoreJson.Json(new ErrorResponse("source_access_denied", "Only the source owner can review these private connections."), 403)
            : null;
    }

    private static (AppManagementCaller?, IResult?) Denied(string code, string message, int status = 403)
        => (null, CoreJson.Json(new ErrorResponse(code, message), status));

    private static IReadOnlyDictionary<string, string[]> BuildPolicies()
    {
        var result = new Dictionary<string, string[]>(StringComparer.Ordinal);
        result["POST /api/storage/apps/{appId}/cleanup/preview"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage];
        result["POST /api/storage/apps/{appId}/cleanup/apply"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage, CoreAppPermissions.CleanupStorage];
        result["POST /api/storage/cleanup/preview"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage];
        result["POST /api/storage/cleanup/apply"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage, CoreAppPermissions.CleanupStorage];
        foreach (var route in new[] { "GET /api/storage/apps/{appId}/reset/", "GET /api/storage/apps/{appId}/reset", "POST /api/storage/apps/{appId}/reset/preview", "POST /api/storage/apps/{appId}/reset/apply" })
            result[route] = SingleAppReset.Permissions;
        result["GET /api/storage"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage];
        result["GET /api/storage/policies"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage];
        result["POST /api/storage/apps/{appId}/policies/{groupId}/preview"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage];
        result["PUT /api/storage/apps/{appId}/policies/{groupId}"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage,
            CoreAppPermissions.CleanupStorage, CoreAppPermissions.ManageStoragePolicies];
        result["GET /api/storage/core-artifacts"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage];
        result["POST /api/storage/core-artifacts/cleanup/preview"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage];
        result["POST /api/storage/core-artifacts/cleanup/apply"] = [CoreAppPermissions.ReadStorage, CoreAppPermissions.CleanupStorage];
        result["POST /api/storage/refresh"] = [CoreAppPermissions.ConfigureCore, CoreAppPermissions.ReadStorage];
        void Add(string permission, params string[] routes)
        {
            foreach (var route in routes) result.Add(route, [permission]);
        }
        Add(CoreAppPermissions.Sources, PullRequestEndpoints.Routes);
        const string progress = CoreWorkspaceProgressApi.Root;
        Add(CoreAppPermissions.Sources, "GET " + progress, "POST " + progress + "/create",
            "POST " + progress + "/update", "POST " + progress + "/step", "POST " + progress + "/complete");
        foreach (var route in new[] { "POST /api/workspaces/v1/prepare", "POST /api/workspaces/v1/query",
            "GET /api/workspaces/v1/{worktreeId}", "POST /api/workspaces/v1/{worktreeId}/diff",
            "POST /api/workspaces/v1/{worktreeId}/commands/{kind}", "POST /api/workspaces/v1/{worktreeId}/commit-review",
            "GET /api/workspaces/v1/{workspaceId}/participants" }) result[route] = [CoreAppPermissions.Sources];
        foreach (var route in new[] { "GET /api/publications/v1/connections", "POST /api/publications/v1/query", "POST /api/publications/v1/get",
            "POST /api/publications/v1/commands/{kind}", "POST /api/publications/v1/remote/get", "POST /api/publications/v1/remote/{kind}" }) result[route] = [CoreAppPermissions.Sources];
        foreach (var route in new[] { "GET /api/app-creations/v1/capabilities", "GET /api/app-creations/v1/guide", "POST /api/app-creations/v1/get",
            "POST /api/app-creations/v1/local/get", "POST /api/app-creations/v1/local/{kind}" }) result[route] = [CoreAppPermissions.Sources];
        result["POST /api/app-creations/v1/create"] = [CoreAppPermissions.Sources, CoreAppPermissions.Install];
        result["POST /api/workflows/v1/get"] = [CoreAppPermissions.Sources];
        result["POST /api/workflows/v1/commands/{kind}"] = [CoreAppPermissions.Sources];
        result["GET /api/development/activation-workspaces"] = [CoreAppPermissions.WorkspacesRead];
        result["GET /api/core/execution-targets"] = [CoreAppPermissions.ReadCore, CoreAppPermissions.WorkspacesRead];
        result["POST /api/development/workspaces/{workspaceId}/execution-recipe"] = [CoreAppPermissions.Sources];
        result["GET /api/apps/execution-targets"] = [CoreAppPermissions.ReadApps, CoreAppPermissions.WorkspacesRead];
        result["GET /api/apps/{appId}/execution-targets"] = [CoreAppPermissions.ReadApps, CoreAppPermissions.WorkspacesRead];
        result["POST /api/apps/{appId}/execution-target"] = [CoreAppPermissions.AppLifecycle];
        result["GET /api/apps/{appId}/execution-target/{requestId}"] = [CoreAppPermissions.AppLifecycle];
        result["POST /api/development/workspaces/{workspaceId}/execution-target"] = [CoreAppPermissions.WorkspacesRead, CoreAppPermissions.AppLifecycle];
        result["GET /api/development/workspaces/{workspaceId}/execution-target/{requestId}"] = [CoreAppPermissions.WorkspacesRead];
        result["POST /api/development/workspaces/{workspaceId}/activation/{kind}"] = [CoreAppPermissions.WorkspacesRead];
        result["GET /api/apps/{appId}/dev-mode"] = [CoreAppPermissions.AppLifecycle];
        result["POST /api/apps/{appId}/dev-mode/{kind}"] = [CoreAppPermissions.AppLifecycle];
        Add(CoreAppPermissions.CoreEnvironmentsInspect, "GET /api/core-environments", "GET /api/core-environments/{id}", "GET /api/core-environments/{id}/apps", "GET /api/core-environments/{id}/initialization");
        Add(CoreAppPermissions.CoreEnvironmentsOperate, "POST /api/core-environments", "POST /api/core-environments/{id}/setup-link", "POST /api/core-environments/{id}/access-link", "POST /api/core-environments/{id}/initialization/resume", "POST /api/core-environments/{id}/operations/{kind}", "POST /api/core-environments/{id}/setup", "POST /api/core-environments/{id}/consent/revoke", "POST /api/core-environments/consents/{id}/revoke");
        foreach (var route in new[] { "GET /api/history/v1/providers", "POST /api/history/v1/capabilities", "POST /api/history/v1/conversations/query",
            "POST /api/history/v1/conversations/get", "POST /api/history/v1/entries/query", "POST /api/history/v1/entries/get", "POST /api/history/v1/search",
            "POST /api/history/v1/shares/query", "GET /api/history/v1/operations/{requestId}", "POST /api/history/v1/attachments/resolve", "GET /api/history/v1/attachments/{handle}", "POST /api/history/v1/subscriptions", "GET /api/history/v1/subscriptions/{handle}" })
            result[route] = [CoreAppPermissions.HistoryProviders, CoreAppPermissions.HistoryRead];
        foreach (var route in new[] { "POST /api/history/v1/shares/create", "POST /api/history/v1/shares/revoke" })
            result[route] = [CoreAppPermissions.HistoryProviders, CoreAppPermissions.HistoryRead, CoreAppPermissions.HistoryShare];
        foreach (var operation in new[] { "create", "revoke", "snapshot", "changes" })
            result["POST /api/history/v1/exports/" + operation] = [CoreAppPermissions.HistoryProviders, CoreAppPermissions.HistoryRead, CoreAppPermissions.HistoryExport];
        foreach (var operation in new[] { "get", "acknowledge" })
            result["POST /api/history/v1/exports/" + operation] = [CoreAppPermissions.HistoryProviders];
        foreach (var route in new[] { "GET /api/tasks/v1/providers", "POST /api/tasks/v1/options", "POST /api/tasks/v1/list", "POST /api/tasks/v1/get" })
            result[route] = [CoreAppPermissions.TaskProviders, CoreAppPermissions.TasksRead];
        foreach (var route in new[] { "POST /api/tasks/v1/create", "POST /api/tasks/v1/edit", "POST /api/tasks/v1/action" })
            result[route] = [CoreAppPermissions.TaskProviders, CoreAppPermissions.TasksRead, CoreAppPermissions.TasksWrite];
        foreach (var route in new[] { "GET /api/agent-sessions/v1/providers", "POST /api/agent-sessions/v1/sessions/query", "POST /api/agent-sessions/v1/sessions/get", "POST /api/agent-sessions/v1/runs/get", "POST /api/agent-sessions/v1/runs/subscriptions", "GET /api/agent-sessions/v1/runs/subscriptions/{handle}" })
            result[route] = [CoreAppPermissions.AgentSessionProviders, CoreAppPermissions.AgentSessionsRead];
        result["POST /api/agent-sessions/v1/runs/cancel"] = [CoreAppPermissions.AgentSessionProviders, CoreAppPermissions.AgentSessionsRead, CoreAppPermissions.AgentSessionsControl];
        Add(CoreAppPermissions.CoreEnvironmentsOperate, "POST /api/core-environments/{id}/consumers/register", "POST /api/core-environments/{id}/consumers/release", "POST /api/core-environments/{id}/consumers/reconcile");
        result["POST /api/core-environments/{id}/api"] = [CoreAppPermissions.CoreEnvironmentsInspect, CoreAppPermissions.CoreEnvironmentsOperate, CoreAppPermissions.CoreEnvironmentsApi];
        result["POST /api/core-environments/from-workspace"] = [CoreAppPermissions.CoreEnvironmentsOperate, CoreAppPermissions.WorkspacesRead];
        Add(CoreAppPermissions.ReadSkills, "GET /api/skills", "GET /api/skills/", "GET /api/skills/{id}/content");
        Add(CoreAppPermissions.ManageSkills, "POST /api/skills/discover", "POST /api/skills/install", "POST /api/skills/check-updates", "POST /api/skills/update", "DELETE /api/skills/{id}");
        Add(CoreAppPermissions.ReadApps,
            "GET /api/apps/{appId}/preview-checks",
            "GET /api/apps", "GET /api/apps/permissions", "GET /api/apps/{appId}/health", "GET /api/apps/{appId}/update-status",
            "GET /api/apps/{appId}/assets/{**assetPath}", "GET /api/apps/{id}/permissions");
        Add(CoreAppPermissions.ReadApps, "GET /api/apps/update-source/suggestions");
        foreach (var route in new[] { "POST /api/apps/{appId}/update-source/plan", "POST /api/apps/{appId}/update-source/apply",
            "POST /api/apps/update-source/apply", "GET /api/apps/{appId}/update-source/operations/{requestId}" })
            result[route] = [CoreAppPermissions.Sources, CoreAppPermissions.Install];
        Add(CoreAppPermissions.ReadCore, "GET /api/core/update-feed", "GET /api/core/updates/{id}");
        Add(CoreAppPermissions.ConfigureCore, "PUT /api/core/update-feed");
        Add(CoreAppPermissions.AppLogs, "GET /api/apps/{appId}/logs");
        Add(CoreAppPermissions.Notifications, "GET /api/notifications", "POST /api/notifications/read");
        Add(CoreAppPermissions.AppLifecycle,
            "POST /api/apps/{appId}/start", "POST /api/apps/{appId}/stop", "POST /api/apps/{appId}/restart",
            "POST /api/apps/{appId}/preview-checks/run",
            "POST /api/apps/{appId}/autostart", "POST /api/apps/{appId}/switch-runtime/plan",
            "POST /api/apps/{appId}/switch-runtime", "GET /api/apps/{appId}/source",
            "POST /api/apps/{appId}/source/override", "DELETE /api/apps/{appId}/source/override",
            "GET /api/apps/{appId}/source/summary");
        Add(CoreAppPermissions.ConfigureApps,
            "POST /api/apps/{appId}/configure", "POST /api/apps/{appId}/ports/reassign/plan",
            "POST /api/apps/{appId}/ports/reassign", "POST /api/apps/{appId}/mounts",
            "PUT /api/apps/{appId}/mounts/shared/{name}", "GET /api/apps/{appId}/settings/{settingKey}/value",
            "GET /api/apps/{appId}/public-origins", "POST /api/apps/{appId}/public-origins/publish",
            "POST /api/apps/{appId}/public-origins/unpublish", "GET /api/apps/{appId}/backups",
            "POST /api/apps/{appId}/backups", "GET /api/apps/{appId}/backups/cleanup/plan",
            "POST /api/apps/{appId}/backups/cleanup", "POST /api/apps/{appId}/backups/{backupId}/restore",
            "DELETE /api/apps/{appId}/backups/{backupId}");
        Add(CoreAppPermissions.Install,
            "GET /api/apps/{appId}/feeds", "POST /api/apps/{appId}/feed",
            "POST /api/apps/update-check", "GET /api/apps/{appId}/update/plan",
            "POST /api/apps/{appId}/update/plan", "POST /api/apps/{appId}/update",
            "GET /api/apps/{appId}/remove-impact");
        Add(CoreAppPermissions.ReadCore,
            "GET /api/core/status", "GET /api/core/development", "GET /api/core/operations/{id}",
            "GET /api/core/update-status", "GET /api/core/bootstrap", "GET /api/core/settings");
        Add(CoreAppPermissions.CoreLifecycle, "POST /api/core/restart", "POST /api/core/stop");
        Add(CoreAppPermissions.UpdateCore, "POST /api/core/update");
        Add(CoreAppPermissions.CoreLogs, "GET /api/core/logs");
        Add(CoreAppPermissions.ConfigureCore,
            "PUT /api/core/settings", "PUT /api/core/source",
            "POST /api/core/source/prepare", "POST /api/core/source/workspaces",
            "POST /api/development/workspaces/{workspaceId}/activation-plan",
            "GET /api/core/agents", "PUT /api/core/agents/{targetId}",
            "GET /api/global-mounts", "POST /api/global-mounts", "DELETE /api/global-mounts/{name}",
            "GET /api/core/public-origin", "POST /api/core/public-origin/publish", "POST /api/core/public-origin/unpublish",
            "GET /api/core/cloudflare/token-template", "GET /api/core/cloudflare/status", "GET /api/core/cloudflare/diagnostics",
            "POST /api/core/cloudflare/connect", "POST /api/core/cloudflare/disconnect");
        Add(CoreAppPermissions.ReadUsers, "GET /api/users", "GET /api/auth/users", "GET /api/auth/invitations");
        Add(CoreAppPermissions.ReadCredentials, "GET /api/auth/credentials", "GET /api/auth/background-grants");
        Add(CoreAppPermissions.RevokeCredentials, "PATCH /api/auth/credentials/{fingerprint}/label", "DELETE /api/auth/credentials/{fingerprint}", "DELETE /api/auth/background-grants/{id}", "POST /api/auth/background-grants/revoke-all-authorizations");
        Add(CoreAppPermissions.ConfigureCore, "GET /api/auth/oauth/clients", "DELETE /api/auth/oauth/clients/{clientId}");
        Add(CoreAppPermissions.ManageUsers,
            "POST /api/auth/users",
            "POST /api/auth/invitations", "DELETE /api/auth/invitations/{invitationId}",
            "PATCH /api/auth/users/{userId}", "DELETE /api/auth/users/{userId}",
            "DELETE /api/auth/users/{userId}/record", "PUT /api/auth/users/{userId}/assignments");
        Add(CoreAppPermissions.SourceConnections,
            "PUT /api/source-connections/identity",
            "POST /api/source-connections/pat", "POST /api/source-connections/device",
            "POST /api/source-connections/{id}/pat", "POST /api/source-connections/{id}/device",
            "POST /api/source-connections/device/{id}/poll", "DELETE /api/source-connections/device/{id}",
            "PUT /api/source-connections/{id}", "POST /api/source-connections/{id}/check", "DELETE /api/source-connections/{id}");
        Add(CoreAppPermissions.Sources,
            "GET /api/apps/{appId}/source-access", "GET /api/source-connections", "GET /api/source-connections/",
            "GET /api/core/source/status", "POST /api/core/source/diff", "GET /api/apps/{appId}/source/status",
            "POST /api/apps/{appId}/source/diff", "POST /api/apps/{appId}/source/discard/plan",
            "POST /api/apps/{appId}/source/discard");
        result.Add("GET /api/core/resources", [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadApps]);
        result.Add("GET /api/events", [CoreAppPermissions.ReadApps, CoreAppPermissions.ReadCore, CoreAppPermissions.Notifications]);
        // Self-session probes and reviewed requests need identity, not a blanket management grant.
        // InstallationApprovalService checks the operation's permission and request ownership itself.
        foreach (var route in new[] { "DELETE /api/settings/changes/{id}", "GET /api/settings/changes/{id}", "GET /api/profile", "GET /api/profile/", "PUT /api/profile", "PUT /api/profile/", "GET /api/auth/session", "POST /api/installations",
                     "POST /api/installations/{id}/submit", "GET /api/installations/{id}" })
            result.Add(route, []);
        return result;
    }
}

internal sealed record AppManagementCaller(AppRecord App, HostUserRecord User);
