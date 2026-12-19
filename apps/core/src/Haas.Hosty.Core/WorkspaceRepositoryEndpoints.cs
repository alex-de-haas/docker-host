namespace Haas.Hosty.Core;

internal sealed record WorkspaceRepositoryConnection(string Id, string Label, string AccountName);
internal sealed record WorkspaceRepositoryConnections(WorkspaceRepositoryConnection[] Connections, bool CanList);

internal static class WorkspaceRepositoryEndpoints
{
    private const string Root = "/api/internal/apps/{appId}/workspace-repositories";

    private static async Task<(string User, bool CanList)> Authorize(HttpRequest request, string appId,
        WorkspaceInspectionAuthorization auth, CancellationToken ct)
    {
        var (caller, user) = await auth.RequireCallerAsync(request, appId, ct, manage: true);
        if (!AppManagementAuthorization.HasPermission(caller, CoreAppPermissions.PrepareRepositorySource))
            throw new AppIdentityException("app_permission_required", "This installation needs repositories.workspace.prepare.");
        return (user, AppManagementAuthorization.HasPermission(caller, CoreAppPermissions.RepositoryRead));
    }

    internal static void Map(RouteGroupBuilder routes)
    {
        routes.MapGet(Root + "/connections", async (string appId, HttpRequest request,
            WorkspaceInspectionAuthorization auth, UserConnectionService connections, CancellationToken ct) =>
            await PublicationEndpoints.Handle(async () =>
            {
                var (user, canList) = await Authorize(request, appId, auth, ct);
                var profile = await connections.ProfileAsync(user, ct);
                return new WorkspaceRepositoryConnections(profile.Connections
                    .Where(c => c.Provider == "github" && c.Status == "connected")
                    .Select(c => new WorkspaceRepositoryConnection(c.Id, c.Label, c.AccountName)).ToArray(), canList);
            }));

        routes.MapPost(Root + "/query", async (string appId, HttpRequest request, RepositoryQuery input,
            WorkspaceInspectionAuthorization auth, UserConnectionService connections, CancellationToken ct) =>
            await PublicationEndpoints.Handle(async () =>
            {
                var (user, canList) = await Authorize(request, appId, auth, ct);
                if (!canList)
                    throw new AppIdentityException("app_permission_required", "Listing repositories requires core.repositories.read.");
                var result = await connections.UseForSourceAsync(user, input.ConnectionId, async connection =>
                {
                    if (connection.Status != "connected" || connection.Provider != "github" ||
                        connections.Providers.Resolve(connection.Provider).Publication is not IRepositoryProvider provider)
                        throw new PublicationException("connection_unavailable", "Select an active GitHub connection.");
                    return await provider.ListRepositoriesAsync(connection, input, ct);
                }, ct);
                if (await Authorize(request, appId, auth, ct) != (user, true))
                    throw new AppIdentityException("app_permission_required", "Repository access changed.");
                return result;
            }));
    }
}
