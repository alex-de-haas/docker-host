namespace Haas.Hosty.Core;

internal sealed record AppResetPreviewInput(string InstallationId, bool Checkpoint);
internal sealed record AppResetApplyInput(string InstallationId, string RequestId, string Confirmation);
internal sealed record AppResetReview(string RequestId, string AppId, string InstallationId, bool Checkpoint,
    bool WasRunning, DateTimeOffset ExpiresAt, string[] SettingKeys, AppBackupScope? Coverage, string Phase,
    int SecretCount, string[] Groups, string? BackupId = null);
internal sealed record AppResetJournal(AppResetReview Review, string Actor, string Revision, AppResetFilePlan? Files = null);

internal static class SingleAppReset
{
    internal static bool Enabled => OperatingSystem.IsLinux() || OperatingSystem.IsMacOS();
    internal static readonly string[] Permissions = [CoreAppPermissions.ReadStorage, CoreAppPermissions.ConfigureApps,
        CoreAppPermissions.AppLifecycle, CoreAppPermissions.ResetApps];
    internal static string FilePath(CoreDataPaths paths, string id, bool active) =>
        Path.Combine(CoreDataPaths.ResolveContainedPath(Path.Combine(paths.CoreRoot, "app-resets"), id), active ? "active.json" : "review.json");
    internal static bool IsActive(CoreDataPaths paths, string id)
    {
        if (!CoreDataPaths.IsSafePathSegment(id)) return false;
        try { _ = File.GetAttributes(FilePath(paths, id, true)); return true; }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return false; }
    }
    internal static AppLifecycleException Pending() => new("app_reset_pending", "Resume the confirmed reset for this installation before changing the app.");
    internal static async Task Write(CoreDataPaths paths, AppResetJournal journal, bool active, CancellationToken ct, bool completed = false)
    {
        var file = completed ? CompletedPath(paths, journal.Review.AppId, journal.Review.RequestId) : FilePath(paths, journal.Review.AppId, active);
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, file)) throw Pending();
        await JsonStorage.WriteDurablePrivateAsync(file, journal, ct);
        StorageFileSystem.FlushMigrationDirectory(Path.Combine(paths.CoreRoot, "app-resets"));
        StorageFileSystem.FlushMigrationDirectory(paths.CoreRoot);
    }
    internal static string CompletedPath(CoreDataPaths paths, string id, string requestId)
        => Path.Combine(Path.GetDirectoryName(FilePath(paths, id, false))!, "completed-" + Guid.ParseExact(requestId, "D").ToString("N") + ".json");
    internal static async Task<AppResetJournal?> Read(CoreDataPaths paths, string id, bool active, CancellationToken ct, string? completed = null)
    {
        var file = completed is null ? FilePath(paths, id, active) : CompletedPath(paths, id, completed);
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, file)) throw Pending();
        var relative = Path.GetRelativePath(paths.DataRoot, file).Replace(Path.DirectorySeparatorChar, '/');
        if (StorageFileSystem.ReadManagedEntry(paths.DataRoot, relative) is not { } entry)
        {
            if (Path.Exists(file)) throw Pending();
            return null;
        }
        if (entry.Directory || entry.Version is not { Links: 1 } || entry.LogicalBytes > (active ? 128L * 1024 * 1024 : 512 * 1024)) throw Pending();
        await using var stream = StorageFileSystem.OpenManagedFile(paths.DataRoot, relative, entry) ?? throw Pending();
        var journal = await System.Text.Json.JsonSerializer.DeserializeAsync(stream, CoreJson.TypeInfo<AppResetJournal>(), ct);
        if (journal?.Review is null || journal.Review.AppId != id || completed is not null && journal.Review.RequestId != completed) throw Pending();
        return journal;
    }
    // A new review has already superseded the previous unconfirmed request. Evicted
    // completion IDs can now only be refused; they can never authorize a fresh reset.
    internal static async Task ReserveReceiptAsync(CoreDataPaths paths, string id, CancellationToken ct)
    {
        const int capacity = 32;
        var directory = Path.GetDirectoryName(FilePath(paths, id, false))!;
        var files = Directory.EnumerateFiles(directory, "completed-*.json").Take(capacity + 1).ToArray();
        if (files.Length < capacity) return;
        if (files.Length != capacity) throw Pending();
        var completed = new List<AppResetReview>();
        foreach (var file in files)
        {
            var name = Path.GetFileNameWithoutExtension(file);
            if (!Guid.TryParseExact(name["completed-".Length..], "N", out var request) ||
                await Read(paths, id, false, ct, request.ToString("D")) is not { Review.Phase: "completed" } receipt) throw Pending();
            completed.Add(receipt.Review);
        }
        File.Delete(CompletedPath(paths, id, completed.MinBy(review => review.ExpiresAt)!.RequestId));
        StorageFileSystem.FlushMigrationDirectory(directory);
    }

    internal static void End(CoreDataPaths paths, string id)
    {
        var file = FilePath(paths, id, true);
        File.Delete(file);
        StorageFileSystem.FlushMigrationDirectory(Path.GetDirectoryName(file)!);
    }
    internal static void Map(WebApplication app)
    {
        var routes = app.MapGroup("/api/storage/apps/{appId}/reset").AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });
        routes.MapGet("", (string appId, HttpRequest request, CoreCapabilityAuthorization auth, CoreLifecycleService lifecycle, CancellationToken ct)
            => Run(request, auth, (actor, _) => lifecycle.GetAppResetAsync(appId, actor, ct), ct));
        routes.MapPost("/preview", (string appId, AppResetPreviewInput input, HttpRequest request, CoreCapabilityAuthorization auth,
            CoreLifecycleService lifecycle, CancellationToken ct) => Run(request, auth, async (actor, _) => await lifecycle.ReviewAppResetAsync(appId, input, actor, ct), ct));
        routes.MapPost("/apply", (string appId, AppResetApplyInput input, HttpRequest request, CoreCapabilityAuthorization auth,
            CoreLifecycleService lifecycle, StorageUsageService usage, CancellationToken ct) => Run(request, auth, async (actor, revalidate) =>
            {
                var review = await lifecycle.ApplyAppResetAsync(appId, input, actor, revalidate, usage.StorageChanged, ct);
                return review;
            }, ct));
    }
    private static async Task<IResult> Run(HttpRequest request, CoreCapabilityAuthorization auth,
        Func<string, Func<Task>, Task<AppResetReview?>> operation, CancellationToken ct)
    {
        try
        {
            async Task<string> CurrentActor()
            {
                if (AppManagementAuthorization.Caller(request) is not null && await AppManagementAuthorization.RevalidateCallerAsync(request, ct) is not null)
                    throw new AppIdentityException("app_permission_required", "The reviewed reset grant is no longer current.");
                var caller = await auth.RequireAsync(request, [], Permissions, ct, administrator: true);
                if (!caller.OperatorSession && caller.App is null) throw new AppIdentityException("app_permission_required", "Use an administrator session or a reviewed reset client.");
                return DevelopmentWorkspaceService.Hash(caller.User.Id + "\n" + (caller.App is null ? "operator" : CoreCapabilityAuthorization.AppPrincipal(caller.App)));
            }
            var actor = await CurrentActor();
            async Task Revalidate()
            {
                if (await CurrentActor() != actor) throw new AppIdentityException("app_permission_required", "The reviewed administrator or client changed.");
            }
            var result = await operation(actor, Revalidate);
            return result is null ? Results.Text("null", "application/json") : CoreJson.Json(result);
        }
        catch (AppIdentityException ex) { return Error(ex.Code, ex.Message, AuthEndpoints.MapIdentityErrorStatus(ex.Code)); }
        catch (SandboxException ex) { return Error(ex.Code, ex.Message, ex.Status); }
        catch (AppManifestException) { return Error("app_reset_contract_invalid", "The installed first-run contract could not be verified.", 409); }
        catch (AppLifecycleException ex) { return Error(ex.Code, ex.Message, ex.Code is "app_not_found" ? 404 : 409); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Text.Json.JsonException)
        { return Error("app_reset_io", "Core could not verify private reset state. Keep the original request to resume.", 409); }
    }
    private static IResult Error(string code, string message, int status) => CoreJson.Json(new ErrorResponse(code, message), status);
}
