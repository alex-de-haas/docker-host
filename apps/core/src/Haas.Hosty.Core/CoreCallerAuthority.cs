using HostySdk.App;

namespace Haas.Hosty.Core;

// Non-secret provenance signed into short-lived mediated provider credentials. Never accept it
// from an ordinary request body; only Core constructs it from an authenticated request.
internal sealed record CoreCallerAuthority(string Kind, string? CredentialHash = null, string? AppId = null,
    DateTimeOffset? Installation = null, string? PermissionRevision = null, string? IdentityHash = null,
    AssistantMcpClaims? Mcp = null, string? InvokedTool = null, string? ExportGrantId = null, CoreTaskDispatchRef? TaskDispatch = null, CoreTaskWorkflowBinding? TaskWorkflow = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] StoragePolicyOrigin? StoragePolicy = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] CoreLaunchOAuth? LaunchOAuth = null);

internal sealed record CoreLaunchOAuth(string GrantId, HostyProviderRef Provider, string[] Scopes);

internal sealed partial class CoreCapabilityAuthorization
{
    // Called only after validating the signed opening request. Keep the approved grant
    // and the narrower access-token scopes across rotation. No bearer is retained.
    internal async Task<CoreCallerAuthority> RetainLaunchOriginAsync(CoreProviderClaims claims, CancellationToken ct)
    {
        const string prefix = "oauth:";
        if (claims.Origin.Kind != "scoped" || claims.Kind != "agent-sessions" || claims.Operation != "sessions.start"
            || !claims.PrincipalId.StartsWith(prefix, StringComparison.Ordinal))
            return claims.Origin;
        var policy = CoreProviderPolicy.For(claims.Kind, claims.Operation);
        var caller = await RevalidateAsync(claims.Origin, claims.UserId, claims.PrincipalId,
            claims.Kind, claims.Provider, policy.ToolName, ct);
        policy.Require(caller);
        return new("agent-session-oauth", LaunchOAuth: new(caller.PrincipalId[prefix.Length..],
            claims.Provider, caller.Scopes!.ToArray()));
    }

    internal async Task<CoreCapabilityCaller> StoragePolicyCallerAsync(StoragePolicyEntry entry, CancellationToken ct)
    {
        var user = (await users.ReadAsync(ct)).Users.SingleOrDefault(user => user.Id == entry.Approval.UserId && !user.Disabled)
            ?? throw AppStorageMaintenance.Denied();
        return await StoragePolicyCallerAsync(entry, user, ct);
    }

    private async Task<CoreCapabilityCaller> StoragePolicyCallerAsync(StoragePolicyEntry entry, HostUserRecord user, CancellationToken ct)
    {
        if (entry.Policy is null || entry.Approval.UserId != user.Id || !AppAccessPolicy.IsAdmin(user))
            throw AppStorageMaintenance.Denied();
        if (entry.Approval.App is { } approvedApp)
        {
            var app = await registry.GetAppAsync(approvedApp.AppId, ct);
            if (app is null || app.InstalledAt != approvedApp.Installation || app.PermissionRevision != entry.Approval.PermissionRevision
                || AppStorageMaintenance.ManagePermissions.Any(permission => !AppManagementAuthorization.HasPermission(app, permission)))
                throw AppStorageMaintenance.Denied();
            await identity.RequireAccessibleUserAsync(app.Id, user.Id, ct);
        }
        var bodyHash = entry.Pending is { } pending ? CoreProviderMediation.Hash(
            CoreProviderMediation.RequestBody(pending.Payload(entry.InstallationId, entry.GroupId), pending.RequestId)) : null;
        var scope = new StoragePolicyOrigin(entry.AppId, entry.InstallationId, entry.GroupId, entry.Revision, bodyHash);
        return new(user, "storage-policy:" + entry.Revision, null, null, true)
        { Authority = new("storage-policy", StoragePolicy: scope) };
    }

