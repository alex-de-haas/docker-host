using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;

namespace Haas.Hosty.Core;

internal sealed class AppManifestService(HttpClient? httpClient = null, PrivateSourceService? privateSources = null)
{
    internal event Action<string>? InstalledManifestSaved;

    private const string ManifestFileName = "manifest.json";
    private const string LegacySchemaVersion = "app.0.1";
    private const string SupportedSchemaVersion = "app.0.2";
    internal static bool IsSupportedSchemaVersion(string? schemaVersion)
        => schemaVersion is LegacySchemaVersion or SupportedSchemaVersion or "app.0.3";

    internal static bool IsReleaseSchema(string? schemaVersion) => schemaVersion is SupportedSchemaVersion or "app.0.3";

    private const int MaxManifestBytes = 1024 * 1024;
    private static readonly Regex ContractKeyPattern = new("^[a-z][a-z0-9-]{0,62}$", RegexOptions.Compiled);
    private static readonly Regex CapabilityNamePattern = new("^[a-z][a-z0-9-]{0,62}(?:\\.[a-z][a-z0-9-]{0,62})*$", RegexOptions.Compiled);
    // External-mount keys allow camelCase (e.g. "catalogRoots") since they surface as
    // HOSTY_MOUNT_{KEY} env names and `/mnt/{key}/...` container paths, not lowercase contract keys.
    private static readonly Regex ExternalMountKeyPattern = new("^[A-Za-z][A-Za-z0-9_-]{0,62}$", RegexOptions.Compiled);
    private static readonly Regex AppIdPattern = new("^[a-z0-9][a-z0-9._-]{0,62}$", RegexOptions.Compiled);
    private readonly HttpClient httpClient = httpClient ?? CreateDefaultHttpClient();

    // Local manifests are re-loaded on every lifecycle read (list reconcile, supervision, context
    // builds), so the read + SHA-256 + parse is cached per resolved file path and revalidated by file
    // stamp. Only the parse is cached — Select still runs per call, because its outcome depends on the
    // requested runtime and it is the validation whose errors callers expect fresh. URL manifests are
    // never cached: they are install/update-time fetches that must observe the remote's current bytes.
    // Keys are manifest paths (installed copies plus whatever paths installs were run from) — a
    // bounded, operator-driven set, so there is no eviction.
    private readonly ConcurrentDictionary<string, CachedLocalManifest> localManifestCache = new(StringComparer.Ordinal);

    private sealed record CachedLocalManifest(RuntimeAppManifest Manifest, string Json, string Digest, FileStamp Stamp);

