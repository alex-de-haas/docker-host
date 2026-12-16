using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Options;
using ModelContextProtocol.Server;

namespace Haas.Hosty.Core;

internal sealed record McpToolChangeRequest(string RequestId, IReadOnlyList<McpToolChange> Changes);
internal sealed record McpToolChange(string TargetId, string Key, string Name, string Digest, string Mode);
internal sealed record McpToolReview(string RequestId, string AppId, DateTimeOffset InstalledAt, IReadOnlyList<McpToolDiff> Changes);
internal sealed record McpToolDiff(McpToolChange Tool, string? Before, string? Revision);
internal sealed record McpToolStatus(string Name, string Digest, string Mode, bool IsNew, JsonElement Definition);
internal sealed record McpToolRule(string Name, string Digest, string Mode);
internal sealed record McpToolGrant(string Consumer, DateTimeOffset Installation, string Target, DateTimeOffset? TargetInstallation,
    string Key, string Revision, McpToolRule[] Rules);
internal sealed record McpToolScope(string Revision, McpToolRule[] Rules);
internal sealed record McpToolSource(string TargetId, string? InstallationId, string Key, string DisplayName,
    bool Enabled, string Revision, bool Ready, string[] EnabledTools);
internal sealed record McpToolSources(McpToolSource[] Sources);
internal sealed record McpToolCatalog(McpToolStatus[] Tools);

