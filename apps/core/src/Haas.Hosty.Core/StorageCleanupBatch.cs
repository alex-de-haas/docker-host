using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.WebUtilities;

namespace Haas.Hosty.Core;

internal sealed record StorageCleanupBatchPreviewInput(string Mode, string? AppId = null, string? InstallationId = null,
    bool IncludeBackups = false);
internal sealed record StorageCleanupBatchPick(string OwnerId, string? InstallationId, string GroupId, string PlanDigest, string? Source = null);
internal sealed record StorageCleanupBatchApplyInput(string Mode, Guid RequestId, StorageCleanupBatchPick[] Groups,
    string? AppId = null, string? InstallationId = null, bool IncludeBackups = false);
internal sealed record StorageCleanupFolderPart(string Label, long Bytes);
internal sealed record StorageCleanupBatchGroup(string OwnerId, string? InstallationId, string OwnerLabel, string GroupId,
    string Label, string Kind, long? EligibleBytes, long? EligibleFiles, string State, string? Reason = null,
    string? Recovery = null, string? PlanDigest = null, string? Source = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] StorageCleanupFolderPart[]? Parts = null);
internal sealed record StorageCleanupBatchPreview(StorageCleanupBatchGroup[] Groups, bool Partial = false);
internal sealed record StorageCleanupBatchResultItem(string OwnerId, string GroupId, string State, long? RemovedBytes, string? Reason = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? InstallationId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Source = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? RemovedFiles = null);
internal sealed record StorageCleanupBatchResult(Guid RequestId, StorageCleanupBatchResultItem[] Results);
internal sealed record StorageCleanupBatchReceipt(Guid RequestId, string Principal, StorageCleanupBatchPreviewInput Scope,
    StorageCleanupBatchPick[] Groups, DateTimeOffset CreatedAt, StorageCleanupBatchResultItem[] Results);

