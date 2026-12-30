using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

// The event hub is optional only for unit fixtures that construct the store directly; production DI
// always supplies it. When absent, commits simply publish nothing.
internal sealed partial class AppRegistryStore(CoreDataPaths paths, CoreEventHub? events = null, HostyCoreRuntimeConfig? config = null)
{
    // Internal observers enqueue work only; notifications are independent of lossy browser SSE.
    internal event Action<string>? Changed;

    private readonly ConcurrentDictionary<string, SemaphoreSlim> appLocks = new(StringComparer.Ordinal);
    // Lifecycle/source operations share these locks. Order: operation -> host paths -> record write.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> operationLocks = new(StringComparer.Ordinal);
    internal SemaphoreSlim OperationLock(string appId) => operationLocks.GetOrAdd(appId, _ => new SemaphoreSlim(1, 1));
    internal SemaphoreSlim HostPathMutationLock { get; } = new(1, 1);
    // Last admission gate: app/owner/repository or host-path locks precede this gate.
    // Source changes read activity without acquiring workspace locks while holding it.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> sourceActivityGates = new(StringComparer.Ordinal);
    internal SemaphoreSlim SourceActivityGate(string repositoryId) => sourceActivityGates.GetOrAdd(repositoryId, _ => new(1, 1));
    private readonly ConcurrentDictionary<string, long> dataRemovalGenerations = new(StringComparer.Ordinal);

    // Parsed records, keyed by app id (== directory name). The registry is read on every list poll,
    // every supervision tick, and every ingress reconcile, so reads must not cost a parse per app.
    // Writes invalidate rather than populate: the read path's Migrate + HydrateAppUiAsync projections
    // stay the only code that shapes a served record, so a cached record is byte-for-byte what an
    // uncached read would have produced. The stamp guards the writers this store cannot see — the
    // uninstall path deletes state.json directly, and an operator can edit it out of band — by
    // turning a mismatch into a plain re-read.
    private readonly ConcurrentDictionary<string, CachedRecord> recordCache = new(StringComparer.Ordinal);

    private readonly ConcurrentDictionary<string, long> catalogEpochs = new(StringComparer.Ordinal);
    private sealed record CachedRecord(AppRecord Record, FileStamp Stamp, FileStamp CatalogStamp, long CatalogEpoch);

    public async Task<IReadOnlyList<AppSummary>> ListAppsAsync(CancellationToken cancellationToken = default)
        => (await ListAppRecordsAsync(cancellationToken))
            .Select(app => AppSummary.From(app))
            .ToArray();

