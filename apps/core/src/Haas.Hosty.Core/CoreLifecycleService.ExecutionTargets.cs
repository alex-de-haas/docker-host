using Haas.Hosty.Launch;

namespace Haas.Hosty.Core;

internal sealed partial class CoreLifecycleService
{
    private static RuntimeProfileManifest[] PackageRuntimeProfiles(IReadOnlyList<RuntimeProfileManifest> installed, string? defaultRuntime)
    {
        var releases = installed.Where(profile => !profile.Development).ToArray();
        if (releases.Length != 0) return releases;
        // A source-only installation still has its reviewed installed baseline. Retain only its
        // resolved default profile for Return; other development recipes require a workspace.
        var baseline = !string.IsNullOrWhiteSpace(defaultRuntime)
            ? installed.FirstOrDefault(profile => profile.Key == defaultRuntime)
            : installed.FirstOrDefault(profile => profile.Default) ?? installed.FirstOrDefault();
        return baseline is null ? [] : [baseline];
    }

    private const string ManualPackageSourceMessage = "Clear the manually configured Source override using the supported source controls before selecting this installed package. Current source and data are retained.";

    private bool HasManualPackageSourceOverride(AppRecord app, AppDevOperation? operation)
        => operation is not { Active: true } && app.SourceState?.LocalOverridePath is { } source &&
            (app.SourceState.Type != "local-git" || source != paths.ResolveManagedCheckoutPath(app.Id));

    internal async Task<string?> PackageRuntimeAsync(AppRecord app, CancellationToken ct)
    {
        var (installed, defaultRuntime) = await manifests.ReadRuntimeProfilesAndDefaultAsync(app.ManifestPath!, ct);
        var releases = PackageRuntimeProfiles(installed, defaultRuntime);
        // Validate retained recovery state even when the current package is selectable. Inventory
        // isolates corrupt per-app state; a direct request must retain its underlying diagnosis.
        var saved = await JsonStorage.ReadAsync<AppPackageBaseline>(Path.Combine(AppExecutionStore.DirectoryFor(paths, app.Id), "package.json"), ct);
        if (releases.Any(p => p.Key == app.SelectedRuntime)) return app.SelectedRuntime;
        if (saved?.Installation == app.InstalledAt && releases.Any(p => p.Key == saved.Runtime)) return saved.Runtime;
        var active = await AppDevStore.ReadAsync(paths, app, ct);
        if (releases.Any(p => p.Key == active?.PreviousRuntime)) return active!.PreviousRuntime;
        return releases.FirstOrDefault(p => p.Default)?.Key ?? releases.FirstOrDefault()?.Key;
    }