    internal async Task<CoreCapabilityCaller> RevalidateAsync(CoreCallerAuthority origin, string expectedUser,
        string expectedPrincipal, string kind, HostyProviderRef provider, string toolName, CancellationToken ct,
        bool retainedTask = false, AgentPermissionLimit? admittedAgent = null)
    {
        var state = await users.ReadAsync(ct);
        var user = state.Users.SingleOrDefault(u => u.Id == expectedUser && !u.Disabled)
            ?? throw new AppIdentityException("permission_denied", "The originating user is unavailable.");
        CoreCapabilityCaller caller;
        if (origin.Kind == "agent-session-oauth")
        {
            var policy = CoreProviderPolicy.For("agent-sessions", "sessions.start");
            if (kind != policy.Kind || toolName != policy.ToolName || origin.LaunchOAuth is not { } launch
                || provider != launch.Provider || expectedPrincipal != "oauth:" + launch.GrantId
                || await oauth.ReadLiveCoreGrantAsync(launch.GrantId, user.Id, ct) is not { } current
                || !AccessTokenScopes.IsSubset(launch.Scopes, current.Grant.Scopes))
                throw new AppIdentityException("permission_denied", "The originating OAuth launch grant changed or is unavailable.");
            caller = new(user, expectedPrincipal, null, launch.Scopes) { Authority = origin };
            caller.Require(AccessTokenScopes.McpRead, "");
            policy.Require(caller);
            caller = caller with { Scopes = [AccessTokenScopes.McpRead, .. policy.Scopes] };
        }
        else if (origin.Kind == "storage-policy")
        {
            if (kind != PlatformCapabilities.StorageMaintenance || toolName is not ("storage_cleanup_policy-preview" or "storage_cleanup_policy-apply")
                || origin.StoragePolicy is not { } grant || grant.AppId != provider.AppId || grant.InstallationId != provider.InstallationId)
                throw AppStorageMaintenance.Denied();
            var entry = await storagePolicies.FindAsync(grant.AppId, grant.InstallationId, grant.GroupId, ct);
            if (entry is null || entry.Revision != grant.Revision || entry.InterfaceKey != provider.Key
                || toolName == "storage_cleanup_policy-apply" && entry.Pending is null)
                throw AppStorageMaintenance.Denied();
            caller = await StoragePolicyCallerAsync(entry, user, ct);
        }
        else if (origin.Kind == "task-source-read")
        {
            if (origin.TaskDispatch is null || kind != "tasks" || toolName != "task_get")
                throw new AppIdentityException("permission_denied", "A retained task source check only authorizes its read operation.");
            var (original, receipt) = await TaskDispatchCallerAsync(origin.TaskDispatch, ct);
            if (receipt.Provider != provider
                || original.User.Id != expectedUser || original.PrincipalId != expectedPrincipal)
                throw new AppIdentityException("permission_denied", "This task source is outside the retained dispatch.");
            caller = original with { Authority = origin };
        }
        else if (origin.Kind == "task-dispatch")
        {
            if (origin.TaskDispatch is null || kind != "task-executor" || toolName != "task_action")
                throw new AppIdentityException("permission_denied", "Task dispatch grants authorize only their executor operations.");
            var (original, receipt) = await TaskDispatchCallerAsync(origin.TaskDispatch, ct);
            var executor = receipt.TaskAuthorization!.Scope.Executor;
            if (executor.AppId != provider.AppId || executor.InstallationId != provider.InstallationId || executor.Key != provider.Key
                || executor.ImplementationId != provider.ImplementationId || original.User.Id != expectedUser || original.PrincipalId != expectedPrincipal)
                throw new AppIdentityException("permission_denied", "This executor is outside the authorized task attempt.");
            caller = original with { Authority = origin };
        }
        else if (origin.Kind == "history-export")
        {
            if (kind != "conversation-history" || toolName is not ("history_export_snapshot" or "history_export_changes" or "history_capabilities") || origin.ExportGrantId is null)
                throw new AppIdentityException("permission_denied", "This consent authorizes only its history export corpus.");
            var record = await historyExports.ReadAsync(origin.ExportGrantId, ct);
            var app = origin.AppId is null ? null : await registry.GetAppAsync(origin.AppId, ct);
            if (app is null || app.InstalledAt != origin.Installation || app.PermissionRevision != origin.PermissionRevision
                || record.Grant.OwnerUserId != user.Id || record.Grant.PrincipalId != expectedPrincipal
                || record.Grant.Consumer?.Kind != "app" || record.Grant.Consumer.AppId != app.Id
                || record.Grant.Consumer.InstallationId != PanelIdentity.Installation(app))
                throw new AppIdentityException("permission_denied", "This export consumer or its consent changed.");
            if (!CoreHistoryExportStore.Providers(record).Contains(provider))
                throw new AppIdentityException("permission_denied", "This source is outside the approved export corpus.");
            historyExports.Scope(record, provider);
            await identity.RequireAccessibleUserAsync(app.Id, user.Id, ct);
            caller = new(user, AppPrincipal(app), app, null) { Authority = origin };
            caller.Require("", CoreAppPermissions.HistoryExport);
        }
        else if (origin.Kind is "app" or "assistant")
        {
            var app = origin.AppId is null ? null : await registry.GetAppAsync(origin.AppId, ct);
            if (app is null || app.InstalledAt != origin.Installation)
                throw new AppIdentityException("permission_denied", "The originating installation or its reviewed grants changed.");
            // Read the epoch and effective grants together. A permission review can
            // commit between the initial execution check and this fresh registry read.
            if (admittedAgent is not null && origin.Kind == "app" && kind == "agent" && retainedTask)
            {
                if (app.AgentExecutionEpoch != admittedAgent.Epoch)
                    throw new AppIdentityException("permission_denied", "The execution grant changed.");
                app = app with
                {
                    GrantedCorePermissions = admittedAgent.Grants.Intersect(app.GrantedCorePermissions ?? [], StringComparer.Ordinal).ToArray(),
                };
            }
            else if (app.PermissionRevision != origin.PermissionRevision)
                throw new AppIdentityException("permission_denied", "The originating installation's reviewed grants changed.");
            AssistantMcpActor? currentAssistant = null;
            if (origin.Kind == "assistant")
            {
                var actor = currentAssistant = origin.Mcp is null ? null : await assistants.ValidateClaimsAsync(origin.Mcp, AgentMcpDirectory.CoreId, ct, retainedOperation: retainedTask || origin.TaskWorkflow is not null);
                var authorizedTool = origin.InvokedTool ?? toolName;
                if (actor is null || actor.DiscoveryOnly || actor.UserId != user.Id || actor.DeniedTools?.Contains(authorizedTool) == true
                    || actor.AllowedTools is { } allowed && !allowed.Contains(authorizedTool))
                    throw new AppIdentityException("permission_denied", "The originating assistant invocation is no longer authorized.");
            }
            else
            {
                if (origin.IdentityHash is null) throw new AppIdentityException("permission_denied", "Originating user authority is missing.");
                var actor = await identity.RequireOperationHashAsync(origin.IdentityHash, app.Id,
                    scope => scope.AllowsProvider(kind, provider.AppId, provider.Key, provider.ImplementationId), ct, requireActivity: !retainedTask && origin.TaskWorkflow is null);
                if (actor.UserId != user.Id) throw new AppIdentityException("permission_denied", "The originating user changed.");
            }
            caller = new(user, AppPrincipal(app), app, null) { Authority = origin, EffectivePermissions = currentAssistant?.PermissionsFor(origin.InvokedTool), PermissionSource = currentAssistant?.PermissionSource, AgentExecution = currentAssistant?.AgentExecution };
        }
        else
        {
            var record = origin.CredentialHash is null ? null : state.Sessions.SingleOrDefault(s => s.UserId == user.Id
                && AppIdentityService.HashToken(s.Id) == origin.CredentialHash
                && CoreSessionAuthorization.IsSessionLive(s, clock.UtcNow, settings.AuthLifetimes.IdleFor(s.Kind)));
            if (record is null) throw new AppIdentityException("permission_denied", "The originating credential expired or was revoked.");
            if (origin.Kind == "operator" && record.Audience is null)
                caller = new(user, OperatorPrincipal(user.Id, origin.CredentialHash!), null, null, true) { Authority = origin };
            else if (origin.Kind == "scoped" && record.Audience == AccessTokenScopes.CoreAudience)
            {
                string principal;
                if (record.Kind == AccessTokenKinds.OAuth && record.GrantId is { } grantId)
                {
                    if (await oauth.ReadLiveCoreGrantAsync(grantId, user.Id, ct) is not { } current ||
                        !AccessTokenScopes.IsSubset(record.Scopes, current.Grant.Scopes) ||
                        AccessTokenScopes.HasFull(current.Grant.Scopes) && !AppAccessPolicy.IsAdmin(user))
                        throw new AppIdentityException("permission_denied", "The originating Core grant or administrator authority changed.");
                    principal = "oauth:" + grantId;
                }
                else if (record.Kind == AccessTokenKinds.Manual && record.GrantId is null && !AccessTokenScopes.HasFull(record.Scopes))
                    principal = "manual:" + DevelopmentWorkspaceService.Hash(record.Id);
                else throw new AppIdentityException("permission_denied", "This credential cannot mediate provider calls.");
                caller = new(user, principal, null, record.Scopes) { Authority = origin };
                caller.Require(AccessTokenScopes.McpRead, "");
            }
            else throw new AppIdentityException("permission_denied", "The originating credential audience changed.");
        }
        if (caller.PrincipalId != expectedPrincipal)
            throw new AppIdentityException("permission_denied", "The originating principal changed.");
        await identity.RequireAccessibleUserAsync(provider.AppId, user.Id, ct);
        return caller;
    }
}