    public async Task<IReadOnlyList<AppRecord>> ListAppRecordsAsync(CancellationToken cancellationToken = default)
    {
        if (!Directory.Exists(paths.AppsRoot))
        {
            return [];
        }

        var apps = new List<AppRecord>();
        foreach (var appDirectory in Directory.EnumerateDirectories(paths.AppsRoot).Order(StringComparer.Ordinal))
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                var record = await ReadRecordAsync(Path.GetFileName(appDirectory), appDirectory, cancellationToken);
                if (record is null || string.IsNullOrWhiteSpace(record.Id))
                {
                    continue;
                }

                apps.Add(record);
            }
            catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
            {
                continue;
            }
        }

        return apps;
    }

    // Serializes operator browser-name changes across apps and Core.
    internal SemaphoreSlim BrowserOriginGate { get; } = new(1, 1);

    public Task<AppStateDocument> UpsertAppAsync(AppRecord app, CancellationToken cancellationToken = default)
        => UpsertAppAsync(app, cancellationToken, durable: false);

    internal Task<AppStateDocument> UpsertDurableAppAsync(AppRecord app, CancellationToken cancellationToken)
        => UpsertAppAsync(app, cancellationToken, durable: true);

    private async Task<AppStateDocument> UpsertAppAsync(AppRecord app, CancellationToken cancellationToken, bool durable)
    {
        var mutex = GetAppLock(app.Id);
        await mutex.WaitAsync(cancellationToken);
        try
        {
            return await UpsertAppCoreAsync(app, cancellationToken, durable);
        }
        finally
        {
            mutex.Release();
        }
    }

    public async Task<AppRecord?> GetAppAsync(string appId, CancellationToken cancellationToken = default)
    {
        if (!CoreDataPaths.TryResolveContainedPath(paths.AppsRoot, appId, out var appRoot))
        {
            return null;
        }

        var record = await ReadRecordAsync(appId, appRoot, cancellationToken);
        CoreApiRequest.AppObserved(record);
        return record;
    }

    // A racing write can leave a fresh record under a stale stamp here (stamp read before the file);
    // the next read sees the mismatch and re-reads, so the cache never serves a stale record past it.
    private async Task<AppRecord?> ReadRecordAsync(string appId, string appRoot, CancellationToken cancellationToken)
    {
        var statePath = Path.Combine(appRoot, "state.json");
        var stamp = FileStamp.Read(statePath);
        var catalogPath = Path.Combine(appRoot, NamedProviderImplementations.FileName);
        var catalogEpoch = catalogEpochs.GetValueOrDefault(appId);
        if (recordCache.TryGetValue(appId, out var cached) && cached.Stamp == stamp && cached.CatalogEpoch == catalogEpoch
            && (!NamedProviderImplementations.Participates(cached.Record) || cached.CatalogStamp == FileStamp.Read(catalogPath)))
        {
            return cached.Record;
        }

        var document = await JsonStorage.ReadAsync<AppStateDocument>(statePath, cancellationToken);
        if (document?.App is null)
        {
            recordCache.TryRemove(appId, out _);
            return null;
        }

        var record = await HydrateAppUiAsync(Migrate(document), appRoot, cancellationToken);
        record = record with { BrowserOriginScope = config?.InstanceId ?? "" };
        var catalogStamp = default(FileStamp);
        if (NamedProviderImplementations.Participates(record))
        {
            catalogStamp = FileStamp.Read(catalogPath);
            try
            {
                var catalog = await JsonStorage.ReadAsync<NamedProviderCatalog>(catalogPath, cancellationToken);
                if (catalog is null && catalogStamp.Exists || catalog is not null && !NamedProviderImplementations.Readable(catalog))
                    record = record with { NamedCatalogUnreadable = true };
                else if (catalog?.InstallationId == PanelIdentity.Installation(record)) record = record with { NamedProviders = catalog };
            }
            catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
            {
                // A damaged optional catalog must not hide the installed application or its static interfaces.
                // Preserve its revision high-water mark on disk until the catalog can be read again.
                record = record with { NamedCatalogUnreadable = true };
            }
        }
        recordCache[appId] = new CachedRecord(record, stamp, catalogStamp, catalogEpoch);
        return record;
    }

    public Task<AppStateDocument> UpdateAppAsync(
        string appId, Func<AppRecord, AppRecord> update, CancellationToken cancellationToken = default)
        => UpdateAppAsync(appId, update, cancellationToken, durable: false);

    internal Task<AppStateDocument> UpdateDurableAppAsync(
        string appId, Func<AppRecord, AppRecord> update, CancellationToken cancellationToken)
        => UpdateAppAsync(appId, update, cancellationToken, durable: true);

    private async Task<AppStateDocument> UpdateAppAsync(
        string appId, Func<AppRecord, AppRecord> update, CancellationToken cancellationToken, bool durable)
    {
        var mutex = GetAppLock(appId);
        await mutex.WaitAsync(cancellationToken);
        try
        {
            var current = await GetAppAsync(appId, cancellationToken) ??
                throw new InvalidOperationException($"Runtime app '{appId}' was not found.");
            return await UpsertAppCoreAsync(update(current), cancellationToken, durable);
        }
        finally
        {
            mutex.Release();
        }
    }

    public async Task RemoveAppAsync(string appId, CancellationToken cancellationToken = default)
    {
        var mutex = GetAppLock(appId);
        await mutex.WaitAsync(cancellationToken);
        try
        {
            var appRoot = CoreDataPaths.ResolveContainedPath(paths.AppsRoot, appId);
            BumpDataRemovalGeneration(appId);
            if (Directory.Exists(appRoot))
            {
                if (CoreDataPaths.ContainsSymbolicLink(paths.DataRoot, appRoot))
                    throw new IOException("Cannot remove a linked app directory.");
                CoreOwnedDirectoryCleanup.DeleteAppRoot(appRoot);
            }

            recordCache.TryRemove(appId, out _);
        }
        finally
        {
            mutex.Release();
        }

        Changed?.Invoke(appId);
        events?.PublishAppEvent(CoreEventHub.AppRemoved, appId);
    }

    private async Task<AppStateDocument> UpsertAppCoreAsync(AppRecord app, CancellationToken cancellationToken, bool durable = false)
    {
        app = RemoveUnsupportedGrants(NormalizeSourcePermissions(app));
        var now = DateTimeOffset.UtcNow;
        var normalized = app with
        {
            BrowserOriginScope = config?.InstanceId ?? "",
            UpdatedAt = now,
            InstalledAt = app.InstalledAt == default ? now : app.InstalledAt,
        };
        var document = new AppStateDocument(CurrentSchemaVersion, normalized);
        // Owner-only: this document carries setting values, including ones flagged secret.
        if (durable || app.StorageGroups is { Version: 2 })
            await JsonStorage.WriteDurableOwnerFileAsync(GetAppStatePath(app.Id), document, cancellationToken);
        else await JsonStorage.WriteOwnerFileAsync(GetAppStatePath(app.Id), document, cancellationToken);
        recordCache.TryRemove(app.Id, out _);
        // Both public writers (UpsertAppAsync, UpdateAppAsync) funnel through here, so every commit
        // — install, any lifecycle verb, a supervisor RuntimeState flip, a reconcile — emits exactly
        // one hint without publishers having to remember to. Publishing runs under the per-app mutex
        // and must therefore stay non-blocking (the hub drops instead of waiting). Create and update
        // are not distinguished: v1 consumers re-read the list either way.
        Changed?.Invoke(app.Id);
        events?.PublishAppEvent(CoreEventHub.AppChanged, app.Id);
        return document;
    }

    // Shared with AppSecretsStore: secrets mutations, state.json writes, and the RemoveAppAsync
    // subtree delete serialize on the same per-app semaphore, so an in-flight secret write cannot
    // recreate files under an app root that a removal just deleted.
    internal SemaphoreSlim GetAppLock(string appId)
        => appLocks.GetOrAdd(appId, _ => new SemaphoreSlim(1, 1));

    // Monotonic per-app counter bumped when an app's data is deleted. It lives here, beside the lock
    // it is checked under, so any collaborator holding this registry shares one fence by
    // construction — a second AppSecretsStore over the same registry cannot silently opt out of it.
    // Needed because `--delete-data --keep-state` leaves state.json in place, so file existence alone
    // cannot tell a write that straddled a removal from a legitimate later one.
    internal long ReadDataRemovalGeneration(string appId)
        => dataRemovalGenerations.TryGetValue(appId, out var generation) ? generation : 0;

    internal void BumpDataRemovalGeneration(string appId)
        => dataRemovalGenerations.AddOrUpdate(appId, 1, (_, current) => current + 1);

    private string GetAppStatePath(string appId)
        => Path.Combine(CoreDataPaths.ResolveContainedPath(paths.AppsRoot, appId), "state.json");

    private static AppRecord RemoveUnsupportedGrants(AppRecord app)
    {
        if (app.GrantedCorePermissions is not { } grants || grants.All(p => CoreAppPermissions.Known.Contains(p, StringComparer.Ordinal)))
            return app;
        return app with
        {
            // Declarations remain intact for compatibility warnings and later explicit review.
            RequiredCorePermissions = app.RequiredCorePermissions ?? grants.ToArray(),
            GrantedCorePermissions = grants.Where(p => CoreAppPermissions.Known.Contains(p, StringComparer.Ordinal)).ToArray(),
            PermissionRevision = Guid.NewGuid().ToString("N"),
        };
    }

    private static AppRecord NormalizeSourcePermissions(AppRecord app)
    {
        if (!(app.GrantedCorePermissions ?? []).Concat(app.RequiredCorePermissions ?? [])
            .Concat(app.OptionalCorePermissions ?? []).Contains(CoreAppPermissions.LegacySources, StringComparer.Ordinal))
            return app;
        return app with
        {
            GrantedCorePermissions = app.GrantedCorePermissions is null ? null : CoreAppPermissions.Normalize(app.GrantedCorePermissions),
            RequiredCorePermissions = app.RequiredCorePermissions is null ? null : CoreAppPermissions.Normalize(app.RequiredCorePermissions),
            OptionalCorePermissions = app.OptionalCorePermissions is null ? null : CoreAppPermissions.Normalize(app.OptionalCorePermissions),
        };
    }

    // Persist the equal-authority alias before unknown grants are removed. Read-side normalization
    // also makes registry summaries safe during startup; inspect the raw document to persist it once.
    internal async Task MigrateSourcePermissionsAsync(CancellationToken cancellationToken)
    {
        foreach (var app in await ListAppRecordsAsync(cancellationToken))
        {
            var mutex = GetAppLock(app.Id);
            await mutex.WaitAsync(cancellationToken);
            try
            {
                var document = await JsonStorage.ReadAsync<AppStateDocument>(GetAppStatePath(app.Id), cancellationToken);
                if (document?.App is not { } current) continue;
                var normalized = NormalizeSourcePermissions(current);
                if (!ReferenceEquals(normalized, current))
                    await UpsertAppCoreAsync(Migrate(document), cancellationToken);
            }
            finally { mutex.Release(); }
        }
    }

    internal async Task RemoveUnsupportedGrantsAsync(CancellationToken cancellationToken)
    {
        foreach (var app in await ListAppRecordsAsync(cancellationToken))
        {
            var mutex = GetAppLock(app.Id);
            await mutex.WaitAsync(cancellationToken);
            try
            {
                var current = await GetAppAsync(app.Id, cancellationToken);
                if (current?.GrantedCorePermissions?.Any(p => !CoreAppPermissions.Known.Contains(p, StringComparer.Ordinal)) == true)
                    await UpsertAppCoreAsync(current, cancellationToken);
            }
            finally { mutex.Release(); }
        }
    }

    // Bumped only when a field's *meaning* changes — an additive nullable field needs no bump, since an
    // older record simply reads it back as null. v2: AppSourceState.Commit is the reviewed pin and
    // nothing else (see Migrate).
    private const int CurrentSchemaVersion = 2;

    // Read-side record migrations. Applied on every read and persisted by the next write (every
    // lifecycle verb writes), so they are idempotent by construction and a read-only Core never has to
    // rewrite the disk to stay correct.
    private static AppRecord Migrate(AppStateDocument document)
    {
        var app = document.App;

        // v1 -> v2. `AppSourceState.Commit` used to carry two different facts: the reviewed pin, and —
        // once an override was configured — that folder's HEAD, which SetLocalOverrideAsync stamped into
        // the same field. A locked start now trusts the pin, so a v1 record that had an override cannot
        // be taken at face value: its commit may be the operator folder's, which was never reviewed.
        // Move it to OverrideCommit and leave the pin to re-resolve from the reviewed ref — precisely
        // what a v1 Core did for these records. Records written from v2 on are already unambiguous.
        if (document.SchemaVersion < 2 &&
            app.SourceState is { } source &&
            !string.IsNullOrWhiteSpace(source.LocalOverridePath) &&
            string.IsNullOrWhiteSpace(source.OverrideCommit) &&
            !string.IsNullOrWhiteSpace(source.Commit))
        {
            app = app with { SourceState = source with { Commit = null, OverrideCommit = source.Commit } };
        }

        return NormalizeSourcePermissions(app);
    }

    private static async Task<AppRecord> HydrateAppUiAsync(AppRecord app, string appRoot, CancellationToken cancellationToken)
    {
        // Lazily backfill display metadata from the reviewed manifest copy for records installed before
        // it was persisted. Gate on Ui only (as before CatalogMetadata existed): Ui is set for every app
        // that declares a `ui` block, so the common case skips the manifest read. CatalogMetadata is
        // backfilled opportunistically in that same read — gating on it too would force a manifest re-read
        // on every list/get for the many apps that legitimately declare no catalogMetadata. New/updated
        // records get both set directly by BuildAppRecord (and the live reconcile), so they never reach
        // here. This projection is not persisted, so a flag would not spare legacy records the read.
        if (app.Ui is not null)
        {
            return app;
        }

        var manifestPath = ResolveExistingManifestPath(app.ManifestPath, appRoot);
        if (manifestPath is null)
        {
            return app;
        }

        try
        {
            var manifest = await JsonStorage.ReadAsync<RuntimeAppManifest>(manifestPath, cancellationToken);
            var ui = app.Ui ?? AppUiContract.FromManifest(manifest?.Ui);
            var catalogMetadata = app.CatalogMetadata ?? AppCatalogMetadataContract.FromManifest(manifest?.CatalogMetadata);
            return ui == app.Ui && catalogMetadata == app.CatalogMetadata
                ? app
                : app with { Ui = ui, CatalogMetadata = catalogMetadata };
        }
        catch (IOException)
        {
            return app;
        }
        catch (System.Text.Json.JsonException)
        {
            return app;
        }
        catch (UnauthorizedAccessException)
        {
            return app;
        }
    }

    private static string? ResolveExistingManifestPath(string? manifestPath, string appRoot)
    {
        if (!string.IsNullOrWhiteSpace(manifestPath) && File.Exists(manifestPath))
        {
            return manifestPath;
        }

        var localCopy = Path.Combine(appRoot, "manifest.json");
        return File.Exists(localCopy) ? localCopy : null;
    }
}

internal sealed record AppStateDocument(int SchemaVersion, AppRecord App);

// Operator-configured state retained across an uninstall that keeps app data, so a later reinstall
// restores it instead of resetting to manifest defaults. Written to apps/<id>/retained-config.json
// by RemoveAsync and consumed by InstallAsync. Kept data carries settings (including secrets),
// mounts and autostart. Kept local source carries only its provenance when data is deleted.
internal sealed record RetainedAppConfig(
    int SchemaVersion,
    IReadOnlyDictionary<string, AppSettingValue> Settings,
    IReadOnlyList<AppMountBinding> Mounts,
    bool? Autostart,
    AppSourceState? LocalSource = null,
    StorageGroupLayout? StorageLayout = null,
    bool RuntimeRemoved = false,
    // Legacy RuntimeRemoved also covers best-effort Docker removal. Only verified local-only
    // shutdown can stand in for a live container inventory during retained folder cleanup.
    bool VerifiedLocalRemoval = false);

internal sealed record AgentPermissionContinuity(string Revision, string Epoch);

// Only an additive review can bind the prior runtime approval to the new permission revision.
internal sealed record DevelopmentPermissionScope(string[] Grants, string Revision, string? ConsentDigest);