    internal async Task<AppExecutionTargets> ReadExecutionTargetsAsync(string appId, WorkspaceInventory inventory, CancellationToken ct,
        IReadOnlySet<string>? selectableWorktrees = null)
    {
        var app = await RequireAppAsync(appId, ct);
        var (installed, defaultRuntime) = await manifests.ReadRuntimeProfilesAndDefaultAsync(app.ManifestPath!, ct);
        var packages = PackageRuntimeProfiles(installed, defaultRuntime);
        var operation = await AppDevStore.ReadAsync(paths, app, ct);
        var manualOverride = HasManualPackageSourceOverride(app, operation);
        var choices = packages
            .Select(p => new AppExecutionChoice("package", p.Key, null, null, p.Key,
                !p.Development || !manualOverride, p.Development && manualOverride ? ManualPackageSourceMessage : null)).ToList();
        // The recovery journal remains active before entry binds and while package Return starts.
        // Describe the persisted runtime/source binding, not the unfinished operation's worktree.
        var workspaceBound = operation is { Active: true } && operation.Installation == app.InstalledAt &&
            app.SelectedRuntime == operation.TargetRuntime && app.SourceState?.LocalOverridePath == operation.SourcePath;
        var currentWorktreeId = workspaceBound ? operation!.WorktreeId : null;
        AppExecutionChoice current = new(!workspaceBound && packages.Any(p => p.Key == app.SelectedRuntime && (!p.Development || !manualOverride))
            ? "package" : "legacy", app.SelectedRuntime, null, null, app.SelectedRuntime ?? "Unknown runtime");
        var namedSource = await DevWorkspaces.ReadNamedRuntimeWorkspaceSourceAsync(app, ct);
        foreach (var workspace in inventory.Workspaces.Where(w => w.State != "released"))
        {
            var boundTrees = workspace.Worktrees.Where(t => t.State == "active" && t.Apps.Any(a => a.AppId == appId && a.Installed)).ToArray();
            if (boundTrees.Length == 0) continue;
            var candidates = boundTrees.Where(tree => DevWorkspaces.IsRuntimeWorkspaceSource(namedSource, app,
                tree.Repository, tree.ServiceSources)).ToArray();
            var allowed = candidates.Where(t => selectableWorktrees is null || selectableWorktrees.Contains(t.Id)).ToArray();
            var resolved = await ResolveWorkspaceTreeAsync(app, workspace.Id, allowed.Select(t => t.Id).ToArray(),
                null, currentWorktreeId, ct);
            var tree = allowed.SingleOrDefault(t => t.Id == resolved.WorktreeId);
            // Retained recipe failures invalidate this app's state, not merely its candidate source.
            // Read outside the availability catch and retain an absent result without rereading it.
            var legacyRecipe = tree is not null && resolved.Runtime is null
                ? await JsonStorage.ReadAsync<WorkspaceExecutionRecipe>(WorkspaceRecipePath(app.Id, tree.Id), ct) : null;
            string? recipe = null;
            try { if (tree is not null) recipe = await ReadWorkspaceRecipeAsync(app, tree.Id, namedSource, ct,
                resolved.Runtime, legacyRecipe, legacyRecipeRead: true); }
            catch (Exception error) when (error is AppLifecycleException or AppManifestException or IOException or UnauthorizedAccessException)
            { /* An unavailable candidate must not remove the installed package's Return choice. */ }
            var reason = tree is null ? resolved.Unavailable
                : recipe is null ? "Configure a development runtime for this workspace."
                : tree.Observation?.State is "unavailable" ? "Workspace source is unavailable." : null;
            var choice = new AppExecutionChoice("workspace", recipe, workspace.Id, tree?.Id,
                workspace.Name ?? workspace.Owner.Label, reason is null, reason);
            if (allowed.Length > 0) choices.Add(choice);
            if (currentWorktreeId is not null && boundTrees.SingleOrDefault(t => t.Id == currentWorktreeId) is { } activeTree)
            {
                var activeAllowed = allowed.Any(t => t.Id == activeTree.Id);
                current = new("workspace", app.SelectedRuntime, workspace.Id, activeTree.Id, choice.Name, activeAllowed,
                    activeAllowed ? null : candidates.Any(t => t.Id == activeTree.Id)
                        ? "This workspace belongs to another user or credential."
                        : "This worktree is no longer the application's primary source.");
            }
        }
        return new(appId, current, await PackageRuntimeAsync(app, ct), choices.ToArray());
    }

    private string WorkspaceRecipePath(string appId, string treeId) => Path.Combine(
        AppExecutionStore.DirectoryFor(paths, appId), "recipes", treeId + ".json");

