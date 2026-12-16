using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using HostySdk.App;
using Microsoft.AspNetCore.WebUtilities;

namespace Haas.Hosty.Core;

internal sealed record AppStorageCleanupPreviewInput(string InstallationId, string GroupId, string Mode);
internal sealed record AppStorageCleanupApplyInput(string InstallationId, string GroupId, string Mode, string PlanDigest, string RequestId);
internal sealed record AppStorageCleanupPreview(string GroupId, string PlanDigest, long EligibleBytes, long EligibleFiles);
internal sealed record AppStorageCleanupResult(string GroupId, string RequestId, long RemovedBytes, long RemovedFiles, long SkippedFiles);

internal static class AppStorageCleanupContract
{
    internal const string Kind = PlatformCapabilities.StorageMaintenance;
    internal const string PolicyPreview = "policy-preview";
    internal const string PolicyApply = "policy-apply";
    private const string BindingChanged = "The reviewed storage cleanup binding changed. Refresh Storage and preview again.";

    internal static void ValidateManifest(RuntimeAppManifest manifest, List<AppManifestValidationError> errors)
    {
        var bindings = Groups(manifest.StorageGroups).ToArray();
        var declarations = Interfaces(manifest);
        if (bindings.Length == 0 && declarations.Count == 0 && !manifest.Provides.Contains(Kind)) return;

        if (!manifest.Provides.Contains(Kind) || bindings.Length == 0 || declarations.Count == 0
            || bindings.Any(group => !declarations.Any(item => Key(item) == group.CleanupInterface))
            || declarations.Any(item => item is null || item.Version != 1 || !HasManualCapabilities(item.Capabilities)
                || HasPolicyCapabilities(item.Capabilities) != bindings.Any(group => group.CleanupInterface == Key(item) && group.Maintenance is not null)
                || item.Path is not { Length: > 0 and <= 180 } path || !Regex.IsMatch(path, @"\A(?:/[A-Za-z0-9_-]+)+\z")
                || item.Endpoint is not { } endpoint || !manifest.Endpoints.Any(value => value.Key == endpoint && value.Protocol is null or "http" or "https")
                || !bindings.Any(group => group.CleanupInterface == Key(item))))
            errors.Add(new("app_manifest_storage_maintenance_invalid",
                "Use a matching storage-maintenance version 1 interface with preview and apply, a declared HTTP endpoint and the storage-maintenance provider role. Scheduled groups also need policy-preview and policy-apply.",
                "$.storageGroups"));
    }

    private static bool HasManualCapabilities(IReadOnlyList<string>? capabilities)
        => capabilities is { Count: 2 or 4 } && capabilities.Contains("preview", StringComparer.Ordinal)
            && capabilities.Contains("apply", StringComparer.Ordinal) && (capabilities.Count == 2 || HasPolicyCapabilities(capabilities));

    private static bool HasPolicyCapabilities(IReadOnlyList<string>? capabilities)
        => capabilities is { Count: 4 } && capabilities.Contains(PolicyPreview, StringComparer.Ordinal)
            && capabilities.Contains(PolicyApply, StringComparer.Ordinal);

    internal static bool IsPolicyOperation(string operation) => operation is PolicyPreview or PolicyApply;

    internal static bool Changed(RuntimeAppManifest before, RuntimeAppManifest after)
        => !Groups(before.StorageGroups).OrderBy(group => group.Id).Select(CoreJson.Text).SequenceEqual(
                Groups(after.StorageGroups).OrderBy(group => group.Id).Select(CoreJson.Text), StringComparer.Ordinal)
            || !Interfaces(before).Where(item => item is not null).OrderBy(Key).Select(CoreJson.Text).SequenceEqual(
                Interfaces(after).Where(item => item is not null).OrderBy(Key).Select(CoreJson.Text), StringComparer.Ordinal);

    private static IEnumerable<StorageGroupDeclaration> Groups(StorageGroupLayout? layout)
        => (layout?.Groups ?? []).Where(group => group?.CleanupInterface is not null).Select(group => layout!.ResolvePaths(group));

    private static IReadOnlyList<RuntimeAppInterfaceManifest> Interfaces(RuntimeAppManifest manifest)
        => manifest.Interfaces.GetValueOrDefault(Kind) ?? [];

    private static string Key(RuntimeAppInterfaceManifest? declaration)
        => string.IsNullOrWhiteSpace(declaration?.Key) ? "default" : declaration.Key.Trim();