internal sealed class StorageCleanupBatch(CoreDataPaths paths, AppRegistryStore registry, CoreStorageCleanup core,
    AppStorageCleanupService apps, AppBackupService backups, UninstalledAppCleanup folders, StorageUsageService storage,
    AuditStore audit, DelegatedTokenSigningKey signing, IClock clock)
{
    private const string CoreOwner = "hosty:core";
    private const string FolderSource = "app-folder";
    private const string FolderMode = "uninstalled";
    private const string BackupSource = "backup";
    private const string BackupGroup = "backups";
    private const int MaximumPreviewGroups = 256;
    private const int MaximumApplyGroups = MaximumPreviewGroups;
    private const int MaximumReceipts = 128;
    private const string PreviewNotRun = "storage_owner_preview_not_run";
    private readonly string directory = Path.Combine(paths.CoreRoot, "storage-cleanup-batches");

    internal async Task<StorageCleanupBatchPreview> PreviewAsync(CoreCapabilityCaller caller,
        StorageCleanupBatchPreviewInput scope, CancellationToken ct)
    {
        ValidateScope(scope);
        RequireScopeAuthority(caller, scope);
        if (scope.Mode == FolderMode)
        {
            var inventory = await folders.PreviewAsync(MaximumPreviewGroups, ct);
            foreach (var (index, group) in inventory.Groups.Index())
            {
                if (group is not { State: "eligible", PlanDigest: { } digest }) continue;
                var pick = new StorageCleanupBatchPick(group.OwnerId, null, FolderSource, digest, FolderSource);
                inventory.Groups[index] = group with { PlanDigest = Sign(caller, scope, pick) };
            }
            return new(inventory.Groups, inventory.Partial);
        }

        var groups = new List<(StorageCleanupBatchGroup Group, bool NeedsPreview)>();
        var partial = false;
        if (scope.AppId is null)
        {
            partial |= AddCoreGroup(groups, caller, scope, "executables", "Updater files", ct);
            partial |= AddCoreGroup(groups, caller, scope, "generations", "Build generations", ct);
        }

        var records = scope.AppId is null ? await registry.ListAppRecordsAsync(ct)
            : [await registry.GetAppAsync(scope.AppId, ct)
                ?? throw Denied("app_not_found", "This application installation is unavailable.", 404)];
        if (scope is { AppId: not null, InstallationId: { } installation }
            && PanelIdentity.Installation(records[0]) != installation)
            throw Denied("storage_installation_changed", "The installation changed. Refresh Storage and preview again.");

        if (scope.IncludeBackups && scope.AppId is not null)
        {
            var app = records[0];
            groups.Add((BackupRow(app.Id, PanelIdentity.Installation(app), app.DisplayName), true));
        }
        else if (scope.IncludeBackups)
        {
            try
            {
                var archiveOwners = await backups.ListStorageArchiveOwnersAsync(ct);
                partial |= archiveOwners.Partial;
                var installations = records.ToDictionary(app => app.Id, StringComparer.Ordinal);
                foreach (var appId in archiveOwners.AppIds)
                {
                    var app = installations.GetValueOrDefault(appId);
                    groups.Add((BackupRow(appId, app is null ? null : PanelIdentity.Installation(app), app?.DisplayName ?? appId), true));
                }
            }
            catch (Exception error) when (UncertainOwnerResponse(error))
            {
                partial = true;
            }
        }

        foreach (var app in records)
        {
            var layout = app.StorageGroups;
            var currentInstallation = PanelIdentity.Installation(app);
            if (layout is null || layout.ValidationError() is not null)
            {
                groups.Add((new(app.Id, currentInstallation, app.DisplayName, "unclassified", "Application storage",
                    "essential", null, null, "protected", "unclassified-storage"), false));
            }
            else foreach (var group in layout.Groups)
            {
                var protectedGroup = !group.AllowsCleanup(scope.Mode);
                var hasOwner = !protectedGroup && group.CleanupInterface is not null;
                groups.Add((new(app.Id, currentInstallation, app.DisplayName, group.Id, group.Label, group.Kind, null, null,
                    protectedGroup ? "protected" : "blocked",
                    protectedGroup ? "protected-in-this-mode" : hasOwner ? PreviewNotRun : "no-reviewed-owner",
                    group.Recovery), hasOwner));
            }
            if (groups.Count <= MaximumPreviewGroups) continue;
            partial = true;
            break;
        }

        partial |= groups.Count > MaximumPreviewGroups;
        var candidates = groups.Take(MaximumPreviewGroups).ToArray();
        var output = candidates.Select(item => item.Group).ToArray();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            // An installation's cleanup owner can share a journal and a native storage lock
            // across its groups. Keep those previews sequential and run independent apps in parallel.
            var installations = Enumerable.Range(0, candidates.Length)
                .Where(index => candidates[index].NeedsPreview)
                .GroupBy(index => (candidates[index].Group.OwnerId, candidates[index].Group.InstallationId));
            await Parallel.ForEachAsync(installations,
                new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = deadline.Token }, async (indices, token) =>
                {
                    foreach (var index in indices)
                    {
                        token.ThrowIfCancellationRequested();
                        var group = candidates[index].Group;
                        var preview = group.Source == BackupSource ? await PreviewBackupsAsync(caller, scope, group, token)
                            : await PreviewAppAsync(caller, scope, group, token);
                        // Mediation can report an interrupted HTTP exchange as owner unavailable.
                        // The governing deadline still determines this group's review status.
                        token.ThrowIfCancellationRequested();
                        output[index] = preview;
                    }
                });
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && deadline.IsCancellationRequested)
        {
            for (var index = 0; index < output.Length; index++)
            {
                if (output[index].Reason != PreviewNotRun) continue;
                partial = true;
                output[index] = output[index] with { Reason = "storage_owner_preview_timeout" };
            }
        }
        return new(output, partial || output.Any(group => group.Source == BackupSource &&
            group.Reason is "bounded-preview" or "storage_backup_inventory_partial" or "storage_owner_unavailable" or
                "storage_backup_scope_unavailable" or "storage_backup_busy" or "storage_backup_installation_changed"));
    }

    internal async Task<StorageCleanupBatchResult> ApplyAsync(CoreCapabilityCaller caller, StorageCleanupBatchApplyInput input,
        Func<CancellationToken, Task<CoreCapabilityCaller>> authorize, CancellationToken ct)
    {
        var scope = new StorageCleanupBatchPreviewInput(input.Mode, input.AppId, input.InstallationId, input.IncludeBackups);
        ValidateScope(scope);
        RequireScopeAuthority(caller, scope);
        async Task<CoreCapabilityCaller> Reauthorize(CancellationToken token)
        {
            var current = await authorize(token);
            RequireScopeAuthority(current, scope);
            return current;
        }
        if (input.RequestId == Guid.Empty || input.Groups is not { Length: > 0 and <= MaximumApplyGroups })
            throw Denied("storage_cleanup_invalid", "Use a request UUID and select between one and 256 previewed groups.", 400);

        var choices = input.Groups.Select(group => Verify(caller, scope, group))
            .OrderBy(group => group.OwnerId, StringComparer.Ordinal).ThenBy(group => group.GroupId, StringComparer.Ordinal)
            .ThenBy(group => group.InstallationId, StringComparer.Ordinal).ThenBy(group => group.Source, StringComparer.Ordinal).ToArray();
        if (choices.Select(group => (group.Source, group.OwnerId, group.InstallationId, group.GroupId)).Distinct().Count() != choices.Length)
            throw Denied("storage_cleanup_invalid", "Select every storage group at most once.", 400);

        var recountFolders = false;
        try
        {
            using var gate = Lock();
            var principal = Principal(caller);
            if (Principal(await Reauthorize(ct)) != principal)
                throw Denied("storage_cleanup_denied", "The initiating cleanup authority changed.", 403);
            var receipt = await ReadReceiptAsync(input.RequestId, ct);
            if (receipt is null)
            {
                if (scope is { AppId: { } appId, InstallationId: { } install }
                    && (await registry.GetAppAsync(appId, ct) is not { } app || PanelIdentity.Installation(app) != install))
                    throw Denied("storage_installation_changed", "The installation changed. Refresh Storage and preview again.");
                await ReserveReceiptAsync(ct);
                receipt = new(input.RequestId, principal, scope, choices, clock.UtcNow,
                    choices.Select(group => ResultFor(group, "pending")).ToArray());
                await SaveAsync(receipt);
            }
            else if (receipt.Principal != principal || receipt.Scope != scope || !receipt.Groups.SequenceEqual(choices))
                throw Denied("storage_cleanup_request_conflict", "The request is bound to a different caller, scope or selection.");

            var start = Stopwatch.GetTimestamp();
            for (var index = 0; index < receipt.Groups.Length; index++)
            {
                if (receipt.Results[index].State != "pending") continue;
                if (Stopwatch.GetElapsedTime(start) > TimeSpan.FromSeconds(20)) break;
                var liveCaller = await Reauthorize(ct);
                if (Principal(liveCaller) != principal)
                    throw Denied("storage_cleanup_denied", "The initiating cleanup authority changed.", 403);
                receipt.Results[index] = await ApplyGroupAsync(liveCaller, scope, receipt.Groups[index], input.RequestId, Reauthorize, ct);
                recountFolders |= scope.Mode == FolderMode && receipt.Results[index].State is "completed" or "failed";
                await SaveAsync(receipt);
            }
            return new(input.RequestId, receipt.Results);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Text.Json.JsonException)
        {
            throw Denied("storage_cleanup_busy", "The cleanup receipt is unavailable. Retry with the same request ID.", retryable: true);
        }
        finally
        {
            // A scan holds directory handles on Windows. Recount once after all folder
            // removals in this pass so a refresh cannot block the next selected folder.
            if (recountFolders) storage.StorageChanged();
        }
    }

    private bool AddCoreGroup(List<(StorageCleanupBatchGroup Group, bool NeedsPreview)> groups,
        CoreCapabilityCaller caller, StorageCleanupBatchPreviewInput scope, string id, string label, CancellationToken ct)
    {
        var group = new StorageCleanupBatchGroup(CoreOwner, null, "Hosty Core", id, label,
            "cache", null, null, "protected", "no-verified-cleanup-candidates");
        try
        {
            var preview = core.Preview([id], ConfiguredCli(), ct);
            var items = preview.Items.Where(item => item.State == "candidate").ToArray();
            if (items.Length > 0)
            {
                var pick = new StorageCleanupBatchPick(CoreOwner, null, id, preview.PlanDigest);
                group = group with { EligibleBytes = items.Sum(item => item.LogicalBytes), EligibleFiles = items.Sum(item => item.LogicalFiles),
                    State = "eligible", Reason = preview.Partial ? "bounded-preview" : null, PlanDigest = Sign(caller, scope, pick) };
            }
            groups.Add((group, false));
            return preview.Partial;
        }
        catch (Exception error) when (UncertainOwnerResponse(error))
        {
            groups.Add((group with { State = "blocked", Reason = "storage_owner_unavailable" }, false));
            return true;
        }
    }

    private static StorageCleanupBatchGroup BackupRow(string appId, string? installationId, string ownerLabel)
        => new(appId, installationId, ownerLabel, BackupGroup, "Backups", BackupSource, null, null, "blocked", PreviewNotRun,
            "Review can include manual backups, the last recovery copy and backups used by Return. Deletion is permanent.", Source: BackupSource);

    private async Task<StorageCleanupBatchGroup> PreviewBackupsAsync(CoreCapabilityCaller caller, StorageCleanupBatchPreviewInput scope,
        StorageCleanupBatchGroup group, CancellationToken ct)
    {
        try
        {
            var preview = await backups.PreviewStorageArchivesAsync(group.OwnerId, group.InstallationId, ct);
            if (preview.EligibleFiles == 0)
                return group with { State = "protected", Reason = preview.Partial ? "storage_backup_inventory_partial" : "no-verified-cleanup-candidates",
                    EligibleBytes = 0, EligibleFiles = 0 };
            if (preview.PlanDigest is not { Length: 64 } digest)
                return group with { Reason = "storage_owner_unavailable" };
            var pick = new StorageCleanupBatchPick(group.OwnerId, group.InstallationId, group.GroupId, digest, BackupSource);
            return group with { State = "eligible", Reason = preview.Partial ? "bounded-preview" : null,
                EligibleBytes = preview.EligibleBytes, EligibleFiles = preview.EligibleFiles, PlanDigest = Sign(caller, scope, pick) };
        }
        catch (AppLifecycleException error)
        {
            return group with { Reason = BackupReason(error) };
        }
        catch (Exception error) when (UncertainOwnerResponse(error))
        {
            return group with { Reason = "storage_owner_unavailable" };
        }
    }

    private async Task<StorageCleanupBatchGroup> PreviewAppAsync(CoreCapabilityCaller caller, StorageCleanupBatchPreviewInput scope,
        StorageCleanupBatchGroup group, CancellationToken ct)
    {
        try
        {
            var preview = await apps.PreviewAsync(caller, group.OwnerId, new(group.InstallationId!, group.GroupId, scope.Mode), ct);
            if (preview.EligibleFiles == 0)
                return group with { State = "protected", Reason = "no-verified-cleanup-candidates" };
            var pick = new StorageCleanupBatchPick(group.OwnerId, group.InstallationId, group.GroupId, preview.PlanDigest);
            return group with { State = "eligible", Reason = null, EligibleBytes = preview.EligibleBytes,
                EligibleFiles = preview.EligibleFiles, PlanDigest = Sign(caller, scope, pick) };
        }
        catch (CoreProviderException error)
        {
            return group with { Reason = OwnerReason(error) };
        }
        catch (AppIdentityException)
        {
            return group with { Reason = "storage_owner_denied" };
        }
        catch (Exception error) when (UncertainOwnerResponse(error))
        {
            return group with { Reason = "storage_owner_unavailable" };
        }
    }

    private async Task<StorageCleanupBatchResultItem> ApplyGroupAsync(CoreCapabilityCaller caller,
        StorageCleanupBatchPreviewInput scope, StorageCleanupBatchPick group, Guid requestId,
        Func<CancellationToken, Task<CoreCapabilityCaller>> authorize, CancellationToken ct)
    {
        var subId = SubRequestId(requestId, group);
        var result = ResultFor(group, "completed");
        try
        {
            var principal = Principal(caller);
            async Task ConfirmCaller(CancellationToken token)
            {
                if (Principal(await authorize(token)) != principal)
                    throw Denied("storage_cleanup_denied", "The initiating cleanup authority changed.", 403);
            }

            if (group.Source == FolderSource)
            {
                var removed = await folders.ApplyAsync(group.OwnerId, group.PlanDigest, ConfirmCaller, ct);
                await audit.AppendAsync(new(Guid.NewGuid().ToString("N"), "storage.folder.cleanup", "app.folder", group.OwnerId,
                    "succeeded", caller.User.Id, clock.UtcNow, new Dictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["requestId"] = requestId.ToString("D"),
                        ["deleted"] = removed.Files.ToString(CultureInfo.InvariantCulture),
                    }), CancellationToken.None);
                return result with { RemovedBytes = removed.Bytes, RemovedFiles = removed.Files };
            }
            if (group.Source == BackupSource)
            {
                var backupResult = await backups.ApplyStorageArchivesAsync(group.OwnerId, group.InstallationId, group.PlanDigest,
                    subId, ConfirmCaller, ct);
                if (backupResult.RemovedFiles > 0) storage.StorageChanged();
                var auditOutcome = backupResult.State switch
                {
                    "completed" => "succeeded",
                    "skipped" => backupResult.RemovedFiles > 0 ? "partial" : "skipped",
                    _ => "uncertain",
                };
                await audit.AppendAsync(new(Guid.NewGuid().ToString("N"), "backup.storage.cleanup", "app.backup", group.OwnerId,
                    auditOutcome, caller.User.Id, clock.UtcNow, new Dictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["appId"] = group.OwnerId,
                        ["deleted"] = backupResult.RemovedFiles.ToString(CultureInfo.InvariantCulture),
                    }), CancellationToken.None);
                return result with { State = backupResult.State, Reason = backupResult.Reason,
                    RemovedBytes = backupResult.RemovedBytes, RemovedFiles = backupResult.RemovedFiles };
            }
            if (group.OwnerId == CoreOwner)
            {
                var coreResult = await core.ApplyAsync(new(subId, [group.GroupId], group.PlanDigest), principal, caller.User.Id,
                    ConfiguredCli(), async token => Principal(await authorize(token)) == principal, ct);
                var skipped = coreResult.Items.Any(item => item.State == "skipped");
                return result with { State = coreResult.State == "pending" ? "pending" : skipped ? "skipped" : "completed",
                    Reason = coreResult.State == "pending" ? "storage_cleanup_pending" : skipped ? "eligibility-changed" : null,
                    RemovedBytes = coreResult.Items.Where(item => item.State == "removed").Sum(item => item.LogicalBytes) };
            }
            var appResult = await apps.ApplyAsync(caller, group.OwnerId, new(group.InstallationId!, group.GroupId, scope.Mode,
                group.PlanDigest, subId.ToString("D")), ct);
            return result with { State = appResult.SkippedFiles > 0 ? "skipped" : "completed", RemovedBytes = appResult.RemovedBytes,
                Reason = appResult.SkippedFiles > 0 ? "eligibility-changed" : null };
        }
        catch (AppLifecycleException error) when (group.Source == BackupSource)
        {
            var reason = BackupReason(error);
            return result with { State = reason switch { "storage_backup_busy" => "pending", "storage_backup_failed" => "failed", _ => "skipped" },
                Reason = reason };
        }
        catch (CoreProviderException error)
        {
            if (error.Status == 403) await authorize(ct);
            var code = group.OwnerId == CoreOwner || group.Source == FolderSource ? error.Error.Code : OwnerReason(error);
            var state = error.Error.Retryable || error.Status == 429 || code is "storage_cleanup_busy" or "storage_cleanup_pending" ? "pending"
                : error.Status is 404 or 409 ? "skipped" : "failed";
            return result with { State = state, Reason = code };
        }
        catch (AppIdentityException)
        {
            await authorize(ct);
            return result with { State = "failed", Reason = "storage_owner_denied" };
        }
        catch (Exception error) when (UncertainOwnerResponse(error))
        {
            return result with { State = "pending", Reason = "storage_owner_unavailable" };
        }
    }

    private static StorageCleanupBatchResultItem ResultFor(StorageCleanupBatchPick group, string state)
        => group.Source is not null
            ? new(group.OwnerId, group.GroupId, state, null, InstallationId: group.InstallationId, Source: group.Source)
            : new(group.OwnerId, group.GroupId, state, null);

    private static string BackupReason(AppLifecycleException error) => error.Code switch
    {
        "storage_backup_installation_changed" or "storage_backup_preview_stale" or
        "storage_backup_request_conflict" or "storage_backup_scope_unavailable" or "storage_backup_busy" => error.Code,
        _ => "storage_backup_failed",
    };

    private static void RequireScopeAuthority(CoreCapabilityCaller caller, StorageCleanupBatchPreviewInput scope)
    {
        if (scope.Mode == FolderMode)
        {
            // Whole folders can contain retained configuration and source. Ordinary cache
            // authority alone must never authorize this, including when resuming a receipt.
            if (caller.User.Role != "host.admin" || caller.App is null && !caller.OperatorSession)
                throw Denied("storage_folder_authority_required", "Folder cleanup requires a Host administrator session or approved app.", 403);
            if (caller.App is not null)
            {
                caller.Require("", CoreAppPermissions.Install);
                caller.Require("", CoreAppPermissions.ConfigureApps);
            }
        }
        if (!scope.IncludeBackups) return;
        if (caller.User.Role != "host.admin" || caller.App is null && !caller.OperatorSession)
            throw Denied("storage_backup_authority_required", "Backup cleanup requires a Host administrator session or approved app.", 403);
        if (caller.App is not null) caller.Require("", CoreAppPermissions.ConfigureApps);
    }

    private static bool UncertainOwnerResponse(Exception error)
        => error is IOException or UnauthorizedAccessException or System.Text.Json.JsonException or InvalidOperationException;

    private static string OwnerReason(CoreProviderException error) => error.Error.Code switch
    {
        "storage_busy" or "storage_owner_busy" => "storage_owner_busy",
        "storage_owner_unavailable" or "storage_path_unavailable" or "storage_group_protected"
            or "storage_binding_changed" or "storage_plan_stale" or "storage_preview_changed"
            or "storage_budget_exceeded" or "storage_installation_changed" or "storage_group_not_found"
            or "provider_unavailable" => error.Error.Code,
        _ => error.Status is 401 or 403 ? "storage_owner_denied" : "storage_owner_failed",
    };

    private static void ValidateScope(StorageCleanupBatchPreviewInput scope)
    {
        if (scope.Mode == FolderMode && scope.AppId is null && scope.InstallationId is null && !scope.IncludeBackups)
            return;
        if (scope.Mode is not ("cache" or "recoverable" or "optional") || (scope.AppId is null) != (scope.InstallationId is null)
            || scope.AppId == CoreOwner)
            throw Denied("storage_cleanup_invalid", "Choose a cleanup mode and either the host or a current installation.", 400);
        if (scope.AppId is not null)
        {
            CoreProviderMediation.ValidateId(scope.AppId);
            CoreProviderMediation.ValidateId(scope.InstallationId);
        }
    }

    private string Sign(CoreCapabilityCaller caller, StorageCleanupBatchPreviewInput scope, StorageCleanupBatchPick pick)
        => pick.PlanDigest + "." + WebEncoders.Base64UrlEncode(signing.Sign(SignedPayload(caller, scope, pick)));

    private StorageCleanupBatchPick Verify(CoreCapabilityCaller caller, StorageCleanupBatchPreviewInput scope, StorageCleanupBatchPick? pick)
    {
        if (pick is null || pick.OwnerId is not { Length: > 0 and <= 256 } || pick.GroupId is not { Length: > 0 and <= 63 }
            || pick.InstallationId is { Length: > 256 } || pick.PlanDigest is not { Length: > 64 and <= 384 }
            || scope.AppId is not null && (scope.AppId != pick.OwnerId || scope.InstallationId != pick.InstallationId)
            || pick.Source is not (null or BackupSource or FolderSource)
            || (scope.Mode == FolderMode) != (pick.Source == FolderSource)
            || pick.Source == FolderSource && (pick.GroupId != FolderSource || pick.InstallationId is not null || pick.OwnerId == CoreOwner)
            || pick.Source == BackupSource && (!scope.IncludeBackups || pick.GroupId != BackupGroup || pick.OwnerId == CoreOwner)
            || pick.Source is null && pick.OwnerId != CoreOwner && pick.InstallationId is null
            || pick.OwnerId == CoreOwner && (pick.InstallationId is not null || pick.GroupId is not ("executables" or "generations")))
            throw InvalidPick();
        var separator = pick.PlanDigest.LastIndexOf('.');
        if (separator > 0)
        {
            var plan = pick with { PlanDigest = pick.PlanDigest[..separator] };
            try
            {
                if (signing.Verify(SignedPayload(caller, scope, plan), WebEncoders.Base64UrlDecode(pick.PlanDigest[(separator + 1)..])))
                    return plan;
            }
            catch (FormatException) { }
            catch (CryptographicException) { }
        }
        throw InvalidPick();
    }

    private static byte[] SignedPayload(CoreCapabilityCaller caller, StorageCleanupBatchPreviewInput scope, StorageCleanupBatchPick pick)
    {
        // Keep old previews and pending non-backup receipts usable across a Core update.
        string[] fields = ["hosty-storage-cleanup-batch-v1", Principal(caller), scope.Mode, scope.AppId ?? "", scope.InstallationId ?? "",
            pick.OwnerId, pick.InstallationId ?? "", pick.GroupId, pick.PlanDigest];
        if (scope.IncludeBackups || pick.Source is not null)
        {
            fields[0] = "hosty-storage-cleanup-batch-v2";
            fields = [.. fields, scope.IncludeBackups ? "include-backups" : "exclude-backups", pick.Source ?? ""];
        }
        return Encoding.UTF8.GetBytes(CoreJson.Text(fields));
    }

    private static Guid SubRequestId(Guid requestId, StorageCleanupBatchPick pick)
    {
        string[] fields = ["hosty-storage-cleanup-group-v1", requestId.ToString("D"), pick.OwnerId, pick.InstallationId ?? "", pick.GroupId];
        if (pick.Source is not null)
        {
            fields[0] = "hosty-storage-cleanup-group-v2";
            fields = [.. fields, pick.Source];
        }
        var bytes = Encoding.UTF8.GetBytes(CoreJson.Text(fields));
        return new Guid(SHA256.HashData(bytes).AsSpan(0, 16));
    }

    private static string Principal(CoreCapabilityCaller caller) => caller.User.Id + "|" + caller.PrincipalId;
    private static string? ConfiguredCli() => Environment.GetEnvironmentVariable("HOSTY_CLI_PATH");
    private static CoreProviderException InvalidPick()
        => Denied("storage_cleanup_preview_stale", "A selected group has no valid preview for this caller and scope. Preview again.");
    private static CoreProviderException Denied(string code, string message, int status = 409, bool retryable = false)
        => new(code, message, status, retryable);

    private FileStream Lock()
    {
        var path = Path.Combine(directory, "batch.lock");
        if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, path)
            || StorageFileSystem.ReadManagedEntry(paths.DataRoot, "core") is not { Directory: true }
            || Directory.Exists(directory) && Entry(directory) is not { Directory: true })
            throw new IOException("The batch receipt scope could not be verified.");
        SecureFileSystem.EnsurePrivateDirectory(directory);
        if (Entry(directory) is not { Directory: true } || File.Exists(path) && Entry(path) is not { Directory: false })
            throw new IOException("The batch receipt scope could not be verified.");
        return SecureFileSystem.CreatePrivateFile(path, FileMode.OpenOrCreate);
    }

    private StorageFileEntry? Entry(string path)
        => StorageFileSystem.ReadManagedEntry(paths.DataRoot, Path.GetRelativePath(paths.DataRoot, path).Replace(Path.DirectorySeparatorChar, '/'));
    private string ReceiptPath(Guid id) => Path.Combine(directory, id.ToString("N") + ".json");

    private Task<StorageCleanupBatchReceipt?> ReadReceiptAsync(Guid id, CancellationToken ct)
    {
        var path = ReceiptPath(id);
        if (!File.Exists(path)) return Task.FromResult<StorageCleanupBatchReceipt?>(null);
        if (Entry(path) is not { Directory: false, LogicalBytes: <= 512 * 1024 })
            throw new IOException("The batch receipt could not be verified.");
        return JsonStorage.ReadAsync<StorageCleanupBatchReceipt>(path, ct);
    }

    private Task SaveAsync(StorageCleanupBatchReceipt receipt)
        => JsonStorage.WriteAsync(ReceiptPath(receipt.RequestId), receipt, restrictToOwner: true, CancellationToken.None);

    private async Task ReserveReceiptAsync(CancellationToken ct)
    {
        var files = Directory.EnumerateFiles(directory, "*.json").Take(MaximumReceipts + 1).ToArray();
        if (files.Length < MaximumReceipts) return;
        if (files.Length > MaximumReceipts) throw new IOException("The batch receipt limit was exceeded.");
        var completed = new List<StorageCleanupBatchReceipt>();
        foreach (var path in files)
        {
            if (!Guid.TryParseExact(Path.GetFileNameWithoutExtension(path), "N", out var id)) continue;
            if (await ReadReceiptAsync(id, ct) is { } receipt && receipt.Results.All(result => result.State != "pending"))
                completed.Add(receipt);
        }
        if (completed.MinBy(receipt => receipt.CreatedAt) is not { } oldest)
            throw Denied("storage_cleanup_pending", "The pending receipt limit was reached. Resume existing cleanup requests.", retryable: true);
        File.Delete(ReceiptPath(oldest.RequestId));
    }
}

