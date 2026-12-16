using System.Collections.Concurrent;
using System.Text.Json;
using HostySdk.App;

namespace Haas.Hosty.Core;

internal sealed partial class UserConnectionService(UserDirectoryStore users, SourceProviderRegistry providers, IClock clock, AuditStore audit, CoreSettingsService settings)
{
    internal SourceProviderRegistry Providers => providers;

    // Local source admission reads current authority without consuming or refreshing credentials.
    // In particular a participant must never rotate the sharing owner's provider token.
    internal async Task<SourceReadGrant> LocalSourceReferenceAsync(string userId, string id, string repository, CancellationToken ct)
    {
        var connection = RequireConnection(await users.ReadAsync(ct), userId, id);
        if (connection.Status != "connected" || connection.ExpiresAt <= clock.UtcNow)
            throw PrivateSourceService.Denied("The source owner's connection is unavailable or expired.");
        var provider = providers.ForUrl(repository);
        if (provider.Descriptor.Id != connection.Provider) throw PrivateSourceService.Denied();
        return new(userId, id, connection.Provider, connection.AccountName, connection.Label, provider.NormalizeRepository(repository));
    }

    // Serialize one owner's refresh rotation and disconnect without holding up another user's I/O.
    // Persistence still fences user deletion inside the auth store's atomic mutation.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> userGates = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, Pending> pending = new(StringComparer.Ordinal);
    // Includes provider starts that have not returned a device code yet.
    private readonly SemaphoreSlim attemptSlots = new(256, 256);
    private sealed record Pending(string Id, string UserId, string SessionId, UserConnectionInput Input,
        string ClientId, ProviderDevice Device, DateTimeOffset ExpiresAt, DateTimeOffset NextPoll, int Interval, RenewalTarget? Renewal = null);

    public async Task<UserProfileResponse> ProfileAsync(string userId, CancellationToken ct)
    {
        var state = await users.ReadAsync(ct);
        var user = RequireUser(state, userId);
        return new(user.Id, user.Email, user.DisplayName,
            (state.ProviderConnections ?? []).Where(c => c.UserId == userId).Select(Summary).ToArray(), providers.Descriptors, user.GitIdentity);
    }
    public async Task<BasicUserProfile> BasicProfileAsync(string userId, CancellationToken ct)
        => BasicProfile(RequireUser(await users.ReadAsync(ct), userId));

    public async Task<BasicUserProfile> UpdateProfileAsync(string userId, UserProfileUpdate input, CancellationToken ct)
    {
        var updateName = input.DisplayName.ValueKind != JsonValueKind.Undefined;
        var updateLanguage = input.PreferredLanguage.ValueKind != JsonValueKind.Undefined;
        var name = updateName
            ? BoundedName(input.DisplayName.ValueKind == JsonValueKind.String ? input.DisplayName.GetString() : null)
            : null;
        var language = input.PreferredLanguage.ValueKind switch
        {
            JsonValueKind.Undefined or JsonValueKind.Null => null,
            JsonValueKind.String when LanguageTag.Normalize(input.PreferredLanguage.GetString()) is { } normalized => normalized,
            _ => throw new UserConnectionException("preferred_language_invalid", "Enter a language tag such as en or nl-NL, or clear the field.")
        };
        bool? autoTranslate = input.AutoTranslateReadAloud.ValueKind switch
        {
            JsonValueKind.Undefined => null,
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => throw new UserConnectionException("auto_translate_read_aloud_invalid", "Set automatic read-aloud translation to on or off.")
        };
        if (!updateName && !updateLanguage && autoTranslate is null)
            throw new UserConnectionException("profile_update_empty", "Supply a display name or a language preference.");

        var updated = await users.UpdateAsync(state =>
        {
            var user = RequireUser(state, userId);
            // Preserve omitted fields against the current stored user.
            var next = user with
            {
                DisplayName = name ?? user.DisplayName,
                PreferredLanguage = updateLanguage ? language : user.PreferredLanguage,
                AutoTranslateReadAloud = autoTranslate ?? user.AutoTranslateReadAloud,
                UpdatedAt = clock.UtcNow
            };
            return (state with { Users = state.Users.Select(u => u.Id == userId ? next : u).ToArray() }, next);
        }, ct);
        await Audit(userId, "profile.updated", userId, ct);
        return BasicProfile(updated);
    }

