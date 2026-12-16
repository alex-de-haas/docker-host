using System.Text.RegularExpressions;

namespace Haas.Hosty.Core;

internal sealed partial class AppSourceService(CoreDataPaths paths, AppRegistryStore apps, IClock clock, PrivateSourceService? privateSources = null)
{
    private static readonly Regex CommitPattern = new("^[0-9a-fA-F]{4,64}$", RegexOptions.Compiled);

    // `--force` is not optional: without it a tag that moved upstream is *rejected* ("would clobber
    // existing tag") and `git fetch` exits non-zero, which fails the whole operation even though every
    // branch fetched fine. Source repositories legitimately carry moving channel tags (this repo's own
    // `cli-dev`/`cardputer-dev` are re-pointed by CI), so an unforced fetch breaks every source-backed
    // app update the moment such a tag moves — for a reason unrelated to the app's own ref.
    private static readonly string[] FetchArgs = ["fetch", "--all", "--tags", "--prune", "--force"];

    public async Task<AppSourceResponse> GetAsync(string appId, CancellationToken cancellationToken = default)
    {
        var app = await RequireAppAsync(appId, cancellationToken);
        return new AppSourceResponse(app.Id, app.SourceState);
    }

    public async Task<AppSourceResponse> ResolveManagedAsync(
        string appId,
        AppSourceResolveRequest request,
        CancellationToken cancellationToken = default,
        string? localRepositoryRoot = null)
    {
        var app = await RequireAppAsync(appId, cancellationToken);
        var source = app.SourceState;
        if (source?.Type == "local-git")
            throw new AppLifecycleException("source_locally_owned", "Locally authored source is not a managed clone. Use its registered workspace and local acceptance.");
        if (source?.Repository is null)
        {
            throw new AppLifecycleException("source_not_configured", $"Runtime app '{appId}' does not declare a source repository.");
        }

        // Only trusted local lifecycle resolution supplies this root; it is not an HTTP/MCP input.
        if (localRepositoryRoot is not null &&
            (!string.IsNullOrWhiteSpace(app.ManifestUrl) || !Path.IsPathFullyQualified(localRepositoryRoot)))
            throw new AppLifecycleException("source_repository_invalid", "A local clone root must be absolute and belong to a local manifest installation.");
        var repository = localRepositoryRoot ?? source.Repository;
        ValidateManagedRepository(repository);
        if (app.PrivateSources?.Git is { } grant && (privateSources ?? throw PrivateSourceService.Denied()).NormalizeRepository(repository) != grant.Repository)
            throw PrivateSourceService.Denied("The Git source changed. Select and review its connection again.");
        var checkoutPath = ResolveManagedCheckoutPath(app);
        await EnsureCheckoutAsync(repository, checkoutPath, cancellationToken, app.PrivateSources?.Git);
        if (request.Fetch)
        {
            _ = await FetchAsync(checkoutPath, app.PrivateSources?.Git, cancellationToken);
        }

        var resolvedRef = request.Commit ?? request.Tag ?? request.Branch ?? source.ResolvedRef ?? "HEAD";
        var commit = await ResolveCommitAsync(checkoutPath, request, resolvedRef, cancellationToken);
        var state = source with
        {
            ResolvedRef = resolvedRef,
            Commit = commit,
            ManagedCheckoutPath = checkoutPath,
            UpdatedAt = clock.UtcNow,
        };
        var updated = await apps.UpdateAppAsync(appId, current => current with { SourceState = state with {
            LocalOverridePath = current.SourceState?.LocalOverridePath,
            OverrideCommit = current.SourceState?.OverrideCommit,
        } }, cancellationToken);
        return new AppSourceResponse(appId, updated.App.SourceState);
    }