internal sealed record AppRecord(
    string Id,
    string DisplayName,
    string? Description,
    string Version,
    string Kind,
    bool System,
    string Source,
    string? ManifestPath,
    string? ManifestUrl,
    string? SelectedRuntime,
    string OperationStatus,
    string RuntimeState,
    string? LastOperation,
    string? LastError,
    IReadOnlyList<string> Capabilities,
    IReadOnlyDictionary<string, AppSettingValue> Settings,
    IReadOnlyList<AppStorageMapping> StorageMappings,
    IReadOnlyList<AppDependencyContract> Dependencies,
    IReadOnlyList<AppEndpointContract> Endpoints,
    DateTimeOffset InstalledAt,
    DateTimeOffset UpdatedAt,
    AppSourceState? SourceState = null,
    AppUiContract? Ui = null,
    bool? Autostart = null,
    IReadOnlyList<AppRuntimeProfileSummary>? RuntimeProfiles = null,
    IReadOnlyList<AppMountSlot>? MountSlots = null,
    IReadOnlyList<AppMountBinding>? Mounts = null,
    // The operator's original local manifest source (file or directory) captured at install,
    // set only for non-URL installs. Lets a folder-installed app re-read its source folder on
    // update instead of the stale internal copy (app.ManifestPath). See CreateUpdatePlanAsync.
    string? InstallManifestPath = null,
    // Compiled-artifact run-locks keyed by service key (docker image services only). Resolved at
    // install/update/first-start (tag -> digest) and run on restart so the declared version stays
    // truthful. Null/absent = not yet resolved; lazily backfilled on next start (TOFU). Additive and
    // nullable, so no AppStateDocument.SchemaVersion bump is needed (A3/A9).
    IReadOnlyDictionary<string, ArtifactLock>? ArtifactLocks = null,
    // Pull/lock policy for compiled artifacts. Only "pinned" exists: the locked digest runs and a
    // reviewed update advances it. Null = pinned; a legacy persisted "rolling" is surfaced as pinned.
    // Operator-set via configure; the single source of truth (pullPolicy is gone, A8).
    string? UpdatePolicy = null,
    // Set when a live source app's operator folder manifest failed validation on the last start (2b):
    // Core kept running the last-good reviewed copy and surfaces the error so the operator sees the
    // broken edit. Null when the live manifest is valid or the app is not a live source app. Additive
    // and nullable, so no AppStateDocument.SchemaVersion bump is needed (R13/R14, A9).
    string? ManifestError = null,
    // The contract changes a live source app adopted at its last start (version/capability/mount/
    // endpoint/settings deltas vs the previous start), for operator awareness — informational, not a
    // gate (2b/R11/R12). Null/empty when nothing changed or the app is not a live source app.
    IReadOnlyList<string>? LiveChanges = null,
    // Optional marketplace/catalog display metadata (publisher, tags, screenshots, license, links, …),
    // captured from the manifest at install/update and re-read on each start for a live source app.
    // Display-only; never gates anything. Additive/nullable, so no AppStateDocument schema bump. See
    // runtime-app-marketplace.md ("Manifest Metadata Extensions", B5).
    AppCatalogMetadataContract? CatalogMetadata = null,
    // The app's declared agent skill, as a manifest-relative path, captured the same way and at the
    // same moments. Unlike the metadata above it is **not** display-only — it is prose an agent acts
    // on — which is why its path is validated at install rather than resolved leniently at read time.
    // Storing only the declaration: whether it reaches a model is a separate, operator-owned decision.
    // App-owned feeds.json used by generic feed lifecycle operations. Null for direct manifest/folder
    // installs. Stored independently of any discovery provider so updates keep working without it.
    string? FeedsUrl = null,
    // Selected feed id within FeedsUrl. ManifestUrl stores that feed's last resolved manifestRef.
    // Null means no feed is selected (including every direct install). Additive/nullable state.
    string? FollowedFeedId = null,
    // Install provenance: how this record came to exist. "distribution" marks apps installed (or
    // adopted) by the boot bootstrap from the release's distribution list — uninstalling such an app
    // records enabled=false in bootstrap choices so the next boot does not resurrect it. Null means a
    // user/operator install. Ownership bookkeeping, not privilege (see docs/features/removable-system-apps/);
    // additive/nullable, so no AppStateDocument schema bump.
    string? InstallOrigin = null,
    // Platform capability slots this app fulfills, from the manifest's top-level `provides` (distinct
    // from Capabilities, which is the UI action list, and from per-service Linux `--cap-add`). Core
    // keys start-time provisioning and start ordering off these — e.g. an "otlp-collector" provider is
    // provisioned with its Core-owned config and started before OTLP consumers, regardless of app id
    // or how it was installed (see PlatformCapabilities). Additive/nullable, no schema bump.
    IReadOnlyList<string>? Provides = null,
    // Service-scoped host-port reservations (install-time port reservations). Null on legacy records and
    // backfilled by the boot migration (PortAssignmentMigration); once populated, the reservation — not
    // the endpoint URL — is the durable source of a service's assigned port. Additive/nullable, so no
    // AppStateDocument schema bump. See docs/features/automatic-runtime-app-ports/feature.md.
    IReadOnlyList<AppPortAssignment>? PortAssignments = null,
    // Platform interfaces this app exposes for discovery (top-level `interfaces`, keyed by interface
    // name — e.g. "assistant"), normalized from the manifest at install/update and re-read on each
    // start for a live source app. Additive/nullable, so no AppStateDocument schema bump. See
    // docs/features/ai-agent-bridge/feature.md, "Manifest Interfaces And Registry".
    IReadOnlyDictionary<string, IReadOnlyList<AppInterfaceContract>>? Interfaces = null,
    // The platform version of the Core build that last ran the manifest→record projections
    // (CoreLifecycleService.ApplyManifestProjections) for this record. A record written by a different
    // Core build may silently lack manifest sections that build did not parse (e.g. `interfaces` under
    // a pre-0.74 Core), so the boot backfill re-projects from the reviewed manifest copy whenever this
    // stamp differs from the running build — see BackfillManifestProjectionsAsync. Null on legacy
    // records, which therefore backfill once. Additive/nullable, so no AppStateDocument schema bump.
    string? NormalizedBy = null,
    // See AppHealthSummary. Additive and nullable: no AppStateDocument schema bump.
    AppHealthSummary? Health = null,
    AppUpdateProgress? UpdateProgress = null,
    // Private start-time settings/mount digest; retained across Core restarts, never sent in summaries.
    string? AppliedConfigurationHash = null,
    IReadOnlyList<string>? GrantedCorePermissions = null,
    IReadOnlyList<string>? ConfirmedRoles = null,
    PrivateSourceAccess? PrivateSources = null,
    IReadOnlyList<string>? RequiredCorePermissions = null,
    IReadOnlyList<string>? OptionalCorePermissions = null,
    string? PermissionRevision = null,
    string? AppliedBrowserOrigin = null,
    // Host paths retained by a runtime until a verified stop or complete fresh start replaces them.
    IReadOnlyList<string>? ActiveMountPaths = null,
    IReadOnlyList<string>? ActiveSourcePaths = null,
    AppLaunchProgress? LaunchProgress = null,
    string? AppliedSourceManifestDigest = null,
    string? DevModeId = null,
    DependencyStartIntent? DependencyStart = null,
    string? DependencyStopVersion = null,
    bool DependencyBorrowedStart = false,
    string? UpdateSourceRevision = null,
    StorageGroupLayout? StorageGroups = null,
    SettingsBackupPolicy? Backup = null)
{
    // Only an optional-grant edit can carry an epoch forward. Any other revision
    // change (including a rollback or an older Core writing the file) breaks it.
    public AgentPermissionContinuity? AgentContinuity { get; init; }
    // Permission-only reviews commit the temporary subset with the effective grants.
    // Package Return drops this scope even if the package requests the same permissions.
    public DevelopmentPermissionScope? DevelopmentPermissions { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public string? AgentExecutionEpoch => AgentContinuity is { } link && link.Revision == PermissionRevision
        ? link.Epoch : PermissionRevision;

    [System.Text.Json.Serialization.JsonIgnore]
    public string BrowserOriginScope { get; init; } = "";

    // Projected from a dedicated app-owned catalog. Lifecycle writes of state.json cannot overwrite it.
    [System.Text.Json.Serialization.JsonIgnore]
    public NamedProviderCatalog? NamedProviders { get; init; }
    [System.Text.Json.Serialization.JsonIgnore]
    public bool NamedCatalogUnreadable { get; init; }
}

// Last observed update stage, retained through completion for reconnecting clients.
internal sealed record AppUpdateProgress(string Stage, DateTimeOffset ChangedAt, string? Service = null);

// Well-known InstallOrigin values. Null on the record means a user/operator install; only the
// distribution bootstrap stamps an explicit origin today.
internal static class AppInstallOrigins
{
    public const string Distribution = "distribution";
}

// Persistent, service-scoped host-port reservation (install-time port reservations). The
// reservation — not the endpoint URL — is the durable source of an assigned host port;
// AppEndpointContract.Url becomes a projection of it. Identity is (Service, PortKey, Transport,
// BindScope): the numeric HostPort alone is insufficient because tcp and udp are distinct collision
// domains and a host / host-network bind is broader than a loopback one. Additive/nullable on AppRecord,
// so older state.json deserializes with PortAssignments = null and is migrated before first lifecycle use
// (no AppStateDocument schema bump). See docs/features/automatic-runtime-app-ports/feature.md.
internal sealed record AppPortAssignment(
    string Service,
    string PortKey,
    int HostPort,
    string Transport,
    string BindScope,
    string Source,
    bool Remappable,
    DateTimeOffset AssignedAt);

// Network transport of a port assignment. TCP and UDP occupy distinct collision domains and may share a
// number, so the transport is part of the assignment identity.
internal static class AppPortTransports
{
    public const string Tcp = "tcp";
    public const string Udp = "udp";
}

// Bind scope of a port assignment. `loopback` is an ordinary published HTTP port; `host` binds the host
// interface more broadly (raw L4); `host-network` is a fixed container port in the host network namespace
// that cannot be remapped. A broader scope conflicts with any narrower assignment on the same transport/port.
internal static class AppPortBindScopes
{
    public const string Loopback = "loopback";
    public const string Host = "host";
    public const string HostNetwork = "host-network";
}

// Origin of a port assignment. `automatic` is an OS-selected dynamic port; `manifest` is an explicit
// localPort/hostPort; `operator` is a HOSTY_PORT_* override; `host-network` is a fixed host-namespace port.
// Only `automatic` assignments are remappable.
internal static class AppPortSources
{
    public const string Automatic = "automatic";
    public const string Manifest = "manifest";
    public const string Operator = "operator";
    public const string HostNetwork = "host-network";
}

// The persisted AppRecord.RuntimeState vocabulary, plus the three predicates callers actually mean.
//
// Before the intermediate states existed every call site asked its question as `== "running"` or
// `!= "running"`, and those are three different questions that only coincided while the vocabulary was
// binary. Keeping them apart is the whole point of this type: `!IsUp` is NOT `IsIdle`, and a gate that
// means "only when nothing is happening" silently widens to include an app mid-transition if it is
// written as the negation of `IsUp`. See docs/features/app-lifecycle-states/feature.md.
internal static class AppRuntimeStates
{
    /// <summary>Up and serving traffic.</summary>
    public const string Running = "running";

    /// <summary>A start is in flight: nothing is listening yet, and the record is not terminal.</summary>
    public const string Starting = "starting";

    /// <summary>A stop is in flight: the runtime may still hold ports, and the record is not terminal.</summary>
    public const string Stopping = "stopping";

    /// <summary>Down, and nothing is operating on it.</summary>
    public const string Stopped = "stopped";

    /// <summary>A requested start is deferred until required providers are ready; Stop cancels it.</summary>
    public const string Waiting = "waiting";

    /// <summary>Observed but not classifiable — e.g. a partial multi-service outage.</summary>
    public const string Unknown = "unknown";

    /// <summary>May traffic reach it? Only a fully started app qualifies.</summary>
    public static bool IsUp(string? state) => string.Equals(state, Running, StringComparison.Ordinal);

    /// <summary>Is a lifecycle verb mid-flight, so the app must not be disturbed and its own resources are not free?</summary>
    public static bool IsBusy(string? state)
        => string.Equals(state, Starting, StringComparison.Ordinal) ||
            string.Equals(state, Stopping, StringComparison.Ordinal);

    /// <summary>
    /// Is it safe to do something destructive (restore a backup over its data, say)? Deliberately the
    /// narrowest predicate: `stopped` only. Writing this as `!IsUp` is the bug this type exists to
    /// prevent — that spelling also admits an app that is still shutting down.
    /// </summary>
    public static bool IsIdle(string? state) => string.Equals(state, Stopped, StringComparison.Ordinal);
}

// Endpoint availability, projected onto AppSummary endpoints only (never persisted, like PublicOrigin).
// `assigned` — a durable target (a port assignment or an already-resolved URL) exists but the owning
// service is stopped; `running` — the service is up; `unavailable` — the persisted target failed
// preflight/binding. Null only when the endpoint has neither an assignment nor a resolved URL.
// A non-null Url alone no longer implies reachability.
internal static class EndpointAvailability
{
    public const string Assigned = "assigned";
    public const string Running = "running";
    public const string Unavailable = "unavailable";
}

// The resolved immutable identity of a compiled artifact (per service), advanced only by a reviewed
// update for a pinned app. `Kind` is "image" (registry image) in v1; the bundle/source fields are
// reserved for prebuilt/source kinds (out of phase 2a). For an image: `ImageDigest` is the locked
// `sha256:...` and `ResolvedFromRef` the `repository:tag` it was resolved from. See A3.
internal sealed record ArtifactLock(
    string Kind,
    string? ImageDigest,
    string? ResolvedFromRef,
    string? BundleHash,
    string? Commit,
    DateTimeOffset ResolvedAt);

// Label/Description are optional manifest-derived presentation metadata (like Type/Secret/Required),
// denormalized here and refreshed from the manifest on each BuildAppRecord. Additive and nullable, so
// old persisted state deserializes fine (missing => null) with no AppStateDocument schema bump.
internal sealed record AppSettingValue(string Key, string Type, string? Value, bool Secret, bool Required = false, string? Label = null, string? Description = null);

internal sealed record AppStorageMapping(string Key, string HostPath, string TargetPath, bool ReadOnly);

// External host-path mount slot declared by the manifest, denormalized onto the app record
// (like AppRuntimeProfileSummary) so the API can describe slots without re-loading the manifest.
internal sealed record AppMountSlot(string Key, string Mode, bool Multiple, bool Required, string? Service, string Kind = "host-path");

// Operator-configured binding of a host path into a declared mount slot. The container path
// is derived deterministically from the operator-chosen Label (`/mnt/{Key}/{Label}`) so it is
// stable across sibling add/remove. Read-only/-write comes from the slot's Mode, not stored here.
// When GlobalMountName is set the binding references a shared-mounts library entry: Label equals the
// entry name and HostPath is a display cache re-resolved live from the library at start (see
// GlobalMountStore). Additive/nullable, so no AppStateDocument schema bump (cf. ArtifactLocks).
internal sealed record AppMountBinding(string Key, string Label, string HostPath, string? GlobalMountName = null);

internal sealed record AppDependencyContract(
    string AppId,
    string? Version,
    bool Required,
    IReadOnlyList<AppDependencyEndpointContract> Endpoints);

// A wired endpoint of a cross-app dependency: the dependency app's endpoint key, and the env alias
// it is injected under (HOSTY_DEPENDENCY_{ALIAS}_URL) in the dependent app.
internal sealed record AppDependencyEndpointContract(string EndpointKey, string Alias);

// One declared dependency with its state resolved against the installed set: state, never a verdict.
// Clients decide what is worth warning about (a required dependency that is down is an error; an
// optional one is a warning; an optional one that was never installed is neither) — see
// docs/features/cross-app-dependencies/feature.md. Attached by the lifecycle service, which owns the
// projection, because the record alone cannot know anything about the OTHER app.
// `Running` is the provider's lifecycle fact and stays exactly that. `Healthy` is whether the
// endpoints this dependency consumes answer — each read from the provider's service that owns it,
// never from the provider's app-level fold, so a dead sidecar there does not read as an outage here.
// `Ready` is the computed pair (`Running && Healthy`): what a dependent should wait on
// (app-readiness), and not a third independently written axis.
internal sealed record AppDependencySummary(
    string AppId,
    string? Version,
    bool Required,
    bool Installed,
    bool Running,
    IReadOnlyList<AppDependencyEndpointSummary> Endpoints,
    bool Healthy = false,
    bool Ready = false);

// A wired endpoint of a dependency plus whether it currently resolves to a URL. Unresolved means the
// consumer's HOSTY_DEPENDENCY_{ALIAS}_URL is silently skipped at injection — usually a typo'd key.
// Always false while the dependency is not installed.
internal sealed record AppDependencyEndpointSummary(string EndpointKey, string Alias, bool Resolved);

// The app's health as Core last observed it, persisted on the record so the list path can carry it
// without probing (core-read-path-caching removed probes from reads on purpose). `Status` is the
// per-app fold — healthy / starting / degraded / unhealthy / stopped / unknown — and it exists for the
// badge only; a consumer that needs to know whether an *endpoint* answers reads the service that owns
// it, never the fold, or a dead sidecar would close a working endpoint. Written by the start verb
// (its readiness wait) and by the supervisor's observation; cleared by stop, failed start, removal
// and install, so it is meaningful only while the app is up. See docs/features/app-readiness/.
internal sealed record AppHealthSummary(
    string Status,
    IReadOnlyList<AppServiceHealthSummary> Services,
    DateTimeOffset ObservedAt);

// One service's liveness (`running` / `exited` / `stopped`) and probe result (`healthy` /
// `unhealthy` / `starting`, or null when nothing probes it — a service with no published endpoint
// and no declared healthcheck, which reads as ready the moment its process is alive).
internal sealed record AppServiceHealthSummary(string Service, string Status, string? Health);

internal sealed record AppEndpointContract(
    string Key,
    string Protocol,
    string? Url,
    bool Public,
    string? Service = null,
    string? Port = null,
    string? PublicOrigin = null,
    // Availability projected on summaries only (assigned/running/unavailable); left null in the persisted
    // record and attached in AppSummary.From, exactly like PublicOrigin. See EndpointAvailability.
    string? Availability = null,
    string? BrowserOrigin = null,
    string? LocalOrigin = null, string? LocalName = null, string? LocalSuffix = null, string? LocalDefaultOrigin = null);

internal sealed record AppRuntimeProfileSummary(string Key, string Type, bool Default, bool Development = false);

internal sealed record AppSourceState(
    string? Type,
    string? Repository,
    string? ResolvedRef,
    string? Commit,
    string? ManagedCheckoutPath,
    string? LocalOverridePath,
    DateTimeOffset? UpdatedAt,
    // The manifest's directory relative to the source repository root (e.g. "apps/shell"), or null when
    // the manifest sits at the root. The source root — an override folder or the managed checkout — is
    // the repo root by convention (the runtime resolves each service's workingDirectory against it), so
    // Core reads the live manifest from <sourceRoot>/<ManifestSubpath>/manifest.json for a monorepo app.
    // Captured at install; additive/nullable so older records read back as null (manifest-at-root).
    string? ManifestSubpath = null,
    // The commit the override folder was at when it was configured — display only, and deliberately a
    // field of its own. It used to be written to `Commit`, which made that field mean two different
    // things (the reviewed pin, or whatever an operator folder happened to be at) and forced the pinned
    // start path to distrust it: a reviewed update's commit was discarded on the very next start of any
    // app that had an override. Additive/nullable; older records read back as null.
    string? OverrideCommit = null,
    IReadOnlyList<string>? InspectionPaths = null,
    LocalSourceRemote? Remote = null);

internal sealed record AppUiContract(
    string? Category,
    string? Icon,
    string? EndpointKey,
    string EntryPath,
    IReadOnlyList<AppNavigationContract> Navigation,
    // Placed surfaces beyond the sidebar. Additive and nullable, so records written before
    // app-ui-surfaces read back as "declares neither" rather than failing to load.
    AppSurfaceContract? Settings = null,
    IReadOnlyList<AppSurfaceContract>? Panels = null)
{
    public static AppUiContract? FromManifest(RuntimeAppUiManifest? ui)
    {
        if (ui is null)
        {
            return null;
        }

        var entry = ResolveEntrypoint(ui);
        var navigation = ui.Navigation
            .Select(item =>
            {
                var path = NormalizePath(string.IsNullOrWhiteSpace(item.Path) ? entry.Path : item.Path);
                var label = string.IsNullOrWhiteSpace(item.Label) ? path : item.Label.Trim();
                var endpointKey = FirstNonBlank(item.Endpoint, item.PortKey, entry.EndpointKey);
                return new AppNavigationContract(label, path, endpointKey, NullIfBlank(item.IconAsset), item.FeedbackReview, item.WorkspaceReview);
            })
            .ToArray();

        return new AppUiContract(
            Category: NullIfBlank(ui.Category),
            Icon: NullIfBlank(ui.Icon),
            EndpointKey: entry.EndpointKey,
            EntryPath: entry.Path,
            Navigation: navigation,
            Settings: ReadSurface(ui.Settings, entry),
            Panels: ui.Panels.Select(panel => ReadSurface(panel, entry)!).ToArray());
    }

    /// <summary>
    /// Normalizes one declared surface, falling back to the entrypoint's endpoint the same way a
    /// navigation item does — an app serving everything from one endpoint says so once.
    /// </summary>
    private static AppSurfaceContract? ReadSurface(RuntimeAppUiSurfaceManifest? surface, UiEntrypoint entry)
        => surface is null
            ? null
            : new AppSurfaceContract(
                Path: NormalizePath(surface.Path),
                EndpointKey: FirstNonBlank(surface.Endpoint, surface.PortKey, entry.EndpointKey),
                Label: NullIfBlank(surface.Label),
                Icon: NullIfBlank(surface.Icon),
                Id: surface.Id, FeedbackComposer: surface.FeedbackComposer, AssistantKey: surface.AssistantKey);

    // Raw declared entrypoint (endpoint key + un-normalized path) shared with the strict system-app
    // manifest validation, which must see exactly what the author wrote before any normalization.
    internal static (string? EndpointKey, string? Path) ReadDeclaredEntrypoint(RuntimeAppUiManifest ui)
    {
        var endpointKey = NullIfBlank(ui.PortKey);
        var path = NullIfBlank(ui.Path);
        if (ui.Entrypoint is { } entrypoint)
        {
            if (entrypoint.ValueKind == System.Text.Json.JsonValueKind.String)
            {
                path ??= NullIfBlank(entrypoint.GetString());
            }
            else if (entrypoint.ValueKind == System.Text.Json.JsonValueKind.Object)
            {
                endpointKey ??= ReadString(entrypoint, "endpoint") ?? ReadString(entrypoint, "portKey");
                path ??= ReadString(entrypoint, "path");
            }
        }

        return (endpointKey, path);
    }

    private static UiEntrypoint ResolveEntrypoint(RuntimeAppUiManifest ui)
    {
        var (endpointKey, path) = ReadDeclaredEntrypoint(ui);
        return new UiEntrypoint(endpointKey, NormalizePath(path));
    }

    private static string? ReadString(System.Text.Json.JsonElement element, string propertyName)
        => element.TryGetProperty(propertyName, out var value) && value.ValueKind == System.Text.Json.JsonValueKind.String
            ? NullIfBlank(value.GetString())
            : null;

    private static string NormalizePath(string? path)
    {
        var trimmed = path?.Trim();
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            return "/";
        }

        return trimmed.StartsWith("/", StringComparison.Ordinal) ? trimmed : $"/{trimmed}";
    }

    private static string? FirstNonBlank(params string?[] values)
        => values.Select(NullIfBlank).FirstOrDefault(value => value is not null);

    private static string? NullIfBlank(string? value)
        => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    private sealed record UiEntrypoint(string? EndpointKey, string Path);
}

