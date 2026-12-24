using System.Globalization;

namespace Haas.Hosty.Core;

// Configurable idle + absolute lifetimes for app session grants and Core browser sessions. This record
// is immutable, but the effective value is no longer a startup snapshot: CoreSettingsService owns it
// and AuthLifetimes is DI-registered as a transient resolved from that service, so operator edits from
// the platform panel apply live (idle immediately, absolute for sessions/grants issued afterward) — see
// CoreSettings.cs and docs/features/core-runtime-parameters/feature.md. Because every revalidation re-checks role /
// assignment / disabled online and grants are instantly revocable server-side, the defaults are days,
// not hours — short TTLs would recreate the daily-login problem without adding real security. System
// apps (all host.admin) get a tighter window than regular apps. See docs/features/auth-session-lifecycle/feature.md.
internal sealed record AuthLifetimes(
    TimeSpan AppGrantIdle,
    TimeSpan AppGrantAbsolute,
    TimeSpan SystemGrantIdle,
    TimeSpan SystemGrantAbsolute,
    TimeSpan CliGrantLifetime,
    TimeSpan CoreSessionIdle,
    TimeSpan CoreSessionAbsolute,
    TimeSpan AccessTokenIdle,
    TimeSpan AppActivityWindow = default)
{
    public TimeSpan EffectiveActivityWindow => AppActivityWindow > TimeSpan.Zero ? AppActivityWindow : TimeSpan.FromHours(1);

    public static AuthLifetimes Defaults { get; } = new(
        AppGrantIdle: TimeSpan.FromDays(7),
        AppGrantAbsolute: TimeSpan.FromDays(30),
        SystemGrantIdle: TimeSpan.FromDays(3),
        SystemGrantAbsolute: TimeSpan.FromDays(14),
        CliGrantLifetime: TimeSpan.FromHours(12),
        CoreSessionIdle: TimeSpan.FromDays(7),
        CoreSessionAbsolute: TimeSpan.FromDays(30),
        AccessTokenIdle: TimeSpan.FromDays(90),
        AppActivityWindow: TimeSpan.FromHours(1));

    // The idle window for a credential, chosen by its kind. A browser session (null kind) keeps the
    // window it always had; an access token gets its own, longer one, because a console in a pocket or a
    // token in a keychain is not a browser tab and should not expire on a browser tab's schedule.
    public TimeSpan IdleFor(string? kind)
        => AccessTokenKinds.IsAccessToken(kind) ? AccessTokenIdle : CoreSessionIdle;

    // Leave room for positive browser jitter and one missed check within either idle window.
    public double ContinuityCheckSeconds(string? kind)
        => Math.Min(300, Math.Min(AppGrantIdle.TotalSeconds, IdleFor(kind).TotalSeconds) / 3);

    public static AuthLifetimes FromEnvironment()
        => new(
            AppGrantIdle: ReadHours("HOSTY_AUTH_APP_GRANT_IDLE_HOURS", Defaults.AppGrantIdle),
            AppGrantAbsolute: ReadHours("HOSTY_AUTH_APP_GRANT_ABSOLUTE_HOURS", Defaults.AppGrantAbsolute),
            SystemGrantIdle: ReadHours("HOSTY_AUTH_SYSTEM_GRANT_IDLE_HOURS", Defaults.SystemGrantIdle),
            SystemGrantAbsolute: ReadHours("HOSTY_AUTH_SYSTEM_GRANT_ABSOLUTE_HOURS", Defaults.SystemGrantAbsolute),
            CliGrantLifetime: ReadHours("HOSTY_AUTH_CLI_GRANT_HOURS", Defaults.CliGrantLifetime),
            CoreSessionIdle: ReadHours("HOSTY_AUTH_CORE_SESSION_IDLE_HOURS", Defaults.CoreSessionIdle),
            CoreSessionAbsolute: ReadHours("HOSTY_AUTH_CORE_SESSION_ABSOLUTE_HOURS", Defaults.CoreSessionAbsolute),
            AccessTokenIdle: ReadHours("HOSTY_AUTH_ACCESS_TOKEN_IDLE_HOURS", Defaults.AccessTokenIdle),
            AppActivityWindow: ReadHours("HOSTY_AUTH_APP_ACTIVITY_HOURS", Defaults.AppActivityWindow));

    // Idle and absolute window for an app grant, chosen by whether the app is a system app and how the
    // grant was issued. CLI-diagnostic grants are probe credentials: a single short fixed lifetime.
    public (TimeSpan Idle, TimeSpan Absolute) ForGrant(bool systemApp, string issuedVia)
    {
        if (string.Equals(issuedVia, AppGrantIssuedVia.CliDiagnostic, StringComparison.Ordinal))
        {
            return (CliGrantLifetime, CliGrantLifetime);
        }

        return systemApp
            ? (SystemGrantIdle, SystemGrantAbsolute)
            : (AppGrantIdle, AppGrantAbsolute);
    }

    private static TimeSpan ReadHours(string name, TimeSpan fallback)
    {
        var raw = Environment.GetEnvironmentVariable(name);
        if (string.IsNullOrWhiteSpace(raw))
        {
            return fallback;
        }

        // A non-positive or unparseable value is ignored in favor of the safe default rather than
        // producing a zero/negative window that would expire every session immediately.
        if (!double.TryParse(raw.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var hours) || hours <= 0)
        {
            return fallback;
        }

        try
        {
            return TimeSpan.FromHours(hours);
        }
        catch (OverflowException)
        {
            // An absurd value (typo, or Infinity) must not crash startup — this runs during service config.
            return fallback;
        }
    }
}