    private async Task<string?> ReadWorkspaceRecipeAsync(AppRecord app, string treeId,
        DevelopmentWorkspaceService.NamedRuntimeWorkspaceSource? namedSource, CancellationToken ct,
        string? configured = null, WorkspaceExecutionRecipe? legacyRecipe = null, bool legacyRecipeRead = false)
    {
        var tree = await DevWorkspaces.Read(treeId, null, ct);
        await DevWorkspaces.CheckDevTreeAsync(tree, app, tree.Owner, namedSource, ct);
        await DevWorkspaces.RequireExternalSourceAsync(tree, ct, localOnly: true);
        await new HostPathAuthority(paths, apps).OverrideAsync(app, tree.Path, ct);
        var profiles = (await manifests.ReadRuntimeProfilesAsync(CombineManifestSubpath(tree.Path, app.SourceState?.ManifestSubpath), ct))
            .Where(p => p.Development).ToArray();
        if (configured is not null)
            return profiles.Any(p => p.Key == configured)
                ? (await LoadWorkspaceDevelopmentRecipeAsync(app, tree.Path, configured, ct)).RuntimeProfile.Key : null;
        var recipe = legacyRecipeRead ? legacyRecipe
            : await JsonStorage.ReadAsync<WorkspaceExecutionRecipe>(WorkspaceRecipePath(app.Id, treeId), ct);
        var runtime = recipe?.Installation == app.InstalledAt && profiles.Any(p => p.Key == recipe.Runtime) ? recipe.Runtime
            : profiles.FirstOrDefault(p => p.Default)?.Key ?? profiles.FirstOrDefault(p => p.Key == "dev")?.Key
            ?? (profiles.Length == 1 ? profiles[0].Key : null);
        return runtime is null ? null : (await LoadWorkspaceDevelopmentRecipeAsync(app, tree.Path, runtime, ct)).RuntimeProfile.Key;
    }

    internal Task<AppExecutionOperation> ExecuteTargetAsync(AppExecutionOperation operation, CancellationToken ct,
        Func<CancellationToken, Task>? validateAuthority = null) =>
        WithAppLockAsync(operation.AppId, () => ExecuteTargetCoreAsync(operation, ct, validateAuthority), ct, developmentOperation: true);