    private static BasicUserProfile BasicProfile(HostUserRecord user)
        => new(user.Id, user.Email, user.DisplayName, user.PreferredLanguage, user.AutoTranslateReadAloud);

    private static void ValidateGitIdentity(PublicationIdentity? gitIdentity)
    {
        if (gitIdentity is not null && (string.IsNullOrWhiteSpace(gitIdentity.Name) || gitIdentity.Name.Length > 200 || gitIdentity.Name.Any(c => char.IsControl(c) || c is '<' or '>') || string.IsNullOrWhiteSpace(gitIdentity.Email) || gitIdentity.Email.Length > 254 || !gitIdentity.Email.Contains('@') || gitIdentity.Email.Any(c => char.IsWhiteSpace(c) || c is '<' or '>')))
            throw new UserConnectionException("git_identity_invalid", "Enter a valid Git author name and email.");
    }
    public async Task<UserProfileResponse> UpdateGitIdentityAsync(string userId, PublicationIdentity? gitIdentity, CancellationToken ct)
    {
        ValidateGitIdentity(gitIdentity);
        await users.UpdateAsync(state =>
        {
            var user = RequireUser(state, userId);
            return state with { Users = state.Users.Select(u => u.Id == userId ? user with { GitIdentity = gitIdentity, UpdatedAt = clock.UtcNow } : u).ToArray() };
        }, ct);
        await Audit(userId, "source-identity.updated", userId, ct);
        return await ProfileAsync(userId, ct);
    }
    public Task<UserConnectionSummary> AddPatAsync(string userId, UserConnectionInput input, CancellationToken ct, string? connectionId = null)
        => Locked(userId, async () =>
        {
            input = Validate(input);
            if (string.IsNullOrWhiteSpace(input.Token) || input.Token.Length > 16384 || input.Token.Any(char.IsControl))
                throw new UserConnectionException("connection_token_invalid", "Enter a valid provider token.");
            var state = await users.ReadAsync(ct);
            RequireUser(state, userId);
            Prune(state, userId);
            var renewal = RenewalFor(state, userId, connectionId, input.Provider);
            RequireNoPendingRenewal(userId, renewal);
            var identity = await providers.Resolve(input.Provider).IdentityAsync("pat", input.Token.Trim(), ct);
            var c = await SaveAuthorizedAsync(userId, input, identity, "pat", new(input.Token.Trim(), null, null), null, renewal, null, ct);
            await Audit(userId, renewal is null ? "connection.added" : "connection.renewed", c.Id, ct);
            return Summary(c);
        }, ct);
    public Task<UserDeviceResponse> StartDeviceAsync(string userId, string sessionId, UserConnectionInput input, CancellationToken ct, string? connectionId = null)
        => Locked(userId, async () =>
        {
            input = Validate(input) with { Token = null };
            var state = await users.ReadAsync(ct);
            RequireUser(state, userId); RequireSession(state, userId, sessionId);
            Prune(state, userId);
            var renewal = RenewalFor(state, userId, connectionId, input.Provider);
            RequireNoPendingRenewal(userId, renewal);
            if (pending.Values.Count(p => p.UserId == userId) >= 3)
                throw new UserConnectionException("connection_attempt_limit", "Finish or cancel an existing connection attempt first.", 409);
            if (renewal is null && (state.ProviderConnections ?? []).Count(c => c.UserId == userId) >= 32)
                throw new UserConnectionException("connection_limit", "Remove an unused connection first.", 409);
            if (renewal is not null)
            {
                var previous = RequireRenewal(state, userId, renewal);
                if (previous.GrantedScopes is null && input.PrivateRepositories is null)
                    throw new UserConnectionException("connection_scope_decision_required", "Choose public-only or public-and-private repository access before renewing this connection; its previous permissions are unknown.", 409);
                if (previous.GrantedScopes?.Contains("repo", StringComparer.Ordinal) == true)
                    input = input with { PrivateRepositories = true };
            }
            var clientId = (renewal is null ? null : RequireRenewal(state, userId, renewal).ClientId)
                ?? providers.Resolve(input.Provider).ClientId ?? throw new UserConnectionException("provider_not_configured", "The host operator must configure the provider's OAuth client ID.", 409);
            if (!attemptSlots.Wait(0, ct))
                throw new UserConnectionException("connection_attempt_limit", "Finish or cancel an existing connection attempt first.", 409);
            try
            {
                var device = await providers.Resolve(input.Provider).StartAsync(input, clientId, ct);
                var current = await users.ReadAsync(ct);
                RequireUser(current, userId); RequireSession(current, userId, sessionId);
                if (renewal is not null) RequireRenewal(current, userId, renewal);
                var p = new Pending(Guid.NewGuid().ToString("N"), userId, sessionId, input, clientId, device,
                    clock.UtcNow.AddSeconds(device.ExpiresIn), clock.UtcNow.AddSeconds(device.Interval), device.Interval, renewal);
                pending[p.Id] = p;
                return DeviceResponse(p);
            }
            catch { attemptSlots.Release(); throw; }
        }, ct);
    public Task<UserDeviceResponse> PollAsync(string userId, string id, CancellationToken ct)
        => Locked(userId, async () =>
        {
            Prune();
            if (!pending.TryGetValue(id, out var p) || p.UserId != userId)
                throw new UserConnectionException("connection_attempt_missing", "This connection attempt expired or was canceled. Start again.", 404);
            var state = await users.ReadAsync(ct);
            RequireUser(state, userId); RequireSession(state, userId, p.SessionId);
            if (p.Renewal is not null)
            {
                try { RequireRenewal(state, userId, p.Renewal); }
                catch (UserConnectionException) { RemovePending(id); throw; }
            }
            if (p.NextPoll > clock.UtcNow) return DeviceResponse(p);
            // Reserve the interval before HTTP, including on a transport failure.
            p = UpdatePending(p, p with { NextPoll = clock.UtcNow.AddSeconds(p.Interval) });
            try
            {
                var result = await providers.Resolve(p.Input.Provider).PollAsync(p.ClientId, p.Device.DeviceCode, ct);
                if (result.Pending is not null)
                {
                    if (result.Pending == "slow_down") p = UpdatePending(p, p with { Interval = Math.Min(int.MaxValue - 5, p.Interval) + 5, NextPoll = clock.UtcNow.AddSeconds(Math.Min(int.MaxValue - 5, p.Interval) + 5) });
                    return DeviceResponse(p);
                }
                // OAuth authorization codes are consumed once. Do not repeat the exchange if identity
                // verification or persistence fails; a new explicit authorization is then required.
                RemovePending(id);
                var token = result.Token!;
                var identity = await providers.Resolve(p.Input.Provider).IdentityAsync("oauth", token.AccessToken, ct);
                var c = await SaveAuthorizedAsync(userId, p.Input, identity, "oauth", token, p.ClientId, p.Renewal, p.SessionId, ct);
                await Audit(userId, p.Renewal is null ? "connection.added" : "connection.renewed", c.Id, ct);
                return new UserDeviceResponse(id, "connected", Connection: Summary(c));
            }
            catch (UserConnectionException ex) when (ex.Status != 502)
            {
                RemovePending(id); throw;
            }
        }, ct);
    public Task<bool> CancelAsync(string userId, string id, CancellationToken ct)
        => Locked(userId, () =>
        {
            if (pending.TryGetValue(id, out var p) && p.UserId == userId) RemovePending(id);
            return Task.FromResult(true);
        }, ct);
    public Task<UserConnectionSummary> RenameAsync(string userId, string id, string label, CancellationToken ct)
        => Locked(userId, async () =>
        {
            label = BoundedName(label);
            var updated = await users.UpdateAsync(s =>
            {
                var c = RequireConnection(s, userId, id) with { Label = label, Revision = Guid.NewGuid().ToString("N") };
                return (Replace(s, c), c);
            }, ct);
            await Audit(userId, "connection.renamed", id, ct);
            return Summary(updated);
        }, ct);
    public Task<bool> DisconnectAsync(string userId, string id, CancellationToken ct)
        => Locked(userId, async () =>
        {
            await users.UpdateAsync(s =>
            {
                RequireConnection(s, userId, id);
                return s with { ProviderConnections = (s.ProviderConnections ?? []).Where(c => c.UserId != userId || c.Id != id).ToArray() };
            }, ct);
            foreach (var attempt in pending.Values.Where(p => p.UserId == userId && p.Renewal?.ConnectionId == id)) RemovePending(attempt.Id);
            await Audit(userId, "connection.disconnected", id, ct);
            return true;
        }, ct);
    public Task<UserConnectionSummary> CheckAsync(string userId, string id, CancellationToken ct)
        => Locked(userId, async () =>
        {
            var c = RequireConnection(await users.ReadAsync(ct), userId, id);
            var provider = providers.Resolve(c.Provider);
            try
            {
                if (c.Method == "oauth" && c.ExpiresAt <= clock.UtcNow.AddMinutes(2))
                {
                    var token = await provider.RefreshAsync(c, ct);
                    c = c with { AccessToken = token.AccessToken, RefreshToken = token.RefreshToken, ExpiresAt = token.ExpiresAt,
                        GrantedScopes = token.GrantedScopes ?? c.GrantedScopes };
                    // Save token rotation even if the subsequent identity check is interrupted.
                    c = await SaveExisting(c, ct);
                }
                var identity = await provider.IdentityAsync(c.Method, c.AccessToken, ct);
                if (identity.Id != c.AccountId)
                    throw new UserConnectionException("provider_account_changed", "The external account changed. Disconnect and reconnect explicitly.", 409);
                c = await SaveExisting(c with { AccountName = identity.Name, CheckedAt = clock.UtcNow, Status = "connected" }, ct);
                await Audit(userId, "connection.checked", id, ct);
                return Summary(c);
            }
            catch (UserConnectionException ex)
            {
                await SaveExisting(c with { CheckedAt = clock.UtcNow, Status = ex.Status == 502 ? "unavailable" : "reconnect-required" }, ct);
                throw;
            }
        }, ct);
    // Internal credential consumption only; callers never return the connection to an HTTP client.
    // Serialized with refresh/disconnect so token rotation cannot race another provider operation.
    internal Task<T> UseForSourceAsync<T>(string userId, string id, Func<UserProviderConnection, Task<T>> action, CancellationToken ct)
        => Locked(userId, async () =>
        {
            var connection = RequireConnection(await users.ReadAsync(ct), userId, id);
            var provider = providers.Resolve(connection.Provider);
            if (connection.Method == "oauth" && connection.ExpiresAt <= clock.UtcNow.AddMinutes(2))
            {
                var token = await provider.RefreshAsync(connection, ct);
                connection = await SaveExisting(connection with { AccessToken = token.AccessToken,
                    RefreshToken = token.RefreshToken, ExpiresAt = token.ExpiresAt, GrantedScopes = token.GrantedScopes ?? connection.GrantedScopes }, ct);
            }
            if (connection.ExpiresAt <= clock.UtcNow) throw new UserConnectionException("connection_expired", "Reconnect the expired connection.");
            return await action(connection);
        }, ct);