internal static class StorageCleanupBatchEndpoints
{
    internal static void Map(WebApplication app)
    {
        var routes = app.MapGroup("/api/storage/cleanup").AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });
        routes.MapPost("/preview", async (HttpRequest request, StorageCleanupBatchPreviewInput input,
            CoreCapabilityAuthorization auth, StorageCleanupBatch cleanup, CancellationToken ct) =>
            await CoreProviderApi.Handle(async () => await cleanup.PreviewAsync(await Caller(request, auth, "preview", ct), input, ct)));
        routes.MapPost("/apply", async (HttpRequest request, StorageCleanupBatchApplyInput input,
            CoreCapabilityAuthorization auth, StorageCleanupBatch cleanup, CancellationToken ct) =>
            await CoreProviderApi.Handle(async () =>
            {
                var caller = await Caller(request, auth, "apply", ct);
                return await cleanup.ApplyAsync(caller, input, token => Caller(request, auth, "apply", token), ct);
            }));
    }

    private static async Task<CoreCapabilityCaller> Caller(HttpRequest request, CoreCapabilityAuthorization auth, string operation,
        CancellationToken ct)
    {
        var policy = CoreProviderPolicy.For(AppStorageCleanupContract.Kind, operation);
        var caller = await auth.RequireAsync(request, policy.Scopes, policy.Permissions, ct, policy.Administrator);
        policy.Require(caller);
        return caller;
    }
}