internal sealed record AppNavigationContract(string Label, string Path, string? EndpointKey, string? IconAsset = null, bool FeedbackReview = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool WorkspaceReview = false);

/// <summary>A settings or panel surface as declared, before its endpoint is resolved to a URL.</summary>
internal sealed record AppSurfaceContract(string Path, string? EndpointKey, string? Label, string? Icon = null, string? Id = null, bool FeedbackComposer = false, string? AssistantKey = null);

// Normalized platform-interface declarations (top-level `interfaces`), denormalized onto the app
// record and projected onto the summary so clients discover interface providers from the registry
// instead of re-reading manifests — e.g. Shell gates its assistant UI on an installed "assistant"
// provider. Names and declaration shapes are validated at manifest selection; normalization here
// only applies defaults (key "default", path "/").
internal sealed record AppInterfaceContract(string Key, string? EndpointKey, string Path, int? Version = null, IReadOnlyList<string>? Capabilities = null)
{
    public static IReadOnlyDictionary<string, IReadOnlyList<AppInterfaceContract>>? FromManifest(
        IReadOnlyDictionary<string, IReadOnlyList<RuntimeAppInterfaceManifest>> interfaces)
    {
        if (interfaces.Count == 0)
        {
            return null;
        }

        var result = new Dictionary<string, IReadOnlyList<AppInterfaceContract>>(StringComparer.Ordinal);
        foreach (var (name, declarations) in interfaces)
        {
            // Null entries are dropped, not dereferenced: this normalization also runs on raw manifest
            // reads (the boot backfill), where the stored copy may carry an `interfaces` section that
            // was written under a Core too old to shape-validate it — e.g. `"assistant": [null]`.
            var contracts = (declarations ?? [])
                .Where(declaration => declaration is not null)
                .Select(declaration => new AppInterfaceContract(
                    Key: string.IsNullOrWhiteSpace(declaration.Key) ? "default" : declaration.Key.Trim(),
                    EndpointKey: string.IsNullOrWhiteSpace(declaration.Endpoint) ? null : declaration.Endpoint.Trim(),
                    Path: NormalizeInterfacePath(declaration.Path),
                    Version: declaration.Version, Capabilities: declaration.Capabilities?.ToArray()))
                .ToArray();
            if (contracts.Length == 0)
            {
                continue;
            }

            result[name] = contracts;
        }

        return result.Count == 0 ? null : result;
    }

