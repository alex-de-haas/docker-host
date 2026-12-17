namespace Haas.Hosty.Core;

internal static class WorkspaceProgressEndpoints
{
    internal static void Map(WebApplication app)
    {
        MapRoutes(app, "/api/internal/apps/{appId}/sessions/{sessionId}/workspaces/progress");
        MapRoutes(app, "/api/internal/apps/{appId}/workspace-inspection/{workspaceId}/progress");
    }

    private static void MapRoutes(WebApplication app, string path)
    {
        app.MapGet(path, (string appId, HttpContext http, DevelopmentWorkspaceService workspaces)
            => Handle(appId, http, workspaces, null));
        app.MapPost(path + "/create", (string appId, HttpContext http, DevelopmentWorkspaceService workspaces, WorkspaceProgressCreate input)
            => Handle(appId, http, workspaces, input));
        app.MapPost(path + "/update", (string appId, HttpContext http, DevelopmentWorkspaceService workspaces, WorkspaceProgressUpdate input)
            => Handle(appId, http, workspaces, input));
        app.MapPost(path + "/step", (string appId, HttpContext http, DevelopmentWorkspaceService workspaces, WorkspaceProgressStep input)
            => Handle(appId, http, workspaces, input));
        app.MapPost(path + "/complete", (string appId, HttpContext http, DevelopmentWorkspaceService workspaces, WorkspaceProgressComplete input)
            => Handle(appId, http, workspaces, input));
    }

    private static Task<IResult> Handle(string appId, HttpContext http, DevelopmentWorkspaceService workspaces,
        WorkspaceProgressCommand? input)
    {
        http.Response.Headers.CacheControl = "no-store";
        var ct = http.RequestAborted;
        var services = http.RequestServices;
        return WorkspaceInspectionEndpoints.Handle(async () =>
        {
            if (http.Request.RouteValues["sessionId"] is string sessionId)
            {
                var auth = services.GetRequiredService<WorkspaceAuthorization>();
                var session = await auth.RequireAsync(http.Request, appId, sessionId, ct);
                return await workspaces.SessionProgressAsync(session, input, ct);
            }

            var inspection = services.GetRequiredService<WorkspaceInspectionService>();
            var access = services.GetRequiredService<WorkspaceInspectionAuthorization>();
            var (app, userId) = await access.RequireCallerAsync(http.Request, appId, ct, manage: input is not null);
            var workspaceId = (string)http.Request.RouteValues["workspaceId"]!;
            var owner = await inspection.WorkflowOwnerAsync(workspaceId, userId, ct);
            if (input is null) return await workspaces.GetProgressAsync(owner, ct);

            // Workspace inspection has an authenticated installation and user, but no acting session.
            var actor = WorkspaceOwner.ForExternal(userId, CoreCapabilityAuthorization.AppPrincipal(app), workspaceId, app.Id);
            return await workspaces.ChangeProgressAsync(owner, actor, input, ct);
        });
    }
}

internal sealed partial class DevelopmentWorkspaceService
{
    internal Task<WorkspaceProgressView> SessionProgressAsync(WorkspaceOwner actor, WorkspaceProgressCommand? input, CancellationToken ct)
        => Locked("workspace-participation", async () =>
        {
            // Keep the binding stable through the write. A detached creator cannot fall back to
            // allocation identity. Only workspaces predating participation have an implicit binding.
            var owner = (await SessionParticipationAsync(actor, ct))?.AllocationOwner;
            if (owner is null && await ReadParticipationAsync(WorkspaceIdFor(actor), ct) is null)
                owner = (await ListAsync(null, true, ct)).Workspaces.FirstOrDefault(t => t.Owner.SameIdentity(actor))?.Owner;
            if (owner is null) throw Error("not_found", "This session is not attached to a workspace.");
            await RequireWorkspaceUserAsync(actor.UserId, ct);
            return input is null ? await GetProgressAsync(owner, ct) : await ChangeProgressAsync(owner, actor, input, ct);
        }, ct);
}
