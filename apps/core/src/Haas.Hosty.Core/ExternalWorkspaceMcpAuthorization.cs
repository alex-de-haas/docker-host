using Haas.Hosty.Launch;

namespace Haas.Hosty.Core;

// Current credential scopes and the initiating user authorize the whole workspace collection.
// Credential identity remains attribution; revocation is rechecked on every call.
internal sealed class ExternalWorkspaceMcpAuthorization(UserDirectoryStore users, OAuthStore oauth,
    IClock clock, CoreSettingsService settings, CoreCapabilityAuthorization capabilities)
{
    public async Task<ExternalWorkspaceMcpCaller> RequireAsync(HttpContext? http, CancellationToken ct, WorkspaceSourceTarget? target = null)
    {
        var bearer = http is null ? null : CoreSessionAuthorization.ReadBearerToken(http.Request);
        if (http is not null && (AppManagementAuthorization.Caller(http.Request) is not null ||
            bearer?.StartsWith(AssistantMcpAccess.Prefix, StringComparison.Ordinal) == true))
        {
            var current = await capabilities.RequireAsync(http.Request,
                [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces], [CoreAppPermissions.Sources], ct);
            // The provider acts on behalf of the consuming installation. McpPrepare
            // revalidates that origin's source authority against the admission.
            if (target?.Authority is { } additional && current.Authority?.Mcp?.AgentAdmissionRef is null)
                current.Require(additional.Scope, additional.Permission);
            return new(current.User.Id, current.PrincipalId, current.App!.DisplayName ?? current.App.Id, current.App, current.Authority);
        }
        var credential = ScopedCredentials.Resolve(await users.ReadAsync(ct), bearer, clock.UtcNow,
            settings.AuthLifetimes, AccessTokenScopes.CoreAudience);
        if (credential is null ||
            !AccessTokenScopes.Grants(credential.Record.Scopes, AccessTokenScopes.McpRead) ||
            !AccessTokenScopes.Grants(credential.Record.Scopes, AccessTokenScopes.McpWorkspaces))
            throw Denied();
        if (target?.Authority is { } required && !AccessTokenScopes.Grants(credential.Record.Scopes, required.Scope))
            throw new AppIdentityException("scope_required", $"Preparing {target.Kind} source requires {required.Scope}.");
        if (!AppAccessPolicy.IsAdmin(credential.User))
            throw new AppIdentityException("admin_required", "The initiating user needs workspace administration authority.");

        if (credential.Record.Kind == AccessTokenKinds.OAuth && credential.Record.GrantId is { } grantId)
        {
            if (await oauth.ReadLiveCoreGrantAsync(grantId, credential.User.Id, ct) is not { } current ||
                !AccessTokenScopes.IsSubset(credential.Record.Scopes, current.Grant.Scopes))
                throw Denied();
            // Access-token rotation deliberately leaves this principal unchanged. A new grant,
            // even to the same OAuth client and user, gets a separate principal.
            string[]? scopeCeiling = null;
            if (AccessTokenScopes.HasFull(current.Grant.Scopes))
            {
                var scopes = credential.Record.Scopes!;
                scopeCeiling = AccessTokenScopes.HasFull(scopes)
                    ? [AccessTokenScopes.McpRead, AccessTokenScopes.McpFull]
                    : scopes.Order(StringComparer.Ordinal).ToArray();
            }
            return new(credential.User.Id, "oauth:" + grantId, NormalizeLabel(current.Client.Name)) { OAuthScopes = scopeCeiling };
        }

        if (credential.Record.Kind != AccessTokenKinds.Manual || credential.Record.GrantId is not null)
            throw Denied();
        // The bearer value must never appear in a workspace owner, audit trail or tool result.
        return new(credential.User.Id, "manual:" + DevelopmentWorkspaceService.Hash(credential.Record.Id),
            NormalizeLabel(credential.Record.Label));
    }

    internal static AppIdentityException Denied() => new("workspace_authority_required",
        "A directly reviewed Core OAuth or manual credential with mcp:read and mcp:workspaces is required. " +
        "Browser, read-only, delegated and app credentials cannot manage external workspaces.");

    internal static string NormalizeLabel(string? value)
    {
        var label = (value ?? "External agent").Trim();
        if (label.Length == 0 || label.Length > 80 || label.Any(char.IsControl))
            throw new AppLifecycleException("workspace_label_invalid", "Use a nonempty display label of at most 80 characters without control characters.");
        return label;
    }
}

internal sealed record ExternalWorkspaceMcpCaller(string UserId, string PrincipalId, string Label, AppRecord? App = null, CoreCallerAuthority? Authority = null)
{
    internal CoreAppPermissionSource? PermissionSource { get; init; }
    internal string[]? OAuthScopes { get; init; }

    internal WorkspaceActivationActor ActivationActor() => App is null
        ? new(UserId, "direct-mcp", Principal: PrincipalId, OAuthScopes: OAuthScopes)
        : new(UserId, "app-mcp", App.Id, App.InstalledAt, PrincipalId,
            AppIdentityHash: Authority?.IdentityHash ?? Authority?.Mcp?.GrantHash,
            Mcp: Authority?.Mcp is { } mcp ? new(mcp.GrantHash, mcp.GrantRevision, mcp.SessionId,
                Authority.InvokedTool ?? throw DeniedOrigin(), mcp.Expires, mcp.LeaseRevision, mcp.AgentAdmissionRef,
                mcp.AgentTargetKey, mcp.AgentAllowedTools, mcp.Ticket) : null);
    private static AppIdentityException DeniedOrigin() => new("workspace_authority_required", "The originating Core tool is required.");

    public WorkspaceOwner Owner(string taskId, string? label = null)
        // The allocation's task ID is only a fallback for clients without a signed session.
        // Hosted MCP operations must match the actor used by session APIs and activity leases.
        => App is not null ? new(App.Id, App.InstalledAt, UserId,
            Authority is { Kind: "assistant", Mcp.SessionId: { } session } ? session : taskId)
            : WorkspaceOwner.ForExternal(UserId, PrincipalId, taskId,
                label is null ? Label : ExternalWorkspaceMcpAuthorization.NormalizeLabel(label));
}
