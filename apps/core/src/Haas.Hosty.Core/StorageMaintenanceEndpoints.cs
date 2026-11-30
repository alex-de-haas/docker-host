namespace Haas.Hosty.Core;

internal static class StorageMaintenanceEndpoints
{
    internal static void Map(WebApplication app)
    {
        var routes = app.MapGroup("/api/storage").AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });
        routes.MapGet("/policies", async (HttpRequest request, CoreCapabilityAuthorization auth,
            AppStorageMaintenance service, CancellationToken ct) =>
            await CoreProviderApi.Handle(async () => await service.ListAsync(await Caller(request, auth, false, ct), ct)));
        routes.MapPut("/apps/{appId}/policies/{groupId}", async (string appId, string groupId, StoragePolicyInput input,
            HttpRequest request, CoreCapabilityAuthorization auth, AppStorageMaintenance service, CancellationToken ct) =>
            await CoreProviderApi.Handle(async () => await service.UpdateAsync(await Caller(request, auth, true, ct), appId, groupId, input, ct)));
        routes.MapPost("/apps/{appId}/policies/{groupId}/preview", async (string appId, string groupId, StoragePolicyInput input,
            HttpRequest request, CoreCapabilityAuthorization auth, AppStorageMaintenance service, CancellationToken ct) =>
            await CoreProviderApi.Handle(async () => await service.PreviewAsync(await Caller(request, auth, false, ct), appId, groupId, input, ct)));
    }

    private static async Task<CoreCapabilityCaller> Caller(HttpRequest request, CoreCapabilityAuthorization auth,
        bool manage, CancellationToken ct)
    {
        var policy = CoreProviderPolicy.For(AppStorageCleanupContract.Kind, AppStorageCleanupContract.PolicyPreview);
        var caller = await auth.RequireAsync(request, policy.Scopes,
            manage ? AppStorageMaintenance.ManagePermissions : policy.Permissions, ct, administrator: true);
        policy.Require(caller);
        return caller;
    }
}