    // The one place the manifest/asset fetch client is configured, so the composition root and the
    // no-client fallback cannot drift apart on it.
    //
    // AllowAutoRedirect = false is load-bearing: display assets are fetched relative to the manifest
    // URL and required to stay under its folder, but a 302 would carry that fetch onto any other host
    // — loopback, 169.254.169.254, an internal service — and the bytes then surface through the app
    // asset endpoint. Refusing redirects makes the containment check hold all the way to the socket.
    // Unlike the feed client this deliberately does not reject private-IP hosts: installing from an
    // operator's own http://localhost manifest is a supported direct-install flow.
    public static HttpClient CreateDefaultHttpClient()
        => new(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
        })
        {
            Timeout = TimeSpan.FromSeconds(20),
        };

    public async Task<RuntimeAppManifestSelection> LoadAsync(
        string manifestPath,
        string? selectedRuntime = null,
        CancellationToken cancellationToken = default,
        bool validateAllProfiles = false,
        bool requirePanelIcons = false,
        string? legacyManifestDigest = null,
        SourceReadGrant? manifestGrant = null,
        bool forceRead = false,
        bool allowRetiredContracts = false)
    {
        var (manifest, source, digest) = await ReadDocumentAsync(manifestPath, manifestGrant, forceRead, cancellationToken);
        return Select(manifest, source.Reference, digest, selectedRuntime, source.Json, source.ManifestUrl,
            validateAllProfiles: validateAllProfiles, requirePanelIcons: requirePanelIcons && digest != legacyManifestDigest,
            allowRetiredContracts: allowRetiredContracts);
    }

    // Discovery reads declarations, not an execution contract. Admission still goes through LoadAsync
    // for the selected destination; an unrelated broken default recipe must not hide recovery choices.
    internal async Task<IReadOnlyList<RuntimeProfileManifest>> ReadRuntimeProfilesAsync(
        string manifestPath, CancellationToken cancellationToken)
        => (await ReadRuntimeProfilesAndDefaultAsync(manifestPath, cancellationToken)).Profiles;

    internal async Task<(IReadOnlyList<RuntimeProfileManifest> Profiles, string? DefaultRuntime)> ReadRuntimeProfilesAndDefaultAsync(
        string manifestPath, CancellationToken cancellationToken)
    {
        var (manifest, _, _) = await ReadDocumentAsync(manifestPath, null, false, cancellationToken);
        return (manifest.RuntimeProfiles, manifest.DefaultRuntime);
    }

    private async Task<(RuntimeAppManifest Manifest, AppManifestSource Source, string Digest)> ReadDocumentAsync(
        string manifestPath, SourceReadGrant? manifestGrant, bool forceRead, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(manifestPath))
        {
            throw new AppManifestException("manifest_path_required", "A runtime app manifest path is required.");
        }

        var trimmed = manifestPath.Trim();
        // The stamp is read before the file, so a racing rewrite can at worst cache fresh bytes under
        // a stale stamp — the next load sees the mismatch and re-reads.
        var localPath = TryResolveLocalManifestPath(trimmed);
        var stamp = localPath is null ? default : FileStamp.Read(localPath);
        if (!forceRead && localPath is not null &&
            localManifestCache.TryGetValue(localPath, out var cached) &&
            cached.Stamp == stamp)
        {
            return (cached.Manifest, new AppManifestSource(localPath, cached.Json, null), cached.Digest);
        }

        var source = manifestGrant is null
            ? await ReadManifestSourceAsync(trimmed, cancellationToken)
            : new AppManifestSource(trimmed, Encoding.UTF8.GetString(await (privateSources ?? throw PrivateSourceService.Denied())
                .ReadAsync(manifestGrant, trimmed, MaxManifestBytes, cancellationToken)), trimmed);
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(source.Json))).ToLowerInvariant();
        RuntimeAppManifest? manifest;
        try
        {
            manifest = JsonSerializer.Deserialize(source.Json, CoreJsonSerializerContext.Default.RuntimeAppManifest);
        }
        catch (JsonException ex)
        {
            throw new AppManifestException("manifest_json_invalid", $"Runtime app manifest is not valid JSON: {ex.Message}");
        }

        if (manifest is null)
        {
            throw new AppManifestException("manifest_json_invalid", "Runtime app manifest must be a JSON object.");
        }

        if (localPath is not null)
        {
            localManifestCache[localPath] = new CachedLocalManifest(manifest, source.Json, digest, stamp);
        }

        return (manifest, source, digest);
    }

    // Mirrors ReadManifestSourceAsync/ReadLocalManifestAsync resolution for the cache key: null for a
    // URL manifest (or an unsupported scheme, which the read path rejects with its own error). Drift
    // here cannot serve wrong content — a mismatched key only misses the cache — but keep them in step.
    private static string? TryResolveLocalManifestPath(string manifestPath)
    {
        var path = manifestPath;
        if (TryCreateAbsoluteUri(manifestPath, out var uri))
        {
            if (!uri.IsFile)
            {
                return null;
            }

            path = uri.LocalPath;
        }

        var fullPath = Path.GetFullPath(path);
        return Directory.Exists(fullPath) ? Path.Combine(fullPath, ManifestFileName) : fullPath;
    }

    public async Task SaveManifestCopyAsync(
        RuntimeAppManifestSelection selection,
        string appRoot,
        CancellationToken cancellationToken = default)
    {
        Directory.CreateDirectory(appRoot);
        var targetPath = Path.Combine(appRoot, "manifest.json");
        if (string.Equals(selection.ManifestPath, targetPath, StringComparison.Ordinal))
        {
            return;
        }

        await RestoreInstalledManifestAsync(selection.ManifestJson, targetPath, cancellationToken);
    }

    internal async Task RestoreInstalledManifestAsync(string manifestJson, string targetPath, CancellationToken cancellationToken, bool durable = false)
    {
        // Atomic temp+rename: a plain WriteAllText that crashes mid-write leaves a truncated manifest that
        // fails validation (manifest_json_invalid) on every later lifecycle verb with no self-heal.
        if (durable) await JsonStorage.WriteDurableTextAsync(targetPath, manifestJson, cancellationToken);
        else await JsonStorage.WriteTextAsync(targetPath, manifestJson, cancellationToken);
        // Same-size atomic replacements can retain the timestamp on fast filesystems.
        localManifestCache.TryRemove(Path.GetFullPath(targetPath), out _);
        InstalledManifestSaved?.Invoke(Path.GetFullPath(targetPath));
    }

    // Per-file caps for vendored display assets (D7). Mirrors the catalog tooling.
    private const long IconMaxBytes = 512 * 1024;
    private const long ScreenshotMaxBytes = 2 * 1024 * 1024;
    private const long DescriptionMaxBytes = 256 * 1024;
    private const long ImageMaxBytes = 2 * 1024 * 1024;
    private const int PerAppMaxAssetFiles = 32;
    private const long PerAppMaxAssetBytes = 20 * 1024 * 1024;
    private static readonly string[] ImageAssetExtensions = [".svg", ".png", ".webp", ".jpg", ".jpeg", ".gif", ".avif"];
    private static readonly Regex MarkdownInlineImage = new(@"!\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)", RegexOptions.Compiled);
    private static readonly Regex MarkdownHtmlImage = new("""<img\b[^>]*?\s+src\s*=\s*(?:"([^"]*)"|'([^']*)')""", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    // Copy an installed app's manifest-declared display assets (icon, screenshots, markdown
    // descriptionFile and the images it references) next to the internal manifest copy under
    // <appRoot>, so the asset endpoint can serve them (manifest-level app assets). The source is the
    // manifest's own folder (local install) or the manifest URL's folder (URL install). Everything is
    // best-effort and display-only: any asset that is missing, too large, escapes the manifest folder,
    // or fails to fetch is simply skipped — this never throws and never blocks an install/update.
    public async Task VendorDisplayAssetsAsync(
        RuntimeAppManifestSelection selection,
        string appRoot,
        CancellationToken cancellationToken = default)
    {
        var meta = selection.Manifest.CatalogMetadata;
        // Trimmed here as well as at projection: a padded path validated, projected trimmed, and then
        // vendored untrimmed would leave the record pointing at a file nobody wrote.
        var navIconAssets = (selection.Manifest.Ui?.Navigation ?? [])
            .Select(item => item.IconAsset)
            .Where(icon => !string.IsNullOrWhiteSpace(icon))
            .ToArray();
        // An app may declare a skill and nothing else — no catalog metadata, no page icons — and
        // returning early on the old condition would have vendored nothing for it.
        if (meta is null && navIconAssets.Length == 0)
        {
            return;
        }

        Func<string, long, Task<byte[]?>>? read = null;
        if (selection.PrivateSources?.Manifest is { } grant)
        {
            read = (rootRel, cap) => (privateSources ?? throw PrivateSourceService.Denied()).ReadAssetAsync(grant, rootRel, cap, cancellationToken);
        }
        else if (!string.IsNullOrWhiteSpace(selection.ManifestUrl) &&
            Uri.TryCreate(selection.ManifestUrl, UriKind.Absolute, out var manifestUri) &&
            (manifestUri.Scheme == Uri.UriSchemeHttp || manifestUri.Scheme == Uri.UriSchemeHttps))
        {
            var root = new Uri(manifestUri, ".");
            read = (rootRel, cap) => ReadUrlAssetAsync(root, rootRel, cap, cancellationToken);
        }
        else
        {
            var baseDir = Path.GetDirectoryName(Path.GetFullPath(selection.ManifestPath));
            if (!string.IsNullOrEmpty(baseDir))
            {
                read = (rootRel, cap) => ReadLocalAssetAsync(baseDir, rootRel, cap, cancellationToken);
            }
        }

        if (read is null)
        {
            return;
        }

        var budget = new AssetBudget();

        async Task VendorAsync(string? relativeRef, string dirRootRel, long cap, bool imageOnly)
        {
            var rootRel = CoreDataPaths.NormalizeRelativeAssetPath(dirRootRel, relativeRef);
            if (rootRel is null || (imageOnly && !ImageAssetExtensions.Contains(Path.GetExtension(rootRel), StringComparer.OrdinalIgnoreCase)))
            {
                return;
            }

            var bytes = await read(rootRel, cap);
            if (bytes is null || !budget.TryAdd(bytes.Length))
            {
                return;
            }

            WriteVendoredAsset(appRoot, rootRel, bytes);
        }

        if (meta is not null)
        {
            // A relative icon (an absolute https icon is served as-is, not vendored) and screenshots.
            if (!IsAbsoluteHttpAsset(meta.Icon))
            {
                await VendorAsync(meta.Icon, "", IconMaxBytes, imageOnly: true);
            }

            foreach (var screenshot in meta.Screenshots)
            {
                if (!IsAbsoluteHttpAsset(screenshot))
                {
                    await VendorAsync(screenshot, "", ScreenshotMaxBytes, imageOnly: true);
                }
            }

            // The markdown description, then the relative images it references (resolved against the
            // description's own folder but contained under the manifest folder — a doc in docs/ may
            // reference ../assets/icon.svg).
            var descriptionRootRel = CoreDataPaths.NormalizeRelativeAssetPath("", meta.DescriptionFile);
            if (descriptionRootRel is not null && string.Equals(Path.GetExtension(descriptionRootRel), ".md", StringComparison.OrdinalIgnoreCase))
            {
                var markdown = await read(descriptionRootRel, DescriptionMaxBytes);
                if (markdown is not null && budget.TryAdd(markdown.Length))
                {
                    WriteVendoredAsset(appRoot, descriptionRootRel, markdown);

                    var descriptionDir = descriptionRootRel.Contains('/') ? descriptionRootRel[..descriptionRootRel.LastIndexOf('/')] : "";
                    foreach (var imageRef in DiscoverMarkdownImageRefs(Encoding.UTF8.GetString(markdown)))
                    {
                        await VendorAsync(imageRef, descriptionDir, ImageMaxBytes, imageOnly: true);
                    }
                }
            }
        }

        // Per-page sidebar icons (ui.navigation[].iconAsset), served through the same asset endpoint.
        foreach (var navIcon in navIconAssets)
        {
            await VendorAsync(navIcon, "", ImageMaxBytes, imageOnly: true);
        }
    }

    private static bool IsAbsoluteHttpAsset(string? value)
        => !string.IsNullOrWhiteSpace(value) &&
            Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
            (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps);

    private static IEnumerable<string> DiscoverMarkdownImageRefs(string markdown)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (Match match in MarkdownInlineImage.Matches(markdown))
        {
            var value = match.Groups[1].Value.Trim().Trim('<', '>').Trim();
            if (value.Length > 0 && seen.Add(value))
            {
                yield return value;
            }
        }

        foreach (Match match in MarkdownHtmlImage.Matches(markdown))
        {
            var value = (match.Groups[1].Success ? match.Groups[1].Value : match.Groups[2].Value).Trim();
            if (value.Length > 0 && seen.Add(value))
            {
                yield return value;
            }
        }
    }

    private async Task<byte[]?> ReadLocalAssetAsync(string baseDir, string rootRel, long cap, CancellationToken cancellationToken)
    {
        if (!CoreDataPaths.TryResolveContainedRelativePath(baseDir, rootRel, out var fullPath) || !File.Exists(fullPath))
        {
            return null;
        }

        // Containment above is lexical. A source tree that ships `icon.png` as a symlink — or puts the
        // asset behind a symlinked directory — would otherwise have Core read whatever it points at
        // (Core's own auth state, another app's data) and republish it through the asset endpoint.
        if (CoreDataPaths.ContainsSymbolicLink(baseDir, fullPath))
        {
            return null;
        }

        var info = new FileInfo(fullPath);
        if (info.Length > cap)
        {
            return null;
        }

        try
        {
            return await File.ReadAllBytesAsync(fullPath, cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            // Display-only best-effort: only genuine caller cancellation propagates; any IO/access error
            // leaves the asset absent (endpoint 404s) rather than failing the install.
            return null;
        }
    }

    private async Task<byte[]?> ReadUrlAssetAsync(Uri root, string rootRel, long cap, CancellationToken cancellationToken)
    {
        Uri assetUri;
        try
        {
            assetUri = new Uri(root, rootRel);
        }
        catch (UriFormatException)
        {
            return null;
        }

        if (!assetUri.AbsoluteUri.StartsWith(root.AbsoluteUri, StringComparison.Ordinal))
        {
            return null;
        }

        try
        {
            using var response = await httpClient.GetAsync(assetUri, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength is > 0 and var declared && declared > cap)
            {
                return null;
            }

            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            using var buffer = new MemoryStream();
            var chunk = new byte[81920];
            long total = 0;
            while (true)
            {
                var count = await stream.ReadAsync(chunk, cancellationToken);
                if (count == 0)
                {
                    break;
                }

                total += count;
                if (total > cap)
                {
                    return null;
                }

                buffer.Write(chunk, 0, count);
            }

            return buffer.ToArray();
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            // Best-effort: an HTTP error, socket drop, disposed stream, or fetch timeout leaves the asset
            // absent instead of failing the install; only genuine caller cancellation propagates.
            return null;
        }
    }

    /// <summary>
    /// Removes a previously vendored asset, with the same containment the writer applies.
    /// </summary>
    /// <remarks>
    /// The reserved-namespace check matters as much on the way out as on the way in: without it a
    /// manifest declaring `data/config.json` and then failing to package it would have Core delete
    /// the app's own runtime data.
    /// </remarks>
    private static void DeleteVendoredAsset(string appRoot, string rootRel)
    {
        if (CoreDataPaths.IsReservedAppRootPath(rootRel) ||
            !CoreDataPaths.TryResolveContainedRelativePath(appRoot, rootRel, out var target))
        {
            return;
        }

        try
        {
            File.Delete(target);
        }
        catch (IOException)
        {
            // A file that will not delete is not worth failing an install over; the read path still
            // answers from whatever is there, and the next update tries again.
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private static void WriteVendoredAsset(string appRoot, string rootRel, byte[] bytes)
    {
        // Containment alone puts the whole app root in reach, including the namespaces the runtime
        // owns. A manifest declaring `icon: "data/config.png"` or a markdown image ref of
        // `logs/web.log.png` would otherwise let display-asset vendoring overwrite app data, runtime
        // logs, or the internal manifest copy with attacker-chosen bytes.
        if (CoreDataPaths.IsReservedAppRootPath(rootRel) ||
            !CoreDataPaths.TryResolveContainedRelativePath(appRoot, rootRel, out var dest))
        {
            return;
        }

        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.WriteAllBytes(dest, bytes);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Display-only: a failed write leaves the asset absent and the endpoint 404s.
        }
    }

    private sealed class AssetBudget
    {
        private int files;
        private long bytes;

        public bool TryAdd(long size)
        {
            if (files + 1 > PerAppMaxAssetFiles || bytes + size > PerAppMaxAssetBytes)
            {
                return false;
            }

            files++;
            bytes += size;
            return true;
        }
    }

    public RuntimeAppManifestSelection Select(
        RuntimeAppManifest manifest,
        string manifestPath,
        string manifestDigest,
        string? selectedRuntime = null,
        string? manifestJson = null,
        string? manifestUrl = null,
        bool validateAllProfiles = true,
        bool requirePanelIcons = false,
        bool allowRetiredContracts = false)
    {
        var errors = new List<AppManifestValidationError>();
        ValidateRequired(manifest.SchemaVersion, "$.schemaVersion", errors);
        ValidateRequired(manifest.Id, "$.id", errors);
        ValidateRequired(manifest.Name, "$.name", errors);
        ValidateRequired(manifest.Version, "$.version", errors);

        if (!IsSupportedSchemaVersion(manifest.SchemaVersion))
        {
            errors.Add(new("unsupported_app_manifest_schema_version", "Only app.0.1, app.0.2 and app.0.3 runtime app manifests are supported by Hosty Core.", "$.schemaVersion"));
        }

        ValidateWorkspaceSources(manifest, errors);

        if (manifest.Role is not null && !string.Equals(manifest.Role, "system", StringComparison.Ordinal))
        {
            errors.Add(new("app_manifest_role_unsupported", "role must be omitted or the string 'system'.", "$.role"));
        }

        // New authoring requirements do not invalidate already installed manifests at startup.
        if (requirePanelIcons && manifest.Ui is { } ui)
        {
            for (var index = 0; index < ui.Panels.Count; index++)
            {
                if (string.IsNullOrWhiteSpace(ui.Panels[index].Icon))
                    errors.Add(new("app_manifest_ui_panel_icon_required", "Each panel requires a Lucide icon name.", $"$.ui.panels[{index}].icon"));
            }
        }

        ValidateProvides(manifest.Provides, errors);
        var panelIds = new HashSet<string>(StringComparer.Ordinal);
        if (manifest.Ui is { } panelUi)
        {
            for (var index = 0; index < panelUi.Panels.Count; index++)
            {
                if (panelUi.Panels[index].AssistantKey is { } assistantKey
                    && (!manifest.Interfaces.TryGetValue("assistant", out var assistants)
                        || !assistants.Any(item => (string.IsNullOrWhiteSpace(item.Key) ? "default" : item.Key.Trim()) == assistantKey)))
                    errors.Add(new("app_manifest_ui_panel_assistant_invalid", "An assistant panel must reference one of this app's declared assistant interface keys.", $"$.ui.panels[{index}].assistantKey"));
                if (panelUi.Panels[index].Id is not { } id) continue;
                if (!PanelIdentity.IsExplicitId(id))
                    errors.Add(new("app_manifest_ui_panel_id_invalid", "Panel IDs must be lowercase kebab tokens of at most 64 characters and cannot start with legacy-.", $"$.ui.panels[{index}].id"));
                else if (!panelIds.Add(id))
                    errors.Add(new("app_manifest_ui_panel_id_duplicate", "Panel IDs must be unique within the app.", $"$.ui.panels[{index}].id"));
            }
        }
        if (!allowRetiredContracts && manifest.AgentWorker is not null)
            errors.Add(new("app_manifest_agent_worker_retired", "The agentWorker contract is retired. Install an application that declares ordinary services.", "$.agentWorker"));
        foreach (var permission in manifest.CorePermissions.Concat(manifest.OptionalCorePermissions))
        {
            if (string.IsNullOrWhiteSpace(permission) || permission != permission.Trim())
                errors.Add(new("app_manifest_core_permission_invalid", "Core permission names must be nonempty strings without surrounding whitespace.", "$.corePermissions"));
        }
        if (manifest.CorePermissions.Distinct(StringComparer.Ordinal).Count() != manifest.CorePermissions.Count)
            errors.Add(new("app_manifest_core_permission_duplicate", "Core permissions must be unique.", "$.corePermissions"));
        if (manifest.OptionalCorePermissions.Distinct(StringComparer.Ordinal).Count() != manifest.OptionalCorePermissions.Count
            || manifest.CorePermissions.Intersect(manifest.OptionalCorePermissions, StringComparer.Ordinal).Any())
            errors.Add(new("app_manifest_core_permission_duplicate", "Required and optional permissions must be distinct and disjoint.", "$.optionalCorePermissions"));
        ValidateInterfaces(manifest.Interfaces, errors);
        ValidateAgent(manifest.Agent, errors, allowRetiredContracts);

        // System-app UI is validated strictly and fail-closed (docs/features/app-ui-surfaces/feature.md):
        // its pages are rendered as administrator Shell surfaces, so a system app must not rely on
        // the permissive runtime fallbacks (endpoint guessing, path prefixing) ordinary app.0.1
        // manifests keep for compatibility. Headless system apps (no ui block) are unaffected.
        if (string.Equals(manifest.Role, "system", StringComparison.Ordinal) && manifest.Ui is { } systemUi)
        {
            ValidateSystemUi(manifest, systemUi, errors);
        }

        if (!string.IsNullOrWhiteSpace(manifest.Id) && !IsSafeIdentifier(manifest.Id))
        {
            errors.Add(new("app_manifest_id_invalid", "App id must match ^[a-z0-9][a-z0-9._-]{0,62}$ and must not be a path segment such as '.' or '..'.", "$.id"));
        }

        // Core publishes its own hostname under this id (it is not an app and has no registry record),
        // so an app carrying it would share an ingress namespace with the host itself. Ownership is
        // keyed on the full (app id, endpoint key) pair, which keeps the two apart even here — this
        // refusal exists so the collision never has to be reasoned about at all.
        if (string.Equals(manifest.Id, CorePublication.AppId, StringComparison.Ordinal))
        {
            errors.Add(new("app_manifest_id_reserved", $"App id '{CorePublication.AppId}' is reserved for Hosty Core itself.", "$.id"));
        }

        if (manifest.RuntimeProfiles.Count == 0)
        {
            errors.Add(new("app_manifest_runtime_profile_required", "runtimeProfiles must be a non-empty array.", "$.runtimeProfiles"));
        }

        var profileKeys = new HashSet<string>(StringComparer.Ordinal);
        var defaultProfileCount = 0;
        foreach (var profile in manifest.RuntimeProfiles)
        {
            if (string.IsNullOrWhiteSpace(profile.Key))
            {
                errors.Add(new("app_manifest_runtime_profile_key_required", "runtimeProfiles[].key is required.", "$.runtimeProfiles[].key"));
                continue;
            }

            if (!ContractKeyPattern.IsMatch(profile.Key))
            {
                errors.Add(new("app_manifest_runtime_profile_key_invalid", "runtimeProfiles[].key must match ^[a-z][a-z0-9-]{0,62}$.", "$.runtimeProfiles[].key"));
            }

            if (!profileKeys.Add(profile.Key))
            {
                errors.Add(new("app_manifest_runtime_profile_duplicate", $"Runtime profile '{profile.Key}' is declared more than once.", "$.runtimeProfiles[].key"));
            }

            if (profile.Default)
            {
                defaultProfileCount++;
            }
        }

        if (defaultProfileCount > 1)
        {
            errors.Add(new("app_manifest_runtime_default_duplicate", "Only one runtime profile may set default: true.", "$.runtimeProfiles"));
        }

        // Multiple development profiles may supply different command recipes over the same source.
        // The profile key is arbitrary; the development declaration controls live source behavior.

        var resolvedRuntime = selectedRuntime?.Trim();
        if (string.IsNullOrWhiteSpace(resolvedRuntime))
        {
            resolvedRuntime = string.IsNullOrWhiteSpace(manifest.DefaultRuntime)
                ? manifest.RuntimeProfiles.FirstOrDefault(profile => profile.Default)?.Key ?? manifest.RuntimeProfiles.FirstOrDefault()?.Key
                : manifest.DefaultRuntime;
        }

        var selectedProfile = manifest.RuntimeProfiles.FirstOrDefault(profile =>
            string.Equals(profile.Key, resolvedRuntime, StringComparison.Ordinal));
        if (selectedProfile is null)
        {
            errors.Add(new("app_manifest_selected_runtime_missing", $"Selected runtime '{resolvedRuntime}' does not reference a runtime profile.", "$.defaultRuntime"));
        }

        // Recipe rules belong to the selected runtime. Install/update can request all-profile
        // validation below, but recovery to a valid profile must not re-admit unrelated recipes.
        if (selectedProfile is { } selectedRecipe)
        {
            if (selectedRecipe.ReadinessTimeoutSeconds is <= 0)
            {
                errors.Add(new("app_manifest_runtime_profile_readiness_timeout_invalid", $"Runtime profile '{selectedRecipe.Key}' readinessTimeoutSeconds must be greater than zero.", "$.runtimeProfiles[].readinessTimeoutSeconds"));
            }

            if (selectedRecipe.Type is not "docker" and not "localCommand" and not "mixed")
            {
                errors.Add(new("app_manifest_runtime_type_unsupported", $"Runtime profile type '{selectedRecipe.Type}' is not supported by this Hosty Core build.", "$.runtimeProfiles[].type"));
            }

            if (selectedRecipe.Type == "mixed" && !selectedRecipe.Development)
            {
                errors.Add(new("app_manifest_mixed_requires_development", "Mixed profiles must declare development: true.", "$.runtimeProfiles[].development"));
            }

            if (selectedRecipe.Development && !manifest.Services.Any(service =>
                service.Runtimes.TryGetValue(selectedRecipe.Key, out var runtime) &&
                (runtime.SourceMount is not null ||
                 ((runtime.Type ?? selectedRecipe.Type) == "localCommand" && runtime.Artifact is null or "source"))))
            {
                errors.Add(new("app_manifest_development_requires_source", $"Development profile '{selectedRecipe.Key}' must contain an editable source service.", "$.runtimeProfiles[].development"));
            }

            if (selectedRecipe.Development && manifest.Services.Any(service =>
                service.Runtimes.TryGetValue(selectedRecipe.Key, out var runtime)
                && string.Equals(runtime.Artifact?.Trim(), "prebuilt", StringComparison.OrdinalIgnoreCase)))
            {
                errors.Add(new("app_manifest_development_requires_source", $"Development profile '{selectedRecipe.Key}' cannot contain prebuilt services. Use a reviewed profile for immutable builds.", "$.runtimeProfiles[].development"));
            }
        }

        if (manifest.Services.Count == 0)
        {
            errors.Add(new("app_manifest_services_required", "services must be a non-empty array.", "$.services"));
        }

        var selectedServices = new List<RuntimeSelectedService>();
        var serviceKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var service in manifest.Services)
        {
            if (string.IsNullOrWhiteSpace(service.Key))
            {
                errors.Add(new("app_manifest_service_key_required", "services[].key is required.", "$.services[].key"));
                continue;
            }

            if (!ContractKeyPattern.IsMatch(service.Key))
            {
                errors.Add(new("app_manifest_service_key_invalid", "services[].key must match ^[a-z][a-z0-9-]{0,62}$.", "$.services[].key"));
            }

            if (!serviceKeys.Add(service.Key))
            {
                errors.Add(new("app_manifest_service_duplicate", $"Service '{service.Key}' is declared more than once.", "$.services[].key"));
            }

            foreach (var runtimeKey in service.Runtimes.Keys)
            {
                if (!profileKeys.Contains(runtimeKey))
                {
                    errors.Add(new("app_manifest_service_runtime_unknown", $"Service '{service.Key}' declares unknown runtime profile '{runtimeKey}'.", "$.services[].runtimes"));
                }
            }

            if (selectedProfile is null)
            {
                continue;
            }

            if (!service.Runtimes.TryGetValue(selectedProfile.Key, out var runtime))
            {
                errors.Add(new("app_manifest_service_runtime_missing", $"Service '{service.Key}' must declare selected runtime '{selectedProfile.Key}'.", "$.services[].runtimes"));
                continue;
            }

            var runtimeType = string.IsNullOrWhiteSpace(runtime.Type) ? selectedProfile.Type : runtime.Type;
            if (runtimeType is not ("docker" or "localCommand") ||
                (selectedProfile.Type != "mixed" && !string.Equals(runtimeType, selectedProfile.Type, StringComparison.Ordinal)))
            {
                errors.Add(new("app_manifest_service_runtime_type_mismatch", $"Service '{service.Key}' runtime type '{runtimeType}' must match profile type '{selectedProfile.Type}'.", "$.services[].runtimes[].type"));
                continue;
            }

            RuntimeDockerImage? image = null;
            if (runtimeType == "docker")
            {
                image = runtime.Build is not null
                    ? new RuntimeDockerImage("hosty-dev-environment", "local")
                    : ParseDockerImage(runtime.Image, errors, "$.services[].runtimes[].image", IsReleaseSchema(manifest.SchemaVersion));
                if (image is null)
                {
                    continue;
                }
            }
            else if (string.IsNullOrWhiteSpace(runtime.Command))
            {
                errors.Add(new("app_manifest_runtime_command_required", "localCommand runtime profiles must declare command.", "$.services[].runtimes[].command"));
                continue;
            }

            if (IsReleaseSchema(manifest.SchemaVersion) && !selectedProfile.Development
                && runtimeType == "localCommand" && !Haas.Hosty.Releases.ArtifactIdentity.IsCommit(manifest.Source?.Commit)
                && (manifest.Sources is null || manifest.PrimarySource is not null))
            {
                var commitPath = manifest.PrimarySource is { } primary ? $"$.sources.{primary}.commit" : "$.source.commit";
                errors.Add(new("app_manifest_source_commit_required", "Published localCommand profiles require a full immutable source commit.", commitPath));
            }

            if (runtime.SourceMount is null) ValidateSetup(service.Key, runtimeType, runtime.Setup, errors);
            DockerSourceRuntime.Validate(service.Key, selectedProfile, runtime, errors);
            ValidateNetwork(service.Key, runtimeType, runtime.Network, errors);
            ValidateCapabilities(service.Key, runtimeType, runtime.Capabilities, errors);
            ValidateDevices(service.Key, runtimeType, runtime.Devices, errors);
            ValidatePorts(service.Key, runtime.Ports, runtime.IsHostNetwork, errors);
            ValidateHealthcheck(service.Key, runtimeType, runtime.Ports, runtime.Healthcheck, errors);

            var artifact = ResolveArtifactKind(service.Key, runtimeType, runtime.Artifact ?? (runtime.SourceMount is not null ? "source" : null), errors);
            ValidateDelivery(service.Key, artifact, runtime.Delivery, errors);
            if (artifact is null)
            {
                continue;
            }

            selectedServices.Add(new RuntimeSelectedService(service.Key, service.DependsOn, runtime with { Type = runtimeType }, image, artifact, service.Injection));
        }

        if (selectedProfile is not null && selectedServices.Count == 0)
        {
            errors.Add(new("app_manifest_selected_services_missing", "The selected runtime does not produce any runnable services.", "$.services"));
        }

        // dependsOn drives both startup ordering and intra-app URL discovery (HOSTY_SERVICE_{KEY}_URL),
        // so each entry must name a real sibling service (not itself), and a named port must exist on
        // that sibling under the selected runtime.
        foreach (var service in manifest.Services)
        {
            foreach (var dependency in service.DependsOn)
            {
                if (string.IsNullOrWhiteSpace(dependency.Service))
                {
                    errors.Add(new("app_manifest_service_depends_on_required", "services[].dependsOn entries must name a service.", "$.services[].dependsOn"));
                    continue;
                }

                if (string.Equals(dependency.Service, service.Key, StringComparison.Ordinal))
                {
                    errors.Add(new("app_manifest_service_depends_on_self", $"Service '{service.Key}' cannot depend on itself.", "$.services[].dependsOn"));
                    continue;
                }

                if (!serviceKeys.Contains(dependency.Service))
                {
                    errors.Add(new("app_manifest_service_depends_on_unknown", $"Service '{service.Key}' depends on unknown service '{dependency.Service}'.", "$.services[].dependsOn"));
                    continue;
                }

                if (selectedProfile is not null && !string.IsNullOrWhiteSpace(dependency.Port))
                {
                    var target = manifest.Services.FirstOrDefault(candidate => string.Equals(candidate.Key, dependency.Service, StringComparison.Ordinal));
                    var hasPort = target is not null &&
                        target.Runtimes.TryGetValue(selectedProfile.Key, out var targetRuntime) &&
                        targetRuntime.Ports.Any(port => RuntimeServiceDiscovery.PortMatches(port, dependency.Port));
                    if (!hasPort)
                    {
                        errors.Add(new("app_manifest_service_depends_on_port_unknown", $"Service '{service.Key}' depends on port '{dependency.Port}' of '{dependency.Service}', which does not declare it under runtime '{selectedProfile.Key}'.", "$.services[].dependsOn"));
                    }
                }
            }
        }

        var normalizedMountKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (mountKey, mount) in manifest.ExternalMounts)
        {
            if (!ExternalMountKeyPattern.IsMatch(mountKey))
            {
                errors.Add(new("app_manifest_external_mount_key_invalid", "externalMounts keys must match ^[A-Za-z][A-Za-z0-9_-]{0,62}$.", "$.externalMounts"));
            }
            else if (!normalizedMountKeys.Add(RuntimePortHelper.NormalizeEnvironmentKey(mountKey)))
            {
                // Two keys that normalize to the same HOSTY_MOUNT_{KEY} env name would silently
                // overwrite each other when injected, so reject the collision up front.
                errors.Add(new("app_manifest_external_mount_key_collision", $"externalMounts key '{mountKey}' normalizes to the same HOSTY_MOUNT_ environment name as another slot.", "$.externalMounts"));
            }

            if (mount.Kind is not ("host-path" or "managed-workspaces" or "agent-skills"))
            {
                errors.Add(new("app_manifest_external_mount_kind_unsupported", $"externalMounts['{mountKey}'].kind '{mount.Kind}' is not supported.", "$.externalMounts"));
            }

            if (mount.Kind == "managed-workspaces" && (mount.Scope != "instance" || mount.Multiple
                || string.IsNullOrWhiteSpace(mount.Service) || !manifest.CorePermissions.Contains(CoreAppPermissions.Sources)))
                errors.Add(new("app_manifest_collection_invalid", "Managed workspaces require instance scope, a service and required full-source authority; operator bindings are not supported.", "$.externalMounts"));
            if (mount.Kind == "agent-skills" && (mount.Scope != "instance" || mount.Multiple || mount.Mode != "ro"
                || string.IsNullOrWhiteSpace(mount.Service) || !manifest.CorePermissions.Contains(CoreAppPermissions.ReadSkills)))
                errors.Add(new("app_manifest_collection_invalid", "Agent skills require read-only instance scope, a service and required apps.skills.read authority.", "$.externalMounts"));
            if (mount.Kind == "host-path" && mount.Scope is not null)
                errors.Add(new("app_manifest_collection_invalid", "Host-path mounts do not declare a collection scope.", "$.externalMounts"));

            if (mount.Mode is not "ro" and not "rw")
            {
                errors.Add(new("app_manifest_external_mount_mode_invalid", $"externalMounts['{mountKey}'].mode must be 'ro' or 'rw'.", "$.externalMounts"));
            }

            if (!string.IsNullOrWhiteSpace(mount.Service) && !serviceKeys.Contains(mount.Service))
            {
                errors.Add(new("app_manifest_external_mount_service_unknown", $"externalMounts['{mountKey}'].service references unknown service '{mount.Service}'.", "$.externalMounts"));
            }
        }

        if (manifest.RestartPolicy is { } restartPolicy)
        {
            // Normalize the same way RuntimeRestartPolicy.FromManifest does, so the manifest API is not
            // stricter than the runtime that consumes it ("ON-FAILURE" / " always " resolve fine).
            if ((restartPolicy.Mode ?? "no").Trim().ToLowerInvariant() is not ("no" or "on-failure" or "always"))
            {
                errors.Add(new("app_manifest_restart_policy_mode_invalid", "restartPolicy.mode must be 'no', 'on-failure', or 'always'.", "$.restartPolicy.mode"));
            }

            if (restartPolicy.MaxRetries is < 0)
            {
                errors.Add(new("app_manifest_restart_policy_max_retries_invalid", "restartPolicy.maxRetries must be zero or greater.", "$.restartPolicy.maxRetries"));
            }

            if (restartPolicy.BackoffSeconds is < 0)
            {
                errors.Add(new("app_manifest_restart_policy_backoff_invalid", "restartPolicy.backoffSeconds must be zero or greater.", "$.restartPolicy.backoffSeconds"));
            }
        }

        if (manifest.Telemetry is { SampleRatio: { } sampleRatio } && (sampleRatio < 0.0 || sampleRatio > 1.0))
        {
            errors.Add(new("app_manifest_telemetry_sample_ratio_invalid", "telemetry.sampleRatio must be between 0 and 1.", "$.telemetry.sampleRatio"));
        }

        ValidateDependencies(manifest.Dependencies, errors);
        if (manifest.StorageGroups is { } layout)
        {
            if (layout.Version == 2 && (manifest.SchemaVersion != "app.0.3" || manifest.Backup is not null))
                errors.Add(new("app_manifest_storage_groups_invalid", "Version 2 storage layouts require app.0.3 and own the backup policy.", "$.storageGroups"));
            if (layout.ValidationError() is { } message)
                errors.Add(new("app_manifest_storage_groups_invalid", message, "$.storageGroups"));
            else if (layout.Groups.SelectMany(group => group.Paths).Any(path =>
                path.Split('/')[0] == "data" ? manifest.Data?.Enabled != true : manifest.Cache?.Enabled != true))
                errors.Add(new("app_manifest_storage_groups_invalid", "Enable the storage root used by every group.", "$.storageGroups"));
        }

        AppStorageCleanupContract.ValidateManifest(manifest, errors);
        if (manifest.Backup is { } backup && (!backup.IsValid() || manifest.Data?.Enabled != true))
            errors.Add(new("app_manifest_backup_invalid",
                "Settings-only backup requires enabled primary data and exactly one portable top-level JSON filename.", "$.backup"));

        RuntimeAppDataTarget? dataTarget = null;
        if (manifest.Data?.Enabled == true && selectedProfile is not null)
        {
            dataTarget = manifest.Data.Targets.FirstOrDefault(target =>
                string.Equals(target.Runtime, selectedProfile.Key, StringComparison.Ordinal))
                ?? manifest.Data.Targets.FirstOrDefault(target =>
                    string.Equals(target.Runtime, selectedProfile.Type, StringComparison.Ordinal));

            if (selectedProfile.Type == "docker" && dataTarget is null)
            {
                dataTarget = new RuntimeAppDataTarget
                {
                    Runtime = selectedProfile.Key,
                    Service = selectedServices.FirstOrDefault()?.Key,
                    ContainerPath = "/app/data",
                    Environment = "HOSTY_APP_DATA_DIR",
                };
            }
        }

        RuntimeAppDataTarget? cacheTarget = null;
        if (manifest.Cache?.Enabled == true && selectedProfile is not null)
        {
            cacheTarget = manifest.Cache.Targets.FirstOrDefault(target =>
                string.Equals(target.Runtime, selectedProfile.Key, StringComparison.Ordinal))
                ?? manifest.Cache.Targets.FirstOrDefault(target =>
                    string.Equals(target.Runtime, selectedProfile.Type, StringComparison.Ordinal));

            if (selectedProfile.Type == "docker" && cacheTarget is null)
            {
                cacheTarget = new RuntimeAppDataTarget
                {
                    Runtime = selectedProfile.Key,
                    Service = selectedServices.FirstOrDefault()?.Key,
                    ContainerPath = "/app/cache",
                    Environment = "HOSTY_APP_CACHE_DIR",
                };
            }
        }

        if (selectedProfile is not null)
        {
            RuntimeServiceStorage.Validate(manifest, selectedProfile, selectedServices, errors);
            if (manifest.Sources is not null && manifest.PrimarySource is null &&
                selectedServices.Any(service => service.Artifact is "source" or "prebuilt"))
            {
                errors.Add(new("app_manifest_primary_source_required",
                    "A named manifest with an app-level source runtime must declare primarySource.", "$.primarySource"));
            }
        }

        if (errors.Count > 0)
        {
            throw new AppManifestException("manifest_validation_failed", "Runtime app manifest failed validation: " + string.Join("; ", errors.Select(e => e.Code + ": " + e.Message)), errors);
        }

        if (validateAllProfiles)
        {
            foreach (var other in manifest.RuntimeProfiles.Where(profile => profile.Key != selectedProfile!.Key))
                Select(manifest, manifestPath, manifestDigest, other.Key, manifestJson, manifestUrl, validateAllProfiles: false, requirePanelIcons: requirePanelIcons, allowRetiredContracts: allowRetiredContracts);
        }
        _ = DockerRuntimeAdapter.OrderServices(selectedServices);

        return new RuntimeAppManifestSelection(
            Manifest: manifest,
            ManifestPath: manifestPath,
            ManifestDigest: manifestDigest,
            RuntimeProfile: selectedProfile!,
            Services: selectedServices,
            DataTarget: dataTarget,
            ManifestJson: manifestJson ?? JsonSerializer.Serialize(manifest, CoreJsonSerializerContext.Default.RuntimeAppManifest),
            ManifestUrl: manifestUrl,
            CacheTarget: cacheTarget);
    }

    private async Task<AppManifestSource> ReadManifestSourceAsync(string manifestPath, CancellationToken cancellationToken)
    {
        if (TryCreateAbsoluteUri(manifestPath, out var uri))
        {
            if (IsHttpManifestUri(uri))
            {
                return await DownloadManifestAsync(uri, cancellationToken);
            }

            if (uri.IsFile)
            {
                return await ReadLocalManifestAsync(uri.LocalPath, cancellationToken);
            }

            throw new AppManifestException("manifest_url_scheme_unsupported", "Runtime app manifest URL must use http or https.");
        }

        return await ReadLocalManifestAsync(manifestPath, cancellationToken);
    }

    private static async Task<AppManifestSource> ReadLocalManifestAsync(string manifestPath, CancellationToken cancellationToken)
    {
        var fullPath = Path.GetFullPath(manifestPath);
        var isDirectory = Directory.Exists(fullPath);
        var resolvedPath = isDirectory
            ? Path.Combine(fullPath, ManifestFileName)
            : fullPath;

        if (!File.Exists(resolvedPath))
        {
            if (isDirectory)
            {
                throw new AppManifestException(
                    "manifest_not_found",
                    $"Runtime app manifest directory '{fullPath}' does not contain a {ManifestFileName} file.");
            }

            throw new AppManifestException("manifest_not_found", $"Runtime app manifest was not found at '{fullPath}'.");
        }

        return new AppManifestSource(resolvedPath, await File.ReadAllTextAsync(resolvedPath, cancellationToken), ManifestUrl: null);
    }

    private async Task<AppManifestSource> DownloadManifestAsync(Uri uri, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.Accept.ParseAdd("application/json");
        using var response = await SendManifestRequestAsync(request, uri, cancellationToken);
        if (!response.IsSuccessStatusCode)
        {
            throw new AppManifestException(
                "manifest_fetch_failed",
                $"Runtime app manifest URL returned HTTP {(int)response.StatusCode}.");
        }

        if (response.Content.Headers.ContentLength is > MaxManifestBytes)
        {
            throw new AppManifestException(
                "manifest_too_large",
                $"Runtime app manifest response exceeds the {MaxManifestBytes} byte limit.");
        }

        return new AppManifestSource(uri.AbsoluteUri, await ReadManifestResponseAsync(response.Content, cancellationToken), uri.AbsoluteUri);
    }

    private async Task<HttpResponseMessage> SendManifestRequestAsync(HttpRequestMessage request, Uri uri, CancellationToken cancellationToken)
    {
        try
        {
            return await httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new AppManifestException("manifest_fetch_failed", $"Runtime app manifest URL '{uri.AbsoluteUri}' timed out.");
        }
        catch (HttpRequestException ex)
        {
            throw new AppManifestException("manifest_fetch_failed", $"Runtime app manifest URL could not be fetched: {ex.Message}");
        }
    }

    private static async Task<string> ReadManifestResponseAsync(HttpContent content, CancellationToken cancellationToken)
    {
        await using var source = await content.ReadAsStreamAsync(cancellationToken);
        using var buffer = new MemoryStream();
        var chunk = new byte[81920];
        var total = 0;
        while (true)
        {
            var read = await source.ReadAsync(chunk, cancellationToken);
            if (read == 0)
            {
                break;
            }

            total += read;
            if (total > MaxManifestBytes)
            {
                throw new AppManifestException(
                    "manifest_too_large",
                    $"Runtime app manifest response exceeds the {MaxManifestBytes} byte limit.");
            }

            buffer.Write(chunk, 0, read);
        }

        return Encoding.UTF8.GetString(buffer.ToArray());
    }

    private static bool TryCreateAbsoluteUri(string value, out Uri uri)
    {
        if (Uri.TryCreate(value, UriKind.Absolute, out var parsed) &&
            !string.IsNullOrWhiteSpace(parsed.Scheme) &&
            !parsed.IsUnc)
        {
            uri = parsed;
            return true;
        }

        uri = null!;
        return false;
    }

    private static bool IsHttpManifestUri(Uri uri)
        => string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);

    private sealed record AppManifestSource(string Reference, string Json, string? ManifestUrl);

    private static RuntimeDockerImage? ParseDockerImage(JsonElement? value, List<AppManifestValidationError> errors, string path, bool requireDigest)
    {
        if (value is null || value.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            errors.Add(new("app_manifest_runtime_image_required", "Docker runtime profiles must declare an image string or object.", path));
            return null;
        }

        if (requireDigest)
        {
            if (value.Value.ValueKind != JsonValueKind.Object)
            {
                errors.Add(new("app_manifest_image_digest_required", "Release images require an object with repository and digest.", path));
                return null;
            }
            var pinnedRepository = ReadString(value.Value, "repository");
            var pinnedDigest = ReadString(value.Value, "digest");
            if (!Haas.Hosty.Releases.ArtifactIdentity.IsRepository(pinnedRepository)
                || !Haas.Hosty.Releases.ArtifactIdentity.IsDigest(pinnedDigest))
            {
                errors.Add(new("app_manifest_image_digest_invalid", "Image repository must be untagged and digest must be a lowercase sha256 identity.", path));
                return null;
            }
            return new RuntimeDockerImage(pinnedRepository!, string.Empty, pinnedDigest);
        }

        if (value.Value.ValueKind == JsonValueKind.String)
        {
            var reference = value.Value.GetString()?.Trim();
            if (string.IsNullOrWhiteSpace(reference))
            {
                errors.Add(new("app_manifest_runtime_image_required", "Docker runtime image cannot be blank.", path));
                return null;
            }

            var split = SplitImageReference(reference);
            return new RuntimeDockerImage(split.Repository, split.Tag);
        }

        if (value.Value.ValueKind != JsonValueKind.Object)
        {
            errors.Add(new("app_manifest_runtime_image_required", "Docker runtime image must be a string or object.", path));
            return null;
        }

        var repository = ReadString(value.Value, "repository");
        var tag = ReadString(value.Value, "tag");
        if (string.IsNullOrWhiteSpace(repository) || string.IsNullOrWhiteSpace(tag))
        {
            errors.Add(new("app_manifest_runtime_image_required", "Docker runtime image object must declare repository and tag.", path));
            return null;
        }

        // pullPolicy is intentionally not read: pull behaviour derives from the app-level pinned
        // policy (see runtime-app-marketplace.md, A8). A digest is never authored into the
        // manifest — it is resolved at install/update and stored in the lock.
        return new RuntimeDockerImage(repository, tag);
    }

    private static (string Repository, string Tag) SplitImageReference(string reference)
    {
        var lastSlash = reference.LastIndexOf('/');
        var lastColon = reference.LastIndexOf(':');
        if (lastColon > lastSlash)
        {
            return (reference[..lastColon], reference[(lastColon + 1)..]);
        }

        return (reference, "latest");
    }

    private static string? ReadString(JsonElement element, string propertyName)
        => element.TryGetProperty(propertyName, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    internal static bool IsSafeIdentifier(string value)
        => AppIdPattern.IsMatch(value) &&
            value is not "." and not ".." &&
            CoreDataPaths.IsSafePathSegment(value);

    // Source mounts select source artifacts inside Docker; ordinary Docker services keep image
    // artifacts. Reviewed local-command profiles also support immutable prebuilt delivery.
    private static string? ResolveArtifactKind(string serviceKey, string runtimeType, string? declared, List<AppManifestValidationError> errors)
    {
        var isDocker = string.Equals(runtimeType, "docker", StringComparison.Ordinal);

        // R1: an absent artifact infers per runtime type (docker → image, localCommand → source)
        // silently for back-compat — no error and no advisory (deferred to R15/R16).
        if (string.IsNullOrWhiteSpace(declared))
        {
            return isDocker ? "image" : "source";
        }

        var artifact = declared.Trim();
        if (artifact is not ("image" or "source" or "prebuilt"))
        {
            errors.Add(new("app_runtime_artifact_unsupported", $"Service '{serviceKey}' declares unsupported artifact '{artifact}'; expected 'image', 'source', or 'prebuilt'.", "$.services[].runtimes[].artifact"));
            return null;
        }

        // docker delivers an image; localCommand delivers source (live) or prebuilt (compiled build).
        var supported = isDocker ? artifact is "image" or "source" : artifact is "source" or "prebuilt";
        if (!supported)
        {
            var allowed = isDocker ? "'image'" : "'source' or 'prebuilt'";
            errors.Add(new("app_runtime_artifact_unsupported", $"Service '{serviceKey}' runtime '{runtimeType}' supports artifact {allowed}, not '{artifact}'.", "$.services[].runtimes[].artifact"));
            return null;
        }

        return artifact;
    }

    // Validates the `delivery` descriptor against the resolved artifact kind: required (folder, with a
    // path) for `prebuilt`, rejected for every other kind. Skips when the kind was unresolved (the
    // artifact error already stands). See runtime-artifact-model.md.
    private static void ValidateDelivery(string serviceKey, string? artifactKind, RuntimePrebuiltDeliveryManifest? delivery, List<AppManifestValidationError> errors)
    {
        const string path = "$.services[].runtimes[].delivery";
        if (artifactKind is null)
        {
            return;
        }

        if (!string.Equals(artifactKind, "prebuilt", StringComparison.Ordinal))
        {
            if (delivery is not null)
            {
                errors.Add(new("app_manifest_delivery_requires_prebuilt", $"Service '{serviceKey}' declares delivery, which is only supported for artifact 'prebuilt'.", path));
            }

            return;
        }

        if (delivery is null)
        {
            errors.Add(new("app_manifest_prebuilt_delivery_required", $"Service '{serviceKey}' artifact 'prebuilt' requires a delivery descriptor.", path));
            return;
        }

        if (!string.Equals(delivery.Type, "folder", StringComparison.Ordinal))
        {
            errors.Add(new("app_manifest_prebuilt_delivery_type_unsupported", $"Service '{serviceKey}' delivery.type '{delivery.Type}' is not supported; expected 'folder'.", path));
        }

        if (string.IsNullOrWhiteSpace(delivery.Path))
        {
            errors.Add(new("app_manifest_prebuilt_delivery_path_required", $"Service '{serviceKey}' delivery.path is required for a folder delivery.", path));
        }
    }

    private static void ValidateWorkspaceSources(RuntimeAppManifest manifest, List<AppManifestValidationError> errors)
    {
        if (manifest.LegacySourceDeclared && manifest.NamedSourcesDeclared)
            errors.Add(new("app_manifest_sources_conflict", "Declare one of source and sources.", "$.sources"));

        var sources = manifest.Sources;
        if (manifest.NamedSourcesDeclared && sources is null or { Count: 0 })
            errors.Add(new("app_manifest_sources_required", "sources must be a non-empty object of named Git sources.", "$.sources"));

        if (manifest.PrimarySource is { } primary && (sources is null || !sources.ContainsKey(primary)))
            errors.Add(new("app_manifest_primary_source_unknown", "primarySource must name an entry in sources.", "$.primarySource"));

        foreach (var service in manifest.Services)
        {
            if (service.SourceRef is { } sourceRef && (sources is null || !sources.ContainsKey(sourceRef)))
                errors.Add(new("app_manifest_service_source_unknown", $"Service '{service.Key}' sourceRef must name an entry in sources.", "$.services[].sourceRef"));
        }

        if (manifest.LegacySource is { } legacy)
            ValidateSourcePaths(legacy, "$.source", errors);

        if (sources is null) return;

        foreach (var (name, descriptor) in sources)
        {
            if (!ContractKeyPattern.IsMatch(name))
                errors.Add(new("app_manifest_source_name_invalid", "Source names must match ^[a-z][a-z0-9-]{0,62}$.", "$.sources"));

            var path = $"$.sources.{name}";
            if (descriptor is null || descriptor.Type != "git")
            {
                errors.Add(new("app_manifest_named_source_invalid", "A named source must declare type git and a repository.", path));
                continue;
            }

            try
            {
                var repository = descriptor.Repository ?? "";
                AppSourceService.ValidateManagedRepository(repository);
                if (repository.Any(char.IsControl) || repository != repository.Trim() ||
                    !Path.IsPathFullyQualified(repository) && Uri.TryCreate(repository, UriKind.Absolute, out var uri) &&
                        (!string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)))
                {
                    errors.Add(new("app_manifest_named_source_invalid", "A repository cannot contain control characters, surrounding whitespace, URL queries or fragments.", $"{path}.repository"));
                }
            }
            catch (AppLifecycleException error)
            {
                errors.Add(new("app_manifest_named_source_invalid", error.Message, $"{path}.repository"));
            }

            ValidateSourcePaths(descriptor, path, errors);
        }
    }

    private static void ValidateSourcePaths(RuntimeAppSource source, string path, List<AppManifestValidationError> errors)
    {
        if (source.ManifestPath is { } manifestPath &&
            (string.IsNullOrWhiteSpace(manifestPath) || manifestPath.Contains('\\') || manifestPath.Contains(':')
             || manifestPath.Split('/').Any(part => part is "" or "." or ".." || part.Any(char.IsControl))
             || !manifestPath.EndsWith("/manifest.json", StringComparison.Ordinal) && manifestPath != "manifest.json"))
        {
            errors.Add(new("app_manifest_source_path_invalid", "manifestPath must name manifest.json inside the source repository.", $"{path}.manifestPath"));
        }

        foreach (var sourcePath in source.Paths ?? [])
        {
            if (!DockerSourceRuntime.SafeRelative(sourcePath) || sourcePath == ".")
                errors.Add(new("app_manifest_source_path_invalid", "Source paths must be explicit relative files or directories within the checkout.", $"{path}.paths"));
        }
    }

    internal static bool WorkspaceSourcesChanged(RuntimeAppManifest baseline, RuntimeAppManifest candidate)
    {
        var before = baseline.Sources;
        var after = candidate.Sources;
        if (before is null || after is null) return before is not null || after is not null;
        if (baseline.PrimarySource != candidate.PrimarySource || before.Count != after.Count) return true;

        foreach (var (key, source) in before)
        {
            if (!after.TryGetValue(key, out var current) ||
                (source.WithoutReleasePin() with { Paths = null }) != (current.WithoutReleasePin() with { Paths = null }) ||
                !(source.Paths ?? []).SequenceEqual(current.Paths ?? [], StringComparer.Ordinal))
            {
                return true;
            }
        }

        static IEnumerable<(string Key, string? SourceRef)> ServiceReferences(RuntimeAppManifest manifest) =>
            manifest.Services.Where(service => service.SourceRef is not null)
                .OrderBy(service => service.Key, StringComparer.Ordinal)
                .Select(service => (service.Key, service.SourceRef));

        return !ServiceReferences(baseline).SequenceEqual(ServiceReferences(candidate));
    }

    private static void ValidateRequired(string? value, string path, List<AppManifestValidationError> errors)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            errors.Add(new("app_manifest_required_field_missing", $"{path} is required.", path));
        }
    }

    // Strict, fail-closed UI validation for role: system manifests. Ordinary manifests keep the
    // permissive runtime behavior (endpoint fallback, path prefixing); a system app's pages are
    // administrator Shell surfaces, so every reference must be explicit and resolvable.
    private static void ValidateSystemUi(RuntimeAppManifest manifest, RuntimeAppUiManifest ui, List<AppManifestValidationError> errors)
    {
        var (entryEndpointKey, entryPath) = AppUiContract.ReadDeclaredEntrypoint(ui);
        if (entryEndpointKey is null)
        {
            errors.Add(new(
                "app_manifest_system_ui_endpoint_required",
                "A system app UI must declare an explicit entrypoint endpoint; the runtime fallback to another endpoint is not allowed for system apps.",
                "$.ui.entrypoint.endpoint"));
        }
        else
        {
            ValidateSystemUiEndpointReference(manifest, entryEndpointKey, "$.ui.entrypoint.endpoint", errors);
        }

        if (entryPath is not null)
        {
            ValidateSystemUiPath(entryPath, "$.ui.entrypoint.path", errors);
        }

        var seenPaths = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in ui.Navigation)
        {
            if (!string.IsNullOrWhiteSpace(item.Path))
            {
                ValidateSystemUiPath(item.Path.Trim(), "$.ui.navigation[].path", errors);
            }

            // Match AppUiContract's first-non-blank runtime resolution: a blank endpoint must not
            // hide a portKey that will be used after the manifest has passed validation.
            var itemEndpointKey = string.IsNullOrWhiteSpace(item.Endpoint) ? item.PortKey : item.Endpoint;
            if (!string.IsNullOrWhiteSpace(itemEndpointKey))
            {
                ValidateSystemUiEndpointReference(manifest, itemEndpointKey.Trim(), "$.ui.navigation[].endpoint", errors);
            }

            // Blank paths fall back to the entrypoint path at runtime, so they participate in
            // duplicate detection under that effective value.
            var effectivePath = string.IsNullOrWhiteSpace(item.Path) ? (entryPath ?? "/") : item.Path.Trim();
            if (!seenPaths.Add(effectivePath))
            {
                errors.Add(new(
                    "app_manifest_system_ui_path_duplicate",
                    $"System app UI declares page path '{effectivePath}' more than once.",
                    "$.ui.navigation[].path"));
            }
        }

        ValidateSystemUiSurface(manifest, ui.Settings, "$.ui.settings", labelRequired: false, errors);
        // A panel tab is labelled by its own text, not by the app's name — several apps' tools share
        // one strip, and one app may contribute several, so "Notes" beats a second copy of the app
        // name. Required for that reason.
        foreach (var panel in ui.Panels)
        {
            ValidateSystemUiSurface(manifest, panel, "$.ui.panels[]", labelRequired: true, errors);
        }
    }

    private static void ValidateSystemUiSurface(
        RuntimeAppManifest manifest,
        RuntimeAppUiSurfaceManifest? surface,
        string jsonPath,
        bool labelRequired,
        List<AppManifestValidationError> errors)
    {
        if (surface is null)
        {
            return;
        }

        // Same first-non-blank resolution the contract performs, so a blank endpoint cannot hide a
        // portKey that validation never saw.
        var endpointKey = string.IsNullOrWhiteSpace(surface.Endpoint) ? surface.PortKey : surface.Endpoint;
        if (string.IsNullOrWhiteSpace(endpointKey))
        {
            errors.Add(new(
                "app_manifest_system_ui_endpoint_required",
                $"A system app UI surface must declare an explicit endpoint; the runtime fallback is not allowed for system apps.",
                $"{jsonPath}.endpoint"));
        }
        else
        {
            ValidateSystemUiEndpointReference(manifest, endpointKey.Trim(), $"{jsonPath}.endpoint", errors);
        }

        if (!string.IsNullOrWhiteSpace(surface.Path))
        {
            ValidateSystemUiPath(surface.Path.Trim(), $"{jsonPath}.path", errors);
        }

        if (labelRequired && string.IsNullOrWhiteSpace(surface.Label))
        {
            errors.Add(new(
                "app_manifest_system_ui_label_required",
                "A panel surface must declare a label: it names a tab that sits beside other apps' tabs.",
                $"{jsonPath}.label"));
        }
    }

    private static void ValidateSystemUiEndpointReference(RuntimeAppManifest manifest, string endpointKey, string path, List<AppManifestValidationError> errors)
    {
        var declared = manifest.Endpoints.FirstOrDefault(endpoint => string.Equals(endpoint.Key, endpointKey, StringComparison.Ordinal));
        if (declared is null)
        {
            errors.Add(new(
                "app_manifest_system_ui_endpoint_unknown",
                $"System app UI references endpoint '{endpointKey}', which is not a declared endpoint.",
                path));
            return;
        }

        if (declared.Protocol is not null &&
            !string.Equals(declared.Protocol, "http", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(declared.Protocol, "https", StringComparison.OrdinalIgnoreCase))
        {
            errors.Add(new(
                "app_manifest_system_ui_endpoint_not_http",
                $"System app UI endpoint '{endpointKey}' must use http or https, not '{declared.Protocol}'.",
                path));
        }
    }

    private static void ValidateSystemUiPath(string value, string path, List<AppManifestValidationError> errors)
    {
        var valid = value.StartsWith("/", StringComparison.Ordinal) &&
            !value.StartsWith("//", StringComparison.Ordinal) &&
            !value.Contains("://", StringComparison.Ordinal) &&
            !value.Contains('?') &&
            !value.Contains('#') &&
            !value.Contains('\\');
        if (!valid)
        {
            errors.Add(new(
                "app_manifest_system_ui_path_invalid",
                $"System app UI page path '{value}' must be root-relative and contain no scheme, host, query, fragment, or backslash.",
                path));
        }
    }

    // Validates a service's docker network mode. `network` is meaningful only under the docker
    // runtime; "host" anywhere else is rejected so the mistake surfaces at install time. null is
    // the default (bridge) and needs no declaration.
    private static void ValidateNetwork(string serviceKey, string runtimeType, string? network, List<AppManifestValidationError> errors)
    {
        const string path = "$.services[].runtimes[].network";
        if (network is null)
        {
            return;
        }

        if (!string.Equals(network, "bridge", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(network, "host", StringComparison.OrdinalIgnoreCase))
        {
            errors.Add(new("app_manifest_service_network_invalid", $"Service '{serviceKey}' network '{network}' must be 'bridge' or 'host'.", path));
            return;
        }

        if (string.Equals(network, "host", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(runtimeType, "docker", StringComparison.Ordinal))
        {
            errors.Add(new("app_manifest_service_network_host_requires_docker", $"Service '{serviceKey}' network 'host' is only supported under the docker runtime.", path));
        }
    }

    // Validates cross-app dependencies: each needs a non-empty app id; each wired endpoint a
    // non-empty key; and the env aliases (HOSTY_DEPENDENCY_{ALIAS}_URL) must be unique across the
    // whole app so two wired endpoints never collide on the same injected variable. The dependency
    // app's existence and the endpoint's existence are NOT checked here (the dependency may not be
    // installed yet) — that surfaces as a start-time notification.
    private static void ValidateDependencies(IReadOnlyList<RuntimeAppDependencyManifest> dependencies, List<AppManifestValidationError> errors)
    {
        const string path = "$.dependencies";
        var seenAliases = new HashSet<string>(StringComparer.Ordinal);
        var seenIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var dependency in dependencies)
        {
            if (string.IsNullOrWhiteSpace(dependency.Id))
            {
                errors.Add(new("app_manifest_dependency_id_required", "dependencies[].id is required.", path));
            }
            else if (!seenIds.Add(dependency.Id))
            {
                // A duplicate id would also crash change-detection's ToDictionary(AppId); reject it here.
                errors.Add(new("app_manifest_dependency_duplicate_id", $"Dependency '{dependency.Id}' is declared more than once.", path));
            }

            foreach (var endpoint in dependency.Endpoints)
            {
                if (string.IsNullOrWhiteSpace(endpoint.Key))
                {
                    errors.Add(new("app_manifest_dependency_endpoint_key_required", $"Dependency '{dependency.Id}' has an endpoint with no key.", path));
                    continue;
                }

                var alias = RuntimePortHelper.NormalizeEnvironmentKey(endpoint.Alias);
                if (!seenAliases.Add(alias))
                {
                    errors.Add(new("app_manifest_dependency_alias_collision", $"Dependency endpoint alias '{endpoint.Alias}' normalizes to the same HOSTY_DEPENDENCY_ variable as another wired endpoint.", path));
                }
            }
        }
    }

    // Validates the one-shot `setup` command. localCommand runtime only — the docker runtime ships a
    // prebuilt image, so a host-side preparation step has no meaning there. Empty is fine (no setup).
    private static void ValidateSetup(string serviceKey, string runtimeType, string? setup, List<AppManifestValidationError> errors)
    {
        if (string.IsNullOrWhiteSpace(setup))
        {
            return;
        }

        if (!string.Equals(runtimeType, "localCommand", StringComparison.Ordinal))
        {
            errors.Add(new("app_manifest_service_setup_requires_local_command", $"Service '{serviceKey}' setup is only supported under the localCommand runtime.", "$.services[].runtimes[].setup"));
        }
    }

    // Validates the privileged `capabilities` list (`--cap-add`). Docker runtime only; each entry
    // must be a known Linux capability name (with or without the CAP_ prefix); no duplicates. These
    // widen container privilege, so they are surfaced for install review — see container-capabilities.md.
    private static void ValidateCapabilities(string serviceKey, string runtimeType, IReadOnlyList<string> capabilities, List<AppManifestValidationError> errors)
    {
        const string path = "$.services[].runtimes[].capabilities";
        if (capabilities.Count == 0)
        {
            return;
        }

        if (!string.Equals(runtimeType, "docker", StringComparison.Ordinal))
        {
            errors.Add(new("app_manifest_service_capabilities_require_docker", $"Service '{serviceKey}' capabilities are only supported under the docker runtime.", path));
            return;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var capability in capabilities)
        {
            if (string.IsNullOrWhiteSpace(capability) || !LinuxCapabilities.IsKnown(capability))
            {
                errors.Add(new("app_manifest_service_capability_invalid", $"Service '{serviceKey}' capability '{capability}' is not a known Linux capability.", path));
            }
            else if (!seen.Add(LinuxCapabilities.Normalize(capability)))
            {
                errors.Add(new("app_manifest_service_capability_duplicate", $"Service '{serviceKey}' capability '{capability}' is declared more than once.", path));
            }
        }
    }

    // Validates the top-level `provides` list — platform capability slots the app fulfills. Each entry
    // is a lowercase kebab token; no blanks, no duplicates. Unknown slot names are deliberately allowed
    // (a manifest may declare a slot a newer Core understands), so validation is shape-only.
    private static readonly Regex ProvidesSlotPattern = new("^[a-z][a-z0-9-]{0,62}$", RegexOptions.Compiled);

    private static void ValidateProvides(IReadOnlyList<string> provides, List<AppManifestValidationError> errors)
    {
        const string path = "$.provides";
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var slot in provides)
        {
            if (string.IsNullOrWhiteSpace(slot) || !ProvidesSlotPattern.IsMatch(slot))
            {
                errors.Add(new("app_manifest_provides_invalid", $"provides entry '{slot}' must match ^[a-z][a-z0-9-]{{0,62}}$.", path));
            }
            else if (!seen.Add(slot))
            {
                errors.Add(new("app_manifest_provides_duplicate", $"provides entry '{slot}' is declared more than once.", path));
            }
        }
    }

    // Validates the top-level `interfaces` map — platform interface declarations other components
    // discover through the registry (draft extension under app.0.1; see ai-agent-bridge/feature.md,
    // "Manifest Interfaces And Registry"). Mirrors `provides`: interface names are shape-checked
    // kebab tokens and unknown names are deliberately allowed, so a manifest may declare an
    // interface a newer Core understands. Declarations are shape-checked: keys must be contract
    // keys unique within their interface ("default" when omitted), paths must be absolute.
    // A skill is prose an agent acts on, so its path is validated at install rather than resolved at
    // read time. The display assets beside it are not — they are display-only, and a missing icon is
    // a cosmetic disappointment. A declaration that escapes the app folder must be refused where the
    // operator is looking at an install, not silently resolve to nothing much later.
    private static void ValidateAgent(RuntimeAppAgentManifest? agent, List<AppManifestValidationError> errors, bool allowRetiredContracts)
    {
        if (agent is null) return;
        if (agent.SkillFile is not null && !allowRetiredContracts)
            errors.Add(new("app_manifest_agent_skill_file_retired", "Replace agent.skillFile with agent.skills entries containing key and a complete SKILL.md directory path.", "$.agent.skillFile"));
        var keys = new HashSet<string>(StringComparer.Ordinal);
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var skill in agent.Skills ?? [])
        {
            if (skill is null || string.IsNullOrWhiteSpace(skill.Key) || !ContractKeyPattern.IsMatch(skill.Key) || !keys.Add(skill.Key))
            {
                errors.Add(new("app_manifest_agent_skill_key_invalid", "Each app skill requires a unique stable kebab-case key.", "$.agent.skills"));
                continue;
            }
            try
            {
                if (skill.Path is null) throw AgentSkillPackages.Invalid("An app skill requires a directory path.");
                AgentSkillPackages.RelativePath(skill.Path);
                if (!paths.Add(skill.Path) || paths.Any(path => path != skill.Path && (path.StartsWith(skill.Path + "/", StringComparison.OrdinalIgnoreCase) || skill.Path.StartsWith(path + "/", StringComparison.OrdinalIgnoreCase))))
                    throw AgentSkillPackages.Invalid("App skill directories must not overlap.");
                if (CoreDataPaths.IsReservedAppRootPath(skill.Path))
                    throw AgentSkillPackages.Invalid("App skill directory conflicts with a reserved app path.");
            }
            catch (AppLifecycleException ex) { errors.Add(new("app_manifest_agent_skill_path_invalid", ex.Message, "$.agent.skills")); }
        }
    }

    private static void ValidateInterfaces(
        IReadOnlyDictionary<string, IReadOnlyList<RuntimeAppInterfaceManifest>> interfaces,
        List<AppManifestValidationError> errors)
    {
        const string path = "$.interfaces";
        foreach (var (name, declarations) in interfaces)
        {
            if (string.IsNullOrWhiteSpace(name) || !ContractKeyPattern.IsMatch(name))
            {
                errors.Add(new("app_manifest_interface_name_invalid", $"interfaces name '{name}' must match ^[a-z][a-z0-9-]{{0,62}}$.", path));
                continue;
            }

            if (declarations is null || declarations.Count == 0)
            {
                errors.Add(new("app_manifest_interface_empty", $"interfaces['{name}'] must declare at least one entry.", path));
                continue;
            }

            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var declaration in declarations)
            {
                if (declaration is null)
                {
                    errors.Add(new("app_manifest_interface_contract_invalid", "Interface declarations must be objects.", path));
                    continue;
                }
                if (name is "assistant" or "speech-to-text" or "text-to-speech" or "live" or "translation" or "tasks" or "task-executor" or "conversation-history" or "agent-sessions" or "agent" && (declaration.Version is null or < 1 || declaration.Capabilities is null))
                {
                    var code = $"app_manifest_{name.Replace('-', '_')}_contract_required";
                    errors.Add(new(code, $"The {name} interface requires a positive integer version and a capabilities array.", path));
                }
                if (declaration.Version is < 1 || declaration.Capabilities is { } capabilities &&
                    (capabilities.Any(capability => string.IsNullOrWhiteSpace(capability) || capability.Length > 200 || !CapabilityNamePattern.IsMatch(capability)) ||
                     capabilities.Distinct(StringComparer.Ordinal).Count() != capabilities.Count))
                {
                    errors.Add(new("app_manifest_interface_contract_invalid", "Interface version must be positive and capability names must be unique contract keys or dot-qualified contract keys.", path));
                }
                var key = string.IsNullOrWhiteSpace(declaration.Key) ? "default" : declaration.Key.Trim();
                if (!ContractKeyPattern.IsMatch(key))
                {
                    errors.Add(new("app_manifest_interface_key_invalid", $"interfaces['{name}'] key '{declaration.Key}' must match ^[a-z][a-z0-9-]{{0,62}}$.", path));
                }
                else if (!seen.Add(key))
                {
                    errors.Add(new("app_manifest_interface_key_duplicate", $"interfaces['{name}'] declares key '{key}' more than once.", path));
                }

                if (!string.IsNullOrWhiteSpace(declaration.Path) && !declaration.Path.Trim().StartsWith("/", StringComparison.Ordinal))
                {
                    errors.Add(new("app_manifest_interface_path_invalid", $"interfaces['{name}'] path '{declaration.Path}' must be an absolute path starting with '/'.", path));
                }
            }
        }
    }

    // Validates the privileged `devices` list (`--device`). Docker runtime only; each entry must be
    // an absolute path under /dev (no `..`, no `:` mapping in v1 — host path == container path); no
    // duplicates. Surfaced for install review — see container-capabilities.md.
    private static void ValidateDevices(string serviceKey, string runtimeType, IReadOnlyList<string> devices, List<AppManifestValidationError> errors)
    {
        const string path = "$.services[].runtimes[].devices";
        if (devices.Count == 0)
        {
            return;
        }

        if (!string.Equals(runtimeType, "docker", StringComparison.Ordinal))
        {
            errors.Add(new("app_manifest_service_devices_require_docker", $"Service '{serviceKey}' devices are only supported under the docker runtime.", path));
            return;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var device in devices)
        {
            var trimmed = device?.Trim() ?? string.Empty;
            if (!trimmed.StartsWith("/dev/", StringComparison.Ordinal) ||
                trimmed.EndsWith('/') ||
                trimmed.Contains("..", StringComparison.Ordinal) ||
                trimmed.Contains(':', StringComparison.Ordinal))
            {
                errors.Add(new("app_manifest_service_device_invalid", $"Service '{serviceKey}' device '{device}' must be an absolute path to a node under /dev (not a directory, no '..' or ':' mapping).", path));
            }
            else if (!seen.Add(trimmed))
            {
                errors.Add(new("app_manifest_service_device_duplicate", $"Service '{serviceKey}' device '{device}' is declared more than once.", path));
            }
        }
    }

    // Validates the opt-in raw-port fields. `Expose`/`Transport` only have meaning under the
    // docker runtime, but the values are validated for whichever runtime is selected so a
    // misconfiguration surfaces at install time rather than silently doing nothing. Under host
    // networking (`hostNetwork`) the container binds the host directly and Core emits no `-p`, so
    // the host-port pin requirement does not apply — the listener's port is the container port.
    private static void ValidatePorts(string serviceKey, IReadOnlyList<RuntimePortManifest> ports, bool hostNetwork, List<AppManifestValidationError> errors)
    {
        const string path = "$.services[].runtimes[].ports";
        foreach (var port in ports)
        {
            if (port.Expose is not null &&
                !string.Equals(port.Expose, "loopback", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(port.Expose, "host", StringComparison.OrdinalIgnoreCase))
            {
                errors.Add(new("app_manifest_port_expose_invalid", $"Service '{serviceKey}' port expose '{port.Expose}' must be 'loopback' or 'host'.", path));
            }

            if (port.Transport is not null)
            {
                if (port.Transport.Count == 0)
                {
                    errors.Add(new("app_manifest_port_transport_invalid", $"Service '{serviceKey}' port transport must list at least one of 'tcp' or 'udp' when declared.", path));
                }

                var seenTransports = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var transport in port.Transport)
                {
                    if (!string.Equals(transport, "tcp", StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(transport, "udp", StringComparison.OrdinalIgnoreCase))
                    {
                        errors.Add(new("app_manifest_port_transport_invalid", $"Service '{serviceKey}' port transport '{transport}' must be 'tcp' or 'udp'.", path));
                    }
                    else if (!seenTransports.Add(transport))
                    {
                        errors.Add(new("app_manifest_port_transport_duplicate", $"Service '{serviceKey}' port transport '{transport}' is declared more than once.", path));
                    }
                }
            }

            // A host-exposed port must pin its host port so router forwarding and the app's
            // advertised port stay constant across restarts (recommend hostPort == containerPort).
            // Skipped under host networking, where there is no `-p` mapping to keep stable.
            if (!hostNetwork &&
                string.Equals(port.Expose, "host", StringComparison.OrdinalIgnoreCase) &&
                port.LocalPort is null && port.HostPort is null)
            {
                errors.Add(new("app_manifest_port_host_requires_pinned_port", $"Service '{serviceKey}' port with expose 'host' must declare an explicit hostPort (recommended equal to containerPort) so router forwarding and the advertised port stay constant.", path));
            }
        }
    }

    internal static void ValidateHealthcheck(string serviceKey, string runtimeType, IReadOnlyList<RuntimePortManifest> ports, RuntimeServiceHealthcheckManifest? healthcheck, List<AppManifestValidationError> errors)
    {
        if (healthcheck is null)
        {
            return;
        }

        const string path = "$.services[].runtimes[].healthcheck";
        var type = healthcheck.Type;

        // Each runtime exposes the check mechanism it can actually honor: docker translates "exec" to a
        // container HEALTHCHECK; localCommand has no container, so Core probes "http"/"tcp" from the
        // host. Cross-runtime types are rejected rather than silently ignored.
        if (string.Equals(runtimeType, "docker", StringComparison.Ordinal))
        {
            if (type is not ("none" or "exec"))
            {
                errors.Add(new("app_manifest_healthcheck_type_invalid", $"Service '{serviceKey}' docker healthcheck.type must be 'none' or 'exec' (http/tcp probing applies to localCommand).", path));
            }

            if (string.Equals(type, "exec", StringComparison.Ordinal) && string.IsNullOrWhiteSpace(healthcheck.Command))
            {
                errors.Add(new("app_manifest_healthcheck_command_required", $"Service '{serviceKey}' healthcheck.type 'exec' requires a non-empty command.", path));
            }
        }
        else
        {
            if (type is not ("none" or "http" or "tcp"))
            {
                errors.Add(new("app_manifest_healthcheck_type_invalid", $"Service '{serviceKey}' localCommand healthcheck.type must be 'none', 'http', or 'tcp' (exec applies to docker).", path));
            }

            if (type is "http" or "tcp")
            {
                if (ports.Count == 0)
                {
                    errors.Add(new("app_manifest_healthcheck_port_required", $"Service '{serviceKey}' healthcheck.type '{type}' requires the service to declare at least one port to probe.", path));
                }
                else if (healthcheck.Port is int declaredPort && !ports.Any(candidate => candidate.ContainerPort == declaredPort))
                {
                    errors.Add(new("app_manifest_healthcheck_port_unknown", $"Service '{serviceKey}' healthcheck.port {declaredPort} does not match any declared container port.", path));
                }
            }
        }

        if (healthcheck.IntervalSeconds is <= 0)
        {
            errors.Add(new("app_manifest_healthcheck_interval_invalid", $"Service '{serviceKey}' healthcheck.intervalSeconds must be greater than zero.", path));
        }

        if (healthcheck.TimeoutSeconds is <= 0)
        {
            errors.Add(new("app_manifest_healthcheck_timeout_invalid", $"Service '{serviceKey}' healthcheck.timeoutSeconds must be greater than zero.", path));
        }

        if (healthcheck.Retries is <= 0)
        {
            errors.Add(new("app_manifest_healthcheck_retries_invalid", $"Service '{serviceKey}' healthcheck.retries must be greater than zero.", path));
        }

        if (healthcheck.GracePeriodSeconds is < 0)
        {
            errors.Add(new("app_manifest_healthcheck_grace_invalid", $"Service '{serviceKey}' healthcheck.gracePeriodSeconds must be zero or greater.", path));
        }
    }

}

