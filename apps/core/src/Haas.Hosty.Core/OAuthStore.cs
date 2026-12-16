using System.Security.Cryptography;
using System.Text;

namespace Haas.Hosty.Core;

// The durable half of the OAuth authorization server (docs/features/mcp-oauth/feature.md): registered
// clients and the grants (refresh-token chains) issued to them.
//
// Access tokens do NOT live here. They are ordinary scoped access tokens on the session record,
// exactly what the manual path mints — OAuth replaces issuance only, nothing downstream of it. What
// is durable here is what has no other home: who a client_id is, and the long-lived revocable
// credential a client holds between sessions.
//
// Refresh tokens are stored as SHA-256 hashes, the way invitation tokens already are: the document
// is owner-only, but a bearer value that never needs to be read back has no business being readable.
internal sealed class OAuthStore(CoreDataPaths paths, IClock clock)
{
    // Serialized like every auth-critical store: concurrent read-modify-writes race last-writer-wins
    // and silently drop each other's record — a rotation racing a revocation must not resurrect the
    // chain it lost to.
    private readonly SemaphoreSlim gate = new(1, 1);

    private string StatePath => Path.Combine(paths.AuthRoot, "oauth.json");

    public async Task<OAuthState> ReadAsync(CancellationToken cancellationToken = default)
    {
        var state = await JsonStorage.ReadAsync<OAuthState>(StatePath, cancellationToken);
        return state is null
            ? new OAuthState(1, [], [])
            : state with { Clients = state.Clients ?? [], Grants = state.Grants ?? [] };
    }

    public async Task<T> UpdateAsync<T>(
        Func<OAuthState, (OAuthState State, T Result)> mutate,
        CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken);
        try
        {
            var current = await ReadAsync(cancellationToken);
            var (next, result) = mutate(current);
            if (!ReferenceEquals(current, next))
            {
                await JsonStorage.WriteAsync(StatePath, next, restrictToOwner: true, cancellationToken);
            }
            return result;
        }
        finally
        {
            gate.Release();
        }
    }

    internal Task TouchGrantAsync(string grantId, DateTimeOffset now, CancellationToken cancellationToken)
        => UpdateAsync<object?>(state =>
        {
            var grant = state.Grants.FirstOrDefault(candidate => candidate.Id == grantId);
            if (grant is null || !IsGrantLive(grant, now) ||
                !state.Clients.Any(client => client.ClientId == grant.ClientId && client.DeletedAt is null) ||
                (grant.LastRequestAt is { } last && now - last < TimeSpan.FromMinutes(5)))
                return (state, null);
            return (state with { Grants = state.Grants.Select(candidate => candidate.Id == grantId
                ? candidate with { LastRequestAt = now } : candidate).ToArray() }, null);
        }, cancellationToken);

    internal async Task<(OAuthGrantRecord Grant, OAuthClientRecord Client)?> ReadLiveCoreGrantAsync(
        string grantId, string userId, CancellationToken ct)
    {
        var state = await ReadAsync(ct);
        var grant = state.Grants.SingleOrDefault(candidate => candidate.Id == grantId &&
            candidate.UserId == userId && candidate.Audience == AccessTokenScopes.CoreAudience &&
            IsGrantLive(candidate, clock.UtcNow));
        if (grant is null) return null;
        var client = state.Clients.SingleOrDefault(candidate => candidate.ClientId == grant.ClientId && candidate.DeletedAt is null);
        return client is null ? null : (grant, client);
    }

    /// <summary>A grant is live while it is unrevoked and inside its absolute window.</summary>
    public static bool IsGrantLive(OAuthGrantRecord grant, DateTimeOffset now)
        => grant.RevokedAt is null && grant.ExpiresAt > now;

    /// <summary>The stored form of a refresh token. One-way on purpose.</summary>
    public static string HashRefreshToken(string token)
        => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token))).ToLowerInvariant();

    public DateTimeOffset Now => clock.UtcNow;
}

internal sealed record OAuthState(
    int SchemaVersion,
    IReadOnlyList<OAuthClientRecord> Clients,
    IReadOnlyList<OAuthGrantRecord> Grants);

// One registered OAuth client (RFC 7591). Public clients only — no secret is issued or stored,
// because the clients this exists for (Claude Code, editors) cannot keep one; PKCE is what binds a
// code to the client that requested it.
internal sealed record OAuthClientRecord(
    string ClientId,
    string Name,
    IReadOnlyList<string> RedirectUris,
    DateTimeOffset CreatedAt,
    // The registrar's remote address, kept so an operator reviewing the client list can tell a
    // registration they recognize from one they do not.
    string? SourceAddress = null,
    DateTimeOffset? DeletedAt = null);

// One grant: a refresh-token chain for (client, user, audience, scopes). Rotation replaces the
// hash and bumps RotatedAt; the record — and so the grant's identity — survives, which is what lets
// the credential page list and revoke it as one thing.
internal sealed record OAuthGrantRecord(
    string Id,
    string ClientId,
    string UserId,
    string Audience,
    IReadOnlyList<string> Scopes,
    string RefreshTokenHash,
    DateTimeOffset CreatedAt,
    DateTimeOffset ExpiresAt,
    DateTimeOffset? RotatedAt = null,
    DateTimeOffset? RevokedAt = null,
    // The hashes this chain has already spent, newest last. Kept so a *replayed* refresh token is
    // recognizable as this chain's past rather than as noise: two parties presenting the same
    // token means one of them stole it, and the only safe answer is to kill the whole chain —
    // otherwise whichever party refreshed first (the thief, in the attack this exists for) keeps a
    // live credential while the victim is quietly locked out. Bounded; a replay older than the
    // window is refused without the kill, which fails toward an inconvenience, never a grant.
    IReadOnlyList<string>? SpentRefreshTokenHashes = null,
    string? Label = null,
    DateTimeOffset? LastRequestAt = null);