    // Materializes the managed checkout at the pinned commit (detached HEAD) for a locked source runtime
    // — development: false. Clones if needed, resolves the recorded ref to a commit when none is pinned
    // yet, checks that exact commit out (so the working tree is the reviewed, immutable source rather than
    // the branch tip), and records it. Only a reviewed source-resolve/update advances the commit, which
    // makes "off" an honest lock. Requires a source repository (a pure folder install cannot be pinned).
    public async Task<AppSourceResponse> EnsurePinnedCommitAsync(string appId, CancellationToken cancellationToken = default)
    {
        var app = await RequireAppAsync(appId, cancellationToken);
        var source = app.SourceState;
        if (source?.Type == "local-git")
            throw new AppLifecycleException("source_locally_owned", "Locally authored source is not a managed clone. Use its registered workspace and local acceptance.");
        if (source?.Repository is null)
        {
            throw new AppLifecycleException("source_not_configured", $"Runtime app '{appId}' does not declare a source repository.");
        }

        ValidateManagedRepository(source.Repository);
        if (app.PrivateSources?.Git is { } grant && (privateSources ?? throw PrivateSourceService.Denied()).NormalizeRepository(source.Repository) != grant.Repository)
            throw PrivateSourceService.Denied("The Git source changed. Select and review its connection again.");
        var checkoutPath = ResolveManagedCheckoutPath(app);
        await EnsureCheckoutAsync(source.Repository, checkoutPath, cancellationToken, app.PrivateSources?.Git);

        // The reviewed commit to pin to: the recorded one, and only a re-resolve of the reviewed ref when
        // nothing is recorded yet. A configured override does not change this — the override folder's own
        // commit lives in AppSourceState.OverrideCommit and never enters the pin. Re-resolving whenever an
        // override existed was the ghost-update defect: it threw away the commit a reviewed update had just
        // stamped and silently re-pinned the checkout to `origin/{ref}` as of its last fetch, so the app
        // kept running the old code and the very next check re-offered the same update forever.
        // The managed checkout is not fetched for a re-resolve, so it returns a stable commit; only a
        // reviewed source-resolve/update fetches and advances the ref.
        var commit = string.IsNullOrWhiteSpace(source.Commit)
            // Resolve locally; if the ref isn't known locally yet (e.g. a reviewed update just advanced it),
            // fetch once and retry so the advance succeeds.
            ? await WithSourceFetchRetryAsync(
                checkoutPath,
                () => ResolveCommitAsync(checkoutPath, new AppSourceResolveRequest(), source.ResolvedRef ?? "HEAD", cancellationToken),
                cancellationToken, app.PrivateSources?.Git)
            : source.Commit;

        var pinnedCommit = commit;
        if (!await CommitExistsAsync(checkoutPath, pinnedCommit, cancellationToken))
        {
            // The clone does not have the pin yet — the usual reason is a reviewed update that advanced it
            // to a commit this checkout has never fetched. A failing fetch is a real failure and surfaces:
            // pinning something older because the network blinked is the ghost update this lock exists to
            // prevent.
            _ = await FetchAsync(checkoutPath, app.PrivateSources?.Git, cancellationToken);
            if (!await CommitExistsAsync(checkoutPath, pinnedCommit, cancellationToken))
            {
                throw new AppLifecycleException("source_commit_unavailable",
                    "The recorded source commit is unavailable. Review an explicit source change; the pin was not replaced by a branch tip.");
            }
        }

        // Pinning is not a discard operation. Protect staged, unstaged and untracked work before
        // changing HEAD; even a clean checkout uses non-forcing checkout to respect concurrent edits.
        await EnsureCleanCheckoutAsync(checkoutPath, cancellationToken);
        _ = await RunGitAsync(checkoutPath, ["checkout", "--detach", "--no-overwrite-ignore", pinnedCommit], cancellationToken);

        // Build the new state from the current record inside the update lambda so a concurrent change to
        // other AppSourceState fields (override, ref) is not overwritten by this pre-read snapshot.
        var document = await apps.UpdateAppAsync(appId, current =>
        {
            var currentSource = current.SourceState;
            return currentSource is null
                ? current
                : current with
                {
                    SourceState = currentSource with
                    {
                        Commit = pinnedCommit,
                        ManagedCheckoutPath = checkoutPath,
                        UpdatedAt = clock.UtcNow,
                    },
                };
        }, cancellationToken);
        return new AppSourceResponse(appId, document.App.SourceState);
    }

    // Read-only preflight: do not switch HEAD underneath a running source process. The actual start
    // repeats this guard after stop, because external tools can still edit the checkout in between.
    public async Task ValidatePinnedCheckoutAsync(AppRecord app, CancellationToken cancellationToken = default)
    {
        var checkoutPath = ResolveManagedCheckoutPath(app);
        if (HasGitMetadata(checkoutPath))
        {
            await EnsureCleanCheckoutAsync(checkoutPath, cancellationToken);
        }
        else if (Directory.Exists(checkoutPath) && Directory.EnumerateFileSystemEntries(checkoutPath).Any())
        {
            throw new AppLifecycleException("source_checkout_not_empty", $"Managed source checkout path is not empty: {checkoutPath}");
        }
    }