/// Separate from legacy provider grants. Nothing in that directory can authorize an opted-in installation.
internal sealed class McpToolAccess(CoreDataPaths paths, AppRegistryStore apps, AppIdentityService identity,
    IOptions<McpServerOptions> server, AssistantMcpAccess access)
{
    private readonly SemaphoreSlim write = new(1, 1);
    private string FilePath => Path.Combine(paths.CoreRoot, "mcp-tool-grants.json");
    // Snapshots are replaced only after an atomic durable write. Invocation never contacts a catalog service.
    private volatile McpToolGrant[]? snapshot;
    private readonly Lazy<Dictionary<string, JsonElement>> core = new(() =>
        AssistantMcpDiscovery.WireCatalog(new(server.Value.ToolCollection!.Select(t => CoreMcpCatalog.Describe(t.ProtocolTool)).ToArray()))
            .GetProperty("tools").EnumerateArray().ToDictionary(t => t.GetProperty("name").GetString()!, StringComparer.Ordinal));
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> coreDigests = new(StringComparer.Ordinal);

    internal static bool Managed(AppRecord app) => HasAccess(app)
        || app.RequiredCorePermissions?.Contains(CoreAppPermissions.UseMcp) == true
        || app.OptionalCorePermissions?.Contains(CoreAppPermissions.UseMcp) == true;
    internal static bool HasAccess(AppRecord app) => app.GrantedCorePermissions?.Contains(CoreAppPermissions.UseMcp) == true;
    private static AppLifecycleException Changed() => new("agent_policy_changed", "Reload the MCP catalog and review the current changes.");
    private static AppIdentityException Denied() => new("mcp_access_denied", "This installation needs apps.mcp.use and a current MCP grant.");

    private async Task<McpToolGrant[]> ReadAsync(CancellationToken ct)
    {
        if (snapshot is { } current) return current;
        await write.WaitAsync(ct);
        try { return snapshot ??= await JsonStorage.ReadAsync<McpToolGrant[]>(FilePath, ct) ?? []; }
        finally { write.Release(); }
    }

    private static McpToolGrant? Find(McpToolGrant[] state, AppRecord app, AppRecord? target, string key) =>
        state.SingleOrDefault(g => g.Consumer == app.Id && g.Installation == app.InstalledAt
            && g.Target == (target?.Id ?? AgentMcpDirectory.CoreId) && g.TargetInstallation == target?.InstalledAt && g.Key == key);

    internal async Task<McpToolScope> ScopeAsync(AppRecord app, AppRecord? target, string key, CancellationToken ct)
    {
        if (!HasAccess(app) || (target is null && key != "default")) throw Denied();
        var grant = Find(await ReadAsync(ct), app, target, key);
        if (grant is null) return new("unreviewed", []);
        return new(grant.Revision, grant.Rules.Where(r => r.Mode is "run" or "ask"
            && (target is not null || core.Value.TryGetValue(r.Name, out var definition)
                && CoreDigest(r.Name, definition) == r.Digest)).ToArray());
    }

    private string CoreDigest(string name, JsonElement definition) =>
        coreDigests.GetOrAdd(name, static (_, tool) => Hash(tool), definition);

    // Managed definition digests use ordinal keys and the same binary64 number tokens as the
    // provider. Invocation approvals must retain exact numbers, including high-precision inputs.
    private static string Canonical(JsonElement value, bool definition) => value.ValueKind switch
    {
        JsonValueKind.Object => "{" + string.Join(",", value.EnumerateObject().OrderBy(p => p.Name, StringComparer.Ordinal)
            .Select(p => Quote(p.Name) + ":" + Canonical(p.Value, definition))) + "}",
        JsonValueKind.Array => "[" + string.Join(",", value.EnumerateArray().Select(item => Canonical(item, definition))) + "]",
        JsonValueKind.String => Quote(value.GetString()!),
        JsonValueKind.Number when definition => DefinitionNumber(value),
        _ => value.GetRawText()
    };

    private static string DefinitionNumber(JsonElement value)
    {
        if (!value.TryGetDouble(out var number) || !double.IsFinite(number))
            throw new AppLifecycleException("mcp_catalog_unavailable", "The MCP definition contains an out-of-range number.");
        // An unquoted marker distinguishes numbers from strings. Fold signed zero as JSON.stringify does.
        var bits = number == 0 ? 0UL : BitConverter.DoubleToUInt64Bits(number);
        return "#" + bits.ToString("x16", System.Globalization.CultureInfo.InvariantCulture);
    }

    private static string Quote(string text)
    {
        var result = new StringBuilder("\"");
        foreach (var ch in text)
            switch (ch)
            {
                case '"': result.Append("\\\""); break;
                case '\\': result.Append("\\\\"); break;
                case '\n': result.Append("\\n"); break;
                case '\r': result.Append("\\r"); break;
                case '\t': result.Append("\\t"); break;
                case '\b': result.Append("\\b"); break;
                case '\f': result.Append("\\f"); break;
                default: if (ch < 32) result.Append($"\\u{(int)ch:x4}"); else result.Append(ch); break;
            }
        return result.Append('"').ToString();
    }
    internal static string Hash(JsonElement definition) => Digest(Canonical(definition, definition: true));
    internal static string ArgumentHash(JsonElement arguments) => Digest(Canonical(arguments, definition: false));
    private static string Digest(string text) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));
    private static string Binding(AppRecord? target, string key, string digest) =>
        AgentMcpDirectory.Digest($"{target?.Id ?? AgentMcpDirectory.CoreId}\n{target?.InstalledAt:O}\n{key}\n{digest}");

    private async Task<AppRecord> Consumer(string id, CancellationToken ct)
    {
        var app = await apps.GetAppAsync(id, ct);
        return app is not null && HasAccess(app) ? app : throw Denied();
    }

    internal async Task<AppRecord?> Target(string targetId, string key, string userId, CancellationToken ct)
    {
        if (targetId == AgentMcpDirectory.CoreId) return key == "default" ? null : throw Changed();
        var target = await apps.GetAppAsync(targetId, ct);
        if (target?.Interfaces?.ContainsKey("mcp") != true) throw Changed();
        await identity.RequireAccessibleUserAsync(targetId, userId, ct);
        return target;
    }

    internal async Task<Dictionary<string, JsonElement>> Definitions(AppRecord caller, string userId, AppRecord? target, string key, CancellationToken ct)
    {
        if (target is null) return core.Value;
        var endpoint = AppSummary.BuildInterfaceSummaries(target.Interfaces, target.Endpoints, useTransportUrls: true)?
            .GetValueOrDefault("mcp")?.SingleOrDefault(i => i.Key == key)?.Url;
        if (endpoint is null) throw Changed();
        var token = access.CatalogToken(caller, target, userId, key);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        try
        {
            using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false });
            var catalog = await AssistantMcpDiscovery.ReadCatalogAsync(new Uri(endpoint), token, client, timeout.Token);
            var definitions = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var tool in AssistantMcpDiscovery.WireCatalog(catalog).GetProperty("tools").EnumerateArray())
            {
                var name = tool.GetProperty("name").GetString();
                if (string.IsNullOrWhiteSpace(name) || name.Length > 256 || name.Any(char.IsControl) || !definitions.TryAdd(name, tool))
                    throw Changed();
            }
            return definitions;
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or ModelContextProtocol.McpException
            or InvalidOperationException or JsonException or UriFormatException)
        { throw new AppLifecycleException("mcp_catalog_unavailable", "The source is unavailable. Existing rules are unchanged."); }
    }

    internal async Task<IReadOnlyList<McpToolStatus>> CatalogAsync(string appId, string userId, string targetId, string key, CancellationToken ct)
    {
        var app = await Consumer(appId, ct);
        var target = await Target(targetId, key, userId, ct);
        var definitions = await Definitions(app, userId, target, key, ct);
        var rules = Find(await ReadAsync(ct), app, target, key)?.Rules.ToDictionary(t => t.Name, StringComparer.Ordinal);
        return definitions.Select(pair =>
        {
            var digest = target is null ? CoreDigest(pair.Key, pair.Value) : Hash(pair.Value);
            var rule = rules?.GetValueOrDefault(pair.Key);
            var fresh = rule is null || rule.Digest != digest;
            return new McpToolStatus(pair.Key, Binding(target, key, digest), fresh ? "disabled" : rule!.Mode, fresh, pair.Value);
        }).ToArray();
    }

    internal async Task<McpToolReview> ReviewAsync(string appId, string userId, McpToolChangeRequest input, CancellationToken ct)
    {
        if (!Guid.TryParse(input.RequestId, out _) || input.Changes is not { Count: > 0 and <= 5000 }
            || input.Changes.Any(c => c is null || string.IsNullOrWhiteSpace(c.Name) || string.IsNullOrWhiteSpace(c.TargetId)
                || string.IsNullOrWhiteSpace(c.Key) || c.Mode is not ("run" or "ask" or "disabled"))
            || input.Changes.DistinctBy(c => (c.TargetId, c.Key, c.Name)).Count() != input.Changes.Count)
            throw new AppLifecycleException("mcp_change_invalid", "Choose distinct tools, access modes and a unique request ID.");
        var app = await Consumer(appId, ct);
        var state = await ReadAsync(ct);
        var changes = new List<McpToolDiff>();
        foreach (var group in input.Changes.GroupBy(t => (t.TargetId, t.Key)))
        {
            var (targetId, key) = group.Key;
            var target = await Target(targetId, key, userId, ct);
            var grant = Find(state, app, target, key);
            var definitions = await Definitions(app, userId, target, key, ct);
            foreach (var change in group)
            {
                if (!definitions.TryGetValue(change.Name, out var definition)) throw Changed();
                var digest = target is null ? CoreDigest(change.Name, definition) : Hash(definition);
                if (change.Digest != Binding(target, key, digest)) throw Changed();
                var before = grant?.Rules.SingleOrDefault(r => r.Name == change.Name && r.Digest == digest)?.Mode;
                if (before != change.Mode) changes.Add(new(change, before, grant?.Revision));
            }
        }
        if (changes.Count == 0) throw new AppLifecycleException("mcp_change_empty", "There are no MCP access changes to review.");
        return new(input.RequestId, appId, app.InstalledAt, changes);
    }

    internal async Task ApplyAsync(McpToolReview review, string userId, CancellationToken ct, Func<Task>? revalidate = null)
    {
        var app = await Consumer(review.AppId, ct);
        if (app.InstalledAt != review.InstalledAt) throw Changed();
        // Do all network I/O before taking lifecycle locks. A changed installation or review invalidates the batch.
        var updates = new List<McpToolGrant>();
        var state = await ReadAsync(ct);
        foreach (var group in review.Changes.GroupBy(c => (c.Tool.TargetId, c.Tool.Key)))
        {
            var (targetId, key) = group.Key;
            var target = await Target(targetId, key, userId, ct);
            var definitions = await Definitions(app, userId, target, key, ct);
            var existing = Find(state, app, target, key);
            var rules = existing?.Rules.ToDictionary(r => r.Name, StringComparer.Ordinal) ?? new(StringComparer.Ordinal);
            foreach (var diff in group)
            {
                if (existing?.Revision != diff.Revision || !definitions.TryGetValue(diff.Tool.Name, out var definition)) throw Changed();
                var digest = target is null ? CoreDigest(diff.Tool.Name, definition) : Hash(definition);
                if (Binding(target, key, digest) != diff.Tool.Digest) throw Changed();
                rules[diff.Tool.Name] = new(diff.Tool.Name, digest, diff.Tool.Mode);
            }
            updates.Add(new(app.Id, app.InstalledAt, targetId, target?.InstalledAt, key, Guid.NewGuid().ToString("N"), rules.Values.ToArray()));
        }
        var locks = updates.Select(g => g.Target).Append(app.Id).Where(id => id != AgentMcpDirectory.CoreId)
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).Select(apps.OperationLock).ToArray();
        var acquired = 0;
        try
        {
            foreach (var mutex in locks) { await mutex.WaitAsync(ct); acquired++; }
            await write.WaitAsync(ct);
            try
            {
                if (revalidate is not null) await revalidate();
                if ((await Consumer(app.Id, ct)).InstalledAt != review.InstalledAt) throw Changed();
                var latest = snapshot!;
                var next = latest.ToList();
                foreach (var update in updates)
                {
                    var target = await Target(update.Target, update.Key, userId, ct);
                    if (target?.InstalledAt != update.TargetInstallation || Find(latest, app, target, update.Key)?.Revision != Find(state, app, target, update.Key)?.Revision)
                        throw Changed();
                    next.RemoveAll(g => g.Consumer == app.Id && g.Target == update.Target && g.Key == update.Key);
                    next.Add(update);
                }
                var replacement = next.ToArray();
                await JsonStorage.WriteOwnerFileAsync(FilePath, replacement, ct);
                snapshot = replacement;
            }
            finally { write.Release(); }
        }
        finally { for (var i = acquired - 1; i >= 0; i--) locks[i].Release(); }
    }
}