    internal static (StorageGroupDeclaration Group, string Stamp) Select(AppRecord? app, string installationId,
        string groupId, string mode, bool policy = false, bool requireReady = true)
    {
        if (mode is not ("cache" or "recoverable" or "optional"))
            throw new CoreProviderException("storage_mode_invalid", "Choose a supported storage cleanup mode.", 400);
        if (app is null) throw new CoreProviderException("app_not_found", "This application is unavailable.", 404);
        if (installationId != PanelIdentity.Installation(app))
            throw new CoreProviderException("storage_installation_changed", "This application installation changed. Refresh Storage and preview again.", 409);

        var layout = app.StorageGroups;
        var group = layout?.ValidationError() is null ? layout?.Groups.SingleOrDefault(item => item.Id == groupId) : null;
        if (group is null) throw new CoreProviderException("storage_group_not_found", "This installation has no such reviewed storage group.", 404);
        if (policy && (mode != "cache" || group.Maintenance is null))
            throw new CoreProviderException("storage_policy_unsupported", "The group has no reviewed disposable cache maintenance policy.", 409);
        group = layout!.ResolvePaths(group);
        if (!group.AllowsCleanup(mode))
            throw new CoreProviderException("storage_group_protected", "This group is protected in the selected cleanup mode.", 409);
        if (group.CleanupInterface is not { } key
            || app.ConfirmedRoles?.Contains(Kind, StringComparer.Ordinal) != true
            || app.Interfaces?.GetValueOrDefault(Kind)?.SingleOrDefault(item => item.Key == key) is not { } binding
            || binding.Version != 1 || !HasManualCapabilities(binding.Capabilities)
            || policy && !HasPolicyCapabilities(binding.Capabilities))
            throw new CoreProviderException("storage_owner_unavailable", "This group has no reviewed cleanup owner.", 409);
        if (requireReady && (app.RuntimeState != "running" || app.OperationStatus == "updating"
            || ProviderAccessService.Find(app, Kind, key, null) is not { Available: true }))
            throw new CoreProviderException("storage_owner_unavailable", "This group requires a running and ready cleanup owner.", 503, true);

        var stamp = CoreProviderMediation.Hash(Encoding.UTF8.GetBytes(
            CoreJson.Text(new[] { app.Id, installationId, app.PermissionRevision, group.OwnerMode(mode), CoreJson.Text(group), CoreJson.Text(binding) })));
        return (group, stamp);
    }

    internal static void RequireCurrent(CoreDataPaths paths, AppRecord? app, HostyProviderRef provider, string[] resources, string operation)
    {
        if (resources is not [var groupId, var mode, var expected])
            throw new CoreProviderException("storage_binding_changed", BindingChanged, 409);
        var (group, stamp) = Select(app, provider.InstallationId, groupId, mode, IsPolicyOperation(operation));
        if (group.CleanupInterface != provider.Key || stamp != expected)
            throw new CoreProviderException("storage_binding_changed", BindingChanged, 409);
        RequireManagedPaths(paths, provider.AppId, group);
    }

    internal static void RequireManagedPaths(CoreDataPaths paths, string appId, StorageGroupDeclaration group)
    {
        if (!CoreDataPaths.TryResolveContainedPath(paths.AppsRoot, appId, out var root))
            throw PathUnavailable();
        foreach (var relative in group.Paths)
        {
            if (!CoreDataPaths.TryResolveContainedRelativePath(root, relative, out var path)
                || CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, path))
                throw PathUnavailable();

            // A missing owned cache is normal; still verify its nearest existing ancestor.
            string? existing = path;
            while (existing is not null && !Directory.Exists(existing) && !File.Exists(existing))
                existing = Path.GetDirectoryName(existing);
            if (existing is null) throw PathUnavailable();
            var fromRoot = Path.GetRelativePath(paths.DataRoot, existing).Replace(Path.DirectorySeparatorChar, '/');
            if (fromRoot != "." && StorageFileSystem.ReadManagedEntry(paths.DataRoot, fromRoot) is not { Directory: true })
                throw PathUnavailable();
        }
    }

    private static CoreProviderException PathUnavailable()
        => new("storage_path_unavailable", "The reviewed storage group is outside the managed filesystem or its path is unavailable.", 409);
}