internal interface IAppRuntimeAdapter
{
    string Type { get; }

    Task<AppRuntimeStartResult> StartAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default);

    Task<AppRuntimeOperationResult> StopAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default);

    Task<AppRuntimeOperationResult> RemoveAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default);

    Task<AppRuntimeLogsResult> GetLogsAsync(RuntimeLifecycleContext context, int tail, CancellationToken cancellationToken = default);

    Task<AppRuntimeHealthResult> GetHealthAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default);
}

// Implemented by a runtime adapter that can resolve a compiled artifact's mutable pointer to its
// immutable identity remotely, without materializing it. The lifecycle service uses it at plan time
// to surface an artifact-digest change even when the manifest is byte-identical.
internal interface IRuntimePreparation
{
    Task<RuntimePreparation> PrepareAsync(RuntimeLifecycleContext context, CancellationToken ct);
}

internal sealed record RuntimePreparation(IReadOnlyDictionary<string, ArtifactLock> Artifacts, string[] SetupServices);

internal interface IImageDigestResolver
{
    Task<string?> ResolveRemoteDigestAsync(RuntimeDockerImage image, CancellationToken cancellationToken = default);
}

// Discovers which apps currently have a running Hosty-labelled container, so the supervisor can reconcile
// the "persisted stopped but actually running" drift (C-M1) that per-app health observation — which only
// probes apps Core already believes running — never catches.
internal interface IRunningContainerProbe
{
    Task<IReadOnlySet<string>> ListRunningAppIdsAsync(CancellationToken cancellationToken = default);
}