internal static class AppGrantIssuedVia
{
    public const string Code = "code";
    public const string CliDiagnostic = "cli-diagnostic";
}

// How a non-browser credential came to exist. Both kinds are the same record with the same powers and
// the same revocation; the distinction exists so the credential list can say where one came from.
//
// A null kind is not in this set: that is a browser session, and every record written before access
// tokens shipped has one.
internal static class AccessTokenKinds
{
    // Approved through the device authorization flow by a user looking at Shell.
    public const string Device = "device";

    // Created directly in Shell, its value shown once. The only source for `hosty login --token`, and
    // the path for a client that cannot run the device flow at all.
    public const string Manual = "manual";

    // Issued by the OAuth token endpoint (docs/features/mcp-oauth/feature.md). The same record with the
    // same powers, but short-lived by an absolute expiry: the client holds a refresh token and
    // rotates, so nothing long-lived ever sits in its config. Always scoped — an unscoped oauth
    // token cannot be issued.
    public const string OAuth = "oauth";

    public static bool IsAccessToken(string? kind)
        => string.Equals(kind, Device, StringComparison.Ordinal) ||
            string.Equals(kind, Manual, StringComparison.Ordinal) ||
            string.Equals(kind, OAuth, StringComparison.Ordinal);

    public static bool IsKnown(string? kind) => IsAccessToken(kind);
}

// The audience and scope vocabulary for scoped access tokens
// (docs/features/scoped-access-tokens/feature.md).
//
// An unscoped access token carries its approver's whole role and is accepted wherever a session is —
// which is why a client config holding one holds an administrator. A scoped token is the opposite
// shape: it names exactly one audience and exactly what it may do there, and it is refused
// everywhere else, including on every ordinary /api route.
internal static class AccessTokenScopes
{
    // The audience naming Core's own MCP endpoint rather than an app.
    //
    // The colon is load-bearing: an app id must match `^[a-z0-9][a-z0-9._-]{0,62}$`, which admits a
    // plain `core` — so a bare "core" would be an audience an installed app could occupy, and the
    // one-audience guarantee would quietly stop holding for exactly the credential that reaches the
    // control plane. No app id can contain a colon, so no app can ever claim this one.
    public const string CoreAudience = "hosty:core";

    // MCP transport floor. Sensitive read families additionally require their explicit domain scopes.
    public const string McpRead = "mcp:read";

    // Optional Core OAuth consent to the current and future Core MCP scope catalog.
    public const string McpFull = "mcp:full";

    // May start, stop and restart apps through Core MCP (docs/features/core-mcp/feature.md). One scope
    // for all three verbs by decision; per-verb scopes wait for a demonstrated need. This is Core's
    // own lifecycle authority, so it pairs only with the `hosty:core` audience — no app reads it.
    public const string McpLifecycle = "mcp:lifecycle";

    // May plan and apply app updates through Core MCP. Separate from mcp:lifecycle, which that scope's
    // own note anticipated by saying per-verb scopes wait for a demonstrated need: this is not another
    // verb. Start, stop and restart act on what is installed; an update changes *what is installed*,
    // and an operator granting "restart it when it wedges" has not thereby granted "change which
    // version runs" — least of all months later, when a scope silently grew a meaning.
    public const string McpUpdate = "mcp:update";