    private static string NormalizeInterfacePath(string? path)
    {
        var trimmed = path?.Trim();
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            return "/";
        }

        return trimmed.StartsWith("/", StringComparison.Ordinal) ? trimmed : $"/{trimmed}";
    }
}

// One declared interface endpoint resolved for clients: the declaration key, its path, and the
// ready-to-call URL on the app's resolved endpoint origin (null while the app has no endpoint URL
// yet, e.g. before its first start assigns ports).
// `Service` names the service the interface's endpoint belongs to, so a client that is about to
// call the interface (the MCP tool catalog) can gate on that service's health rather than on the app.
internal sealed record AppInterfaceSummary(string Key, string Path, string? Url, string? Service = null, int? Version = null, IReadOnlyList<string>? Capabilities = null);

// Normalized marketplace/catalog display metadata, denormalized onto the app record and surfaced on
// the summary (like AppUiContract). Normalization is best-effort and applied *after* the manifest
// deserializes — blanks are dropped and an all-empty block collapses to null. The block's *content*
// never fails runtime validation (it is outside it; see runtime-app-marketplace.md, B5), though the
// manifest as a whole must still be well-formed, deserializable JSON. Strict content checks (SPDX,
// category enum, shape) live in the catalog CI.
internal sealed record AppCatalogMetadataContract(
    AppPublisherContract? Publisher,
    string? Category,
    IReadOnlyList<string> Tags,
    string? Icon,
    IReadOnlyList<string> Screenshots,
    string? License,
    AppCatalogLinksContract? Links,
    string? Summary,
    string? Description,
    string? DescriptionFile,
    string? Changelog)
{
    public static AppCatalogMetadataContract? FromManifest(RuntimeAppCatalogMetadataManifest? metadata)
    {
        if (metadata is null)
        {
            return null;
        }

        var publisher = AppPublisherContract.FromManifest(metadata.Publisher);
        var links = AppCatalogLinksContract.FromManifest(metadata.Links);
        var contract = new AppCatalogMetadataContract(
            Publisher: publisher,
            Category: NullIfBlank(metadata.Category),
            Tags: NormalizeList(metadata.Tags),
            Icon: NullIfBlank(metadata.Icon),
            Screenshots: NormalizeList(metadata.Screenshots),
            License: NullIfBlank(metadata.License),
            Links: links,
            Summary: NullIfBlank(metadata.Summary),
            Description: NullIfBlank(metadata.Description),
            DescriptionFile: NullIfBlank(metadata.DescriptionFile),
            Changelog: NullIfBlank(metadata.Changelog));

        // A `catalogMetadata: {}` (or all-blank) block carries no information; collapse it to null so
        // summaries and persisted records do not accumulate empty noise.
        var isEmpty = contract.Publisher is null
            && contract.Category is null
            && contract.Tags.Count == 0
            && contract.Icon is null
            && contract.Screenshots.Count == 0
            && contract.License is null
            && contract.Links is null
            && contract.Summary is null
            && contract.Description is null
            && contract.DescriptionFile is null
            && contract.Changelog is null;
        return isEmpty ? null : contract;
    }

    internal static string? NullIfBlank(string? value)
        => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    // Trim, drop blanks, and de-duplicate (ordinal) while preserving first-seen order.
    internal static IReadOnlyList<string> NormalizeList(IReadOnlyList<string>? values)
    {
        if (values is null || values.Count == 0)
        {
            return [];
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var result = new List<string>(values.Count);
        foreach (var value in values)
        {
            var trimmed = NullIfBlank(value);
            if (trimmed is not null && seen.Add(trimmed))
            {
                result.Add(trimmed);
            }
        }

        return result;
    }
}

internal sealed record AppPublisherContract(string? Name, string? Url, string? Email)
{
    public static AppPublisherContract? FromManifest(RuntimeAppPublisherManifest? publisher)
    {
        if (publisher is null)
        {
            return null;
        }

        var name = AppCatalogMetadataContract.NullIfBlank(publisher.Name);
        var url = AppCatalogMetadataContract.NullIfBlank(publisher.Url);
        var email = AppCatalogMetadataContract.NullIfBlank(publisher.Email);
        return name is null && url is null && email is null ? null : new AppPublisherContract(name, url, email);
    }
}

internal sealed record AppCatalogLinksContract(string? Website, string? Docs, string? Support)
{
    public static AppCatalogLinksContract? FromManifest(RuntimeAppCatalogLinksManifest? links)
    {
        if (links is null)
        {
            return null;
        }

        var website = AppCatalogMetadataContract.NullIfBlank(links.Website);
        var docs = AppCatalogMetadataContract.NullIfBlank(links.Docs);
        var support = AppCatalogMetadataContract.NullIfBlank(links.Support);
        return website is null && docs is null && support is null
            ? null
            : new AppCatalogLinksContract(website, docs, support);
    }
}

internal sealed record AppSummary(
    string Id,
    string DisplayName,
    string? Description,
    string Version,
    string Kind,
    bool System,
    string Source,
    string? SelectedRuntime,
    bool Autostart,
    string OperationStatus,
    string RuntimeState,
    string? LastOperation,
    string? LastError,
    IReadOnlyList<string> Capabilities,
    IReadOnlyList<AppSettingSummary> Settings,
    IReadOnlyList<AppEndpointContract> Endpoints,
    IReadOnlyList<AppRuntimeProfileSummary> RuntimeProfiles,
    string? EntryPath,
    string? EmbeddedUrl,
    IReadOnlyList<AppNavigationSummary> Navigation,
    // Placed surfaces, resolved to embeddable URLs exactly as navigation entries are. Null when the
    // app declares none — Shell renders a Settings tab or a panel tab for precisely the apps that
    // asked for one, and discovers that here rather than by reading manifests.
    AppSurfaceSummary? SettingsSurface,
    IReadOnlyList<AppSurfaceSummary> PanelSurfaces,
    IReadOnlyList<AppMountSummary> Mounts,
    // Compiled-artifact run-locks per service (the running/locked image digest) and the effective
    // pull/lock policy (always "pinned"), for version legibility and lock badges on clients.
    string UpdatePolicy,
    IReadOnlyDictionary<string, ArtifactLock>? ArtifactLocks,
    // Set when the live source folder manifest was invalid on the last start and Core fell back to
    // the last-good copy; clients surface it as a non-blocking banner (2b, R14). Null otherwise.
    string? ManifestError,
    // Contract deltas a live source app adopted at its last start, for an informational "adopted"
    // breadcrumb on clients (2b/R11). Null/empty when nothing changed or the app is not live source.
    IReadOnlyList<string>? LiveChanges,
    // True when the selected runtime is a live source artifact owned by the operator (a source-kind
    // runtime - localCommand in v1 - re-read live from the operator's own folder). For these the
    // contract is adopted on restart and there is no reviewed-update path, so clients mark the runtime
    // "Live" and hide the Update affordance (runtime-app-marketplace.md). False for compiled runtimes
    // and for publisher/URL installs (whose contract is reviewed even when the code runs live).
    bool Live = false,
    // True when the app can run from a local source folder: a non-URL install that declares a
    // localCommand runtime profile. Broader than Live (which also requires a source to already exist) -
    // it gates the Shell's "Source" tab so an operator can point the app at a source before one is set.
    bool SupportsSource = false,
    // The operator-configured local source override folder (AppSourceState.LocalOverridePath), and the
    // Hosty-managed checkout folder for this app (AppSourceState.ManagedCheckoutPath). Null when not
    // configured. Surfaced so the Shell's Source tab can show/edit the current source without a
    // second round-trip. Additive/nullable; older clients ignore them.
    string? SourceOverridePath = null,
    string? SourceManagedPath = null,
    // The reviewed source pin (AppSourceState.Commit): the exact commit the installed build was
    // reviewed at, so a client can name the revision an app is currently running without opening its
    // Source tab. Null for apps with no source pin (image installs, or a source never resolved).
    // Additive/nullable; older clients ignore it.
    string? SourceCommit = null,
    // The folder a live source app actually runs from (the override folder, else the original external
    // folder install), or null when not live. Computed by the lifecycle service (needs the internal-path
    // guard), so it is passed in rather than derived here. Clients show it in the "Live" badge tooltip.
    string? SourceLivePath = null,
    // Optional marketplace/catalog display metadata (publisher, tags, screenshots, license, links, …)
    // for storefront cards and the app-detail view. Null when the manifest declares none. Additive.
    AppCatalogMetadataContract? CatalogMetadata = null,
    // Resolved, ready-to-render URLs for the app's manifest-declared display assets (manifest-level app
    // assets). A relative icon/descriptionFile becomes a Core asset-endpoint URL served from the app's
    // folder (`/api/apps/{id}/assets/{path}?v=<version>`); an absolute https icon passes through. Null
    // when the manifest declares none. Clients render `<img src=iconUrl>` (fallback to the Lucide
    // `ui.icon`) and fetch the markdown description from descriptionUrl. Additive/nullable.
    string? IconUrl = null,
    string? DescriptionUrl = null,
    // The app's declared agent skill, resolved to the same asset endpoint. Non-null means *declared*,
    // never *enabled*: whether it reaches a model is the operator's per-app decision, and a client
    // must not read a URL here as permission. Additive/nullable.
    // Generic app-owned feed source and selected feed. Null for direct installs.
    string? FeedsUrl = null,
    string? FollowedFeedId = null,
    // Last-known update-availability verdict (plan-first updates): written by the fleet sweep and by
    // any successful plan build, reset by a successful apply. Null until a check has run for this
    // app. Attached by the lifecycle service, which owns the projection. Additive/nullable.
    AppUpdateAvailability? UpdateCheck = null,
    // Declared cross-app dependencies resolved against the installed set, so clients can surface a
    // missing or stopped provider as app state instead of a notification. Null when the app declares
    // none — the same "absent means nothing to say" shape as UpdateCheck, so a client never has to
    // distinguish an empty list from an older Core that predates this field. Attached by the lifecycle
    // service (it needs the other apps' records). Additive/nullable.
    IReadOnlyList<AppDependencySummary>? Dependencies = null,
    // Platform interfaces the app exposes (top-level `interfaces`), each declaration resolved to a
    // ready-to-call URL where possible, so a client can gate a feature on an installed provider —
    // e.g. Shell shows its assistant UI only when a running app declares "assistant". Null when the
    // manifest declares none. Additive/nullable.
    IReadOnlyDictionary<string, IReadOnlyList<AppInterfaceSummary>>? Interfaces = null,
    // The app's last-observed health (see AppHealthSummary); null until the first start or observation.
    AppHealthSummary? Health = null,
    // Manifest ui.icon name for clients to use when no display image is available.
    string? Icon = null,
    AppUpdateProgress? UpdateProgress = null,
    bool RestartRequired = false,
    // Persisted administrator grants, never inferred from the current source manifest.
    IReadOnlyList<string>? GrantedCorePermissions = null,
    IReadOnlyList<string>? ConfirmedRoles = null,
    string? EntryEndpoint = null,
    IReadOnlyList<string>? RequiredCorePermissions = null,
    IReadOnlyList<string>? OptionalCorePermissions = null,
    AppPermissionObservation? PermissionState = null,
    // Effective launch requirements, derived by Core from the installed contract and current
    // values/shared mounts. Presence only; secret values and host paths never appear here.
    AppConfigurationReadiness? ConfigurationReadiness = null,
    string? InstallationId = null,
    UiFramePolicy? FramePolicy = null,
    AppLaunchProgress? LaunchProgress = null,
    AppDevelopmentStatus? Development = null,
    AppDevSummary? DevMode = null,
    AppBackupScope? BackupCoverage = null, bool SupportsAppReset = false)
{
    public static AppSummary From(
        AppRecord app,
        IReadOnlyList<AppRuntimeProfileSummary>? runtimeProfiles = null,
        bool live = false,
        string? liveSourcePath = null)
    {
        var ui = app.Ui;
        var endpoints = AttachAvailability(AttachPublicOrigins(app.Endpoints, app.Settings).Select(e => e with { BrowserOrigin = LocalBrowserOrigins.App(app, e), LocalOrigin = LocalBrowserOrigins.Local(app, e), LocalName = LocalBrowserOrigins.Name(app, e), LocalSuffix = LocalBrowserOrigins.Site(app.BrowserOriginScope), LocalDefaultOrigin = LocalBrowserOrigins.DefaultLocal(app, e) }).ToArray(), app);
        var profiles = runtimeProfiles ?? app.RuntimeProfiles ?? [];
        // The UI entry URL is only meaningful when the app declares a `ui` section. A headless
        // app (e.g. a backend service that exposes only a control endpoint for other apps to
        // consume) must not be treated as openable just because it has an HTTP endpoint, so we
        // never fall back to an arbitrary endpoint here.
        var entryUrl = ui is null
            ? null
            : BuildUiUrl(ResolveEndpointUrl(endpoints, ui.EndpointKey), ui.EntryPath);
        // A live source app re-vendors display assets on every adopted start/restart without a version
        // bump, so its asset URLs carry no version buster: an un-busted URL is served no-cache and
        // revalidated against the ETag, so an edited icon reaches the browser after a restart. A locked
        // app keeps the immutable version-busted URL.
        var assetVersion = live ? null : app.Version;
        var navigation = ui?.Navigation
            .Select(item =>
            {
                var key = item.EndpointKey ?? ui.EndpointKey;
                var declared = item.WorkspaceReview ? ResolveDeclaredEndpoint(endpoints, key) : null;
                var workspaceReview = item.WorkspaceReview && UiSurfaceRoutes.Valid(item.Path)
                    && declared is { Public: true, Protocol: "http" or "https" };
                var endpoint = workspaceReview ? declared : ResolveEndpoint(endpoints, key);
                var origin = ResolveEndpointOpenUrl(endpoint);
                var url = workspaceReview && Uri.TryCreate(origin, UriKind.Absolute, out var basis)
                    ? new Uri(basis, item.Path).AbsoluteUri
                    : BuildUiUrl(origin, item.Path);
                return new AppNavigationSummary(
                    Label: item.Label,
                    Path: item.Path,
                    EntryPath: item.Path,
                    EmbeddedUrl: url,
                    IconUrl: ResolveAssetUrl(item.IconAsset, app.Id, assetVersion),
                    Service: endpoint?.Service,
                    Endpoint: endpoint?.Key,
                    WorkspaceReview: workspaceReview);
            })
            .ToArray() ?? [];

        // A surface with no reachable endpoint yields no URL, which is how a stopped app's tab knows
        // to say so instead of embedding nothing.
        AppSurfaceSummary? Surface(AppSurfaceContract? surface, bool settings = false)
        {
            if (surface is null) return null;
            var endpoint = ResolveEndpoint(endpoints, surface.EndpointKey ?? ui!.EndpointKey);
            var origin = ResolveEndpointOpenUrl(endpoint);
            // Settings may target a tab or section through the route's query or fragment.
            var url = settings && UiSurfaceRoutes.Valid(surface.Path) && Uri.TryCreate(origin, UriKind.Absolute, out var basis)
                ? new Uri(basis, surface.Path).AbsoluteUri
                : BuildUiUrl(origin, surface.Path);
            return new AppSurfaceSummary(Label: surface.Label ?? app.DisplayName, Path: surface.Path,
                EmbeddedUrl: url, Service: endpoint?.Service, Icon: surface.Icon, Endpoint: endpoint?.Key);
        }

        var settingsSurface = Surface(ui?.Settings, settings: true);
        var panelSurfaces = (ui?.Panels ?? [])
            .Select(panel =>
            {
                var surface = Surface(panel)!;
                return surface with { PanelId = PanelIdentity.Resolve(panel, surface.Endpoint), FeedbackComposer = panel.FeedbackComposer, AssistantKey = panel.AssistantKey };
            })
            .DistinctBy(panel => panel.PanelId, StringComparer.Ordinal)
            .ToArray();

        // Source settings remain available for any source-capable profile, including reviewed ones.
        // Every validated development profile contains at least one editable source service.
        var supportsSource = profiles.Any(profile => profile.Development || string.Equals(profile.Type, "localCommand", StringComparison.Ordinal));

        return new(
            app.Id,
            app.DisplayName,
            app.Description,
            app.Version,
            app.Kind,
            app.System,
            app.Source,
            app.SelectedRuntime,
            app.Autostart ?? true,
            app.OperationStatus,
            app.RuntimeState,
            app.LastOperation,
            app.LastError,
            app.Capabilities,
            BuildSettingSummaries(app.Settings.Where(pair => !CoreLifecycleService.IsRetiredNativePreference(app.Id, pair.Key)).ToDictionary(pair => pair.Key, pair => pair.Value), app.Endpoints),
            endpoints,
            profiles,
            ui?.EntryPath,
            entryUrl,
            navigation,
            settingsSurface,
            panelSurfaces,
            BuildMountSummaries(app.MountSlots, app.Mounts),
            DockerRuntimeAdapter.ResolveUpdatePolicy(app.UpdatePolicy),
            app.ArtifactLocks,
            app.ManifestError,
            app.LiveChanges,
            live,
            supportsSource,
            app.SourceState?.LocalOverridePath,
            app.SourceState?.ManagedCheckoutPath,
            app.SourceState?.Commit,
            liveSourcePath,
            app.CatalogMetadata,
            ResolveIconUrl(app.CatalogMetadata?.Icon, app.Id, assetVersion),
            ResolveAssetUrl(app.CatalogMetadata?.DescriptionFile, app.Id, assetVersion),
            app.FeedsUrl,
            app.FollowedFeedId,
            Interfaces: BuildInterfaceSummaries(app.Interfaces, endpoints),
            Health: app.Health,
            Icon: app.Ui?.Icon,
            GrantedCorePermissions: app.GrantedCorePermissions ?? [],
            ConfirmedRoles: app.ConfirmedRoles ?? [],
            EntryEndpoint: ui is null ? null : ResolveEndpoint(endpoints, ui.EndpointKey)?.Key,
            RequiredCorePermissions: app.RequiredCorePermissions ?? app.GrantedCorePermissions ?? [],
            OptionalCorePermissions: app.OptionalCorePermissions ?? [],
            InstallationId: PanelIdentity.Installation(app),
            FramePolicy: UiFramePolicy.From(app),
            BackupCoverage: AppBackupScope.For(app.Backup, app.StorageGroups),
            SupportsAppReset: SingleAppReset.Enabled && app.StorageGroups?.Reset == "private-state-v1");
    }

    internal static IReadOnlyDictionary<string, IReadOnlyList<AppInterfaceSummary>>? BuildInterfaceSummaries(
        IReadOnlyDictionary<string, IReadOnlyList<AppInterfaceContract>>? interfaces,
        IReadOnlyList<AppEndpointContract> endpoints,
        bool useTransportUrls = false)
    {
        if (interfaces is null || interfaces.Count == 0)
        {
            return null;
        }

        var result = new Dictionary<string, IReadOnlyList<AppInterfaceSummary>>(StringComparer.Ordinal);
        foreach (var (name, declarations) in interfaces)
        {
            result[name] = declarations
                .Select(declaration =>
                {
                    var endpoint = name == PlatformCapabilities.StorageMaintenance || declaration.Capabilities?.Contains(NamedProviderImplementations.Capability) == true
                        ? ResolveDeclaredEndpoint(endpoints, declaration.EndpointKey) : ResolveEndpoint(endpoints, declaration.EndpointKey);
                    return new AppInterfaceSummary(
                        declaration.Key,
                        declaration.Path,
                        BuildUiUrl(useTransportUrls ? endpoint?.Url : ResolveEndpointOpenUrl(endpoint), declaration.Path),
                        endpoint?.Service, declaration.Version, declaration.Capabilities);
                })
                .ToArray();
        }

        return result;
    }

    // A manifest-declared icon is either an absolute https URL (passed through) or a manifest-relative
    // path served from the app's folder by the asset endpoint. Returns null when no icon is declared.
    private static string? ResolveIconUrl(string? icon, string appId, string? version)
        => string.IsNullOrWhiteSpace(icon) || IsAbsoluteHttpUrl(icon)
            ? AppCatalogMetadataContract.NullIfBlank(icon)
            : ResolveAssetUrl(icon, appId, version);

    // Build the Core asset-endpoint URL for a manifest-relative asset path, per-segment escaped and
    // cache-busted by the app version (which bumps whenever the vendored assets change). A null version
    // omits the buster — the endpoint serves un-busted URLs no-cache with an ETag, which a live source
    // app needs so re-vendored edits reach the browser without a version bump. Returns null for a blank,
    // absolute, or otherwise unclean ref (empty/./.././':'/'%' segment) so AppSummary only ever emits a
    // URL the endpoint can actually serve — the same normalization the vendor uses, so the emitted URL
    // matches the path the asset was written to.
    private static string? ResolveAssetUrl(string? relativePath, string appId, string? version)
    {
        var path = CoreDataPaths.NormalizeRelativeAssetPath("", relativePath);
        if (path is null)
        {
            return null;
        }

        var escaped = string.Join('/', path.Split('/').Select(Uri.EscapeDataString));
        var url = $"/api/apps/{Uri.EscapeDataString(appId)}/assets/{escaped}";
        return version is null ? url : $"{url}?v={Uri.EscapeDataString(version)}";
    }

    private static bool IsAbsoluteHttpUrl(string value)
        => Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
            (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps);

    private static IReadOnlyList<AppMountSummary> BuildMountSummaries(
        IReadOnlyList<AppMountSlot>? slots,
        IReadOnlyList<AppMountBinding>? bindings)
    {
        if (slots is null || slots.Count == 0)
        {
            return [];
        }

        // This is the operator-configurable folders contract. Core-owned collections are
        // resolved from the manifest internally and must not become path editors in clients.
        return slots
            .Where(slot => slot.Kind == "host-path")
            .OrderBy(slot => slot.Key, StringComparer.Ordinal)
            .Select(slot => new AppMountSummary(
                slot.Key,
                slot.Mode,
                slot.Multiple,
                slot.Required,
                slot.Service,
                (bindings ?? [])
                    .Where(binding => string.Equals(binding.Key, slot.Key, StringComparison.Ordinal))
                    .OrderBy(binding => binding.Label, StringComparer.Ordinal)
                    .Select(binding => new AppMountBindingSummary(
                        binding.Label,
                        binding.HostPath,
                        RuntimeMountPlanner.BuildContainerPath(binding.Key, binding.Label),
                        binding.GlobalMountName is null ? "local" : "global",
                        binding.GlobalMountName))
                    .ToArray(), slot.Kind))
            .ToArray();
    }

    private static IReadOnlyList<AppSettingSummary> BuildSettingSummaries(
        IReadOnlyDictionary<string, AppSettingValue> settings,
        IReadOnlyList<AppEndpointContract> endpoints)
    {
        var summaries = settings.Values
            .ToDictionary(setting => setting.Key, setting => new AppSettingSummary(setting.Key, setting.Type, setting.Secret ? null : setting.Value, setting.Secret, setting.Required, setting.Label, setting.Description, HasValue: !string.IsNullOrWhiteSpace(setting.Value)), StringComparer.Ordinal);
        foreach (var endpoint in endpoints.Where(endpoint => endpoint.Public))
        {
            var key = PublicOriginSettings.BuildSettingKey(endpoint.Key);
            summaries.TryAdd(key, new AppSettingSummary(key, "url", null, Secret: false));
        }

        return summaries.Values.OrderBy(setting => setting.Key, StringComparer.Ordinal).ToArray();
    }

    // Project endpoint availability (assigned/running) onto the summary without persisting it — the same
    // null-in-record, attach-on-summary shape as AttachPublicOrigins. An endpoint has a durable target when
    // it carries a matching port assignment or an already-resolved URL; it reads `running` only while the
    // owning app is running, otherwise `assigned`. A legacy endpoint with neither stays null. `unavailable`
    // is a preflight outcome Core does not yet produce; see the feature's plan.md.
    private static IReadOnlyList<AppEndpointContract> AttachAvailability(
        IReadOnlyList<AppEndpointContract> endpoints,
        AppRecord app)
    {
        var running = AppRuntimeStates.IsUp(app.RuntimeState);
        // Pre-index assignment identities by (service, port key) so the projection stays O(endpoints)
        // rather than scanning every assignment per endpoint.
        var assigned = new HashSet<(string?, string?)>(
            (app.PortAssignments ?? []).Select(assignment => ((string?)assignment.Service, (string?)assignment.PortKey)));
        return endpoints
            .Select(endpoint =>
            {
                var hasAssignment = assigned.Contains((endpoint.Service, endpoint.Port));
                if (!hasAssignment && string.IsNullOrWhiteSpace(endpoint.Url))
                {
                    return endpoint;
                }

                return endpoint with
                {
                    Availability = running ? EndpointAvailability.Running : EndpointAvailability.Assigned,
                };
            })
            .ToArray();
    }

    private static IReadOnlyList<AppEndpointContract> AttachPublicOrigins(
        IReadOnlyList<AppEndpointContract> endpoints,
        IReadOnlyDictionary<string, AppSettingValue> settings)
        => endpoints
            .Select(endpoint =>
            {
                if (!endpoint.Public ||
                    string.IsNullOrWhiteSpace(endpoint.Url) ||
                    !settings.TryGetValue(PublicOriginSettings.BuildSettingKey(endpoint.Key), out var setting) ||
                    string.IsNullOrWhiteSpace(setting.Value) ||
                    !PublicOriginSettings.TryNormalizeOrigin(setting.Value, out var publicOrigin))
                {
                    return endpoint;
                }

                return endpoint with { PublicOrigin = publicOrigin };
            })
            .ToArray();

    private static string? ResolveEndpointUrl(IReadOnlyList<AppEndpointContract> endpoints, string? endpointKey)
        => ResolveEndpointOpenUrl(ResolveEndpoint(endpoints, endpointKey));

    // The endpoint a UI key resolves to: the exact key when it has a URL, else a `<service>.<key>`
    // match, else the public endpoint, else any endpoint that can be opened. The URL projection above
    // and the owning-service projection (navigation / surfaces) read the same choice, so a page's
    // address and the service whose health gates it can never name two different endpoints.
    private static AppEndpointContract? ResolveEndpoint(IReadOnlyList<AppEndpointContract> endpoints, string? endpointKey)
    {
        if (!string.IsNullOrWhiteSpace(endpointKey))
        {
            var exact = endpoints.FirstOrDefault(endpoint =>
                string.Equals(endpoint.Key, endpointKey, StringComparison.Ordinal) &&
                !string.IsNullOrWhiteSpace(endpoint.Url));
            if (exact is not null && ResolveEndpointOpenUrl(exact) is not null)
            {
                return exact;
            }

            var suffix = $".{endpointKey}";
            var compatible = endpoints.FirstOrDefault(endpoint =>
                endpoint.Key.EndsWith(suffix, StringComparison.Ordinal) &&
                HasEndpointOpenUrl(endpoint));
            if (compatible is not null)
            {
                return compatible;
            }
        }

        return endpoints.FirstOrDefault(endpoint => endpoint.Public && HasEndpointOpenUrl(endpoint)) ??
            endpoints.FirstOrDefault(HasEndpointOpenUrl);
    }

    // Named providers must never forward a credential or payload to an unrelated fallback endpoint.
    internal static AppEndpointContract? ResolveDeclaredEndpoint(IReadOnlyList<AppEndpointContract> endpoints, string? key)
    {
        if (key is null) return endpoints.Count == 1 ? endpoints[0] : null;
        if (endpoints.FirstOrDefault(e => e.Key == key) is { } exact) return exact;
        var suffix = "." + key;
        return endpoints.Where(e => e.Key.EndsWith(suffix, StringComparison.Ordinal)).Take(2).ToArray() is [var match] ? match : null;
    }

    private static bool HasEndpointOpenUrl(AppEndpointContract endpoint)
        => !string.IsNullOrWhiteSpace(endpoint.PublicOrigin) || !string.IsNullOrWhiteSpace(endpoint.Url);

    private static string? ResolveEndpointOpenUrl(AppEndpointContract? endpoint)
        => endpoint?.BrowserOrigin ?? (string.IsNullOrWhiteSpace(endpoint?.PublicOrigin) ? endpoint?.Url : endpoint.PublicOrigin);

    private static string? BuildUiUrl(string? baseUrl, string? path)
    {
        if (string.IsNullOrWhiteSpace(baseUrl))
        {
            return null;
        }

        var normalizedPath = string.IsNullOrWhiteSpace(path)
            ? "/"
            : path.Trim().StartsWith("/", StringComparison.Ordinal) ? path.Trim() : $"/{path.Trim()}";

        if (Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri))
        {
            var builder = new UriBuilder(uri)
            {
                Path = normalizedPath,
                Query = "",
                Fragment = "",
            };
            return builder.Uri.ToString();
        }

        return $"{baseUrl.TrimEnd('/')}{normalizedPath}";
    }
}