    private async Task<AppExecutionOperation> ExecuteTargetCoreAsync(AppExecutionOperation journal, CancellationToken ct,
        Func<CancellationToken, Task>? validateAuthority)
    {
        if (journal.State == "completed" || journal is { State: "failed", Code: "dev_workspace_start_failed" }) return journal;
        var app = await RequireAppAsync(journal.AppId, ct);
        var ownerFile = Path.Combine(AppExecutionStore.DirectoryFor(paths, app.Id), "owner.json");
        var owner = await JsonStorage.ReadAsync<AppExecutionOwner>(ownerFile, ct);
        if (!File.Exists(AppExecutionStore.FileFor(paths, app.Id, journal.Request.RequestId)))
        {
            journal = journal with { PreviousRequestId = owner?.RequestId };
            await AppExecutionStore.SaveAsync(paths, journal, ct);
        }
        if (owner?.Installation == app.InstalledAt && owner.RequestId != journal.Request.RequestId && owner.RequestId != journal.PreviousRequestId)
            throw DevError("selection_changed", "A newer selection owns this app. The retained request was not reapplied.");
        async Task ClaimAsync()
        {
            await ClaimExecutionTargetAsync(app, journal.Request.RequestId, ct);
        }
        if (app.InstalledAt != journal.Installation) throw DevError("installation_changed", "This request belongs to another installation.");
        var request = journal.Request;
        var ownId = WorkspaceRuntimeFiles.ChildId(request.RequestId, "execution:" + app.Id);
        var retained = File.Exists(AppDevStore.Record(paths, app.Id, ownId))
            ? await AppDevStore.ReadAsync(paths, app.Id, ownId, ct) : null;
        if (retained?.Receipts?.FirstOrDefault(r => r.RequestId == request.RequestId && r.State == "failed") is { } failure)
            return FailedWorkspaceStart(journal, failure.Error ?? retained.Error);
        if (retained is { Phase: "active" } && retained.Receipts?.Any(r => r.RequestId == request.RequestId && r.State == "succeeded") == true)
            return journal with { State = "completed", Phase = "completed", Code = null, Error = null, Review = null };
        if (retained is { WorkspaceStartAfterBinding: true, Phase: "backed-up" or "bound" or "starting" } &&
            app.DevModeId == retained.Id)
        {
            // Only the exact committed intent may reconcile its receipt after its initiating
            // credential expired. Running any code still requires current authority.
            if (request.Kind != "workspace" || retained.Installation != app.InstalledAt ||
                owner?.Installation != app.InstalledAt || owner.RequestId != request.RequestId ||
                app.SelectedRuntime != retained.TargetRuntime || app.SourceState?.LocalOverridePath != retained.SourcePath ||
                retained.Receipts?.Any(r => r.RequestId == request.RequestId && r.Fingerprint == journal.Fingerprint &&
                    r.Action == "enter" && r.State == "pending") != true)
                throw DevError("selection_changed", "The application binding no longer matches this workspace selection.");
            return await SwitchWorkspaceAndStartAsync(retained, journal, validateAuthority, ct);
        }
        if (validateAuthority is not null) await validateAuthority(ct);
        if (retained is { Phase: "starting", PackageReturn: true } && app.DevModeId == retained.Id &&
            app.SelectedRuntime == retained.TargetRuntime && app.SourceState?.LocalOverridePath == retained.SourcePath &&
            app.RuntimeState == "running" && (await GetHealthAsync(app.Id, ct)).Status == "healthy")
        {
            await DevPhaseAsync(retained, "active", ct, completedRequestId: request.RequestId);
            return journal with { State = "completed", Phase = "completed", Code = null, Error = null, Review = null };
        }
        var active = await AppDevStore.ReadAsync(paths, app, ct);
        if (app.DevModeId != retained?.Id && (journal.Phase is "pending" or "prepared") && AppExecutionStore.Binding(app) != journal.ExpectedBinding)
            throw DevError("selection_changed", "The application target changed before this request started. Select the intended target again.");

        if (journal.OnlyWorkspaceId is { } expectedWorkspace)
        {
            var tree = active?.WorktreeId is { } treeId ? await DevWorkspaces.Read(treeId, null, ct) : null;
            if (tree?.WorkspaceId != expectedWorkspace || journal.OnlyDevOperationId is { } expected && active?.Id != expected)
                return journal with { State = "completed", Phase = "completed", Code = "execution_target_unchanged" };
        }
        var packageRuntime = await PackageRuntimeAsync(app, ct);
        if (request.Kind == "package")
        {
            var target = request.Runtime ?? packageRuntime ?? throw DevError("package_unavailable", "This app has no installed release runtime.");
            var selection = await manifests.LoadAsync(app.ManifestPath!, target, ct);
            var (profiles, defaultRuntime) = await manifests.ReadRuntimeProfilesAndDefaultAsync(app.ManifestPath!, ct);
            if (!PackageRuntimeProfiles(profiles, defaultRuntime).Any(profile => profile.Key == target))
                throw DevError("package_invalid", "A development recipe is only available through a registered workspace.");
            // A legacy manual override has no captured transition to Return. Keep its source and
            // runtime untouched instead of claiming a package switch that still executes that code.
            if (selection.RuntimeProfile.Development && HasManualPackageSourceOverride(app, active))
                throw DevError("package_source_override", ManualPackageSourceMessage);
            await ClaimAsync();
            if (active is { Active: true })
            {
                // A new explicit package selection supersedes the operation's captured previous runtime.
                active = active with { PackageReturn = true, PackageRuntime = target, WasRunning = AppRuntimeStates.IsUp(app.RuntimeState) || active.WasRunning };
                await AppDevStore.SaveAsync(paths, active, ct);
                journal = journal with { Phase = "switching" };
                await AppExecutionStore.SaveAsync(paths, journal, ct);
                if (active.Phase is "return-bound" or "return-starting" && app.SelectedRuntime != target)
                {
                    // A fresh package choice can supersede an interrupted return after its old
                    // runtime was bound. Stop that runtime before projecting the requested one.
                    await StopDevRuntimeAsync(app, ct);
                    active = await DevPhaseAsync(active, "return-stopped", ct);
                }
                await ReturnDevAsync(active, request.RequestId, false, ct);
                RetireExecutionActivation(active);
            }
            else if (app.SelectedRuntime != target)
            {
                // Persist intent before Stop; the ordinary switch is safe to replan on recovery.
                journal = journal with { Phase = "switching" };
                await AppExecutionStore.SaveAsync(paths, journal, ct);
                var plan = await CreateRuntimeSwitchPlanAsync(app.Id, new(target), ct);
                await ApplyRuntimeSwitchCoreAsync(app.Id, new(target, plan.PlanDigest), ct, request.RequestId);
            }
            await SavePackageRuntimeAsync(await RequireAppAsync(app.Id, ct), target, ct);
            return journal with { State = "completed", Phase = "completed", Code = null, Error = null, Review = null };
        }

        var namedSource = await DevWorkspaces.ReadNamedRuntimeWorkspaceSourceAsync(app, ct);
        var candidates = (await DevWorkspaces.ListAsync(null, false, ct)).Workspaces.Where(t =>
            t.WorkspaceId == request.WorkspaceId && t.State == "active" &&
            t.Apps.Any(a => a.AppId == app.Id && a.Installation == app.InstalledAt) &&
            DevWorkspaces.IsRuntimeWorkspaceSource(namedSource, app, t.Repository, t.ServiceSources)).ToArray();
        var explicitTree = request.WorktreeId is { } requestedTree ? await DevWorkspaces.Read(requestedTree, null, ct) : null;
        if (explicitTree is not null && (explicitTree.WorkspaceId != request.WorkspaceId))
            throw DevError("workspace_forbidden", "The selected worktree is outside this workspace.");
        if (explicitTree is not null && !DevWorkspaces.IsRuntimeWorkspaceSource(namedSource, app, explicitTree.Repository, explicitTree.ServiceSources))
            throw DevError("workspace_forbidden", "Only the application's current primary repository can supply a runtime workspace.");
        var resolvedTree = await ResolveWorkspaceTreeAsync(app, request.WorkspaceId!, candidates.Select(t => t.Id).ToArray(),
            explicitTree?.Id, active is { Active: true } ? active.WorktreeId : null, ct);
        var candidateTree = candidates.SingleOrDefault(t => t.Id == resolvedTree.WorktreeId)
            ?? throw DevError("worktree_required", resolvedTree.Unavailable ?? "Configure this application's worktree in the workspace.");
        if (candidateTree.WorkspaceId != request.WorkspaceId)
            throw DevError("workspace_forbidden", "The selected worktree is outside this workspace.");
        var sourceActor = journal.Actor.AppId is { } callerApp && journal.Actor.Installation is { } installation
            ? new WorkspaceOwner(callerApp, installation, journal.Actor.UserId, journal.Request.RequestId)
            : WorkspaceOwner.ForExternal(journal.Actor.UserId, journal.Actor.Principal ?? "local-control", journal.Request.RequestId, "Runtime selection");
        // The operator deliberately selects editable workspace source; an editing lease is not a lifecycle lock.
        await DevWorkspaces.CheckDevTreeAsync(candidateTree, app, sourceActor, namedSource, ct);
        var runtime = request.Runtime ?? await ReadWorkspaceRecipeAsync(app, candidateTree.Id, namedSource, ct, resolvedTree.Runtime)
            ?? throw DevError("recipe_required", "Configure a development runtime during workspace setup.");
        if (active is { Phase: "active" } && active.WorktreeId == candidateTree.Id && active.TargetRuntime == runtime && journal.Phase == "pending")
        {
            await ClaimAsync();
            return journal with { State = "completed", Phase = "completed" };
        }
        var actor = new AppDevActor(journal.Actor.UserId, journal.Actor.Via, sourceActor, TrustedLocalOperator: journal.Actor.Principal == "local-control");
        var candidate = await PrepareExecutionCandidateAsync(app, candidateTree.Path, runtime, actor, ct);
        try { await EnsureExecutionCandidateApprovedAsync(candidate, app, ct); }
        catch (AppLifecycleException ex) when (ex.Code == "dev_review_required")
        {
            return journal with { State = "review-required", Code = ex.Code,
                Error = journal.Actor.Via == "local-control" ? "This workspace needs additional access. Select it in Dashboard to review the access with your signed-in identity." : ex.Message,
                Review = journal.Actor.Via == "local-control" ? null : await CreateExecutionCandidateReviewAsync(candidate, app, actor, ct) };
        }
        if (retained?.ExecutionManifestDigest is { } preparedDigest && preparedDigest != candidate.Selection.ManifestDigest)
        {
            if (retained.Phase == "prepared" && app.DevModeId != retained.Id && AppExecutionStore.Binding(app) == journal.ExpectedBinding)
            {
                // Nothing has replaced the current app yet. Rebuild the changed candidate under
                // the same intent rather than pairing a new manifest with old prepared artifacts.
                retained = null;
                journal = journal with { Prepared = null, CandidateDigest = null };
                await AppExecutionStore.SaveAsync(paths, journal, ct);
            }
            else
                throw DevError("plan_changed", "Workspace source changed after replacement began. Return to the package or select the workspace again.");
        }
        await ClaimAsync();
        if (retained is null)
        {
            SecureFileSystem.EnsurePrivateDirectory(AppDevStore.Root(paths, app.Id));
            var previous = await LoadDevStopSelectionAsync(app, active, ct);
            var saved = Path.Combine(AppDevStore.Root(paths, app.Id), ownId + ".manifest.json");
            await File.WriteAllTextAsync(saved, previous.ManifestJson, ct);
            var git = await AppSourceService.ReadScopeStatusAsync(app.Id, () => candidateTree.Path, null, clock.UtcNow, ct);
            if (git.Head is null || git.State is not ("clean" or "changes"))
                throw DevError("source_unavailable", "The selected workspace must be a readable Git worktree.");
            retained = new(ownId, app.Id, app.InstalledAt, actor, runtime, candidateTree.Path, candidateTree.Id,
                previous.ManifestDigest, saved, packageRuntime, active is { Active: true } ? active.PreviousSource : app.SourceState,
                active is { Active: true } ? active.PreviousArtifacts : app.ArtifactLocks,
                AppRuntimeStates.IsUp(app.RuntimeState) || active is { Active: true, WasRunning: true },
                await DevConfigurationHashAsync(app, ct), "prepared",
                Receipts: [new(request.RequestId, journal.Fingerprint, "enter", "pending")], SourceHead: git.Head,
                PreparedRuntime: journal.Prepared, PackageReturn: true, PackageRuntime: packageRuntime,
                WorkspaceStartAfterBinding: journal.Prepared is null,
                PackageDataBaseline: active is not { Active: true } && packageRuntime is not null && app.SelectedRuntime == packageRuntime &&
                    (!previous.RuntimeProfile.Development || !HasManualPackageSourceOverride(app, active)),
                SupersededDevModeId: active is { Active: true } ? active.Id : null, BackupCoverage: AppBackupScope.For(app.Backup, app.StorageGroups));
            retained = await SaveExecutionCandidateAsync(retained, candidate, ct);
            if (journal.PreparationLeaseId is { } abandoned && candidateTree.Leases.Contains(abandoned))
                throw DevError("preparation_recovery_required", "A retained preparation may still use this workspace. Inspect its processes and recover that lease before retrying.");
            if (journal.Prepared is not null && journal.CandidateDigest != candidate.Selection.ManifestDigest)
                throw DevError("source_changed", "The manifest changed after preparation. Select the workspace again.");
            if (validateAuthority is not null) await validateAuthority(ct);
            await EnsureExecutionCandidateApprovedAsync(candidate, await RequireAppAsync(app.Id, ct), ct);
            if (packageRuntime is not null) await SavePackageRuntimeAsync(app, packageRuntime, ct);
            SecureFileSystem.EnsurePrivateDirectory(AppDevStore.Root(paths, app.Id));
            await AppDevStore.SaveAsync(paths, retained, ct);
        }
        if (app.DevModeId != retained.Id && AppExecutionStore.Binding(app) != journal.ExpectedBinding)
            throw DevError("selection_changed", "A newer execution target owns this app. The retained request was not reapplied.");

        journal = journal with { Phase = "switching" };
        await AppExecutionStore.SaveAsync(paths, journal, ct);
        if (retained.WorkspaceStartAfterBinding)
            return await SwitchWorkspaceAndStartAsync(retained, journal, validateAuthority, ct);

        // Resume switches whose preparation/ownership was persisted by an older Core.
        if (app.DevModeId != retained.Id)
        {
            if (active is { Active: true })
            {
                await StopDevRuntimeAsync(app, ct);
                await RemoveDevelopmentAuthorityAsync(app, active, ct);
                await AppDevStore.SaveAsync(paths, active with { Phase = "returned" }, ct);
                RetireExecutionActivation(active);
            }
            await apps.UpdateAppAsync(app.Id, current => current with { DevModeId = retained.Id }, ct);
        }
        await DevWorkspaces.WithDevAdmissionAsync(candidateTree.Id, await RequireAppAsync(app.Id, ct), sourceActor,
            async () => { await EnterDevAsync(retained, request.RequestId, ct); return true; }, ct);
        await SaveSelectedWorkspaceRecipeAsync(retained, ct);
        return journal with { State = "completed", Phase = "completed", Code = null, Error = null, Review = null, PreparationLeaseId = null };
    }