    public const string McpCoreRestart = "mcp:core-restart";

    // Own Core-managed external workspaces, including source and diff reads. This explicit
    // grant never implies app lifecycle or publication authority.
    public const string McpWorkspaces = "mcp:workspaces";
    public const string McpRepositorySource = "mcp:repository-source";
    public const string McpCoreSource = "mcp:core-source";

    public const string McpEnvironmentsRead = "mcp:environments-read";
    public const string McpEnvironmentsManage = "mcp:environments-manage";
    public const string McpEnvironmentApi = "mcp:environment-api";
    public const string McpPublicationRead = "mcp:publication-read";
    public const string McpPublicationWrite = "mcp:publication-write";
    public const string McpRepositoryRead = "mcp:repository-read";
    public const string McpRepositoryCreate = "mcp:repository-create";
    public const string McpActionsRead = "mcp:actions-read";
    public const string McpActionsWrite = "mcp:actions-write";
    public const string McpAppCreate = "mcp:app-create";
    public const string McpDecisions = "mcp:decisions";
    public const string McpTasksRead = "mcp:tasks-read";
    public const string McpTasksWrite = "mcp:tasks-write";
    public const string McpTasksExecute = "mcp:tasks-execute";
    public const string McpHistoryRead = "mcp:history-read";
    public const string McpHistoryShare = "mcp:history-share";
    public const string McpHistoryExport = "mcp:history-export";
    public const string McpAgentSessionsRead = "mcp:agent-sessions-read";
    public const string McpAgentSessionsStart = "mcp:agent-sessions-start";
    public const string McpAgentSessionsControl = "mcp:agent-sessions-control";

    /// <summary>
    /// Scopes that are Core's own authority and mean nothing on an app audience.
    /// </summary>
    /// <remarks>
    /// A set rather than a check per scope: the guards that use it were written for one scope, and a
    /// second copied beside it is how the next scope gets added to only one of them.
    /// </remarks>
    public static readonly string[] CoreOnly = [McpLifecycle, McpUpdate, McpCoreRestart, McpWorkspaces, McpCoreSource, McpRepositorySource, McpEnvironmentsRead, McpEnvironmentsManage, McpEnvironmentApi, McpPublicationRead, McpPublicationWrite, McpRepositoryRead, McpRepositoryCreate, McpActionsRead, McpActionsWrite, McpAppCreate, McpTasksRead, McpTasksWrite, McpTasksExecute, McpHistoryRead, McpHistoryShare, McpHistoryExport, McpAgentSessionsRead, McpAgentSessionsControl, McpAgentSessionsStart, McpDecisions, McpFull];

    public static readonly string[] Known = [McpRead, .. CoreOnly];

    public static bool IsKnownScope(string scope)
        => Known.Contains(scope, StringComparer.Ordinal);

    /// <summary>Whether a credential carries a scope. Ordinal, because a scope is a protocol
    /// constant rather than text — `MCP:Read` is not this scope and must not be treated as it.</summary>
    public static bool Grants(IReadOnlyList<string>? scopes, string scope)
        => scopes is not null && (scopes.Contains(scope, StringComparer.Ordinal) ||
            HasFull(scopes) && CoreOnly.Contains(scope, StringComparer.Ordinal));

    public static bool HasFull(IReadOnlyList<string>? scopes)
        => scopes?.Contains(McpFull, StringComparer.Ordinal) == true;

    public static bool IsSubset(IReadOnlyList<string>? scopes, IReadOnlyList<string>? approvedScopes)
        => scopes is not null && scopes.All(scope => Grants(approvedScopes, scope));

    /// <summary>Normalizes an operator-supplied scope list, or null when any entry is unknown.
    /// Unknown is refused rather than dropped: a typo silently becoming a narrower credential is a
    /// credential that mysteriously does not work, and the operator has no way to see why.</summary>
    public static IReadOnlyList<string>? TryNormalize(IReadOnlyList<string>? scopes)
    {
        if (scopes is null || scopes.Count == 0)
        {
            return null;
        }

        var normalized = new List<string>(scopes.Count);
        foreach (var scope in scopes)
        {
            var trimmed = scope?.Trim();
            if (string.IsNullOrEmpty(trimmed) || !IsKnownScope(trimmed))
            {
                return null;
            }

            if (!normalized.Contains(trimmed, StringComparer.Ordinal))
            {
                normalized.Add(trimmed);
            }
        }

        return normalized;
    }
}
