namespace Haas.Hosty.Core;

internal static class CoreStorageCleanupEndpoints
{
    internal static void Map(WebApplication app)
    {
        var routes = app.MapGroup("/api/storage/core-artifacts/cleanup").AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });

        routes.MapPost("/preview", async (HttpRequest request, UserDirectoryStore users, IClock clock,
            CoreStorageCleanup storage, CoreStorageCleanupPreviewRequest input, CancellationToken ct) =>
            await CoreSessionAuthorization.RequireAdminSessionAsync(request, users, clock,
                () => Execute(() => Task.FromResult(CoreJson.Json(storage.Preview(input.Groups, ConfiguredCli(), ct)))),
                requireCsrf: true, cancellationToken: ct));

        routes.MapPost("/apply", async (HttpRequest request, UserDirectoryStore users, IClock clock,
            CoreStorageCleanup storage, CoreStorageCleanupApplyRequest input, CancellationToken ct) =>
            await CoreSessionAuthorization.RequireAdminSessionAsync(request, users, clock, () => Execute(async () =>
            {
                var actor = await CoreSessionAuthorization.RevalidateSessionAsync(request, users, clock, ct);
                if (actor is null || !AppAccessPolicy.IsAdmin(actor))
                    return CoreJson.Json(new ErrorResponse("storage_cleanup_denied", "Current administrator authority is required."), 403);
                var principal = Principal(request, actor);
                var result = await storage.ApplyAsync(input, principal, actor.Id, ConfiguredCli(), async token =>
                {
                    if (AppManagementAuthorization.Caller(request) is not null
                        && await AppManagementAuthorization.RevalidateCallerAsync(request, token) is not null) return false;
                    var current = await CoreSessionAuthorization.RevalidateSessionAsync(request, users, clock, token);
                    return current is not null && AppAccessPolicy.IsAdmin(current) && Principal(request, current) == principal;
                }, ct);
                return CoreJson.Json(result);
            }), requireCsrf: true, cancellationToken: ct));
    }

    private static string Principal(HttpRequest request, HostUserRecord actor)
        => AppManagementAuthorization.Caller(request) is { } caller
            ? $"{actor.Id}|{caller.App.Id}|{PanelIdentity.Installation(caller.App)}"
            : $"{actor.Id}|core";

    private static string? ConfiguredCli() => Environment.GetEnvironmentVariable("HOSTY_CLI_PATH");

    private static async Task<IResult> Execute(Func<Task<IResult>> action)
    {
        try { return await action(); }
        catch (CoreProviderException error) { return CoreJson.Json(new ErrorResponse(error.Error.Code, error.Message), error.Status); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Text.Json.JsonException)
        {
            return CoreJson.Json(new ErrorResponse("storage_cleanup_unavailable", "Core storage ownership evidence is unavailable."), 409);
        }
    }
}