// Indirection over the `docker` CLI so the adapter's resolve/run/inspect logic is unit-testable
// without a daemon. Unlike RunDockerAsync it never throws on a non-zero exit — callers inspect
// ExitCode — but a missing CLI surfaces as DockerUnavailableException.
internal interface IDockerCommandRunner
{
    // `environment` is injected into the docker CLI process (not the argv), so secret-bearing values
    // referenced by `-e KEY` (name only) never appear in ps/`/proc/*/cmdline` (C-M5).
    Task<DockerCommandResult> RunAsync(IReadOnlyList<string> args, IReadOnlyDictionary<string, string>? environment = null, CancellationToken cancellationToken = default);
    Task<DockerCommandResult> RunBoundedAsync(IReadOnlyList<string> args, int outputLimit, CancellationToken cancellationToken)
        => RunAsync(args, null, cancellationToken);
}

internal sealed record DockerCommandResult(int ExitCode, string StandardOutput, string StandardError);

internal sealed class DockerUnavailableException(string message) : Exception(message);

// Default runner: shells out to the `docker` CLI via the shared ProcessRunner (concurrent stream drain,
// kill-on-cancel, disposal). The absolute deadline is deliberately generous: docker control ops are
// quick, but `docker pull` can legitimately run for minutes on large images, so it only bounds a
// genuinely wedged daemon rather than a slow-but-progressing pull.
internal sealed class ProcessDockerCommandRunner(TimeSpan? timeout = null) : IDockerCommandRunner
{
    private readonly TimeSpan timeout = timeout ?? TimeSpan.FromMinutes(30);

    public Task<DockerCommandResult> RunAsync(IReadOnlyList<string> args, IReadOnlyDictionary<string, string>? environment = null, CancellationToken cancellationToken = default)
        => RunCoreAsync(args, environment, cancellationToken, null);

    public Task<DockerCommandResult> RunBoundedAsync(IReadOnlyList<string> args, int outputLimit, CancellationToken cancellationToken)
        => RunCoreAsync(args, null, cancellationToken, outputLimit);

    private async Task<DockerCommandResult> RunCoreAsync(IReadOnlyList<string> args, IReadOnlyDictionary<string, string>? environment, CancellationToken cancellationToken, int? outputLimit)
    {
        var startInfo = new System.Diagnostics.ProcessStartInfo { FileName = "docker" };
        foreach (var arg in args)
        {
            startInfo.ArgumentList.Add(arg);
        }

        // Inject secret env values into the docker process (read by `-e KEY` name-only args), keeping
        // them out of the argv other local users can read via ps/`/proc/*/cmdline` (C-M5).
        if (environment is not null)
        {
            foreach (var pair in environment)
            {
                startInfo.Environment[pair.Key] = pair.Value;
            }
        }

        ProcessRunResult result;
        try
        {
            result = await ProcessRunner.RunAsync(startInfo, timeout, cancellationToken, outputLimit);
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            throw new DockerUnavailableException(ex.Message);
        }

        if (result.TimedOut)
        {
            throw new DockerUnavailableException($"docker command timed out after {timeout.TotalSeconds:0}s: docker {string.Join(' ', args)}");
        }

        return new DockerCommandResult(result.ExitCode, result.StandardOutput, result.StandardError);
    }
}