internal static class AppStorageCleanupEndpoints
{
    internal static void Map(WebApplication app)
    {
        var routes = app.MapGroup("/api/storage/apps/{appId}/cleanup").AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });
        routes.MapPost("/preview", async (string appId, AppStorageCleanupPreviewInput input, HttpRequest request,
            CoreCapabilityAuthorization authorization, AppStorageCleanupService cleanup, CancellationToken ct) =>
            await CoreProviderApi.Handle(async () => await cleanup.PreviewAsync(
                await Caller(request, authorization, "preview", ct), appId, input, ct)));
        routes.MapPost("/apply", async (string appId, AppStorageCleanupApplyInput input, HttpRequest request,
            CoreCapabilityAuthorization authorization, AppStorageCleanupService cleanup, CancellationToken ct) =>
            await CoreProviderApi.Handle(async () => await cleanup.ApplyAsync(
                await Caller(request, authorization, "apply", ct), appId, input, ct)));
    }

    private static async Task<CoreCapabilityCaller> Caller(HttpRequest request, CoreCapabilityAuthorization auth,
        string operation, CancellationToken ct)
    {
        var policy = CoreProviderPolicy.For(AppStorageCleanupContract.Kind, operation);
        var caller = await auth.RequireAsync(request, policy.Scopes, policy.Permissions, ct, policy.Administrator);
        policy.Require(caller);
        return caller;
    }

}