    /// <summary>Reports a checkout that has not materialized the installed pin, without changing source files.</summary>
    public async Task<string?> GetPinnedCheckoutErrorAsync(AppRecord app, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(app.SourceState?.Commit)) return null;
        var checkoutPath = ResolveManagedCheckoutPath(app);
        try
        {
            if (!HasGitMetadata(checkoutPath))
                return $"Cannot verify the installed source revision: checkout '{checkoutPath}' is unavailable. Restart the app to materialize its reviewed source.";

            var head = await RunGitAsync(checkoutPath, ["rev-parse", "HEAD"], cancellationToken);
            // Explicit manifest pins may be abbreviated; Git validates them when materializing.
            if (head.StartsWith(app.SourceState.Commit, StringComparison.OrdinalIgnoreCase)) return null;

            var error = $"Source update is incomplete: checkout '{checkoutPath}' is at {head}, but the installed source pin is {app.SourceState.Commit}. Restart the app to apply the installed source revision.";
            try
            {
                await EnsureCleanCheckoutAsync(checkoutPath, cancellationToken);
            }
            catch (AppLifecycleException ex) when (ex.Code == "source_changes_present")
            {
                error += $" Restart is blocked: {ex.Message}";
            }
            catch (AppLifecycleException ex)
            {
                error += $" Could not check restart blockers: {ex.Message}";
            }
            return error;
        }
        catch (AppLifecycleException ex)
        {
            return $"Cannot verify the installed source revision at '{checkoutPath}': {ex.Message}";
        }
    }

    internal string ResolveManagedCheckoutPath(AppRecord app)
        => !string.IsNullOrWhiteSpace(app.SourceState?.ManagedCheckoutPath)
            ? app.SourceState.ManagedCheckoutPath
            : paths.ResolveManagedCheckoutPath(app.Id);

    // Linked worktrees and repositories with a separate git directory use a .git file.
    internal static bool HasGitMetadata(string checkoutPath)
        => Directory.Exists(Path.Combine(checkoutPath, ".git")) || File.Exists(Path.Combine(checkoutPath, ".git"));

    private const string StorageRollbackSourceRef = "refs/hosty/storage-rollback";

    private string StorageRollbackCheckout(AppRecord app)
    {
        var checkout = ResolveManagedCheckoutPath(app);
        if (!string.Equals(checkout, paths.ResolveManagedCheckoutPath(app.Id), StringComparison.Ordinal)
            || CoreDataPaths.ContainsSymbolicLink(paths.AppsRoot, checkout)
            || CoreDataPaths.ContainsSymbolicLink(checkout, Path.Combine(checkout, ".git"))
            || !Directory.Exists(Path.Combine(checkout, ".git")))
            throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                "The previous managed Git checkout cannot be verified.");
        return checkout;
    }

    internal async Task VerifyStorageRollbackCheckoutAsync(AppRecord app, CancellationToken ct, string? stableSourceDirectory = null)
    {
        var checkout = stableSourceDirectory ?? StorageRollbackCheckout(app);
        if (!HasGitMetadata(checkout))
            throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                "The previous local source directory has no materialized Git identity.");
        await EnsureCleanCheckoutAsync(checkout, ct);
        var head = (await RunGitAsync(checkout, ["rev-parse", "--verify", "HEAD^{commit}"], ct)).Trim();
        if (!Haas.Hosty.Releases.ArtifactIdentity.IsCommit(head)
            || stableSourceDirectory is null && (app.SourceState?.Commit is not { } commit
                || !head.Equals(commit, StringComparison.OrdinalIgnoreCase)))
            throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                "The previous checkout does not match its installed source commit.");
    }

    internal async Task RetainStorageRollbackCommitAsync(AppRecord app, CancellationToken ct)
    {
        var checkout = StorageRollbackCheckout(app);
        if (app.SourceState?.Commit is not { } commit || !Haas.Hosty.Releases.ArtifactIdentity.IsCommit(commit)
            || !await CommitExistsAsync(checkout, commit, ct))
            throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                "The previous installed commit is no longer available.");
        // One private ref per managed checkout. The app operation lock serializes updates and
        // retains this revision even after reflog expiry while the target remains unvalidated.
        await RunGitAsync(checkout, ["update-ref", StorageRollbackSourceRef, commit], ct);
    }

    internal async Task ActivateStorageManagedCheckoutAsync(AppRecord app, CancellationToken ct, bool mayChangeHead = true)
    {
        var checkout = StorageRollbackCheckout(app);
        if (app.SourceState?.Commit is not { } commit || !Haas.Hosty.Releases.ArtifactIdentity.IsCommit(commit)
            || !await CommitExistsAsync(checkout, commit, ct))
            throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                "The exact storage transition source commit is unavailable.");
        var head = (await RunGitAsync(checkout, ["rev-parse", "--verify", "HEAD^{commit}"], ct)).Trim();
        await EnsureCleanCheckoutAsync(checkout, ct);
        if (head.Equals(commit, StringComparison.OrdinalIgnoreCase)) return;
        if (!mayChangeHead)
            throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                "Stop the application before switching its managed checkout.");
        await RunGitAsync(checkout, ["checkout", "--detach", "--no-overwrite-ignore", commit], ct);
    }

    internal async Task ReleaseStorageRollbackCommitAsync(AppRecord app, CancellationToken ct)
    {
        var checkout = StorageRollbackCheckout(app);
        var existing = (await RunGitAsync(checkout, ["for-each-ref", "--format=%(objectname)", StorageRollbackSourceRef], ct)).Trim();
        if (app.SourceState?.Commit is { } commit && existing == commit)
            await RunGitAsync(checkout, ["update-ref", "-d", StorageRollbackSourceRef, commit], ct);
    }

    private static async Task EnsureCleanCheckoutAsync(string checkoutPath, CancellationToken cancellationToken)
    {
        var status = await RunGitAsync(checkoutPath, ["status", "--porcelain=v1", "--untracked-files=all"], cancellationToken);
        if (string.IsNullOrWhiteSpace(status)) return;

        // Git quotes unusual filenames. Show paths, never file contents, and bound the diagnostic so a
        // large untracked tree cannot flood the app record. Inspection may cover only a monorepo subdir.
        var entries = status.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        var sample = string.Join("; ", entries.Take(10));
        if (sample.Length > 2000) sample = sample[..2000] + "…";
        if (entries.Length > 10) sample += $"; … ({entries.Length} entries total)";
        throw new AppLifecycleException("source_changes_present",
            $"The source checkout has local changes at '{checkoutPath}': {sample}. " +
            "Commit or explicitly discard them before starting a pinned runtime, or select a development runtime. No source files were removed.");
    }

    // Resolves the commit the manifest-declared source ref points at right now (digest pinning phase
    // 2b), using a single `git ls-remote` round trip — an explicit commit pin costs no round trip at
    // all. Deliberately materializes nothing: it neither clones nor fetches the managed checkout, and
    // does not touch the app record. The update sweep builds a plan for every app, so a routine update
    // check must not populate disk with clones for apps that were never started, nor pay a full fetch
    // per app. The update plan caches the result so the operator reviews the exact current→new commit
    // pair, and apply persists it inside its own record write — the pin only ever moves as part of a
    // reviewed update. The checkout catches up at the next start: EnsurePinnedCommitAsync fetches and
    // retries when the pinned commit is not present locally yet.
    public async Task<string> ResolveManifestCommitAsync(RuntimeAppSource source, CancellationToken cancellationToken = default, SourceReadGrant? grant = null)
    {
        if (source.Repository is null)
        {
            throw new AppLifecycleException("source_not_configured", "Source repository is required to resolve a source commit.");
        }

        ValidateManagedRepository(source.Repository);
        var repository = source.Repository.Trim();
        if (!string.IsNullOrWhiteSpace(source.Commit))
        {
            var commit = source.Commit.Trim();
            return CommitPattern.IsMatch(commit)
                ? commit
                : throw new AppLifecycleException("source_commit_invalid", "Source commit must be a 4-64 character hexadecimal object id.");
        }

        if (!string.IsNullOrWhiteSpace(source.Tag))
        {
            return await ResolveRemoteRefAsync(repository, $"refs/tags/{source.Tag.Trim()}", cancellationToken, grant);
        }

        return string.IsNullOrWhiteSpace(source.Branch)
            ? await ResolveRemoteRefAsync(repository, "HEAD", cancellationToken, grant)
            : await ResolveRemoteRefAsync(repository, $"refs/heads/{source.Branch.Trim()}", cancellationToken, grant);
    }

    // One `git ls-remote` lookup of a single fully-qualified ref. The peeled form is requested
    // alongside it because an annotated tag lists the *tag object* under its own name and the commit
    // it points at under `{ref}^{}` — the peeled line is the one to pin, so it wins. Both patterns are
    // passed literally rather than as a glob, which would over-match siblings (`v1*` also matching
    // `v1.1`); for a branch or HEAD the peeled pattern simply matches nothing. A ref that does not
    // exist upstream is NOT a git failure — ls-remote exits 0 with empty output — so an unmatched
    // lookup is turned into an explicit error here rather than silently resolving to nothing.
    private async Task<string> ResolveRemoteRefAsync(string repository, string reference, CancellationToken cancellationToken, SourceReadGrant? grant = null)
    {
        var peeled = $"{reference}^{{}}";
        var output = grant is null
            ? await RunGitProcessAsync(null, ["ls-remote", "--", repository, reference, peeled], cancellationToken)
            : await (privateSources ?? throw PrivateSourceService.Denied()).GitAsync(grant, repository, null,
                ["ls-remote", "--", grant.Repository, reference, peeled], cancellationToken);
        string? exact = null;
        foreach (var line in output.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var separator = line.IndexOf('\t', StringComparison.Ordinal);
            if (separator <= 0)
            {
                continue;
            }

            var commit = line[..separator];
            var listed = line[(separator + 1)..].Trim();
            if (string.Equals(listed, peeled, StringComparison.Ordinal))
            {
                return commit;
            }

            if (exact is null && string.Equals(listed, reference, StringComparison.Ordinal))
            {
                exact = commit;
            }
        }

        return exact ?? throw new AppLifecycleException(
            "source_ref_not_found",
            $"Source ref '{reference}' was not found in the source repository.");
    }

    // The commit a folder is checked out at, or null when git cannot answer (not a working tree at all).
    private static async Task<string?> TryResolveHeadAsync(string path, CancellationToken cancellationToken)
    {
        try
        {
            return await RunGitAsync(path, ["rev-parse", "HEAD"], cancellationToken);
        }
        catch (AppLifecycleException)
        {
            return null;
        }
    }

    // Whether the checkout already has this commit as an object, without throwing — the question the pin
    // path asks before deciding between "fetch it" and "this repository does not have it".
    private static async Task<bool> CommitExistsAsync(string checkoutPath, string commit, CancellationToken cancellationToken)
    {
        try
        {
            _ = await RunGitAsync(checkoutPath, ["cat-file", "-e", $"{commit}^{{commit}}"], cancellationToken);
            return true;
        }
        catch (AppLifecycleException)
        {
            return false;
        }
    }

    // Runs a git-backed operation against the managed checkout, fetching once and retrying if it fails
    // because the required object/ref isn't present locally yet. A genuine failure (e.g. the ref does not
    // exist upstream) surfaces on the retry. Cancellation propagates (never caught here).
    private async Task<string> WithSourceFetchRetryAsync(string checkoutPath, Func<Task<string>> operation, CancellationToken cancellationToken, SourceReadGrant? grant = null)
    {
        try
        {
            return await operation();
        }
        catch (AppLifecycleException)
        {
            _ = await FetchAsync(checkoutPath, grant, cancellationToken);
            return await operation();
        }
    }

    internal async Task<T> WithSourceLockAsync<T>(string appId, Func<AppRecord, Task<T>> action, CancellationToken ct)
    {
        var mutex = apps.OperationLock(appId);
        await mutex.WaitAsync(ct);
        try
        {
            await apps.HostPathMutationLock.WaitAsync(ct);
            try
            {
                var safety = new AppSourceSafety(paths, apps);
                using var activity = await safety.LockAsync(appId, ct);
                {
                    var app = await RequireAppAsync(appId, ct);
                    if (await AppDevStore.ReadAsync(paths, app, ct) is { Active: true })
                        throw new AppLifecycleException("dev_mode_active", "Return from development mode before changing the source binding.");
                    await safety.RequireIdleAsync(appId, ct);
                    return await action(app);
                }
            }
            finally { apps.HostPathMutationLock.Release(); }
        }
        finally { mutex.Release(); }
    }

    public Task<AppSourceResponse> SetLocalOverrideAsync(string appId, AppSourceOverrideRequest request,
        CancellationToken cancellationToken = default)
        => WithSourceLockAsync(appId, app => SetLocalOverrideCoreAsync(app, request, cancellationToken), cancellationToken);

    internal async Task<AppSourceResponse> SetLocalOverrideCoreAsync(AppRecord app, AppSourceOverrideRequest request, CancellationToken cancellationToken)
    {
        var next = await PrepareLocalOverrideAsync(app, request, cancellationToken);
        await apps.UpdateAppAsync(app.Id, current => current with { SourceState = next.SourceState, ActiveSourcePaths = next.ActiveSourcePaths }, cancellationToken);
        return new AppSourceResponse(app.Id, next.SourceState);
    }

    internal async Task<AppRecord> PrepareLocalOverrideAsync(AppRecord app, AppSourceOverrideRequest request, CancellationToken cancellationToken)
    {
        var appId = app.Id;
        var overridePath = await new HostPathAuthority(paths, apps).OverrideAsync(app, request.Path, cancellationToken);
        // Ask git rather than looking for a `.git` directory: that test misses a linked worktree (where
        // `.git` is a file) and a folder nested inside a repository, both of which resolve a HEAD
        // perfectly well. A folder git refuses simply records no commit.
        var commit = string.IsNullOrWhiteSpace(request.Commit)
            ? await TryResolveHeadAsync(overridePath, cancellationToken)
            : request.Commit;

        app = HostPathAuthority.CaptureRuntimePaths(app, await new GlobalMountStore(paths).ReadAsync(cancellationToken));
        var existing = app.SourceState;
        var state = new AppSourceState(
            Type: existing?.Type ?? "git",
            Repository: existing?.Repository,
            ResolvedRef: existing?.ResolvedRef,
            // The reviewed pin is untouched. Configuring an operator folder says nothing about which
            // upstream commit was reviewed, and stamping the folder's HEAD here used to make the pinned
            // (development: false) start path treat the whole field as untrustworthy.
            Commit: existing?.Commit,
            ManagedCheckoutPath: existing?.ManagedCheckoutPath ?? paths.ResolveManagedCheckoutPath(appId),
            LocalOverridePath: overridePath,
            UpdatedAt: clock.UtcNow,
            // Preserve the install-time manifest subpath: an override points at the same repo root, so
            // the app's manifest keeps the same in-repo offset.
            ManifestSubpath: existing?.ManifestSubpath,
            OverrideCommit: string.IsNullOrWhiteSpace(commit) ? null : commit.Trim(),
            InspectionPaths: existing?.InspectionPaths, Remote: existing?.Remote);
        return app with { SourceState = state };
    }

    public Task<AppSourceResponse> ClearLocalOverrideAsync(string appId, CancellationToken cancellationToken = default)
        => WithSourceLockAsync(appId, app => ClearLocalOverrideCoreAsync(app, cancellationToken), cancellationToken);

    private async Task<AppSourceResponse> ClearLocalOverrideCoreAsync(AppRecord app, CancellationToken cancellationToken)
    {
        var appId = app.Id;
        if (app.SourceState is null)
        {
            return new AppSourceResponse(appId, null);
        }

        app = HostPathAuthority.CaptureRuntimePaths(app, await new GlobalMountStore(paths).ReadAsync(cancellationToken));
        var state = app.SourceState! with
        {
            // Clearing an alternate folder restores durable local source without resetting it.
            LocalOverridePath = app.SourceState.Type == "local-git" ? paths.ResolveManagedCheckoutPath(appId) : null,
            OverrideCommit = app.SourceState.Type == "local-git"
                ? await TryResolveHeadAsync(paths.ResolveManagedCheckoutPath(appId), cancellationToken) : null,
            UpdatedAt = clock.UtcNow,
        };
        await apps.UpdateAppAsync(appId, current => current with { SourceState = state, ActiveSourcePaths = app.ActiveSourcePaths }, cancellationToken);
        return new AppSourceResponse(appId, state);
    }

    private async Task<AppRecord> RequireAppAsync(string appId, CancellationToken cancellationToken)
        => await apps.GetAppAsync(appId, cancellationToken) ??
            throw new AppLifecycleException("app_not_found", $"Runtime app '{appId}' was not found.");

    private async Task EnsureCheckoutAsync(string repository, string checkoutPath, CancellationToken cancellationToken, SourceReadGrant? grant = null)
    {
        if (HasGitMetadata(checkoutPath))
        {
            return;
        }

        Directory.CreateDirectory(Path.GetDirectoryName(checkoutPath) ?? ".");
        if (Directory.Exists(checkoutPath) && Directory.EnumerateFileSystemEntries(checkoutPath).Any())
        {
            throw new AppLifecycleException("source_checkout_not_empty", $"Managed source checkout path is not empty: {checkoutPath}");
        }

        if (grant is null) _ = await RunGitProcessAsync(null, ["clone", "--", repository, checkoutPath], cancellationToken);
        else _ = await (privateSources ?? throw PrivateSourceService.Denied()).GitAsync(grant, repository, null,
            ["clone", "--", grant.Repository, checkoutPath], cancellationToken);
    }

    private Task<string> FetchAsync(string checkoutPath, SourceReadGrant? grant, CancellationToken ct)
        => grant is null ? RunGitAsync(checkoutPath, FetchArgs, ct)
            : (privateSources ?? throw PrivateSourceService.Denied()).GitAsync(grant, grant.Repository, checkoutPath,
                ["fetch", "--tags", "--prune", "--force", "--", grant.Repository, "+refs/heads/*:refs/remotes/origin/*"], ct);

    internal async Task PrefetchUpdateAsync(AppRecord app, string repository, string commit, SourceReadGrant? grant, CancellationToken ct)
    {
        ValidateManagedRepository(repository);
        if (!Haas.Hosty.Releases.ArtifactIdentity.IsCommit(commit))
            throw new AppLifecycleException("source_commit_invalid", "An update requires the reviewed full source commit.");
        var path = ResolveManagedCheckoutPath(app);
        await EnsureCheckoutAsync(repository, path, ct, grant);
        if (!await CommitExistsAsync(path, commit, ct))
        {
            // Fetch only the reviewed repository/object; never move the running checkout's HEAD.
            if (grant is null) await RunGitAsync(path, ["fetch", "--", repository, commit], ct);
            else await (privateSources ?? throw PrivateSourceService.Denied()).GitAsync(grant, repository, path,
                ["fetch", "--", grant.Repository, commit], ct);
        }
        if (!await CommitExistsAsync(path, commit, ct))
            throw new AppLifecycleException("source_commit_unavailable", "The exact reviewed source commit is unavailable; the current app was not stopped.");
        await RunGitAsync(path, ["cat-file", "-e", commit + "^{tree}"], ct);
    }

    internal async Task PrefetchPrivateAsync(AppRecord app, SourceReadGrant grant, string commit, CancellationToken ct)
    {
        var path = ResolveManagedCheckoutPath(app);
        await EnsureCheckoutAsync(grant.Repository, path, ct, grant);
        if (!await CommitExistsAsync(path, commit, ct)) await FetchAsync(path, grant, ct);
        if (!await CommitExistsAsync(path, commit, ct)) throw PrivateSourceService.Denied("The reviewed source commit is no longer available. Review the update again.");
    }

    internal static void ValidateManagedRepository(string repository)
    {
        if (string.IsNullOrWhiteSpace(repository))
        {
            throw new AppLifecycleException("source_repository_required", "Source repository is required.");
        }

        var trimmed = repository.Trim();
        if (trimmed.StartsWith('-'))
        {
            throw new AppLifecycleException(
                "source_repository_invalid",
                "Source repository must not start with '-'.");
        }

        if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
        {
            if (uri.Scheme is "http" or "https")
            {
                if (!string.IsNullOrWhiteSpace(uri.UserInfo))
                {
                    throw new AppLifecycleException(
                        "source_repository_credentials_unsupported",
                        "Managed source checkouts support public-readable repositories only. Do not include credentials in source.repository.");
                }

                return;
            }

            if (uri.Scheme == "file")
            {
                return;
            }

            throw new AppLifecycleException(
                "source_repository_scheme_unsupported",
                $"Managed source checkouts support public-readable http/https repositories and local paths, not '{uri.Scheme}' repositories.");
        }

        if (LooksLikeScpStyleSshRepository(trimmed))
        {
            throw new AppLifecycleException(
                "source_repository_scheme_unsupported",
                "Managed source checkouts support public-readable http/https repositories and local paths, not SSH repository syntax.");
        }
    }

    private static async Task<string> ResolveCommitAsync(
        string checkoutPath,
        AppSourceResolveRequest request,
        string fallbackRef,
        CancellationToken cancellationToken)
    {
        if (!string.IsNullOrWhiteSpace(request.Commit))
        {
            var commit = request.Commit.Trim();
            if (!CommitPattern.IsMatch(commit))
            {
                throw new AppLifecycleException("source_commit_invalid", "Source commit must be a 4-64 character hexadecimal object id.");
            }

            return await RunGitAsync(checkoutPath, ["rev-parse", $"{commit}^{{commit}}"], cancellationToken);
        }

        if (!string.IsNullOrWhiteSpace(request.Tag))
        {
            return await RunGitAsync(checkoutPath, ["rev-parse", $"refs/tags/{request.Tag}^{{commit}}"], cancellationToken);
        }

        if (!string.IsNullOrWhiteSpace(request.Branch))
        {
            // Prefer the remote-tracking ref: the managed checkout's local branch is a clone-time
            // artifact that `git fetch` never advances, so resolving `refs/heads/{branch}` first
            // returns the clone-time tip forever no matter how often the checkout is fetched. The
            // local branch stays as the fallback for checkouts without an origin remote (or a branch
            // that only exists locally).
            try
            {
                return await RunGitAsync(checkoutPath, ["rev-parse", $"refs/remotes/origin/{request.Branch}^{{commit}}"], cancellationToken);
            }
            catch (AppLifecycleException)
            {
                return await RunGitAsync(checkoutPath, ["rev-parse", $"refs/heads/{request.Branch}^{{commit}}"], cancellationToken);
            }
        }

        if (fallbackRef.StartsWith('-'))
        {
            throw new AppLifecycleException("source_ref_invalid", "Source ref must not start with '-'.");
        }

        // The recorded ref may be a plain branch name (the manifest declared a branch), which has the
        // same stale-local-branch problem as the explicit branch case above — and it resolves
        // "successfully", so a caller's fetch-and-retry never fires. Prefer the remote-tracking
        // counterpart; a tag or commit id has none and falls through to the plain resolution. HEAD is
        // deliberately excluded: a pin re-resolve must return the stable checked-out commit, not chase
        // origin's default branch.
        if (!string.Equals(fallbackRef, "HEAD", StringComparison.Ordinal))
        {
            try
            {
                return await RunGitAsync(checkoutPath, ["rev-parse", $"refs/remotes/origin/{fallbackRef}^{{commit}}"], cancellationToken);
            }
            catch (AppLifecycleException)
            {
            }
        }

        return await RunGitAsync(checkoutPath, ["rev-parse", $"{fallbackRef}^{{commit}}"], cancellationToken);
    }

    private static async Task<string> RunGitAsync(string workingDirectory, IReadOnlyList<string> args, CancellationToken cancellationToken)
        => await RunGitProcessAsync(workingDirectory, args, cancellationToken);

    // Git clone/fetch on small source repos should never approach this; it bounds a hung git (e.g. an
    // interactive-credential prompt that the env vars in CreateGitStartInfo try to suppress).
    private static readonly TimeSpan GitTimeout = TimeSpan.FromMinutes(10);

    private static async Task<string> RunGitProcessAsync(string? workingDirectory, IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        ProcessRunResult result;
        try
        {
            result = await ProcessRunner.RunAsync(CreateGitStartInfo(workingDirectory, args), GitTimeout, cancellationToken);
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            throw new AppLifecycleException("source_git_unavailable", $"Git is not available: {ex.Message}");
        }

        if (result.TimedOut)
        {
            throw new AppLifecycleException("source_git_timed_out", $"Git command timed out after {GitTimeout.TotalMinutes:0} minutes.");
        }

        if (result.ExitCode != 0)
        {
            throw new AppLifecycleException("source_git_failed", string.IsNullOrWhiteSpace(result.StandardError) ? $"Git exited with code {result.ExitCode}." : result.StandardError.Trim());
        }

        return result.StandardOutput.Trim();
    }

    internal static System.Diagnostics.ProcessStartInfo CreateGitStartInfo(string? workingDirectory, IReadOnlyList<string> args)
    {
        var startInfo = new System.Diagnostics.ProcessStartInfo
        {
            FileName = "git",
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            WorkingDirectory = workingDirectory ?? Directory.GetCurrentDirectory(),
        };
        startInfo.Environment["GIT_TERMINAL_PROMPT"] = "0";
        startInfo.Environment["GIT_ASKPASS"] = "";
        startInfo.Environment["SSH_ASKPASS"] = "";
        startInfo.Environment["GCM_INTERACTIVE"] = "never";
        foreach (var arg in args)
        {
            startInfo.ArgumentList.Add(arg);
        }

        return startInfo;
    }

    private static bool LooksLikeScpStyleSshRepository(string value)
    {
        var colonIndex = value.IndexOf(':', StringComparison.Ordinal);
        if (colonIndex <= 0)
        {
            return false;
        }

        var slashIndex = value.IndexOfAny(['/', '\\']);
        return value[..colonIndex].Contains('@', StringComparison.Ordinal) &&
            (slashIndex < 0 || colonIndex < slashIndex);
    }
}

internal sealed record AppSourceResolveRequest(
    string? Branch = null,
    string? Tag = null,
    string? Commit = null,
    bool Fetch = false);

internal sealed record AppSourceOverrideRequest(string Path, string? Commit = null);

internal sealed record AppSourceResponse(string AppId, AppSourceState? Source);