internal sealed partial class DockerRuntimeAdapter(
    HostyCoreRuntimeConfig config,
    AppServiceTokenService serviceTokens,
    ILogger<DockerRuntimeAdapter> logger,
    IDockerCommandRunner? dockerRunner = null,
    TimeSpan? digestProbeTimeout = null,
    // Fast registry HTTP path for remote digest lookups; null falls straight through to the docker
    // CLI, which is also what happens whenever it cannot answer a given image.
    IRegistryDigestResolver? registryDigestResolver = null,
    // Public half of the delegated-token key, injected into app environments so apps can validate
    // delegated tokens locally. Optional so existing direct constructions stay valid; DI supplies it.
    DelegatedTokenSigningKey? delegatedTokenKey = null,
    // Mints the app's own identity token, so a sibling app can verify who is calling it with the
    // public key above. Optional for the same reason as that key; DI supplies it.
    AppIdentityTokenService? appIdentityTokens = null,
    // The live public origin, injected into every app's environment when its container is created.
    // Optional so existing direct constructions stay valid; DI supplies it, and without it the startup
    // env baseline stands in.
    CorePublicOriginResolver? corePublicOrigin = null,
    DockerCoreListener? dockerCoreListener = null) : IAppRuntimeAdapter, IRuntimePreparation, IImageDigestResolver, IRunningContainerProbe
{
    // Resolved per container create rather than once: a saved origin must reach the next app that starts,
    // not only the apps started after the next Core restart.
    private string CorePublicOrigin => corePublicOrigin?.Effective ?? config.EffectiveCorePublicOrigin;

    // App ids already advised about WSL2 P2P throttling, so the warning is logged once per app
    // per Core process rather than on every (health-driven) restart. Instance field on the DI
    // singleton: its lifetime is the process, and it is bounded by the number of distinct apps
    // ever started (small), so it does not need explicit eviction.
    private readonly ConcurrentDictionary<string, byte> wslMirroredAdvised = new(StringComparer.Ordinal);

    // Image id -> its first repo digest, for health's drift reporting. An image id is the digest of
    // that image's own config, so the content it names never changes and the mapping is stable for
    // the life of the process; only re-tagging the identical content under another repository could
    // add an entry, which does not change what the container is running. Bounded by the number of
    // distinct images this host has run, so it needs no eviction. Failures are NOT cached: an image
    // built locally has no repo digest at all, and re-asking costs nothing once the lookup is batched.
    private readonly ConcurrentDictionary<string, string> imageRepoDigests = new(StringComparer.Ordinal);

    // Kernel info files whose contents mark a WSL2 environment; allocated once, not per check.
    private static readonly string[] WslKernelInfoPaths = ["/proc/sys/kernel/osrelease", "/proc/version"];

    // Indirection over the `docker` CLI so the resolve/run/inspect logic is unit-testable without a
    // daemon. DI never registers one, so production uses the process runner; tests inject a fake.
    private readonly IDockerCommandRunner runner = dockerRunner ?? new ProcessDockerCommandRunner();

    // Deadline for one remote digest lookup (ResolveRemoteDigestAsync). Generous next to a healthy
    // registry round-trip, which is seconds at worst, because exceeding it costs an operator a real
    // verdict — it degrades that service to "unknown" rather than reporting an update. Overridable
    // only so tests can hit the deadline without waiting it out; DI never supplies one.
    private readonly TimeSpan probeTimeout = digestProbeTimeout ?? TimeSpan.FromSeconds(30);

    public string Type => "docker";

    public async Task<AppRuntimeStartResult> StartAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default)
    {
        if (dockerCoreListener is not null) await dockerCoreListener.EnsureReadyAsync(cancellationToken);
        var endpoints = new List<AppEndpointContract>();
        var services = OrderServices(context.Manifest.Services);
        await RemoveObsoleteServicesAsync(context, cancellationToken);
        using var admission = await CoreEnvironmentResources.AdmitAsync(config, runner, context.App.Id, services.Count, cancellationToken,
            replacementServices: services.Select(s => s.Key).ToHashSet(StringComparer.Ordinal),
            totalServices: context.AllServices.Count(s => s.Runtime.Type == "docker"));
        var resolvedLocks = new Dictionary<string, ArtifactLock>(StringComparer.Ordinal);

        MaybeAdviseWslMirroredNetworking(context, services);

        // Siblings that `dependsOn` one another reach each other by service-name DNS over a
        // per-app user network, so the internal port never needs host publishing. Containers
        // run standalone otherwise, so only create the network when discovery is actually used.
        var dependencyNetwork = RequiresUserNetwork(context.AllServices) ? BuildNetworkName(config.InstanceId, context.App.Id) : null;
        var createdDependencyNetwork = false;
        if (dependencyNetwork is not null)
        {
            var network = await runner.RunAsync(["network", "create", "--label", "hosty.instance=" + config.InstanceId,
                "--label", "hosty.app.id=" + context.App.Id, dependencyNetwork], cancellationToken: cancellationToken);
            createdDependencyNetwork = network.ExitCode == 0;
            if (!createdDependencyNetwork)
            {
                var owner = await runner.RunAsync(["network", "inspect", "--format", "{{ index .Labels \"hosty.instance\" }}|{{ index .Labels \"hosty.app.id\" }}", dependencyNetwork], cancellationToken: cancellationToken);
                // Before ownership labels, every instance used this exact app network name. Reuse
                // those networks on upgrade without deleting live endpoints or asserting ownership
                // for Finish; destructive cleanup still requires the full instance label.
                if (owner.ExitCode != 0 || owner.StandardOutput.Trim() != config.InstanceId + "|" + context.App.Id
                    && owner.StandardOutput.Trim() is not ("|" or "<no value>|<no value>"))
                    throw new AppLifecycleException("runtime_network_unverified", "Cannot verify the app network owner: " + network.StandardError);
            }
        }

        // Track containers this start actually created so a later service failing can unwind them (C-H5):
        // otherwise service B failing leaves service A running while the record is recorded stopped, and
        // the health observer (which only probes persisted-running apps) never reconciles it.
        var startedContainers = new List<string>();
        try
        {
        foreach (var service in services)
        {
            if (service.Image is null)
            {
                throw new AppLifecycleException("runtime_profile_invalid", $"Docker service '{service.Key}' does not declare an image.");
            }

            var sourceCommand = await DockerSourceRuntime.PrepareAsync(context, service, runner, cancellationToken, config.InstanceId);
            var hostNetwork = service.Runtime.IsHostNetwork;
            var containerName = BuildContainerName(config.InstanceId, context.App.Id, service.Key);
            var existingLock = context.App.ArtifactLocks?.GetValueOrDefault(service.Key);

            // Adoption: when a Core-owned container for this service is already running the exact image
            // its lock pins, keep it running instead of docker rm -f + docker run. This is what makes a
            // keep-apps Core restart (light stop) non-disruptive — the app never blips and its published
            // host ports never churn. Any mismatch (not running, different image, no digest lock, a
            // foreign/unlabelled container, or a service token the current signing key rejects) falls
            // through to the normal recreate path below. Adopted
            // containers are intentionally NOT added to startedContainers: this start did not create
            // them, so a later sibling's failure must not tear a healthy running service down.
            if (service.Runtime.SourceMount is null && (admission is null || await admission.MatchesAsync(runner, containerName, cancellationToken)) && await TryAdoptRunningContainerAsync(context.App.Id, containerName, service.Image, existingLock, cancellationToken, context, service))
            {
                resolvedLocks[service.Key] = existingLock!;
                AppendServiceEndpoints(endpoints, service, AssignServicePorts(context, service, hostNetwork), config);
                logger.LogInformation(
                    "Adopted already-running container '{Container}' for app '{AppId}' (image matches lock); skipping recreate.",
                    containerName, context.App.Id);
                continue;
            }

            await RemoveContainerIfOwnedAsync(context.App.Id, containerName, cancellationToken);

            // Resolve what to run from the lock instead of blindly running the mutable tag: a locked
            // digest is reused (pulled only if missing), a lockless app is backfilled once (TOFU).
            // See A3/A4/A8.
            var (runReference, resolvedLock) = service.Runtime.Build is not null
                ? await DockerSourceRuntime.ResolveBuildAsync(context, service, runner, existingLock, cancellationToken)
                : sourceCommand is not null && existingLock is { Kind: "development-image", ImageDigest: not null }
                    ? await DockerSourceRuntime.ResolveLocalImageAsync(existingLock.ImageDigest, existingLock, runner, cancellationToken)
                    : await ResolveImageRunReferenceAsync(service.Image, existingLock, cancellationToken, context.ReportUpdateProgress is null ? null : () => context.ReportUpdateProgress("downloading", service.Key));
            // A locally supplied SDK image may have no registry digest. Lock its content ID instead
            // of silently following a mutable local tag on the next development restart.
            if (sourceCommand is not null && resolvedLock.ImageDigest is null)
                (runReference, resolvedLock) = await DockerSourceRuntime.ResolveLocalImageAsync(runReference, null, runner, cancellationToken);
            resolvedLocks[service.Key] = resolvedLock;
            if (context.ReportUpdateProgress is not null) await context.ReportUpdateProgress("starting", service.Key);
            if (context.ReportLaunchProgress is not null) await context.ReportLaunchProgress("starting", service.Key);

            // Secret-bearing env (app settings + the service token) is passed by NAME on the argv and by
            // VALUE through the docker process environment, so the values never land in ps/cmdline (C-M5).
            var containerEnvironment = new Dictionary<string, string>(StringComparer.Ordinal);

            var runArgs = new List<string>
            {
                "run",
                "-d",
                "--name",
                containerName,
                "--restart",
                "no",
                "--add-host",
                $"host.docker.internal:{dockerCoreListener?.Gateway ?? "host-gateway"}",
                "--label",
                $"hosty.app.id={context.App.Id}",
                "--label",
                $"hosty.app.service={service.Key}",
                "--label",
                "hosty.service.configuration=" + ServiceConfigurationFingerprint(context, service),
                "-e",
                $"HOSTY_APP_ID={context.App.Id}",
                "-e",
                $"HOSTY_APP_INSTALLATION_ID={PanelIdentity.Installation(context.App)}",
                "-e",
                $"HOSTY_APP_SERVICE_KEY={service.Key}",
            };
            if (config.InstanceId.Length > 0)
            {
                // Only non-default instances stamp the label: the default instance's containers must
                // stay identical to what earlier Cores produced, and its ownership checks read an
                // absent label as the empty id anyway.
                runArgs.Add("--label");
                runArgs.Add($"{InstanceLabel}={config.InstanceId}");
            }
            if (hostNetwork)
            {
                // Host networking shares the host's network namespace: the container's listeners
                // bind the host interfaces directly (no NAT, no `-p`). It is mutually exclusive
                // with a user network, so siblings reach this service via host.docker.internal at
                // its container port (see BuildDockerServiceUrl) rather than a network alias.
                runArgs.Add("--network");
                runArgs.Add("host");
            }
            else if (dependencyNetwork is not null)
            {
                // The service key is a DNS-safe contract key, used directly as the network alias
                // so siblings resolve `http://{service.Key}:{containerPort}`.
                runArgs.Add("--network");
                runArgs.Add(dependencyNetwork);
                runArgs.Add("--network-alias");
                runArgs.Add(service.Key);
            }

            // Privileged extras (validated + install-review gated): Linux capabilities and host
            // device nodes, e.g. NET_ADMIN + /dev/net/tun for an in-container VPN.
            if (admission is not null) runArgs.AddRange(admission.Arguments);
            runArgs.AddRange(BuildPrivilegedArguments(service.Runtime));
            runArgs.AddRange(BuildHealthcheckArguments(service.Runtime));

            foreach (var environment in BuildDockerCoreEnvironment(config, CorePublicOrigin))
            {
                runArgs.Add("-e");
                runArgs.Add(environment);
            }

            foreach (var setting in context.App.Settings.Values.Where(setting =>
                service.Injection?.Settings is not { } allowed || allowed.Contains(setting.Key, StringComparer.Ordinal)))
            {
                if (!string.IsNullOrWhiteSpace(setting.Value))
                {
                    runArgs.Add("-e");
                    runArgs.Add(setting.Key);
                    containerEnvironment[setting.Key] = setting.Value!;
                }
            }

            foreach (var environment in service.Runtime.Environment)
            {
                runArgs.Add("-e");
                runArgs.Add($"{environment.Key}={environment.Value}");
            }

            if (service.Injection?.AppServiceToken != false)
            {
                runArgs.Add("-e");
                runArgs.Add("HOSTY_APP_SERVICE_TOKEN");
                containerEnvironment["HOSTY_APP_SERVICE_TOKEN"] = serviceTokens.CreateRuntimeToken(context.App);
            }

            if (delegatedTokenKey is not null)
            {
                runArgs.Add("-e");
                runArgs.Add("HOSTY_DELEGATED_TOKEN_PUBLIC_KEY");
                containerEnvironment["HOSTY_DELEGATED_TOKEN_PUBLIC_KEY"] = delegatedTokenKey.PublicKeySpkiBase64;
            }

            if (appIdentityTokens is not null && service.Injection?.AppIdentityToken != false)
            {
                runArgs.Add("-e");
                runArgs.Add("HOSTY_APP_IDENTITY_TOKEN");
                containerEnvironment["HOSTY_APP_IDENTITY_TOKEN"] = appIdentityTokens.CreateToken(context.App.Id);
            }

            foreach (var telemetry in BuildTelemetryEnvironment(context, service.Key))
            {
                runArgs.Add("-e");
                runArgs.Add(telemetry);
            }

            foreach (var dependency in context.DependencyUrls)
            {
                runArgs.Add("-e");
                // A dependency endpoint published on the host's loopback is unreachable from inside
                // this container, so rewrite its host for HTTP and non-HTTP protocols alike.
                // The dependency must publish the endpoint host-reachable
                // (expose:host) for this to connect — see cross-app-dependencies.md.
                runArgs.Add($"HOSTY_DEPENDENCY_{RuntimePortHelper.NormalizeEnvironmentKey(dependency.Key)}_URL={BuildDockerDependencyUrl(dependency.Value)}");
            }

            foreach (var serviceUrl in RuntimeServiceDiscovery.BuildEnvironment(context.AllServices, service, (target, port) =>
                RuntimeServiceDiscovery.BuildPeerUrl(context, service, target, port)))
            {
                runArgs.Add("-e");
                runArgs.Add($"{serviceUrl.Key}={serviceUrl.Value}");
            }

            var assignedPorts = AssignServicePorts(context, service, hostNetwork);
            var browserEndpoints = new List<AppEndpointContract>();
            AppendServiceEndpoints(browserEndpoints, service, assignedPorts, config);
            var browserApp = context.App with { BrowserOriginScope = config.InstanceId };
            foreach (var environment in LocalBrowserOrigins.Environment(browserApp, context.App.Endpoints.Select(endpoint =>
                endpoint with { Url = browserEndpoints.FirstOrDefault(e => e.Service == endpoint.Service && e.Port == endpoint.Port)?.Url ?? endpoint.Url })))
            {
                runArgs.Add("-e");
                runArgs.Add($"{environment.Key}={environment.Value}");
            }
            foreach (var port in service.Runtime.Ports)
            {
                if (port.ContainerPort is null)
                {
                    continue;
                }

                var key = port.Key ?? port.ContainerPort.Value.ToString(System.Globalization.CultureInfo.InvariantCulture);
                runArgs.AddRange(BuildPortArguments(port, assignedPorts[key], port.ContainerPort.Value, hostNetwork));
            }

            foreach (var storage in RuntimeServiceStorage.Resolve(context.Manifest, service))
            {
                var root = storage.Cache ? context.AppCachePath ?? Path.Combine(context.AppRoot, "cache") : context.AppDataPath;
                var hostPath = RuntimeServiceStorage.PreparePath(root, storage.Target.SubPath);
                runArgs.AddRange(["-v", $"{hostPath}:{storage.ContainerPath}:{storage.Target.Mode}",
                    "-e", $"{storage.Environment}={storage.ContainerPath}"]);
            }

            var serviceMounts = RuntimeMountPlanner.ForService(context.Mounts, service.Key);
            runArgs.AddRange(RuntimeMountPlanner.BuildDockerVolumeArguments(serviceMounts));
            foreach (var mountEnvironment in RuntimeMountPlanner.BuildMountEnvironment(serviceMounts, useContainerPath: true))
            {
                runArgs.Add("-e");
                runArgs.Add($"{mountEnvironment.Key}={mountEnvironment.Value}");
            }

            if (sourceCommand is not null) runArgs.AddRange(sourceCommand.Arguments);
            runArgs.Add(runReference);
            if (sourceCommand is not null) runArgs.AddRange(sourceCommand.Command);
            _ = await RunDockerAsync(runArgs, ignoreFailures: false, cancellationToken, environment: containerEnvironment);
            startedContainers.Add(containerName);

            AppendServiceEndpoints(endpoints, service, assignedPorts, config);
        }
        }
        catch
        {
            // Unwind the partial start: remove the containers we created (owned-checked) and drop the
            // per-app network if we created it, so a failed multi-service start leaves nothing running.
            foreach (var containerName in startedContainers)
            {
                await RemoveContainerIfOwnedAsync(context.App.Id, containerName, CancellationToken.None);
            }

            if (createdDependencyNetwork && dependencyNetwork is not null)
            {
                _ = await RunDockerAsync(["network", "rm", dependencyNetwork], ignoreFailures: true, CancellationToken.None);
            }

            throw;
        }

        return new AppRuntimeStartResult("running", endpoints, resolvedLocks,
            services.Where(service => startedContainers.Contains(BuildContainerName(config.InstanceId, context.App.Id, service.Key))).Select(service => service.Key).ToArray());
    }

    public async Task<AppRuntimeOperationResult> StopAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default)
    {
        var stillRunning = new List<string>();
        foreach (var service in context.Manifest.Services)
        {
            var containerName = BuildContainerName(config.InstanceId, context.App.Id, service.Key);
            _ = await RunDockerAsync(["stop", containerName], ignoreFailures: true, cancellationToken);
            if (await IsContainerRunningAsync(containerName, cancellationToken))
            {
                stillRunning.Add(containerName);
            }
        }

        if (stillRunning.Count > 0)
        {
            // Never report "stopped" while a container is actually still running: that is the exact drift
            // where the record says stopped, health observation (which only probes persisted-running apps)
            // skips it, and it stays wrong forever (C-M1). Surface a failure so the record stays truthful.
            throw new AppLifecycleException(
                "docker_stop_incomplete",
                $"docker stop did not stop container(s): {string.Join(", ", stillRunning)}.");
        }

        return new AppRuntimeOperationResult("stopped");
    }

    public async Task<AppRuntimeOperationResult> RemoveAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default)
    {
        foreach (var service in context.Manifest.Services)
        {
            await RemoveContainerIfOwnedAsync(context.App.Id, BuildContainerName(config.InstanceId, context.App.Id, service.Key),
                cancellationToken, requireSuccess: context.ConfirmServiceAbsence);
        }

        // Drop the per-app discovery network (no-op when it was never created); containers are
        // already removed above so detachment cannot fail.
        _ = await RunDockerAsync(["network", "rm", BuildNetworkName(config.InstanceId, context.App.Id)], ignoreFailures: true, cancellationToken);

        return new AppRuntimeOperationResult("removed");
    }

    public async Task<AppRuntimeLogsResult> GetLogsAsync(RuntimeLifecycleContext context, int tail, CancellationToken cancellationToken = default)
    {
        var services = new List<AppRuntimeServiceLogs>();
        var lines = new List<string>();
        foreach (var service in context.Manifest.Services)
        {
            var output = await RunRawAsync(
                ["logs", "--tail", Math.Clamp(tail, 1, 1000).ToString(System.Globalization.CultureInfo.InvariantCulture), BuildContainerName(config.InstanceId, context.App.Id, service.Key)],
                cancellationToken);
            // Docker returns the application's stderr on the CLI's stderr, including compiler/watch
            // failures. Omitting it makes failed source launches appear to have silently stopped.
            var text = output.ExitCode == 0
                ? string.Join(Environment.NewLine, new[] { output.StandardOutput.TrimEnd(), output.StandardError.TrimEnd() }.Where(part => part.Length > 0))
                : string.Empty;
            services.Add(new AppRuntimeServiceLogs(service.Key, text));
            if (text.Length > 0)
            {
                lines.Add($"== {service.Key} ==");
                lines.Add(text);
            }
        }

        return new AppRuntimeLogsResult(string.Join(Environment.NewLine, lines), services);
    }

    public async Task<AppRuntimeHealthResult> GetHealthAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken = default)
    {
        var services = await InspectServicesHealthAsync(
            context.App.Id,
            [.. context.Manifest.Services.Select(service => service.Key)],
            context.ConfirmServiceAbsence || context.BoundWorktreeId is not null,
            cancellationToken);

        return new AppRuntimeHealthResult(SummarizeHealthStatus(services), services);
    }

    // Aggregate container statuses into one app status. Liveness (Status) decides first; the
    // container HEALTHCHECK signal (Health) only refines the all-running case so existing outcomes
    // are unchanged: all stopped -> stopped; some up + some down -> unhealthy (partial outage);
    // otherwise unknown. New, additive: all up but any failing its healthcheck -> degraded; all up
    // but any still starting -> starting; all up and healthy/no-healthcheck -> healthy.
    internal static string SummarizeHealthStatus(IReadOnlyList<AppRuntimeServiceHealth> services)
    {
        if (services.Count == 0)
        {
            return "unknown";
        }

        if (services.All(service => string.Equals(service.Status, "running", StringComparison.Ordinal)))
        {
            if (services.Any(service => string.Equals(service.Health, "unhealthy", StringComparison.Ordinal)))
            {
                return "degraded";
            }

            if (services.Any(service => string.Equals(service.Health, "starting", StringComparison.Ordinal)))
            {
                return "starting";
            }

            return "healthy";
        }

        if (services.All(service => string.Equals(service.Status, "stopped", StringComparison.Ordinal)))
        {
            return "stopped";
        }

        return services.Any(service => string.Equals(service.Status, "running", StringComparison.Ordinal))
            ? "unhealthy"
            : "unknown";
    }

    // Inspects ALL of an app's service containers in one `docker inspect` call, then resolves the
    // running images' first repo digests (`repository@sha256:...`) so clients can detect
    // "running != lock" drift. A bound workspace reports an unverified container as unknown so a
    // failed launch cannot hide a surviving writer when the daemon is inaccessible.
    //
    // One spawn per app rather than two per service: this runs for every believed-running app on every
    // 15s supervision tick, where a per-service pair of spawns made steady-state process churn scale
    // with container count for a reading that is usually unchanged.
    private async Task<IReadOnlyList<AppRuntimeServiceHealth>> InspectServicesHealthAsync(
        string appId,
        IReadOnlyList<string> serviceKeys,
        bool requireConfirmedAbsence,
        CancellationToken cancellationToken)
    {
        if (serviceKeys.Count == 0)
        {
            return [];
        }

        // Container names are derived, so two service keys can normalize onto one name (see
        // BuildContainerName). Inspect each distinct name once and fan the answer back out.
        var namesByService = serviceKeys.ToDictionary(
            key => key,
            key => BuildContainerName(config.InstanceId, appId, key),
            StringComparer.Ordinal);
        var distinctNames = namesByService.Values.Distinct(StringComparer.Ordinal).ToArray();

        // Tab-separated so an empty middle field cannot shift columns. {{.Name}} leads so each line
        // identifies its own container: docker emits one line per FOUND container and reports the
        // missing ones on stderr, so position alone could not be trusted to map a line back to the
        // name that produced it. {{.Image}} is the image id; {{.Config.Image}} is the reference the
        // container was launched with (the pinned digest). {{if .State.Health}} guards the health
        // field: .State.Health is nil when the image declares no HEALTHCHECK, and an unguarded
        // {{.State.Health.Status}} would error out the whole inspect. RestartCount and StartedAt are
        // observation-only signals for uptime / crash-loop legibility.
        const string format = "{{.Name}}\t{{.State.Status}}\t{{.State.Pid}}\t{{.State.ExitCode}}\t{{.Image}}\t{{.Config.Image}}\t{{if .State.Health}}{{.State.Health.Status}}{{end}}\t{{.RestartCount}}\t{{.State.StartedAt}}";
        // A batch naming one absent container exits non-zero while still printing good lines for
        // the others. Only Docker's per-name missing-object diagnostic confirms absence.
        var inspect = await RunRawAsync(["inspect", "--format", format, .. distinctNames], cancellationToken);
        var parsedByName = new Dictionary<string, ContainerInspectInfo>(StringComparer.Ordinal);
        foreach (var line in (inspect.StandardOutput ?? string.Empty)
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var separator = line.IndexOf('\t', StringComparison.Ordinal);
            if (separator <= 0)
            {
                continue;
            }

            // docker reports the name as "/container-name".
            var name = line[..separator].TrimStart('/');
            if (!string.IsNullOrEmpty(name))
            {
                parsedByName[name] = ParseContainerInspect(line[(separator + 1)..]);
            }
        }

        var repoDigests = await ResolveImageRepoDigestsAsync(
            [.. parsedByName.Values
                .Select(parsed => parsed.ImageId)
                .Where(imageId => !string.IsNullOrWhiteSpace(imageId))
                .Select(imageId => imageId!)
                .Distinct(StringComparer.Ordinal)],
            cancellationToken);

        var services = new List<AppRuntimeServiceHealth>(serviceKeys.Count);
        foreach (var serviceKey in serviceKeys)
        {
            var name = namesByService[serviceKey];
            if (!parsedByName.TryGetValue(name, out var parsed))
            {
                var stopped = !requireConfirmedAbsence || IsMissingContainer(inspect.StandardError, name);
                services.Add(new AppRuntimeServiceHealth(serviceKey, stopped ? "stopped" : "unknown", null, null, null, null,
                    stopped ? null : "Docker could not verify the state of this container."));
                continue;
            }

            var image = parsed.ConfigImage;
            if (!string.IsNullOrWhiteSpace(parsed.ImageId) &&
                repoDigests.TryGetValue(parsed.ImageId!, out var repoDigest) &&
                !string.IsNullOrWhiteSpace(repoDigest))
            {
                image = repoDigest;
            }

            services.Add(new AppRuntimeServiceHealth(
                Service: serviceKey,
                Status: parsed.Status,
                ProcessId: parsed.Pid,
                ExitCode: parsed.ExitCode,
                LogPath: null,
                WorkingDirectory: null,
                Message: null,
                Image: string.IsNullOrWhiteSpace(image) ? null : image,
                Health: parsed.Health,
                RestartCount: parsed.RestartCount,
                StartedAt: parsed.StartedAt));
        }

        return services;
    }

    // Parses the tab-separated `docker inspect` line above. Maps docker's container state to the
    // "running"/"stopped" vocabulary the rest of Core uses (anything not actively running is stopped).
    internal static ContainerInspectInfo ParseContainerInspect(string output)
    {
        var fields = (output ?? string.Empty).Trim().Split('\t');
        var rawStatus = fields.Length > 0 ? fields[0].Trim() : string.Empty;
        var status = string.Equals(rawStatus, "running", StringComparison.OrdinalIgnoreCase) ? "running" : "stopped";
        int? pid = fields.Length > 1 && int.TryParse(fields[1].Trim(), out var p) && p > 0 ? p : null;
        int? exitCode = fields.Length > 2 && int.TryParse(fields[2].Trim(), out var c) ? c : null;
        var imageId = fields.Length > 3 ? NullIfBlank(fields[3]) : null;
        var configImage = fields.Length > 4 ? NullIfBlank(fields[4]) : null;
        // Container HEALTHCHECK result; blank (the `{{if .State.Health}}` guard) means the image
        // declares no healthcheck, which is no signal rather than a failure.
        var health = fields.Length > 5 ? NormalizeHealth(fields[5]) : null;
        int? restartCount = fields.Length > 6 && int.TryParse(fields[6].Trim(), out var r) && r >= 0 ? r : null;
        var startedAt = fields.Length > 7 ? NullIfNeverStarted(fields[7]) : null;
        return new ContainerInspectInfo(status, pid, exitCode, imageId, configImage, health, restartCount, startedAt);
    }

    // Normalizes docker's health status to a lowercase {healthy|unhealthy|starting}; anything else
    // (blank, "none", unrecognized) is null so "no healthcheck" reads as no signal, not a failure.
    internal static string? NormalizeHealth(string? value)
        => (value ?? string.Empty).Trim().ToLowerInvariant() switch
        {
            "healthy" => "healthy",
            "unhealthy" => "unhealthy",
            "starting" => "starting",
            _ => null,
        };

    // Docker reports the zero value "0001-01-01T00:00:00Z" for a container that never started.
    private static string? NullIfNeverStarted(string? value)
    {
        var trimmed = (value ?? string.Empty).Trim();
        return trimmed.Length == 0 || trimmed.StartsWith("0001-01-01", StringComparison.Ordinal) ? null : trimmed;
    }

    internal sealed record ContainerInspectInfo(
        string Status,
        int? Pid,
        int? ExitCode,
        string? ImageId,
        string? ConfigImage,
        string? Health = null,
        int? RestartCount = null,
        string? StartedAt = null);

    // Resolves the reference to actually run and the lock to persist, from the manifest image and any
    // existing per-service lock. See runtime-app-marketplace.md ("Start / restart" and "Core start
    // (lock backfill)"):
    //   - existing digest lock: run the locked digest, pulling it only if absent (deterministic).
    //   - no lock (first start / legacy backfill): pull the tag, resolve its digest, run the digest,
    //     and record the lock. From then on only a reviewed update advances it.
    private async Task<(string RunReference, ArtifactLock Lock)> ResolveImageRunReferenceAsync(
        RuntimeDockerImage image,
        ArtifactLock? existingLock,
        CancellationToken cancellationToken,
        Func<Task>? onDownload = null)
    {
        if (image.Digest is not null)
        {
            if (existingLock?.ImageDigest is { } locked && locked != image.Digest)
                throw new AppLifecycleException("image_digest_mismatch", "The artifact lock differs from the digest declared by the manifest.");
            if (!await ImageExistsLocallyAsync(image.Reference, cancellationToken))
            {
                if (onDownload is not null) await onDownload();
                _ = await RunDockerAsync(["pull", image.Reference], ignoreFailures: false, cancellationToken);
            }
            return (image.Reference, new ArtifactLock("image", image.Digest, image.Reference, null, null, DateTimeOffset.UtcNow));
        }

        if (!string.IsNullOrWhiteSpace(existingLock?.ImageDigest))
        {
            var pinnedReference = existingLock!.Kind == "local-image" ? existingLock.ImageDigest!
                : (image with { Digest = existingLock.ImageDigest }).Reference;
            if (!await ImageExistsLocallyAsync(pinnedReference, cancellationToken))
            {
                if (existingLock.Kind == "local-image")
                    throw new AppLifecycleException("docker_local_image_missing", "The locked local image is missing. Restore it or explicitly review an image update.");
                if (onDownload is not null) await onDownload();
                _ = await RunDockerAsync(["pull", pinnedReference], ignoreFailures: false, cancellationToken);
            }

            return (pinnedReference, existingLock);
        }

        // First resolve / backfill: pull the mutable tag and capture the resolved digest.
        var tagReference = image.Reference;
        string? pullOutput = null;
        AppLifecycleException? pullFailure = null;
        try
        {
            if (onDownload is not null) await onDownload();
            pullOutput = await RunDockerAsync(["pull", tagReference], ignoreFailures: false, cancellationToken);
        }
        catch (AppLifecycleException ex)
        {
            pullFailure = ex;
        }

        // Offline or a local-only image (e.g. built locally during development): the pull failed but
        // the tag is already present, so resolve its digest from the local image and run it instead of
        // blocking start. A genuinely-absent image rethrows the original failure. (Can't await in a
        // catch filter, so the fallback check runs here.)
        if (pullFailure is not null && !await ImageExistsLocallyAsync(tagReference, cancellationToken))
        {
            throw pullFailure;
        }

        var digest = ParsePullDigest(pullOutput) ?? await ResolveRepoDigestByTagAsync(tagReference, cancellationToken);
        if (string.IsNullOrWhiteSpace(digest))
        {
            // Local content IDs are immutable too, but are not registry digests: never append one
            // to a repository reference or try to pull it. Persist the distinction for adoption.
            var local = await DockerSourceRuntime.ResolveLocalImageAsync(tagReference, null, runner, cancellationToken);
            return (local.Reference, local.Lock with { Kind = "local-image" });
        }

        var runReference = (image with { Digest = digest }).Reference;
        return (runReference, new ArtifactLock("image", digest, tagReference, null, null, DateTimeOffset.UtcNow));
    }

    // Runs a docker command for its exit code without throwing when the CLI is unavailable: the
    // resolve/inspect helpers treat "could not run" identically to a non-zero exit, so a missing
    // daemon degrades to "not present"/"unknown" rather than crashing health or a pinned restart.
    private async Task<DockerCommandResult> RunRawAsync(IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        try
        {
            return await runner.RunAsync(args, cancellationToken: cancellationToken);
        }
        catch (DockerUnavailableException ex)
        {
            return new DockerCommandResult(127, string.Empty, ex.Message);
        }
    }

    internal async Task RemoveObsoleteServicesAsync(RuntimeLifecycleContext context, CancellationToken cancellationToken)
    {
        // A reviewed topology change may rename/remove services. Stop retains their containers;
        // reconcile the complete selected Docker graph before admission, retaining data and caches.
        // Inspect immutable IDs and exact labels rather than normalized name prefixes.
        var desired = context.AllServices.Where(s => s.Runtime.Type == "docker")
            .Select(s => s.Key).ToHashSet(StringComparer.Ordinal);
        var inventory = await RunDockerAsync(["ps", "-a", "--no-trunc", "--filter", "label=hosty.app.id=" + context.App.Id,
            "--format", "{{.ID}}\t{{.Label \"hosty.app.id\"}}\t{{.Label \"hosty.instance\"}}\t{{.Label \"hosty.app.service\"}}"],
            ignoreFailures: false, cancellationToken);
        foreach (var line in inventory.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var fields = line.TrimEnd('\r').Split('\t');
            if (fields.Length != 4 || fields[0].Length != 64 || !fields[0].All(Uri.IsHexDigit)
                || fields[1] != context.App.Id || fields[2] != config.InstanceId
                || string.IsNullOrWhiteSpace(fields[3]) || desired.Contains(fields[3])) continue;
            await RemoveContainerIfOwnedAsync(context.App.Id, fields[0], cancellationToken, requireSuccess: true);
        }
    }

    // BuildContainerName normalizes every non-alphanumeric char to '-', so `my.app` and `my-app` (and
    // app `x-y`/service `z` vs app `x`/service `y-z`) collide on the same container name. A blind
    // `docker rm -f <name>` could therefore destroy a *different* app's — or a user's — container that
    // happens to share the normalized name. Only remove when the container carries this app's
    // hosty.app.id label AND this Core's hosty.instance label (absent label = the default instance's
    // empty id, so pre-label containers keep belonging to the default root); a mismatch is left in
    // place (the later `docker run --name` surfaces a clear name-conflict error) and an absent
    // container is a no-op (C-M2). The instance check is what makes removal unable to cross roots
    // even if a name ever collides.
    private async Task RemoveContainerIfOwnedAsync(string appId, string containerName, CancellationToken cancellationToken, bool requireSuccess = false)
    {
        var inspect = await RunRawAsync(
            ["inspect", "--format", "{{ index .Config.Labels \"hosty.app.id\" }}\t{{ index .Config.Labels \"hosty.instance\" }}", containerName],
            cancellationToken);
        if (inspect.ExitCode != 0)
        {
            if (requireSuccess && !IsMissingContainer(inspect.StandardError, containerName))
                throw new AppLifecycleException("docker_state_unknown", "Cannot verify the service container owner.");
            return;
        }

        // Trim only the trailing newline before splitting — a full Trim would eat a leading tab and
        // shift an empty first label into the wrong column. A missing instance label prints empty,
        // which reads back as the default instance's empty id.
        var fields = inspect.StandardOutput.TrimEnd('\r', '\n').Split('\t');
        var owner = fields.ElementAtOrDefault(0)?.Trim() ?? string.Empty;
        var ownerInstance = fields.ElementAtOrDefault(1)?.Trim() ?? string.Empty;
        if (!string.Equals(owner, appId, StringComparison.Ordinal) ||
            !string.Equals(ownerInstance, config.InstanceId, StringComparison.Ordinal))
        {
            logger.LogWarning(
                "Not removing container '{Container}': it is labelled for app '{Owner}' (instance '{OwnerInstance}'), not app '{AppId}' of instance '{InstanceId}'. A docker name conflict will surface instead of destroying another owner's container.",
                containerName,
                string.IsNullOrEmpty(owner) ? "<none>" : owner,
                string.IsNullOrEmpty(ownerInstance) ? "<default>" : ownerInstance,
                appId,
                config.InstanceId.Length == 0 ? "<default>" : config.InstanceId);
            return;
        }

        _ = await RunDockerAsync(["rm", "-f", containerName], ignoreFailures: !requireSuccess, cancellationToken);
    }

    private static bool IsMissingContainer(string error, string name)
        => error.Split('\n').Any(line =>
            line.TrimEnd().EndsWith("No such object: " + name, StringComparison.OrdinalIgnoreCase) ||
            line.TrimEnd().EndsWith("No such container: " + name, StringComparison.OrdinalIgnoreCase));

    private async Task<bool> IsContainerRunningAsync(string containerName, CancellationToken cancellationToken)
    {
        var inspect = await RunRawAsync(["inspect", "--format", "{{.State.Running}}", containerName], cancellationToken);
        if (inspect.ExitCode != 0 && !inspect.StandardError.Contains("No such", StringComparison.OrdinalIgnoreCase))
            throw new AppLifecycleException("docker_state_unknown", "Docker is unavailable; the container cannot be reported stopped.");
        return inspect.ExitCode == 0 && string.Equals(inspect.StandardOutput.Trim(), "true", StringComparison.OrdinalIgnoreCase);
    }

    // True when a Core-owned container of this name is already running the exact image the app's lock
    // pins, so it can be adopted as-is (skip docker rm -f + docker run). Requires: the container exists,
    // State.Running is true, its hosty.app.id label equals this app, its created-from image
    // (.Config.Image, which docker records as the `repo@sha256:...` reference it was run with) equals the
    // pinned digest reference the lock resolves to, and its baked HOSTY_APP_SERVICE_TOKEN still validates
    // under the current signing key — adoption keeps the container's environment as-is, so a token this
    // Core would reject (key rotated or minted before the key became durable) must fall through to a
    // recreate rather than leave the app 401ing on every callback. A missing/tag-only lock (local-only
    // image with no digest) or any mismatch returns false so the caller recreates the container. This is
    // the boot-time reconcile that keeps a keep-apps Core restart from churning still-running app
    // containers.
    private async Task<bool> TryAdoptRunningContainerAsync(
        string appId,
        string containerName,
        RuntimeDockerImage image,
        ArtifactLock? existingLock,
        CancellationToken cancellationToken, RuntimeLifecycleContext context, RuntimeSelectedService service)
    {
        if (string.IsNullOrWhiteSpace(existingLock?.ImageDigest))
        {
            return false;
        }

        var inspect = await RunRawAsync(
            ["inspect", "--format", "{{.State.Running}}::{{ index .Config.Labels \"hosty.app.id\" }}::{{ index .Config.Labels \"hosty.instance\" }}::{{.Config.Image}}::{{range .Config.Env}}{{println .}}{{end}}", containerName],
            cancellationToken);
        if (inspect.ExitCode != 0)
        {
            return false;
        }

        // The first four fields cannot contain "::" (bool, validated app id, hex instance id, image
        // reference), so the fifth capture is the raw env block regardless of what the container's
        // variables hold.
        var parts = inspect.StandardOutput.Trim().Split("::", 5);
        if (parts.Length != 5)
        {
            return false;
        }

        // The instance label must equal this Core's id (absent = the default instance's empty id):
        // adoption must never cross roots — a second-root Core adopting the default root's container
        // is exactly the disaster instance identity exists to prevent.
        var pinnedReference = existingLock.Kind == "local-image" ? existingLock.ImageDigest
            : (image with { Digest = existingLock.ImageDigest }).Reference;
        return string.Equals(parts[0].Trim(), "true", StringComparison.OrdinalIgnoreCase) &&
            string.Equals(parts[1].Trim(), appId, StringComparison.Ordinal) &&
            string.Equals(parts[2].Trim(), config.InstanceId, StringComparison.Ordinal) &&
            string.Equals(parts[3].Trim(), pinnedReference, StringComparison.Ordinal) &&
            (service.Injection?.AppServiceToken == false ? !parts[4].Split('\n').Any(line => line.StartsWith("HOSTY_APP_SERVICE_TOKEN=", StringComparison.Ordinal)) : HasValidServiceToken(context.App, parts[4]))
            && await MatchesServiceConfigurationAsync(context, service, containerName, cancellationToken);
    }

    private static bool HasExplicitServiceContract(RuntimeLifecycleContext context, RuntimeSelectedService service)
        => service.Injection is not null || RuntimeServiceStorage.Resolve(context.Manifest, service).Any(b => b.Target.SubPath is not null || b.Target.Mode == "ro")
            || context.Mounts.Any(m => m.ManagedCollection && (m.Service is null || m.Service == service.Key));

    private static string ServiceConfigurationFingerprint(RuntimeLifecycleContext context, RuntimeSelectedService service)
    {
        var values = new List<string> { context.Manifest.ManifestDigest, context.App.InstalledAt.ToString("O"), service.Key };
        values.AddRange(RuntimeServiceStorage.Resolve(context.Manifest, service).Select(b => string.Join('|', b.Environment,
            RuntimeServiceStorage.PreparePath(b.Cache ? context.AppCachePath! : context.AppDataPath, b.Target.SubPath), b.ContainerPath, b.Target.Mode)));
        values.AddRange(context.Mounts.Where(m => m.Service is null || m.Service == service.Key).Select(m => string.Join('|', m.HostPath, m.ContainerPath, m.ReadOnly)));
        values.AddRange(context.App.Settings.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => p.Key + "=" + p.Value));
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join('\n', values)))).ToLowerInvariant();
    }

    private async Task<bool> MatchesServiceConfigurationAsync(RuntimeLifecycleContext context, RuntimeSelectedService service, string name, CancellationToken ct)
    {
        if (!HasExplicitServiceContract(context, service)) return true; // Existing default-token applications retain their adoption contract.
        var inspected = await RunRawAsync(["inspect", name], ct);
        if (inspected.ExitCode != 0) return false;
        try
        {
            using var json = JsonDocument.Parse(inspected.StandardOutput);
            var container = json.RootElement[0];
            var labels = container.GetProperty("Config").GetProperty("Labels");
            if (!labels.TryGetProperty("hosty.app.service", out var key) || key.GetString() != service.Key
                || !labels.TryGetProperty("hosty.service.configuration", out var fingerprint) || fingerprint.GetString() != ServiceConfigurationFingerprint(context, service)) return false;
            var environment = container.GetProperty("Config").GetProperty("Env").EnumerateArray().Select(e => e.GetString() ?? "").ToArray();
            if (service.Injection?.AppIdentityToken == false && environment.Any(e => e.StartsWith("HOSTY_APP_IDENTITY_TOKEN=", StringComparison.Ordinal))) return false;
            if (service.Injection?.Settings is { } allowed && context.App.Settings.Keys.Any(k => !allowed.Contains(k) && environment.Any(e => e.StartsWith(k + "=", StringComparison.Ordinal)))) return false;
            var expected = RuntimeServiceStorage.Resolve(context.Manifest, service).Select(b => (
                Source: RuntimeServiceStorage.PreparePath(b.Cache ? context.AppCachePath! : context.AppDataPath, b.Target.SubPath), Target: b.ContainerPath, ReadOnly: b.Target.Mode == "ro"))
                .Concat(context.Mounts.Where(m => m.Service is null || m.Service == service.Key).Select(m => (Source: m.HostPath, Target: m.ContainerPath, m.ReadOnly))).ToArray();
            var actual = container.GetProperty("Mounts").EnumerateArray().Where(m => m.GetProperty("Type").GetString() == "bind").ToArray();
            return actual.Length == expected.Length && expected.All(binding => actual.Any(m => DockerMountPaths.Equivalent(m.GetProperty("Source").GetString() ?? "", binding.Source)
                && m.GetProperty("Destination").GetString() == binding.Target && m.GetProperty("RW").GetBoolean() != binding.ReadOnly));
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException or KeyNotFoundException) { return false; }
    }

    private bool HasValidServiceToken(AppRecord app, string environmentBlock)
    {
        var token = environmentBlock
            .Split('\n')
            .Select(line => line.Trim())
            .FirstOrDefault(line => line.StartsWith("HOSTY_APP_SERVICE_TOKEN=", StringComparison.Ordinal))?
            ["HOSTY_APP_SERVICE_TOKEN=".Length..];
        return token is not null && (NamedProviderImplementations.Participates(app)
            ? serviceTokens.IsInstallationToken(app, token) : serviceTokens.ValidateToken(app.Id, token));
    }

    // Deterministic host-port assignment for a service's published ports. Host networking binds the
    // container port on the host directly (nothing to publish/allocate), otherwise the host port is
    // resolved from the app's persisted overrides / manifest. Shared by the normal run path and the
    // adopt path so their published `-p` mappings and endpoint URLs can never drift.
    private static Dictionary<string, int> AssignServicePorts(RuntimeLifecycleContext context, RuntimeSelectedService service, bool hostNetwork)
    {
        var assignedPorts = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var port in service.Runtime.Ports)
        {
            if (port.ContainerPort is null)
            {
                continue;
            }

            var key = port.Key ?? port.ContainerPort.Value.ToString(System.Globalization.CultureInfo.InvariantCulture);
            assignedPorts[key] = hostNetwork
                ? port.ContainerPort.Value
                : RuntimePortHelper.ResolveHostPort(context.App, service.Key, port, key);
        }

        return assignedPorts;
    }

    // Appends the reachable host endpoints for a service from its assigned ports. Shared by the normal
    // run path and the adopt path (see AssignServicePorts).
    private static void AppendServiceEndpoints(
        List<AppEndpointContract> endpoints,
        RuntimeSelectedService service,
        IReadOnlyDictionary<string, int> assignedPorts,
        HostyCoreRuntimeConfig config)
    {
        foreach (var port in service.Runtime.Ports.Where(port => port.ContainerPort is not null))
        {
            var key = port.Key ?? port.ContainerPort!.Value.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (!assignedPorts.TryGetValue(key, out var hostPort))
            {
                continue;
            }

            var protocol = string.IsNullOrWhiteSpace(port.Protocol) ? "http" : port.Protocol;
            endpoints.Add(new AppEndpointContract(
                Key: $"{service.Key}.{key}",
                Protocol: protocol,
                Url: $"{protocol}://{config.RuntimePublicHost}:{hostPort}",
                Public: port.Public ?? false,
                Service: service.Key,
                Port: key));
        }
    }

    // Reports the app ids that currently own a running Hosty-labelled container OF THIS INSTANCE.
    // One `docker ps` per supervision tick (not per app); `{{.Label "..."}}` prints the label value
    // per running container. docker ps filters cannot express "label absent", which is what the
    // default instance's containers look like, so the instance is a post-filter on the printed
    // label: absent prints empty, matching the default's empty id — and a second-root Core never
    // sees the default root's apps as its own (the reconcile sweep must not flip their records).
    public async Task<IReadOnlySet<string>> ListRunningAppIdsAsync(CancellationToken cancellationToken = default)
    {
        var result = await RunRawAsync(
            ["ps", "--filter", "label=hosty.app.id", "--format", "{{.Label \"hosty.app.id\"}}\t{{.Label \"hosty.instance\"}}"],
            cancellationToken);
        if (result.ExitCode != 0)
        {
            return new HashSet<string>(StringComparer.Ordinal);
        }

        var appIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var line in result.StandardOutput.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var fields = line.TrimEnd('\r').Split('\t');
            var appId = fields.ElementAtOrDefault(0)?.Trim() ?? string.Empty;
            var instance = fields.ElementAtOrDefault(1)?.Trim() ?? string.Empty;
            if (appId.Length > 0 && string.Equals(instance, config.InstanceId, StringComparison.Ordinal))
            {
                appIds.Add(appId);
            }
        }

        return appIds;
    }

    // True when the reference is already present in the local image store (so a pinned restart need
    // not hit the registry). `docker image inspect` exits non-zero when the image is absent.
    private async Task<bool> ImageExistsLocallyAsync(string reference, CancellationToken cancellationToken)
        => (await RunRawAsync(["image", "inspect", reference], cancellationToken)).ExitCode == 0;

    // Reads a pulled tag's first repo digest via `docker inspect`, used when the pull output did not
    // carry a `Digest:` line. Returns the `sha256:...` portion, or null if unavailable.
    private async Task<string?> ResolveRepoDigestByTagAsync(string tagReference, CancellationToken cancellationToken)
    {
        var result = await RunRawAsync(["inspect", "--format", "{{index .RepoDigests 0}}", tagReference], cancellationToken);
        return result.ExitCode == 0 ? ParseRepoDigest(result.StandardOutput) : null;
    }

    // Reads image ids' first repo digests (`repository@sha256:...`) for health reporting, serving what
    // is already known from the process cache and asking docker once for the rest. Ids absent from the
    // result have no repo digest (a locally built image) or could not be inspected; health treats both
    // as "no digest to report" and falls back to the reference the container was launched with.
    private async Task<IReadOnlyDictionary<string, string>> ResolveImageRepoDigestsAsync(
        IReadOnlyList<string> imageIds,
        CancellationToken cancellationToken)
    {
        var resolved = new Dictionary<string, string>(StringComparer.Ordinal);
        var missing = new List<string>();
        foreach (var imageId in imageIds)
        {
            if (imageRepoDigests.TryGetValue(imageId, out var cached))
            {
                resolved[imageId] = cached;
            }
            else
            {
                missing.Add(imageId);
            }
        }

        if (missing.Count == 0)
        {
            return resolved;
        }

        // {{.Id}} leads so each line identifies itself, exactly as the container batch does. The
        // {{if .RepoDigests}} guard matters more here than it reads: a bare {{index .RepoDigests 0}}
        // raises a template error on an image with none (anything built locally), and one such image
        // in the batch would otherwise take the whole call's output down with it.
        var result = await RunRawAsync(
            ["inspect", "--format", "{{.Id}}\t{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}", .. missing],
            cancellationToken);
        foreach (var line in (result.StandardOutput ?? string.Empty)
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var fields = line.Split('\t');
            if (fields.Length < 2)
            {
                continue;
            }

            var imageId = fields[0].Trim();
            var digest = fields[1].Trim();
            if (string.IsNullOrEmpty(imageId) ||
                string.IsNullOrEmpty(digest) ||
                digest.Contains("no value", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            // docker echoes the id in full even when it was asked by a short id, so key the cache by
            // BOTH: the caller looks it up by whatever form the container inspect reported.
            imageRepoDigests[imageId] = digest;
            resolved[imageId] = digest;
            var requested = missing.FirstOrDefault(candidate =>
                imageId.StartsWith(candidate, StringComparison.Ordinal) ||
                candidate.StartsWith(imageId, StringComparison.Ordinal));
            if (requested is not null)
            {
                imageRepoDigests[requested] = digest;
                resolved[requested] = digest;
            }
        }

        return resolved;
    }

    // Light remote digest lookup for the reviewed-update plan: resolves `repository:tag` to its index
    // digest WITHOUT a full pull (A4). Returns the `sha256:...` digest, or null when the registry is
    // unreachable/unresolvable — the plan then marks the artifact delta "unknown" and the full pull
    // happens at apply. Tries `buildx imagetools` (multi-arch index digest) then `manifest inspect`.
    public async Task<string?> ResolveRemoteDigestAsync(RuntimeDockerImage image, CancellationToken cancellationToken = default)
    {
        var tagReference = image.Reference;
        // The shared docker runner's deadline is sized for `docker pull` (30 minutes), which is the
        // wrong budget for a metadata lookup: an unresponsive registry would pin a probe — and the
        // host-wide probe slot it holds — far past the point of usefulness. Bound it here instead of
        // shortening the runner's, which would start killing legitimate long pulls.
        using var probeDeadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        probeDeadline.CancelAfter(probeTimeout);
        try
        {
            // Ask the registry over HTTP first: same answer, a fraction of the cost. It reports null
            // for anything it cannot resolve cleanly — most importantly a registry needing real
            // credentials, which the CLI below can reach through the operator's `docker login`.
            if (registryDigestResolver is not null &&
                await registryDigestResolver.TryResolveDigestAsync(image, probeDeadline.Token) is { } fastDigest)
            {
                return image.Digest is null || image.Digest == fastDigest ? fastDigest : null;
            }

            var imagetools = await RunRawAsync(
                ["buildx", "imagetools", "inspect", "--format", "{{.Manifest.Digest}}", tagReference],
                probeDeadline.Token);
            if (imagetools.ExitCode == 0 && ParseSha256(imagetools.StandardOutput) is { } digest)
            {
                return image.Digest is null || image.Digest == digest ? digest : null;
            }

            var manifest = await RunRawAsync(["manifest", "inspect", "--verbose", tagReference], probeDeadline.Token);
            if (manifest.ExitCode == 0 && ParseManifestInspectDigest(manifest.StandardOutput) is { } manifestDigest)
            {
                return image.Digest is null || image.Digest == manifestDigest ? manifestDigest : null;
            }

            // Neither probe produced a digest — either one exited non-zero, or it exited 0 with output
            // that did not parse. A null here is all the callers ever see: an update plan turns it into
            // the `->unknown` marker, an update-status row into "unknown / no update available". The
            // reason exists only in docker's stderr, which RunRawAsync already captured (it also folds a
            // DockerUnavailableException into exit 127 rather than throwing, so nothing upstream can
            // catch this either) — drop it and every distinct failure renders identically. A registry
            // rate limit, an auth failure, a missing buildx plugin, and a genuinely unreachable registry
            // are very different operator problems, and an intermittent one shows up as a digest that
            // flaps between real and "unknown" across plan rebuilds. Log at warning so the cause is
            // recoverable from core.log without a debugger.
            logger.LogWarning(
                "Remote image digest lookup failed for '{Image}'; callers will report it as unknown. " +
                "'buildx imagetools inspect' exited {ImagetoolsExit}: {ImagetoolsError} — " +
                "'manifest inspect' exited {ManifestExit}: {ManifestError}",
                tagReference,
                imagetools.ExitCode,
                DescribeDockerFailure(imagetools),
                manifest.ExitCode,
                DescribeDockerFailure(manifest));
        }
        // The probe deadline above, and nothing else: a registry that never answered is an
        // unresolvable digest, which is exactly the "unknown" this method exists to report. Both
        // halves of the guard matter — the caller's token must be clear (an aborted request still
        // propagates), and our own must actually have fired, so an OperationCanceledException raised
        // for any other reason is not silently relabelled a timeout.
        catch (OperationCanceledException) when (probeDeadline.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
        {
            logger.LogWarning(
                "Remote image digest lookup for '{Image}' timed out after {Timeout}s; callers will report it as unknown.",
                tagReference,
                probeTimeout.TotalSeconds);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // "null when it cannot resolve" is this method's contract, and BuildArtifactDigestChangesAsync
            // leans on it with no try/catch of its own: an escaping exception would fail the operator's
            // whole update plan rather than degrade one service to "unknown", contradicting the
            // registry-unreachable rule (A4). The default runner funnels its own failures into exit 127,
            // but IDockerCommandRunner is an injectable seam and ProcessRunner can still surface an
            // unexpected IO error — so make the contract total here instead of resting on another type's
            // internals. Cancellation still propagates: an aborted request is not an unresolvable digest.
            logger.LogWarning(
                ex,
                "Remote image digest lookup for '{Image}' failed unexpectedly; callers will report it as unknown.",
                tagReference);
        }

        return null;
    }

    // One-line rendering of a failed docker probe for the log: stderr when there is any, else a note
    // that it said nothing (exit 0 here means the command succeeded but its output did not parse into a
    // digest, which is worth telling apart from a non-zero exit). Bounded so a verbose registry error
    // cannot flood core.log.
    private static string DescribeDockerFailure(DockerCommandResult result)
    {
        var detail = result.StandardError.Trim();
        if (detail.Length == 0)
        {
            detail = result.ExitCode == 0 ? "<no digest in output>" : "<no stderr>";
        }

        detail = detail.ReplaceLineEndings(" ");
        return detail.Length <= 400 ? detail : $"{detail[..400]}…";
    }

    // Parses the `Digest: sha256:...` line docker prints during a pull. Returns `sha256:...` or null.
    internal static string? ParsePullDigest(string? pullOutput)
    {
        if (string.IsNullOrWhiteSpace(pullOutput))
        {
            return null;
        }

        foreach (var line in pullOutput.Split('\n'))
        {
            var trimmed = line.Trim();
            if (trimmed.StartsWith("Digest:", StringComparison.OrdinalIgnoreCase))
            {
                return ParseSha256(trimmed["Digest:".Length..]);
            }
        }

        return null;
    }

    // Extracts the `sha256:...` portion from a repo digest reference (`repository@sha256:...`) as
    // emitted by `docker inspect --format '{{index .RepoDigests 0}}'`. Returns null if absent.
    internal static string? ParseRepoDigest(string? repoDigest)
    {
        if (string.IsNullOrWhiteSpace(repoDigest))
        {
            return null;
        }

        var trimmed = repoDigest.Trim();
        var at = trimmed.LastIndexOf('@');
        return at >= 0 ? ParseSha256(trimmed[(at + 1)..]) : ParseSha256(trimmed);
    }

    // `docker manifest inspect --verbose` returns either an object (single manifest) with a
    // `Descriptor.digest`, or an array (manifest list) of per-platform entries. The pull lock is the
    // index digest, which the array form does not expose reliably, so only the object form resolves.
    internal static string? ParseManifestInspectDigest(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return null;
        }

        try
        {
            using var document = JsonDocument.Parse(json);
            if (document.RootElement.ValueKind == JsonValueKind.Object &&
                document.RootElement.TryGetProperty("Descriptor", out var descriptor) &&
                descriptor.ValueKind == JsonValueKind.Object &&
                descriptor.TryGetProperty("digest", out var digest) &&
                digest.ValueKind == JsonValueKind.String)
            {
                return ParseSha256(digest.GetString());
            }
        }
        catch (JsonException)
        {
            // Unexpected output shape: treat as unresolved rather than failing the plan.
        }

        return null;
    }

    // Normalizes a candidate digest string to a `sha256:<hex>` token, or null if it is not one.
    private static string? ParseSha256(string? value)
    {
        var trimmed = value?.Trim();
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            return null;
        }

        // Tolerate surrounding tokens (e.g. a whole reference) by locating the algorithm prefix.
        var index = trimmed.IndexOf("sha256:", StringComparison.OrdinalIgnoreCase);
        if (index < 0)
        {
            return null;
        }

        var candidate = trimmed[index..];
        var end = candidate.IndexOfAny([' ', '\t', '\r', '\n', '"']);
        if (end >= 0)
        {
            candidate = candidate[..end];
        }

        // sha256: + 64 lowercase hex chars.
        return candidate.Length == "sha256:".Length + 64 ? candidate.ToLowerInvariant() : null;
    }

    // The app-level pull/lock policy. Only "pinned" exists: every start runs the locked artifact and
    // the lock advances solely through a reviewed update. "rolling" (re-resolve the tag each start)
    // was removed — records that persisted it before the removal surface as pinned, which merely
    // turns silent start-time drift into a visible update plan.
    internal static string ResolveUpdatePolicy(string? policy) => "pinned";

    private static string? NullIfBlank(string? value)
        => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    internal static IReadOnlyList<RuntimeSelectedService> OrderServices(IReadOnlyList<RuntimeSelectedService> services)
    {
        var remaining = services.ToDictionary(service => service.Key, StringComparer.Ordinal);
        var ordered = new List<RuntimeSelectedService>();
        while (remaining.Count > 0)
        {
            var ready = remaining.Values
                .Where(service => service.DependsOn.All(dependency => !remaining.ContainsKey(dependency.Service)))
                .OrderBy(service => service.Key, StringComparer.Ordinal)
                .ToArray();
            if (ready.Length == 0)
            {
                throw new AppLifecycleException("runtime_dependency_cycle", "Runtime service dependency graph contains a cycle.");
            }

            foreach (var service in ready)
            {
                remaining.Remove(service.Key);
                ordered.Add(service);
            }
        }

        return ordered;
    }

    // Runs a docker command through the injected runner and returns stdout, throwing on a non-zero
    // exit (or unavailable docker) unless ignoreFailures. The exit-code-aware resolve/inspect helpers
    // call the runner directly; this wrapper preserves the throw-on-failure semantics callers rely on.
    private async Task<string> RunDockerAsync(IReadOnlyList<string> args, bool ignoreFailures, CancellationToken cancellationToken, IReadOnlyDictionary<string, string>? environment = null)
    {
        DockerCommandResult result;
        try
        {
            result = await runner.RunAsync(args, environment, cancellationToken);
        }
        catch (DockerUnavailableException) when (ignoreFailures)
        {
            return string.Empty;
        }
        catch (DockerUnavailableException ex)
        {
            throw new AppLifecycleException("docker_unavailable", $"Docker CLI is not available: {ex.Message}");
        }

        if (result.ExitCode != 0 && !ignoreFailures)
        {
            throw new AppLifecycleException(
                "docker_operation_failed",
                string.IsNullOrWhiteSpace(result.StandardError) ? $"Docker exited with code {result.ExitCode}." : result.StandardError.Trim());
        }

        return result.StandardOutput;
    }

    // Container label carrying the owning Core instance's id (CoreInstanceId). Omitted entirely for
    // the default instance so its containers stay byte-for-byte today's — and so containers that
    // predate the label keep matching it (an absent label reads back as the empty id).
    internal const string InstanceLabel = "hosty.instance";

    // The short name-scope token for an instance id. Empty for the default instance (unscoped legacy
    // names); otherwise the first 12 chars of the id, docker-normalized — plenty to separate the
    // handful of roots one machine carries. Name collisions with an unlucky app id remain possible
    // in principle, exactly as they already are between app ids (see RemoveContainerIfOwnedAsync);
    // the label checks are what actually guard ownership.
    internal static string BuildInstanceScope(string instanceId)
        => instanceId.Length == 0
            ? string.Empty
            : NormalizeDockerName(instanceId.Length <= 12 ? instanceId : instanceId[..12]);

    internal static string BuildContainerName(string instanceId, string appId, string serviceKey)
        => BuildInstanceScope(instanceId) is { Length: > 0 } scope
            ? $"hosty-{scope}-{NormalizeDockerName(appId)}-{NormalizeDockerName(serviceKey)}"
            : $"hosty-{NormalizeDockerName(appId)}-{NormalizeDockerName(serviceKey)}";

    internal static string BuildNetworkName(string instanceId, string appId)
        => BuildInstanceScope(instanceId) is { Length: > 0 } scope
            ? $"hosty-{scope}-{NormalizeDockerName(appId)}-net"
            : $"hosty-{NormalizeDockerName(appId)}-net";

    // A user network is only needed when some service `dependsOn` another, i.e. when intra-app
    // service-name DNS is actually used; single-service and ordering-free apps stay standalone.
    internal static bool RequiresUserNetwork(IReadOnlyList<RuntimeSelectedService> services)
        => services.Any(service => service.DependsOn.Count > 0);

    // Discovery URL for the docker runtime: reach the sibling by its network alias (service key)
    // at its container port, over the per-app user network — no host publishing of the port. A
    // host-networked sibling is not on the user network, so it is reached via host.docker.internal
    // at its container port (which it binds directly on the host under `--network host`).
    internal static string BuildDockerServiceUrl(RuntimeSelectedService service, RuntimePortManifest port)
        => service.Runtime.IsHostNetwork
            ? $"{RuntimeServiceDiscovery.Scheme(port)}://host.docker.internal:{port.ContainerPort}"
            : $"{RuntimeServiceDiscovery.Scheme(port)}://{service.Key}:{port.ContainerPort}";

    // Transport used when a port opts into the new publish format without naming one.
    private static readonly IReadOnlyList<string> DefaultTransports = ["tcp"];

    // Builds the docker `run` arguments that publish a single port and inject its HOSTY_PORT_*.
    // A port that declares neither `expose` nor `transport` keeps the exact legacy publish
    // (`127.0.0.1:{host}:{container}`, no protocol suffix) so existing apps are byte-for-byte
    // unaffected. Opting into either field switches to explicit `bind:host:container/proto`
    // publishing — `0.0.0.0` for `expose:host`, one `-p` per transport (tcp/udp). HOSTY_PORT_*
    // is injected exactly once regardless of how many transports are published. Under host
    // networking no `-p` is emitted (docker discards published ports with `--network host`); only
    // HOSTY_PORT_* is injected, carrying the container port the listener already binds on the host.
    internal static IReadOnlyList<string> BuildPortArguments(RuntimePortManifest port, int hostPort, int containerPort, bool hostNetwork = false)
    {
        var args = new List<string>();
        if (!hostNetwork)
        {
            foreach (var publish in BuildPortPublishValues(port, hostPort, containerPort))
            {
                args.Add("-p");
                args.Add(publish);
            }
        }

        if (!string.IsNullOrWhiteSpace(port.Key))
        {
            args.Add("-e");
            args.Add($"HOSTY_PORT_{RuntimePortHelper.NormalizeEnvironmentKey(port.Key)}={hostPort}");
        }

        return args;
    }

    private static IEnumerable<string> BuildPortPublishValues(RuntimePortManifest port, int hostPort, int containerPort)
    {
        // Legacy publish only when BOTH opt-in fields are truly absent. An explicit transport
        // list (even an empty one, which validation rejects) counts as opting in and falls
        // through to the explicit `bind:host:container/proto` form below.
        if (port.Expose is null && port.Transport is null)
        {
            return [$"127.0.0.1:{hostPort}:{containerPort}"];
        }

        var bind = string.Equals(port.Expose, "host", StringComparison.OrdinalIgnoreCase)
            ? "0.0.0.0"
            : "127.0.0.1";
        var transports = port.Transport is { Count: > 0 } declared ? declared : DefaultTransports;
        return transports.Select(transport => $"{bind}:{hostPort}:{containerPort}/{transport.ToLowerInvariant()}");
    }

    // Warns once per app when a peer-to-peer-shaped service (host networking, or a host-exposed
    // UDP port) runs against Docker Desktop on Windows/WSL2. Default WSL2 NAT networking severely
    // throttles the high connection churn of P2P traffic; WSL2 mirrored networking fixes it. Core
    // cannot set that host-level mode itself, so the best it can do is make the requirement loud
    // instead of leaving the operator with a silently near-zero download. See host-networking.md.
    private void MaybeAdviseWslMirroredNetworking(RuntimeLifecycleContext context, IReadOnlyList<RuntimeSelectedService> services)
    {
        if (!IsLikelyDockerDesktopOnWindows())
        {
            return;
        }

        var peerToPeerShaped = services.Any(service =>
            service.Runtime.IsHostNetwork ||
            service.Runtime.Ports.Any(port =>
                string.Equals(port.Expose, "host", StringComparison.OrdinalIgnoreCase) &&
                port.Transport is { Count: > 0 } transports &&
                transports.Any(transport => string.Equals(transport, "udp", StringComparison.OrdinalIgnoreCase))));

        if (!peerToPeerShaped || !wslMirroredAdvised.TryAdd(context.App.Id, 0))
        {
            return;
        }

        logger.LogWarning(
            "App '{AppId}' uses host networking or a host-exposed UDP port for peer-to-peer traffic, and Core appears to be running " +
            "against Docker Desktop on Windows/WSL2. Default WSL2 NAT networking severely throttles peer-to-peer throughput. Enable WSL2 " +
            "mirrored networking: add 'networkingMode=mirrored' under [wsl2] in %UserProfile%\\.wslconfig, run 'wsl --shutdown', then restart " +
            "Docker Desktop. See docs/features/host-networking/feature.md.",
            context.App.Id);
    }

    // Heuristic: are we talking to Docker Desktop's WSL2 backend? True when Core runs on Windows
    // (Docker Desktop is the only practical daemon there) or inside a WSL distro (the kernel
    // release string carries "microsoft"/"WSL"). Native Linux returns false — bridge/host
    // networking there is kernel-native and needs no advisory.
    private static bool IsLikelyDockerDesktopOnWindows()
    {
        if (OperatingSystem.IsWindows())
        {
            return true;
        }

        try
        {
            foreach (var path in WslKernelInfoPaths)
            {
                if (File.Exists(path) &&
                    File.ReadAllText(path) is var text &&
                    (text.Contains("microsoft", StringComparison.OrdinalIgnoreCase) ||
                        text.Contains("WSL", StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            // Best-effort detection; if the kernel files are unreadable, skip the advisory.
        }

        return false;
    }

    // Builds the docker `run` arguments for a service's privileged extras: `--cap-add {CAP}` per
    // declared Linux capability (normalized to docker's prefixless uppercase form) and `--device
    // {path}` per declared host device. Empty when neither is declared, so the default launch is
    // byte-for-byte unchanged.
    internal static IReadOnlyList<string> BuildPrivilegedArguments(RuntimeServiceProfileManifest runtime)
    {
        var args = new List<string>();
        foreach (var capability in runtime.Capabilities)
        {
            args.Add("--cap-add");
            args.Add(LinuxCapabilities.Normalize(capability));
        }

        foreach (var device in runtime.Devices)
        {
            args.Add("--device");
            args.Add(device.Trim());
        }

        return args;
    }

    // Translates a service's "exec" healthcheck into docker run --health-* flags so the container gets
    // a HEALTHCHECK whose result the adapter reads back via State.Health.Status (Phase 0). type
    // none/absent (and the reserved http/tcp) emit nothing, leaving any image-baked HEALTHCHECK as-is.
    internal static IReadOnlyList<string> BuildHealthcheckArguments(RuntimeServiceProfileManifest runtime)
    {
        var healthcheck = runtime.Healthcheck;
        if (healthcheck is null ||
            !string.Equals(healthcheck.Type, "exec", StringComparison.Ordinal) ||
            string.IsNullOrWhiteSpace(healthcheck.Command))
        {
            return [];
        }

        var args = new List<string> { "--health-cmd", healthcheck.Command };
        if (healthcheck.IntervalSeconds is int interval && interval > 0)
        {
            args.Add("--health-interval");
            args.Add($"{interval}s");
        }

        if (healthcheck.TimeoutSeconds is int timeout && timeout > 0)
        {
            args.Add("--health-timeout");
            args.Add($"{timeout}s");
        }

        if (healthcheck.Retries is int retries && retries > 0)
        {
            args.Add("--health-retries");
            args.Add(retries.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }

        if (healthcheck.GracePeriodSeconds is int grace && grace > 0)
        {
            args.Add("--health-start-period");
            args.Add($"{grace}s");
        }

        return args;
    }

    // The two Core origins a container is given, and they are deliberately different values.
    //
    // HOSTY_CORE_PUBLIC_ORIGIN is browser-facing: the app puts it in links and redirects it sends a user
    // to. It is the live setting read at container-create time, which is why a change reaches a running
    // app only when it restarts.
    //
    // HOSTY_CORE_ORIGIN is how the app's own server process dials Core, and it is derived from the listen
    // URL — never from the public origin. Deriving it from the public origin sent container traffic out
    // through the tunnel and back for no reason once an origin was set, and tied app-to-Core calls to a
    // value whose whole purpose is to be edited. The loopback rewrite to host.docker.internal is what
    // makes the host reachable from inside the container; localCommand apps, running on the host, use the
    // listen URL unchanged.
    internal static IReadOnlyList<string> BuildDockerCoreEnvironment(HostyCoreRuntimeConfig config, string corePublicOrigin)
        => [
            $"HOSTY_CORE_PORT={config.CorePort.ToString(System.Globalization.CultureInfo.InvariantCulture)}",
            $"HOSTY_CORE_PUBLIC_ORIGIN={corePublicOrigin}",
            $"HOSTY_CORE_ORIGIN={BuildDockerCoreOrigin(config.ListenUrl)}",
        ];

    // OTEL_* `-e KEY=VALUE` run args for a docker service whose manifest opts into telemetry, when a
    // collector endpoint is available. The endpoint's loopback host is rewritten to host.docker.internal
    // (the same rewrite as HOSTY_CORE_ORIGIN) so the container reaches the host-published OTLP port —
    // the localCommand adapter, whose process runs on the host, uses the loopback endpoint unchanged.
    // Empty when telemetry is disabled or no endpoint resolved. No bearer token in v1: per-app ingest
    // auth is deferred (host-internal bind). See docs/features/observability/feature.md.
    internal static IReadOnlyList<string> BuildTelemetryEnvironment(RuntimeLifecycleContext context, string serviceKey)
    {
        var settings = RuntimeTelemetrySettings.FromManifest(context.Manifest.Manifest.Telemetry);
        var endpoint = string.IsNullOrWhiteSpace(context.TelemetryEndpoint)
            ? null
            : BuildDockerCoreOrigin(context.TelemetryEndpoint);
        return settings.BuildEnvironment(endpoint, context.App.Id, serviceKey)
            .Select(pair => $"{pair.Key}={pair.Value}")
            .ToArray();
    }

    internal static string BuildDockerDependencyUrl(string endpoint)
    {
        if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.IsFile || !IsHostLocalBinding(uri.Host))
            return endpoint;
        // Replace only the original authority's host: URI reserialization can add a root slash,
        // drop an explicit default port or normalize protocol-specific paths/options.
        var authorityStart = endpoint.IndexOf("://", StringComparison.Ordinal);
        if (authorityStart < 0) return endpoint;
        authorityStart += 3;
        var authorityEnd = endpoint.IndexOfAny(['/', '?', '#'], authorityStart);
        if (authorityEnd < 0) authorityEnd = endpoint.Length;
        var hostStart = authorityStart + endpoint[authorityStart..authorityEnd].LastIndexOf('@') + 1;
        var hostEnd = endpoint[hostStart] == '[' ? endpoint.IndexOf(']', hostStart) + 1
            : endpoint.IndexOf(':', hostStart, authorityEnd - hostStart);
        if (hostEnd < 0) hostEnd = authorityEnd;
        return endpoint[..hostStart] + "host.docker.internal" + endpoint[hostEnd..];
    }

    internal static string BuildDockerCoreOrigin(string coreOrigin)
    {
        if (!Uri.TryCreate(coreOrigin, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) ||
            !IsHostLocalBinding(uri.Host))
        {
            return coreOrigin;
        }

        var builder = new UriBuilder(uri)
        {
            Host = "host.docker.internal",
            Path = string.Empty,
            Query = string.Empty,
            Fragment = string.Empty,
        };
        return builder.Uri.GetLeftPart(UriPartial.Authority);
    }

    private static string NormalizeDockerName(string value)
    {
        var normalized = new string(value.Select(character => char.IsLetterOrDigit(character) ? char.ToLowerInvariant(character) : '-').ToArray());
        return string.IsNullOrWhiteSpace(normalized) ? "app" : normalized.Trim('-');
    }

    // Hosts that name "this machine" from Core's own perspective and therefore mean the CONTAINER
    // when handed to one unchanged. Loopback is the obvious case; the unspecified addresses are the
    // one that bites, because `http://0.0.0.0:7070` is a perfectly ordinary all-interface binding
    // that reads as a valid absolute origin — injected verbatim it resolves inside the container to
    // the container itself, and every app-to-Core call fails with nothing to point at.
    private static bool IsHostLocalBinding(string host)
    {
        if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return IPAddress.TryParse(host, out var address) &&
            (IPAddress.IsLoopback(address) ||
                address.Equals(IPAddress.Any) ||
                address.Equals(IPAddress.IPv6Any));
    }

}

internal sealed record RuntimeLifecycleContext(
    AppRecord App,
    RuntimeAppManifestSelection Manifest,
    string AppRoot,
    string AppDataPath,
    IReadOnlyDictionary<string, string> DependencyUrls,
    IReadOnlyList<RuntimeMount> Mounts,
    // The OTLP/HTTP origin of the telemetry collector (host.docker.internal:<port>-rewritable
    // loopback URL), or null when observability is off / the collector is not yet up. The docker
    // adapter injects OTEL_* env from this only for an app whose manifest opts into telemetry.
    string? TelemetryEndpoint = null,
    // The effective source root the lifecycle service resolved for this start, honoring the runtime's
    // the development profile flag. Set for a locked (development: false) source runtime — the managed checkout pinned to
    // its commit — so execution ignores any live override. Null lets the localCommand adapter fall back
    // to its own resolution (override → managed checkout → app root), the live/default path.
    string? SourceRoot = null,
    // The app's cache directory (sibling of AppDataPath, outside backup scope). Last and defaulted
    // so existing positional constructions (tests) stay valid; adapters fall back to
    // `{AppRoot}/cache` when null.
    string? AppCachePath = null,
    [property: System.Text.Json.Serialization.JsonIgnore]
    Func<string, string?, Task>? ReportUpdateProgress = null,
    IReadOnlyList<RuntimeSelectedService>? GraphServices = null,
    [property: System.Text.Json.Serialization.JsonIgnore]
    Func<string, string?, Task>? ReportLaunchProgress = null,
    string[]? PreparedSetupServices = null, bool PreparationOnly = false, string? WorkspaceActivationId = null,
    string? BoundWorktreeId = null, bool ConfirmServiceAbsence = false)
{
    public IReadOnlyList<RuntimeSelectedService> AllServices => GraphServices ?? Manifest.Services;
}

internal sealed record RuntimeAppManifestSelection(
    RuntimeAppManifest Manifest,
    string ManifestPath,
    string ManifestDigest,
    RuntimeProfileManifest RuntimeProfile,
    IReadOnlyList<RuntimeSelectedService> Services,
    RuntimeAppDataTarget? DataTarget,
    string ManifestJson,
    string? ManifestUrl,
    // The resolved `cache` target, mirroring DataTarget. Last and defaulted so existing positional
    // constructions (tests) stay valid.
    RuntimeAppDataTarget? CacheTarget = null,
    PrivateSourceAccess? PrivateSources = null);

internal sealed record RuntimeSelectedService(
    string Key,
    IReadOnlyList<RuntimeServiceDependency> DependsOn,
    RuntimeServiceProfileManifest Runtime,
    RuntimeDockerImage? Image,
    // Resolved artifact kind for the selected runtime (A1): "image" (compiled, lockable) or
    // "source" (live operator folder). Drives the update model and the liveness marker (R15).
    string Artifact,
    RuntimeServiceInjection? Injection = null);

// A `services[].dependsOn` entry. Accepts either a bare service-key string (`"api"`) or an
// object that names a specific port (`{ "service": "api", "port": "internal" }`). One
// declaration drives both startup ordering and intra-app URL discovery; see
// [RuntimeServiceDiscovery].
[JsonConverter(typeof(RuntimeServiceDependencyJsonConverter))]
internal sealed record RuntimeServiceDependency(string Service, string? Port);

// A docker image the manifest declares. The manifest only ever carries intent (`repository:tag`);
// the resolved immutable digest lives in the app-level lock (`AppRecord.ArtifactLocks`), not here.
// `Digest` is authored by app.0.2 or populated by the docker adapter when it combines an app.0.1 image with a
// resolved/locked digest to produce the pin (`repository@sha256:...`) that is actually run.
internal sealed record RuntimeDockerImage(string Repository, string Tag, string? Digest = null)
{
    // The reference to run: the pinned digest when one is set, else the mutable tag. Running the
    // digest is what makes restarts deterministic (see runtime-app-marketplace.md, "Start / restart").
    public string Reference => string.IsNullOrWhiteSpace(Digest)
        ? $"{Repository}:{Tag}"
        : $"{Repository}@{Digest}";

    // The mutable pointer (`repository:tag`), always tag-shaped. Used to (re-)resolve a digest at
    // install/update and to describe the manifest intent in update plans.
    public string TagReference => string.IsNullOrEmpty(Tag) && Digest is not null ? Reference : $"{Repository}:{Tag}";
}

internal sealed class RuntimeAppManifest
{
    public System.Text.Json.JsonElement? AgentWorker { get; init; }
    // Collection properties coalesce null to empty in the getter so that members absent
    // from the JSON behave the same under the source generator (used for Native AOT) as
    // under the reflection serializer, which preserved the `= []` initializer.
    public string? SchemaVersion { get; init; }
    public string? Id { get; init; }
    public string? Name { get; init; }
    public string? Description { get; init; }
    public string? Version { get; init; }
    // Optional first-class app role. "system" marks a platform system app: install (and a reviewed
    // update) stores it as AppRecord.System, which gates app identity flows to host.admin and drives
    // client System grouping and lifecycle policy. Any other value fails validation, so a manifest
    // written for a newer role vocabulary cannot install as an ordinary runtime app by accident.
    public string? Role { get; init; }
    // Track explicit JSON nulls so the two wire forms remain mutually exclusive.
    internal bool LegacySourceDeclared { get; private set; }
    internal bool NamedSourcesDeclared { get; private set; }

    [JsonPropertyName("source"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public RuntimeAppSource? LegacySource
    {
        get;
        init { field = value; LegacySourceDeclared = true; }
    }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyDictionary<string, RuntimeAppSource>? Sources
    {
        get;
        init { field = value; NamedSourcesDeclared = true; }
    }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? PrimarySource { get; init; }

    // App-level operations keep the existing single-source contract. Secondary sources only add workspace editing inputs.
    [JsonIgnore]
    public RuntimeAppSource? Source => Sources is null ? LegacySource
        : PrimarySource is { } primary && Sources.TryGetValue(primary, out var source) ? source : null;

    public IReadOnlyList<RuntimeProfileManifest> RuntimeProfiles { get => field ?? []; init; } = [];
    public string? DefaultRuntime { get; init; }
    public IReadOnlyList<RuntimeAppServiceManifest> Services { get => field ?? []; init; } = [];
    public RuntimeAppDataManifest? Data { get; init; }
    // Derived-data sibling of `data`: same shape (hence the shared manifest type), same lifecycle
    // across restarts/updates/runtime switches, but never part of a backup or restore. The app must
    // treat its content as absent-at-any-time. Additive under app.0.1.
    public RuntimeAppDataManifest? Cache { get; init; }
    public StorageGroupLayout? StorageGroups { get; init; }
    public SettingsBackupPolicy? Backup { get; init; }
    public RuntimeAppUiManifest? Ui { get; init; }
    // Optional marketplace/catalog display metadata (publisher, tags, screenshots, license, links, …).
    // Deliberately kept OUT of app.0.1 runtime validation (see runtime-app-marketplace.md, B5): a
    // manifest without it is fully valid, and its content never fails runtime validation — it is
    // normalized best-effort by AppCatalogMetadataContract.FromManifest and surfaced for display only.
    // (It must still be deserializable JSON of the shape below; a type mismatch fails the whole manifest
    // parse like any other field. Strict content checks live in the catalog CI, not here.)
    public RuntimeAppCatalogMetadataManifest? CatalogMetadata { get; init; }
    public IReadOnlyList<RuntimeAppSettingManifest> Settings { get => field ?? []; init; } = [];
    public IReadOnlyList<RuntimeAppDependencyManifest> Dependencies { get => field ?? []; init; } = [];
    public IReadOnlyList<RuntimeAppEndpointManifest> Endpoints { get => field ?? []; init; } = [];
    public IReadOnlyList<string> Capabilities { get => field ?? []; init; } = [];
    // Platform capability slots this app fulfills (e.g. "otlp-collector"). Distinct from Capabilities
    // above (the client action list) and from per-service `runtimes[].capabilities` (Linux --cap-add).
    // Core reacts only to slots it has a handler for (PlatformCapabilities); unknown slots are inert
    // and forward-compatible. Additive under app.0.1.
    public IReadOnlyList<string> Provides { get => field ?? []; init; } = [];
    // Requested authority. Approved grants live separately in Core and are never inferred on restart.
    public IReadOnlyList<string> CorePermissions { get => field ?? []; init => field = CoreAppPermissions.Normalize(value ?? []); } = [];
    public IReadOnlyList<string> OptionalCorePermissions { get => field ?? []; init => field = CoreAppPermissions.Normalize(value ?? []); } = [];
    // Platform interfaces this app exposes for other components to discover through the registry,
    // keyed by interface name (e.g. "assistant" tells UI clients an assistant service is installed).
    // Like `provides`, unknown interface names are inert and forward-compatible; declarations are
    // shape-validated only. Draft extension, additive under schemaVersion app.0.1 — see
    // docs/features/ai-agent-bridge/feature.md, "Manifest Interfaces And Registry".
    public IReadOnlyDictionary<string, IReadOnlyList<RuntimeAppInterfaceManifest>> Interfaces { get => field ??= new Dictionary<string, IReadOnlyList<RuntimeAppInterfaceManifest>>(); init; } = new Dictionary<string, IReadOnlyList<RuntimeAppInterfaceManifest>>();
    public IReadOnlyDictionary<string, RuntimeAppExternalMountManifest> ExternalMounts { get => field ??= new Dictionary<string, RuntimeAppExternalMountManifest>(); init; } = new Dictionary<string, RuntimeAppExternalMountManifest>();
    // What this app offers an *agent* beyond its callable surface. A sibling of `interfaces` rather
    // than a member of `catalogMetadata`, deliberately: that block is display-only and documented as
    // outside runtime validation, and a skill is neither — it is prose that reaches a model's
    // context. See docs/features/app-provided-skills/plan.md, Decisions.
    public RuntimeAppAgentManifest? Agent { get; init; }
    public RuntimeAppRestartPolicyManifest? RestartPolicy { get; init; }
    public RuntimeAppTelemetryManifest? Telemetry { get; init; }
}

// The app's agent-facing prose (top-level `agent`).
//
// Stable app-local keys identify portable package directories across app versions.
internal sealed record RuntimeAppAgentSkill(string Key, string Path);
internal sealed record RuntimeAppAgentManifest
{
    public RuntimeAppAgentSkill[]? Skills { get; init; }
    // Read only to diagnose new manifests and keep already-installed retired contracts operable.
    // This field no longer delivers instructions or creates a library package.
    public string? SkillFile { get; init; }
}

// One declared endpoint of a platform interface (top-level `interfaces`). `key` names the
// declaration within its interface ("default" when omitted); `endpoint` optionally references a
// declared endpoints[] key that serves the interface (the same reference `ui.entrypoint.endpoint`
// uses), falling back to the app's usual endpoint resolution; `path` is the absolute HTTP path on
// that origin ("/" when omitted).
internal sealed record RuntimeAppInterfaceManifest
{
    public int? Version { get; init; }
    public IReadOnlyList<string>? Capabilities { get; init; }
    public string? Key { get; init; }
    public string? Endpoint { get; init; }
    public string? Path { get; init; }
}

// Operator-configured external host-path mount slot. The manifest declares the slot
// (what the app can accept); the operator later binds concrete host paths to it. `mode`
// is authoritative for whether the bind is read-only — the operator only picks paths.
internal sealed record RuntimeAppExternalMountManifest
{
    public string Kind { get => field ?? "host-path"; init; } = "host-path";
    public string? Scope { get; init; }
    public bool Multiple { get; init; }
    public string Mode { get => field ?? "rw"; init; } = "rw";
    public string? Service { get; init; }
    public bool Required { get; init; }
}

// Declares how the supervisor restarts this app when it is observed to have crashed (all services
// exited) while Core still believed it was running. `mode`: "no" (default) never restarts;
// "on-failure" and "always" restart with exponential backoff up to `maxRetries` attempts before
// giving up. Additive under schemaVersion app.0.1; absent means no supervisor-driven restart.
internal sealed record RuntimeAppRestartPolicyManifest
{
    public string Mode { get => field ?? "no"; init; } = "no";
    public int? MaxRetries { get; init; }
    public int? BackoffSeconds { get; init; }
}

// Restart policy with manifest defaults applied, ready for the supervisor to act on. Mode "no"
// disables supervisor restarts; "on-failure"/"always" both restart an app observed to have crashed
// (the supervisor never sees operator-initiated stops). Default budget: 5 attempts, 10s base backoff.
internal sealed record RuntimeRestartPolicy(string Mode, int MaxRetries, int BackoffSeconds)
{
    public static readonly RuntimeRestartPolicy Disabled = new("no", 0, 0);

    public bool Enabled => !string.Equals(Mode, "no", StringComparison.Ordinal);

    public static RuntimeRestartPolicy FromManifest(RuntimeAppRestartPolicyManifest? manifest)
    {
        if (manifest is null)
        {
            return Disabled;
        }

        var mode = (manifest.Mode ?? "no").Trim().ToLowerInvariant() switch
        {
            "on-failure" => "on-failure",
            "always" => "always",
            _ => "no",
        };
        var maxRetries = manifest.MaxRetries is int retries && retries >= 0 ? retries : 5;
        var backoff = manifest.BackoffSeconds is int seconds && seconds >= 0 ? seconds : 10;
        return new RuntimeRestartPolicy(mode, maxRetries, backoff);
    }
}

// Declares whether this app exports OpenTelemetry to the Hosty collector and at what trace sample
// ratio. Opt-in: absent or enabled=false means no OTEL_* environment is injected (the app produces
// no OTLP). Additive under schemaVersion app.0.1. Both the docker and localCommand runtimes act on
// this (see observability/feature.md), differing only in the collector endpoint host they inject (container
// host.docker.internal vs host loopback). sampleRatio applies to traces (head-based).
internal sealed record RuntimeAppTelemetryManifest
{
    public bool? Enabled { get; init; }
    public double? SampleRatio { get; init; }
}

// Telemetry intent with manifest defaults applied, ready for the docker adapter to act on. Disabled
// by default; SampleRatio is clamped to [0,1] with a 0.1 head-based default so an opted-in app that
// omits a ratio still samples a sane fraction of traces.
internal sealed record RuntimeTelemetrySettings(bool Enabled, double SampleRatio)
{
    public static readonly RuntimeTelemetrySettings Disabled = new(false, 0.1);

    public static RuntimeTelemetrySettings FromManifest(RuntimeAppTelemetryManifest? manifest)
    {
        if (manifest is null || manifest.Enabled != true)
        {
            return Disabled;
        }

        var ratio = manifest.SampleRatio is double value ? Math.Clamp(value, 0.0, 1.0) : 0.1;
        return new RuntimeTelemetrySettings(true, ratio);
    }

    // Standard OTEL_* environment for an opted-in app, given the collector endpoint already resolved for
    // the target runtime: the docker adapter passes a host.docker.internal-rewritten origin, the
    // localCommand adapter passes the host-loopback origin unchanged (its process runs on the host).
    // Empty when telemetry is disabled or no endpoint resolved — every OpenTelemetry SDK honours these
    // standard variables, so no app-specific wiring is required.
    public IReadOnlyList<KeyValuePair<string, string>> BuildEnvironment(string? endpoint, string appId, string serviceKey)
    {
        if (!Enabled || string.IsNullOrWhiteSpace(endpoint))
        {
            return [];
        }

        // Round-trippable invariant form: a fixed "0.###" would truncate small ratios (0.0001 -> "0",
        // silently disabling traces). The validated ratio is already in [0,1].
        var ratio = SampleRatio.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return
        [
            new("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint),
            new("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf"),
            new("OTEL_SERVICE_NAME", appId),
            new("OTEL_RESOURCE_ATTRIBUTES", $"service.name={appId},hosty.app.id={appId},hosty.app.service={serviceKey}"),
            new("OTEL_TRACES_SAMPLER", "parentbased_traceidratio"),
            new("OTEL_TRACES_SAMPLER_ARG", ratio),
        ];
    }
}

internal sealed record RuntimeAppSource(
    string? Type,
    string? Repository,
    string? Branch,
    string? Tag,
    string? Commit,
    IReadOnlyList<string>? Paths = null,
    string? ManifestPath = null)
{
    // Workspace targets come from Branch or the Git default. Tag and Commit pin released code.
    internal RuntimeAppSource WithoutReleasePin() => this with { Tag = null, Commit = null };
}

internal sealed class RuntimeProfileManifest
{
    public string Key { get => field ?? ""; init; } = "";
    public string Type { get => field ?? ""; init; } = "";
    public bool Default { get; init; }

    // Enables editable source execution and source overrides. Docker/mixed profiles keep their
    // environment images locked and require review for protected contract changes. Multiple
    // development profiles may share the app's source state.
    public bool Development { get; init; }

    // How long a start waits for the app's published endpoints to answer before reporting `running`
    // with whatever readiness it has (app-readiness). Null takes Core's default (30 s). Counted after
    // every process or container has been launched, so image pulls and `setup` are not inside it.
    // Bounds the operator's wait, not the app's initialisation: an app whose budget expires keeps
    // starting, and the supervisor picks it up as it answers.
    public int? ReadinessTimeoutSeconds { get; init; }
}

internal sealed record RuntimeServiceInjection
{
    public bool? AppServiceToken { get; init; }
    public bool? AppIdentityToken { get; init; }
    public IReadOnlyList<string>? Settings { get; init; }
}

internal sealed class RuntimeAppServiceManifest
{
    public RuntimeServiceInjection? Injection { get; init; }
    public string Key { get => field ?? ""; init; } = "";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SourceRef { get; init; }
    public IReadOnlyList<RuntimeServiceDependency> DependsOn { get => field ?? []; init; } = [];
    public IReadOnlyDictionary<string, RuntimeServiceProfileManifest> Runtimes { get => field ??= new Dictionary<string, RuntimeServiceProfileManifest>(); init; } = new Dictionary<string, RuntimeServiceProfileManifest>();
}

// Delivery descriptor for a `prebuilt` artifact — where the already-compiled build is fetched from.
// v1 supports `folder` only: `Path` is a directory holding the build, resolved relative to the app's
// source root (or absolute). `git-release`/`url` are reserved. See runtime-artifact-model.md.
internal sealed record RuntimePrebuiltDeliveryManifest
{
    public string? Type { get; init; }
    public string? Path { get; init; }
}

// Per-service health probe applied by the runtime (Phase 1c). v1 supports type "exec": the docker
// runtime translates it to a container HEALTHCHECK (docker --health-*), whose result the adapter
// already reads back as State.Health.Status (Phase 0). type "none"/absent applies no Hosty-managed
// healthcheck and leaves any image-baked HEALTHCHECK untouched. http/tcp are reserved for upcoming
// Core-side probing. Additive under schemaVersion app.0.1.
internal sealed record RuntimeServiceHealthcheckManifest
{
    public string Type { get => field ?? "none"; init; } = "none";
    // For type "exec" (docker): the shell command docker runs in-container as --health-cmd (exit 0 = healthy).
    public string? Command { get; init; }
    // For type "http"/"tcp" (localCommand, Core-side probe): the declared container port to probe.
    // Omitted -> the service's first declared port. http additionally uses Path (default "/").
    public int? Port { get; init; }
    public string? Path { get; init; }
    public int? IntervalSeconds { get; init; }
    public int? TimeoutSeconds { get; init; }
    public int? Retries { get; init; }
    public int? GracePeriodSeconds { get; init; }
}

internal sealed record RuntimeServiceProfileManifest
{
    public string? Type { get; init; }

    // How the running code is delivered for this runtime (A1). `image` is a compiled, lockable
    // OCI artifact (pinned, digest in ArtifactLocks); `source` runs live from the operator's
    // own folder (no run-lock, manifest reconciled each start); `prebuilt` is a compiled non-container
    // build (localCommand only) delivered via `delivery`, content-hash-locked in ArtifactLocks and
    // materialized under the app's artifact store. Absent infers per runtime type — docker → `image`,
    // localCommand → `source`. See docs/features/runtime-artifact-model.md. The resolved kind is
    // re-derived from the manifest at start, never persisted on AppRecord.
    public string? Artifact { get; init; }

    // Where a `prebuilt` artifact's compiled build comes from. Required when artifact is `prebuilt`,
    // rejected otherwise. v1 supports `{ "type": "folder", "path": … }`; git-release/url are reserved.
    public RuntimePrebuiltDeliveryManifest? Delivery { get; init; }

    public JsonElement? Image { get; init; }

    public RuntimeSourceMountManifest? SourceMount { get; init; }
    public RuntimeDockerBuildManifest? Build { get; init; }

    // One-shot preparation command run to completion before `command` on every start (localCommand
    // only). It runs in the same `workingDirectory` with the same environment as `command`; a
    // non-zero exit fails the start. This is where a source-run app installs dependencies or builds
    // (`npm install`, `dotnet restore`, `pip install`, …) — the checkout Core pulls has no
    // `node_modules`/artifacts, so without it a fresh dev checkout can't start. Empty by default.
    public string? Setup { get; init; }

    public string? Command { get; init; }
    public string? WorkingDirectory { get; init; }
    public IReadOnlyDictionary<string, string> Environment { get => field ??= new Dictionary<string, string>(); init; } = new Dictionary<string, string>();
    public IReadOnlyList<RuntimePortManifest> Ports { get => field ?? []; init; } = [];

    // Per-service health probe for this runtime (Phase 1c). See RuntimeServiceHealthcheckManifest.
    public RuntimeServiceHealthcheckManifest? Healthcheck { get; init; }

    // Docker network mode (docker runtime only; off by default). null/"bridge" keeps the current
    // behaviour (per-app user network for service discovery, else the default bridge). "host" runs
    // the container with `--network host` so its listeners bind the host's interfaces directly —
    // no NAT, no `-p` publishing — which is the right fit for high-churn peer-to-peer traffic
    // (e.g. BitTorrent) where the docker bridge NAT collapses throughput. See host-networking.md.
    public string? Network { get; init; }

    // Convenience predicate used by validation and the docker adapter. Not serialized — it is a
    // derived view of Network, and emitting it would pollute the round-tripped manifest JSON.
    [JsonIgnore]
    public bool IsHostNetwork => string.Equals(Network, "host", StringComparison.OrdinalIgnoreCase);

    // Linux capabilities to grant the container (`--cap-add`; docker runtime only; empty by
    // default). Privileged: surfaced for install review like a host-exposed port. The canonical
    // use is NET_ADMIN for an in-container VPN. See container-capabilities.md.
    public IReadOnlyList<string> Capabilities { get => field ?? []; init; } = [];

    // Host device nodes to expose to the container (`--device`; docker runtime only; empty by
    // default). Each must be an absolute path under /dev (host path == container path). The
    // canonical use is /dev/net/tun for a VPN tunnel. See container-capabilities.md.
    public IReadOnlyList<string> Devices { get => field ?? []; init; } = [];
}

// The canonical Linux capability vocabulary, used to validate `capabilities` (typo protection) and
// to normalize a declared name to docker's `--cap-add` form. Names are stored without the optional
// `CAP_` prefix, uppercased; both `NET_ADMIN` and `CAP_NET_ADMIN` normalize to `NET_ADMIN`.
internal static class LinuxCapabilities
{
    private static readonly HashSet<string> Canonical = new(StringComparer.Ordinal)
    {
        "CHOWN", "DAC_OVERRIDE", "DAC_READ_SEARCH", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID",
        "SETPCAP", "LINUX_IMMUTABLE", "NET_BIND_SERVICE", "NET_BROADCAST", "NET_ADMIN", "NET_RAW",
        "IPC_LOCK", "IPC_OWNER", "SYS_MODULE", "SYS_RAWIO", "SYS_CHROOT", "SYS_PTRACE", "SYS_PACCT",
        "SYS_ADMIN", "SYS_BOOT", "SYS_NICE", "SYS_RESOURCE", "SYS_TIME", "SYS_TTY_CONFIG", "MKNOD",
        "LEASE", "AUDIT_WRITE", "AUDIT_CONTROL", "SETFCAP", "MAC_OVERRIDE", "MAC_ADMIN", "SYSLOG",
        "WAKE_ALARM", "BLOCK_SUSPEND", "AUDIT_READ", "PERFMON", "BPF", "CHECKPOINT_RESTORE",
    };

    public static string Normalize(string capability)
    {
        var trimmed = capability.Trim().ToUpperInvariant();
        return trimmed.StartsWith("CAP_", StringComparison.Ordinal) ? trimmed[4..] : trimmed;
    }

    public static bool IsKnown(string capability) => Canonical.Contains(Normalize(capability));
}

internal sealed class RuntimePortManifest
{
    public string? Key { get; init; }
    public int? ContainerPort { get; init; }
    public int? LocalPort { get; init; }
    public int? HostPort { get; init; }
    public string? Protocol { get; init; }
    public bool? Public { get; init; }

    // Opt-in raw L4 publishing (docker runtime only; off by default). `Expose` null/"loopback"
    // keeps the default 127.0.0.1 bind; "host" binds 0.0.0.0 so the port is reachable off-host.
    // `Transport` is left nullable (not coalesced to []) so validation can tell an absent field
    // from an explicit empty list; null/absent means the legacy TCP-only publish.
    public string? Expose { get; init; }
    public IReadOnlyList<string>? Transport { get; init; }
}

internal sealed class RuntimeAppDataManifest
{
    public bool Enabled { get; init; }
    public IReadOnlyList<RuntimeAppDataTarget> Targets { get => field ?? []; init; } = [];
}

internal sealed class RuntimeAppDataTarget
{
    public string? SubPath { get; init; }
    public string Mode { get => field ?? "rw"; init; } = "rw";
    public string? Runtime { get; init; }
    public string? Service { get; init; }
    public string? ContainerPath { get; init; }
    public string? Environment { get; init; }
}

internal sealed class RuntimeAppUiManifest
{
    public string? Category { get; init; }
    public string? Icon { get; init; }
    public JsonElement? Entrypoint { get; init; }
    public string? Path { get; init; }
    public string? PortKey { get; init; }
    public IReadOnlyList<RuntimeAppUiNavigationItemManifest> Navigation { get => field ?? []; init; } = [];
    // Operator configuration: a tab on Shell's Settings page rather than a sidebar entry
    // (docs/features/app-ui-surfaces/plan.md). At most one, and administrator-only — the Settings
    // page it lands on is.
    public RuntimeAppUiSurfaceManifest? Settings { get; init; }
    // Always-at-hand tools: tabs on Shell's right rail, docked beside the content rather than over
    // it. A list, because one app may ship several distinct tools; plural in the manifest for the
    // same reason `navigation` is. Unlike settings these are not administrator-only — a panel is a
    // tool an ordinary user may hold, and the app authorizes its own page as it always has.
    public IReadOnlyList<RuntimeAppUiSurfaceManifest> Panels { get => field ?? []; init; } = [];
}

/// <summary>
/// One placed UI surface: which endpoint serves it, at what path, under what label.
/// </summary>
/// <remarks>
/// Kept as separate <c>ui.settings</c> / <c>ui.panels</c> fields rather than one <c>ui.surface</c>
/// with a kind, so a third kind (widgets are the recorded next axis) is an addition rather than a
/// change to what the existing two mean.
/// </remarks>
internal sealed class RuntimeAppUiSurfaceManifest
{
    public bool FeedbackComposer { get; init; }
    // Optional binding to this app's declared assistant interface key, never inferred from its role.
    public string? AssistantKey { get; init; }
    // Optional stable panel identity; absent in older manifests and on settings surfaces.
    public string? Id { get; init; }
    // Required for newly installed/updated panels; nullable for legacy records and settings.
    public string? Icon { get; init; }
    public string? Endpoint { get; init; }
    public string? PortKey { get; init; }
    public string? Path { get; init; }
    // Required for a panel, whose tab sits beside other apps' tabs and must name itself; ignored for
    // settings, whose tab is named for the app.
    public string? Label { get; init; }
}

internal sealed class RuntimeAppUiNavigationItemManifest
{
    // Declares the standard ?feedback=<report-id> review intent; opening never dispatches work.
    public bool FeedbackReview { get; init; }
    // Accepts a workspace ID in the standard ?workspace= review intent.
    public bool WorkspaceReview { get; init; }
    public string? Label { get; init; }
    public string? Path { get; init; }
    public string? Endpoint { get; init; }
    public string? PortKey { get; init; }
    // Optional manifest-relative image for this page's sidebar link (manifest-level app assets),
    // served through the per-app asset endpoint. Clients fall back to a Lucide icon. Display-only.
    public string? IconAsset { get; init; }
}

// Marketplace/catalog display metadata (fields modeled on Flathub AppStream). Optional and outside
// runtime validation: the manifest author owns it as the display source of truth (see
// runtime-app-marketplace.md, Q5). `Category` here is the marketplace category; the simpler
// `ui.category` remains for the existing app-directory display. Strict shape checks (SPDX, enum
// category) live in the catalog CI schema, not in Core's lean runtime validation.
internal sealed class RuntimeAppCatalogMetadataManifest
{
    public RuntimeAppPublisherManifest? Publisher { get; init; }
    public string? Category { get; init; }
    public IReadOnlyList<string> Tags { get => field ?? []; init; } = [];
    // Icon as an asset path or URL (richer than ui.icon, which is a Lucide name).
    public string? Icon { get; init; }
    public IReadOnlyList<string> Screenshots { get => field ?? []; init; } = [];
    // SPDX license identifier (e.g. "AGPL-3.0-only"). Free-form here; not validated at runtime.
    public string? License { get; init; }
    public RuntimeAppCatalogLinksManifest? Links { get; init; }
    public string? Summary { get; init; }
    public string? Description { get; init; }
    // Manifest-relative path to a markdown long-description (e.g. "docs/store.md"). Served through the
    // per-app asset endpoint; the app repo owns it. Display-only, outside runtime validation.
    public string? DescriptionFile { get; init; }
    public string? Changelog { get; init; }
}

internal sealed class RuntimeAppPublisherManifest
{
    public string? Name { get; init; }
    public string? Url { get; init; }
    public string? Email { get; init; }
}

internal sealed class RuntimeAppCatalogLinksManifest
{
    public string? Website { get; init; }
    public string? Docs { get; init; }
    public string? Support { get; init; }
}

internal sealed class RuntimeAppSettingManifest
{
    public string Key { get => field ?? ""; init; } = "";
    public string Type { get => field ?? "string"; init; } = "string";
    public string? Default { get; init; }
    public bool Secret { get; init; }
    public bool Required { get; init; }

    // Optional human-readable metadata surfaced by the Shell settings/install UI. Label is a friendly
    // name shown instead of the raw env-var Key; Description is help text explaining what the setting
    // does. Both are presentation-only — Core never validates or acts on them.
    public string? Label { get; init; }
    public string? Description { get; init; }
}

internal sealed class RuntimeAppDependencyManifest
{
    public string Id { get => field ?? ""; init; } = "";
    public string? Version { get; init; }

    // Whether the dependency must be present: drives the level of the start-time advisory when it is
    // missing/not running (error vs warning). Absent defaults to true (see RequiredOrDefault) — a
    // plain bool initializer does not survive source-gen deserialization. Hosty does not
    // auto-install/auto-start a dependency, it only notifies; see cross-app-dependencies.md.
    public bool? Required { get; init; }

    [JsonIgnore]
    public bool RequiredOrDefault => Required ?? true;

    // Which of the dependency app's endpoints to wire into this app, and under which env alias each
    // is injected (`HOSTY_DEPENDENCY_{ALIAS}_URL`). Empty = lifecycle awareness only, no URL.
    public IReadOnlyList<RuntimeAppDependencyEndpoint> Endpoints { get => field ?? []; init; } = [];
}

// One wired endpoint of a cross-app dependency. `Key` is the endpoint key as declared in the
// dependency app's manifest; `As` is the env alias for the injected URL (defaults to `Key`).
internal sealed record RuntimeAppDependencyEndpoint(string Key, string? As)
{
    [JsonIgnore]
    public string Alias => string.IsNullOrWhiteSpace(As) ? Key : As;
}

internal sealed class RuntimeAppEndpointManifest
{
    public string Key { get => field ?? ""; init; } = "";
    public string? Service { get; init; }
    public string? Port { get; init; }
    public string? Protocol { get; init; }
    public bool Public { get; init; }
}

// Per-service artifact locks the runtime resolved during start (compiled artifacts only). Null when
// the runtime has nothing to pin (e.g. localCommand/source), in which case the caller leaves any
// existing locks untouched. The lifecycle service persists these onto AppRecord.ArtifactLocks.
internal sealed record AppRuntimeStartResult(
    string RuntimeState,
    IReadOnlyList<AppEndpointContract> Endpoints,
    IReadOnlyDictionary<string, ArtifactLock>? ArtifactLocks = null,
    IReadOnlyList<string>? CreatedServices = null);

internal sealed record AppRuntimeOperationResult(string RuntimeState);

internal sealed record AppRuntimeLogsResult(string Text, IReadOnlyList<AppRuntimeServiceLogs>? Services = null);

internal sealed record AppRuntimeServiceLogs(string Service, string Text);

internal sealed record AppRuntimeHealthResult(string Status, IReadOnlyList<AppRuntimeServiceHealth> Services);

internal sealed record AppRuntimeServiceHealth(
    string Service,
    string Status,
    int? ProcessId,
    int? ExitCode,
    string? LogPath,
    string? WorkingDirectory,
    string? Message,
    // The image the service is actually running, reported by the docker runtime as
    // `repository@sha256:...` (its first repo digest). Lets clients surface "running != lock" drift.
    // Null for runtimes that have no image (localCommand) or when it cannot be determined.
    string? Image = null,
    // Container HEALTHCHECK result ("healthy"/"unhealthy"/"starting"), or null when the runtime has
    // no health probe (localCommand) or the image declares no HEALTHCHECK. Distinct from Status,
    // which stays a pure liveness signal so existing callers keying off "running" are unaffected.
    string? Health = null,
    // Times the runtime has restarted this service (docker RestartCount), or null when unavailable.
    int? RestartCount = null,
    // RFC3339 start timestamp of the current run as reported by the runtime, or null when not started.
    string? StartedAt = null,
    string? RuntimeType = null,
    string? Artifact = null);

internal sealed record AppManifestValidationError(string Code, string Message, string Path);

internal sealed class AppManifestException : Exception
{
    public AppManifestException(string code, string message)
        : base(message)
    {
        Code = code;
        Errors = [];
    }

    public AppManifestException(string code, string message, IReadOnlyList<AppManifestValidationError> errors)
        : base(message)
    {
        Code = code;
        Errors = errors;
    }

    public string Code { get; }

    public IReadOnlyList<AppManifestValidationError> Errors { get; }
}

internal sealed class AppLifecycleException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}