internal sealed class AppStorageCleanupService(AppRegistryStore apps, CoreProviderMediation mediation,
    CoreDataPaths paths, DelegatedTokenSigningKey signing, StorageUsageService storage, AuditStore audit, IClock clock)
{
    private const long MaxCount = 9_007_199_254_740_991;
    private const string PlanDomain = "hosty-storage-cleanup-v1";

    internal async Task<AppStorageCleanupPreview> PreviewAsync(CoreCapabilityCaller caller,
        string appId, AppStorageCleanupPreviewInput input, CancellationToken ct)
    {
        CoreProviderPolicy.For(AppStorageCleanupContract.Kind, "preview").Require(caller);
        var (provider, stamp, mode) = await ResolveAsync(appId, input.InstallationId, input.GroupId, input.Mode, ct);
        var response = await mediation.SendAsync(caller, provider, CoreProviderPolicy.For(AppStorageCleanupContract.Kind, "preview"),
            "POST", "/preview", input with { Mode = mode }, [input.GroupId, mode, stamp], null, ct);
        var ownerDigest = String(response, "planDigest");
        if (String(response, "groupId") != input.GroupId || ownerDigest is null || !IsDigest(ownerDigest)) throw InvalidResponse();
        var signature = signing.Sign(PlanPayload(stamp, ownerDigest, caller));
        return new AppStorageCleanupPreview(input.GroupId, ownerDigest + "." + WebEncoders.Base64UrlEncode(signature),
            Count(response, "eligibleBytes"), Count(response, "eligibleFiles"));
    }

    internal async Task<AppStorageCleanupResult> ApplyAsync(CoreCapabilityCaller caller,
        string appId, AppStorageCleanupApplyInput input, CancellationToken ct)
    {
        CoreProviderPolicy.For(AppStorageCleanupContract.Kind, "apply").Require(caller);
        var requestId = Guid.Parse(CoreProviderOperationStore.Normalize(input.RequestId));
        if (requestId == Guid.Empty)
            throw new CoreProviderException("request_id_required", "Persist a non-empty request UUID before applying cleanup.", 400);
        var (provider, stamp, mode) = await ResolveAsync(appId, input.InstallationId, input.GroupId, input.Mode, ct);
        var ownerDigest = VerifyPlan(input.PlanDigest, stamp, caller, signing);
        var ownerInput = input with { Mode = mode, PlanDigest = ownerDigest, RequestId = requestId.ToString("D") };
        AppStorageCleanupResult result;
        try
        {
            var response = await mediation.SendAsync(caller, provider, CoreProviderPolicy.For(AppStorageCleanupContract.Kind, "apply"),
                "POST", "/apply", ownerInput, [input.GroupId, mode, stamp], ownerInput.RequestId, ct,
                validateResponse: response => JsonSerializer.SerializeToElement(
                    ApplyResult(response, input.GroupId, requestId), CoreJson.TypeInfo<AppStorageCleanupResult>()));
            result = ApplyResult(response, input.GroupId, requestId);
        }
        catch (CoreProviderException ex)
        {
            await AuditAsync(audit, clock, caller, appId, input.GroupId, input.Mode, requestId,
                ex.Error.Retryable ? "uncertain" : "failed", null);
            throw;
        }
        await AuditAsync(audit, clock, caller, appId, input.GroupId, input.Mode, requestId,
            result.SkippedFiles > 0 ? "partial" : "succeeded", result);
        if (result.RemovedFiles > 0 || result.RemovedBytes > 0) storage.StorageChanged();
        return result;
    }

    private async Task<(HostyProviderRef Provider, string Stamp, string Mode)> ResolveAsync(string appId, string installationId, string groupId,
        string mode, CancellationToken ct)
    {
        CoreProviderMediation.ValidateId(appId);
        CoreProviderMediation.ValidateId(installationId);
        CoreProviderMediation.ValidateId(groupId);
        if (!CoreDataPaths.TryResolveContainedPath(paths.AppsRoot, appId, out var root)
            || CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, root))
            throw new CoreProviderException("storage_path_unavailable", "The application storage root is unavailable.", 409);
        var (group, stamp) = AppStorageCleanupContract.Select(await apps.GetAppAsync(appId, ct), installationId, groupId, mode);
        AppStorageCleanupContract.RequireManagedPaths(paths, appId, group);
        return (new HostyProviderRef(appId, installationId, group.CleanupInterface!), stamp, group.OwnerMode(mode));
    }

    private static string VerifyPlan(string? digest, string stamp, CoreCapabilityCaller caller, DelegatedTokenSigningKey signing)
    {
        var parts = digest is { Length: > 64 and <= 256 } ? digest.Split('.') : [];
        if (parts is [var ownerDigest, var signature] && IsDigest(ownerDigest))
        {
            try
            {
                if (signing.Verify(PlanPayload(stamp, ownerDigest, caller), WebEncoders.Base64UrlDecode(signature)))
                    return ownerDigest;
            }
            catch (FormatException) { }
            catch (System.Security.Cryptography.CryptographicException) { }
        }
        throw new CoreProviderException("storage_plan_stale", "The preview is invalid for this caller or storage binding. Preview again.", 409);
    }

    private static byte[] PlanPayload(string stamp, string ownerDigest, CoreCapabilityCaller caller)
        => Encoding.UTF8.GetBytes(CoreJson.Text(new[] { PlanDomain, stamp, ownerDigest, caller.User.Id, caller.PrincipalId }));

    private static AppStorageCleanupResult ApplyResult(JsonElement response, string groupId, Guid requestId)
    {
        if (String(response, "groupId") != groupId || !Guid.TryParse(String(response, "requestId"), out var returnedId) || returnedId != requestId)
            throw InvalidResponse();
        return new(groupId, requestId.ToString("D"), Count(response, "removedBytes"),
            Count(response, "removedFiles"), Count(response, "skippedFiles"));
    }

    private static bool IsDigest(string? value)
        => value is { Length: 64 } && value.All(char.IsAsciiHexDigitLower);

    private static string? String(JsonElement response, string field)
        => response.ValueKind == JsonValueKind.Object && response.TryGetProperty(field, out var item) && item.ValueKind == JsonValueKind.String
            ? item.GetString() : null;

    private static long Count(JsonElement response, string field)
        => response.ValueKind == JsonValueKind.Object && response.TryGetProperty(field, out var item) && item.ValueKind == JsonValueKind.Number
            && item.TryGetInt64(out var value) && value is >= 0 and <= MaxCount ? value : throw InvalidResponse();

    private static CoreProviderException InvalidResponse()
        => new("storage_owner_response_invalid", "The cleanup owner returned an invalid result. For apply, retry using the same request ID.", 502, true);

    private static Task AuditAsync(AuditStore audit, IClock clock, CoreCapabilityCaller caller, string appId,
        string groupId, string mode, Guid requestId, string outcome, AppStorageCleanupResult? result)
    {
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["groupId"] = groupId, ["mode"] = mode, ["requestId"] = requestId.ToString("D"),
        };
        if (result is not null)
        {
            details["removedBytes"] = result.RemovedBytes.ToString(CultureInfo.InvariantCulture);
            details["removedFiles"] = result.RemovedFiles.ToString(CultureInfo.InvariantCulture);
            details["skippedFiles"] = result.SkippedFiles.ToString(CultureInfo.InvariantCulture);
        }
        return audit.AppendAsync(new(Guid.NewGuid().ToString("N"), "storage.cleanup.app", "app", appId,
            outcome, caller.User.Id, clock.UtcNow, details), CancellationToken.None);
    }
}