    private async Task SaveSelectedWorkspaceRecipeAsync(AppDevOperation op, CancellationToken ct)
    {
        var recipePath = WorkspaceRecipePath(op.AppId, op.WorktreeId!);
        var configured = await JsonStorage.ReadAsync<WorkspaceExecutionRecipe>(recipePath, ct);
        await JsonStorage.WriteAsync(recipePath, new WorkspaceExecutionRecipe(op.AppId, op.Installation, op.TargetRuntime,
            configured?.Installation == op.Installation ? configured.Requests : null), true, ct);
    }

    private static AppExecutionOperation FailedWorkspaceStart(AppExecutionOperation journal, string? error) =>
        journal with { State = "failed", Phase = "start-failed", Code = "dev_workspace_start_failed",
            Error = error ?? "The workspace was selected but its application did not start.", Review = null };

    private Task ClaimExecutionTargetAsync(AppRecord app, string requestId, CancellationToken ct) =>
        JsonStorage.WriteAsync(Path.Combine(AppExecutionStore.DirectoryFor(paths, app.Id), "owner.json"),
            new AppExecutionOwner(app.InstalledAt, requestId), true, ct);

    private Task SavePackageRuntimeAsync(AppRecord app, string runtime, CancellationToken ct) =>
        JsonStorage.WriteAsync(Path.Combine(AppExecutionStore.DirectoryFor(paths, app.Id), "package.json"),
            new AppPackageBaseline(app.InstalledAt, runtime), true, ct);

    private void RetireExecutionActivation(AppDevOperation operation)
    {
        if (operation.ActivationId is not { } id) return;
        var activation = WorkspaceRuntimeFiles.Read(paths.DataRoot, id);
        var returned = (activation.ReturnedApps ?? []).Append(operation.AppId).Distinct(StringComparer.Ordinal).ToArray();
        WorkspaceRuntimeFiles.Save(paths.DataRoot, activation with { ReturnedApps = returned,
            Phase = activation.CoreProject is null && activation.Apps.All(returned.Contains) ? "returned" : activation.Phase });
    }
}