// HasValue lets the Shell say "set" vs "not set" for a secret without receiving the value itself —
// the value of a secret setting is only served by the explicit per-key reveal endpoint.
internal sealed record AppSettingSummary(string Key, string Type, string? Value, bool Secret, bool Required = false, string? Label = null, string? Description = null, bool HasValue = false);

// `Service` names the service that serves this page — the one whose health decides whether the
// page can be opened. Null when the endpoint the page resolves to names no service.
internal sealed record AppNavigationSummary(string Label, string Path, string? EntryPath, string? EmbeddedUrl, string? IconUrl = null, string? Service = null, string? Endpoint = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool WorkspaceReview = false);

/// <summary>A placed surface as a client consumes it: what to call the tab, and what to embed.</summary>
// `Service` as on AppNavigationSummary: which service's health gates embedding this surface.
internal sealed record AppSurfaceSummary(string? Label, string Path, string? EmbeddedUrl, string? Service = null, string? Icon = null, string? Endpoint = null, string? PanelId = null, bool FeedbackComposer = false, string? AssistantKey = null);

internal sealed record AppMountSummary(
    string Key,
    string Mode,
    bool Multiple,
    bool Required,
    string? Service,
    IReadOnlyList<AppMountBindingSummary> Bindings, string Kind = "host-path");

// Source is "global" (HostPath resolved from the shared-mounts library entry named GlobalMountName)
// or "local" (inline operator path). HostPath for a global binding is the last-resolved display cache.
internal sealed record AppMountBindingSummary(string Label, string HostPath, string ContainerPath, string Source, string? GlobalMountName);