    private Task<UserProviderConnection> SaveExisting(UserProviderConnection c, CancellationToken ct)
        => users.UpdateAsync(s =>
        {
            var current = RequireConnection(s, c.UserId, c.Id);
            if (current.Revision != c.Revision) throw new UserConnectionException("connection_changed", "The connection changed. Reload and try again.", 409);
            var next = c with { Revision = Guid.NewGuid().ToString("N") };
            return (Replace(s, next), next);
        }, ct);
    private static UserDirectoryState Add(UserDirectoryState s, UserProviderConnection c)
    {
        RequireUser(s, c.UserId);
        var all = s.ProviderConnections ?? [];
        if (all.Count(item => item.UserId == c.UserId) >= 32) throw new UserConnectionException("connection_limit", "Remove an unused connection first.", 409);
        return s with { ProviderConnections = [.. all, c] };
    }
    private static UserDirectoryState Replace(UserDirectoryState s, UserProviderConnection c)
        => s with { ProviderConnections = (s.ProviderConnections ?? []).Select(item => item.Id == c.Id ? c : item).ToArray() };
    private UserProviderConnection NewConnection(string userId, UserConnectionInput input, ProviderIdentity identity, string method, ProviderToken token, string? clientId)
        => new(Guid.NewGuid().ToString("N"), userId, ConnectionLabel(input.Label, identity), input.Provider, input.Organization!, input.Tenant!, identity.Id, identity.Name,
            method, token.AccessToken, token.RefreshToken, token.ExpiresAt, clientId, clock.UtcNow, clock.UtcNow, "connected", Guid.NewGuid().ToString("N"), token.GrantedScopes);
    private static string ConnectionLabel(string? requested, ProviderIdentity identity)
    {
        if (!string.IsNullOrWhiteSpace(requested)) return BoundedName(requested);
        var name = new string(identity.Name.Where(c => !char.IsControl(c)).ToArray()).Trim();
        if (name.Length == 0) name = identity.Id;
        return BoundedName(name.Length > 100 ? name[..100] : name);
    }
    internal UserConnectionSummary Summary(UserProviderConnection c)
        => new(c.Id, c.Label, c.Provider, c.Organization, c.AccountId, c.AccountName, c.Method, c.ExpiresAt, c.CheckedAt, providers.Contains(c.Provider) ? c.Status : "unsupported", c.GrantedScopes);
    private UserDeviceResponse DeviceResponse(Pending p)
        => new(p.Id, "pending", p.Device.UserCode, p.Device.VerificationUri, p.ExpiresAt, Math.Max(p.Interval, (int)Math.Ceiling((p.NextPoll - clock.UtcNow).TotalSeconds)));
    private void Prune(UserDirectoryState? state = null, string? userId = null)
    {
        foreach (var id in pending.Values.Where(p => p.ExpiresAt <= clock.UtcNow || state is not null && p.UserId == userId &&
            (!state.Users.Any(u => u.Id == p.UserId && !u.Disabled) ||
             !state.Sessions.Any(s => s.Id == p.SessionId && s.UserId == p.UserId && s.Kind is null && s.Audience is null &&
                 CoreSessionAuthorization.IsSessionLive(s, clock.UtcNow, settings.AuthLifetimes.IdleFor(null)))))
            .Select(p => p.Id).ToArray()) RemovePending(id);
    }
    private void RemovePending(string id)
    {
        if (pending.TryRemove(id, out _)) attemptSlots.Release();
    }
    private Pending UpdatePending(Pending previous, Pending next)
    {
        // Another owner can prune this attempt while its provider request is in flight.
        // Never recreate a removed entry and silently consume an unreserved global slot.
        if (!pending.TryUpdate(previous.Id, next, previous))
            throw new UserConnectionException("connection_attempt_missing", "This connection attempt expired. Start again.", 404);
        return next;
    }
    internal static HostUserRecord RequireUser(UserDirectoryState s, string userId)
        => s.Users.FirstOrDefault(u => u.Id == userId && !u.Disabled) ?? throw new UserConnectionException("user_unavailable", "This Hosty user is no longer active.", 403);
    private void RequireSession(UserDirectoryState s, string userId, string id)
    {
        var session = s.Sessions.FirstOrDefault(item => item.Id == id && item.UserId == userId && item.Kind is null && item.Audience is null);
        if (session is null || !CoreSessionAuthorization.IsSessionLive(session, clock.UtcNow, settings.AuthLifetimes.IdleFor(null)))
            throw new UserConnectionException("connection_session_expired", "Sign in and start the connection again.", 403);
    }
    private static UserProviderConnection RequireConnection(UserDirectoryState s, string userId, string id)
    {
        RequireUser(s, userId);
        return (s.ProviderConnections ?? []).FirstOrDefault(c => c.Id == id && c.UserId == userId)
            ?? throw new UserConnectionException("connection_not_found", "Connection not found.", 404);
    }
    private static string BoundedName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Trim().Length > 100 || name.Any(char.IsControl))
            throw new UserConnectionException("name_invalid", "Enter a name between 1 and 100 characters without control characters.");
        return name.Trim();
    }
    private UserConnectionInput Validate(UserConnectionInput input)
        => providers.Resolve(input.Provider).Validate(input with { Label = string.IsNullOrWhiteSpace(input.Label) ? "" : BoundedName(input.Label) });
    private Task Audit(string userId, string action, string target, CancellationToken ct)
        => audit.AppendAsync(new AuditRecord("audit_" + Guid.NewGuid().ToString("N"), "auth." + action, "user.connection", target, "succeeded", userId, clock.UtcNow, new Dictionary<string, string>()), ct);
    private async Task<T> Locked<T>(string userId, Func<Task<T>> action, CancellationToken ct)
    {
        var gate = userGates.GetOrAdd(userId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try { return await action(); } finally { gate.Release(); }
    }
}
