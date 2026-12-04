using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

// Credentials for clients that have no browser: a device console, the CLI on another machine, a script.
//
// Core's only way to mint a session was posting the HTML login form, which a headless client cannot do.
// These endpoints add device authorization and direct issuance on Core. Shell lists metadata
// and requests reviewed revocation; credential values never appear in its list.
//
// What comes out is an ordinary session record with a `Kind`, not a new credential type: bearer
// resolution, the sliding idle window, instant revocation and the logout cascade already work on that
// record. See docs/features/access-tokens/.
internal static class AccessTokenEndpoints
{
    public static void Map(WebApplication app)
    {
        // --- Device authorization flow -------------------------------------------------------------
        // Unauthenticated by nature: the caller has no credential yet, which is the whole point. The
        // guards are a short lifetime, a per-source cap, and the fact that nothing happens until a
        // signed-in human approves it.
        app.MapPost("/api/auth/device/code", (
            HttpRequest request,
            DeviceAuthorizationCodeRequest? input,
            DeviceAuthorizationStore devices,
            CorePublicOriginResolver coreOrigin) =>
        {
            var result = devices.Create(input?.Label, ResolveSourceKey(request));
            if (result.Request is null)
            {
                return CoreJson.Json(
                    new ErrorResponse("device_code_throttled", "Too many pending device authorization requests from this address. Wait for the existing ones to expire."),
                    statusCode: StatusCodes.Status429TooManyRequests);
            }

            return CoreJson.Json(new DeviceAuthorizationCodeResponse(
                result.Request.DeviceCode,
                result.Request.UserCode,
                $"{coreOrigin.Effective}/account/device",
                (int)DeviceAuthorizationStore.PollInterval.TotalSeconds,
                (int)DeviceAuthorizationStore.RequestLifetime.TotalSeconds));
        });

        app.MapPost("/api/auth/device/token", (
            DeviceAuthorizationTokenRequest input,
            DeviceAuthorizationStore devices) =>
        {
            var result = devices.Poll(input.DeviceCode);
            return result.Status switch
            {
                DeviceAuthorizationStatus.Approved => CoreJson.Json(
                    new DeviceAuthorizationTokenResponse("approved", result.SessionId)),
                DeviceAuthorizationStatus.Pending => CoreJson.Json(
                    new DeviceAuthorizationTokenResponse("pending", null)),
                DeviceAuthorizationStatus.Denied => CoreJson.Json(
                    new DeviceAuthorizationTokenResponse("denied", null)),
                _ => CoreJson.Json(new DeviceAuthorizationTokenResponse("expired", null)),
            };
        });

        // --- Approval surface ----------------------------------------------------------------------
        // Any signed-in user may approve a device, and the credential it receives carries that user's
        // role. A device that needs an administrator says so itself; Core has no scopes to enforce a
        // narrower grant with (see docs/features/access-tokens/).
        app.MapGet("/api/auth/device/requests", (
            HttpRequest request,
            UserDirectoryStore users,
            IClock clock,
            DeviceAuthorizationStore devices,
            CancellationToken cancellationToken) =>
            CoreSessionAuthorization.RequireSessionAsync(
                request,
                users,
                clock,
                _ =>
                {
                    var now = clock.UtcNow;
                    var pending = devices.ListPending()
                        .Select(item => new DeviceAuthorizationRequestView(
                            item.UserCode,
                            item.Label,
                            item.CreatedAt,
                            (int)Math.Max(0, (item.ExpiresAt - now).TotalSeconds)))
                        .ToArray();
                    return Task.FromResult<IResult>(CoreJson.Json(new DeviceAuthorizationRequestListResponse(pending)));
                },
                cancellationToken: cancellationToken));

        app.MapPost("/api/auth/device/requests/approve", (
            HttpRequest request,
            DeviceAuthorizationDecisionRequest input,
            UserDirectoryStore users,
            IClock clock,
            AuthLifetimes lifetimes,
            DeviceAuthorizationStore devices,
            AuditStore audit,
            CancellationToken cancellationToken) =>
            CoreSessionAuthorization.RequireSessionAsync(
                request,
                users,
                clock,
                async user =>
                {
                    var pending = devices.FindByUserCode(input.UserCode);
                    if (pending is null)
                    {
                        return CoreJson.Json(
                            new ErrorResponse("device_code_invalid", "That code is not waiting for approval. It may have expired or already been answered."),
                            statusCode: StatusCodes.Status404NotFound);
                    }

                    var credential = await IssueAsync(
                        user.Id, AccessTokenKinds.Device, pending.Label, users, clock, lifetimes, cancellationToken);

                    // Losing the race means another approver already answered this code; the credential
                    // just minted is revoked rather than left dangling with nobody holding it.
                    if (!devices.TryApprove(pending.DeviceCode, credential.Id, user.Id))
                    {
                        await RevokeAsync(credential.Id, users, clock, cancellationToken);
                        return CoreJson.Json(
                            new ErrorResponse("device_code_invalid", "That code was already answered."),
                            statusCode: StatusCodes.Status409Conflict);
                    }

                    // The fingerprint, never the record id: the audit log is durable and readable
                    // through the control channel, so writing the id there would leave the bearer
                    // credential recoverable long after its one collecting poll.
                    await AppendAuditAsync(
                        audit,
                        "auth.device.approved",
                        CoreSessionAuthorization.FingerprintSessionId(credential.Id),
                        user.Id,
                        clock,
                        pending.Label,
                        AccessTokenKinds.Device,
                        cancellationToken);
                    return CoreJson.Json(new DeviceAuthorizationDecisionResponse("approved"));
                },
                requireCsrf: true,
                cancellationToken: cancellationToken));

        app.MapPost("/api/auth/device/requests/deny", (
            HttpRequest request,
            DeviceAuthorizationDecisionRequest input,
            UserDirectoryStore users,
            IClock clock,
            DeviceAuthorizationStore devices,
            AuditStore audit,
            CancellationToken cancellationToken) =>
            CoreSessionAuthorization.RequireSessionAsync(
                request,
                users,
                clock,
                async user =>
                {
                    var pending = devices.FindByUserCode(input.UserCode);
                    if (pending is null || !devices.TryDeny(pending.DeviceCode))
                    {
                        return CoreJson.Json(
                            new ErrorResponse("device_code_invalid", "That code is not waiting for approval."),
                            statusCode: StatusCodes.Status404NotFound);
                    }

                    await AppendAuditAsync(audit, "auth.device.denied", null, user.Id, clock, pending.Label, AccessTokenKinds.Device, cancellationToken);
                    return CoreJson.Json(new DeviceAuthorizationDecisionResponse("denied"));
                },
                requireCsrf: true,
                cancellationToken: cancellationToken));

        // --- Credential management -----------------------------------------------------------------
        app.MapGet("/api/auth/credentials", (
            HttpRequest request,
            UserDirectoryStore users,
            IClock clock,
            AuthLifetimes lifetimes,
            OAuthStore oauth,
            CancellationToken cancellationToken) =>
            CoreSessionAuthorization.RequireSessionAsync(
                request,
                users,
                clock,
                async user =>
                {
                    var state = await users.ReadAsync(cancellationToken);
                    var now = clock.UtcNow;
                    var isAdmin = AppAccessPolicy.IsAdmin(user);
                    var selectedUser = request.Query["userId"].FirstOrDefault() ?? user.Id;
                    if (selectedUser != user.Id && (!isAdmin || AppManagementAuthorization.RequireAdditional(request, CoreAppPermissions.ReadUsers) is not null))
                        return CoreJson.Json(new ErrorResponse("credential_forbidden", "You may view only your own credentials."), 403);
                    var views = state.Sessions
                        .Where(session => session.Kind is null || AccessTokenKinds.IsAccessToken(session.Kind))
                        // An OAuth access token lives an hour and its client mints the next one
                        // itself; listing each would bury the durable credentials in churn. The
                        // *grant* is what an operator holds and revokes, and it is listed below.
                        .Where(session => !string.Equals(session.Kind, AccessTokenKinds.OAuth, StringComparison.Ordinal))
                        .Where(session => CoreSessionAuthorization.IsSessionLive(session, now, lifetimes.IdleFor(session.Kind)))
                        // Every user sees their own credentials by default; administrators can select a user.
                        .Where(session => string.Equals(session.UserId, selectedUser, StringComparison.Ordinal))
                        .OrderByDescending(session => session.CreatedAt)
                        // The id here is the fingerprint, never the record id: a session id IS the
                        // bearer credential, so listing raw ids would hand every credential's secret to
                        // anyone allowed to see that the credential exists.
                        .Select(session => new AccessTokenView(
                            CoreSessionAuthorization.FingerprintSessionId(session.Id),
                            session.Kind ?? "browser",
                            session.Label,
                            session.UserId,
                            state.Users.FirstOrDefault(candidate => string.Equals(candidate.Id, session.UserId, StringComparison.Ordinal))?.DisplayName,
                            session.CreatedAt,
                            session.LastSeenAt ?? session.CreatedAt,
                            // What this credential may reach. Null here is the full-role credential
                            // the list always showed, and the surface says so rather than leaving
                            // "no audience" to be read as "no reach".
                            session.Audience,
                            session.Scopes ?? [],
                            LastRequestAt: session.LastSeenAt > session.CreatedAt ? session.LastSeenAt : null,
                            ExpiresAt: session.Kind is null ? session.ExpiresAt : null))
                        .ToArray();

                    // OAuth grants, one row per refresh chain: the client's name as the label,
                    // the audience and scopes it holds, request activity and rotation separately. Same visibility rule
                    // as the rows above, including selected-user administrative support.
                    var oauthState = await oauth.ReadAsync(cancellationToken);
                    var grantViews = oauthState.Grants
                        .Where(grant => OAuthStore.IsGrantLive(grant, now))
                        .Where(grant => string.Equals(grant.UserId, selectedUser, StringComparison.Ordinal))
                        .OrderByDescending(grant => grant.CreatedAt)
                        .Select(grant => new AccessTokenView(
                            CoreSessionAuthorization.FingerprintSessionId(grant.Id),
                            AccessTokenKinds.OAuth,
                            grant.Label ?? oauthState.Clients.FirstOrDefault(client =>
                                string.Equals(client.ClientId, grant.ClientId, StringComparison.Ordinal))?.Name ?? grant.ClientId,
                            grant.UserId,
                            state.Users.FirstOrDefault(candidate => string.Equals(candidate.Id, grant.UserId, StringComparison.Ordinal))?.DisplayName,
                            grant.CreatedAt,
                            grant.RotatedAt ?? grant.CreatedAt,
                            grant.Audience,
                            grant.Scopes,
                            grant.ClientId,
                            oauthState.Clients.FirstOrDefault(client => client.ClientId == grant.ClientId)?.Name,
                            grant.LastRequestAt,
                            grant.RotatedAt))
                        .ToArray();

                    return CoreJson.Json(new AccessTokenListResponse([.. views, .. grantViews]));
                },
                cancellationToken: cancellationToken));

        app.MapPatch("/api/auth/credentials/{fingerprint}/label", (
            string fingerprint, AccessTokenLabelRequest input, HttpRequest request,
            UserDirectoryStore users, OAuthStore oauth, IClock clock, AuditStore audit, CancellationToken cancellationToken) =>
            CoreSessionAuthorization.RequireSessionAsync(request, users, clock, async user =>
            {
                var label = DeviceAuthorizationStore.NormalizeLabel(input.Label);
                if (string.IsNullOrWhiteSpace(label))
                    return CoreJson.Json(new ErrorResponse("label_required", "Enter a credential label."), statusCode: 400);
                var directory = await users.ReadAsync(cancellationToken);
                var oauthState = await oauth.ReadAsync(cancellationToken);
                var owner = directory.Sessions.FirstOrDefault(s => s.RevokedAt is null && CoreSessionAuthorization.FingerprintSessionId(s.Id) == fingerprint)?.UserId
                    ?? oauthState.Grants.FirstOrDefault(g => OAuthStore.IsGrantLive(g, clock.UtcNow) && CoreSessionAuthorization.FingerprintSessionId(g.Id) == fingerprint)?.UserId;
                if (owner is null || (owner != user.Id && !AppAccessPolicy.IsAdmin(user)))
                    return CoreJson.Json(new ErrorResponse("credential_unknown", "This credential is unavailable."), 404);
                if (owner != user.Id && AppManagementAuthorization.RequireAdditional(request, CoreAppPermissions.ManageUsers) is { } error) return error;
                var renamed = await oauth.UpdateAsync(state =>
                {
                    var target = state.Grants.FirstOrDefault(grant => OAuthStore.IsGrantLive(grant, clock.UtcNow) &&
                        CoreSessionAuthorization.FingerprintSessionId(grant.Id) == fingerprint);
                    return target is null ? (state, false) : (state with
                    {
                        Grants = state.Grants.Select(grant => grant.Id == target.Id ? grant with { Label = label } : grant).ToArray(),
                    }, true);
                }, cancellationToken);
                if (!renamed)
                {
                    await users.UpdateAsync(state => state with
                    {
                        Sessions = state.Sessions.Select(session =>
                        {
                            if (session.Kind is not (null or AccessTokenKinds.Device or AccessTokenKinds.Manual) ||
                                session.RevokedAt is not null || CoreSessionAuthorization.FingerprintSessionId(session.Id) != fingerprint)
                                return session;
                            renamed = true;
                            return session with { Label = label };
                        }).ToArray(),
                    }, cancellationToken);
                }
                if (!renamed)
                    return CoreJson.Json(new ErrorResponse("credential_unknown", "This credential is unavailable."), statusCode: 404);
                await AppendAuditAsync(audit, "auth.credential.renamed", fingerprint,
                    user.Id,
                    clock, label, null, cancellationToken);
                return Results.Ok();
            }, requireCsrf: true, cancellationToken: cancellationToken));

        app.MapPost("/api/auth/credentials", (
            HttpRequest request,
            AccessTokenCreateRequest input,
            UserDirectoryStore users,
            IClock clock,
            AuthLifetimes lifetimes,
            AppRegistryStore apps,
            AuditStore audit,
            CancellationToken cancellationToken) =>
            CoreSessionAuthorization.RequireSessionAsync(
                request,
                users,
                clock,
                async user =>
                {
                    var label = DeviceAuthorizationStore.NormalizeLabel(input.Label);
                    if (label is null)
                    {
                        return CoreJson.Json(
                            new ErrorResponse("label_required", "A credential needs a label so it can be recognized later."),
                            statusCode: StatusCodes.Status400BadRequest);
                    }

                    // Audience and scopes arrive as a pair or not at all. Half of one is never what
                    // the operator meant: an audience with no scopes may do nothing at all, and
                    // scopes with no audience name powers over nothing — and both would be minted
                    // silently, then puzzled over when they did not work.
                    var audience = string.IsNullOrWhiteSpace(input.Audience) ? null : input.Audience.Trim();
                    var scopes = AccessTokenScopes.TryNormalize(input.Scopes);

                    // A supplied list that normalizes to nothing means an unknown scope, and it is
                    // refused *before* the parity check below — which cannot tell "asked for nothing"
                    // from "asked for something we rejected" and would read this as an ordinary
                    // unscoped request. That is the one failure this whole validation exists to
                    // prevent, arriving through the validation itself: a request plainly asking to be
                    // narrow would have been answered with a full-role credential.
                    if (input.Scopes is { Count: > 0 } && scopes is null)
                    {
                        return CoreJson.Json(
                            new ErrorResponse(
                                "scope_unknown",
                                $"Unknown scope. This host issues: {string.Join(", ", AccessTokenScopes.Known)}."),
                            statusCode: StatusCodes.Status400BadRequest);
                    }

                    if ((audience is null) != (scopes is null))
                    {
                        return CoreJson.Json(
                            new ErrorResponse(
                                "scope_incomplete",
                                "A scoped credential needs both an audience and at least one known scope."),
                            statusCode: StatusCodes.Status400BadRequest);
                    }

                    // An audience naming an app that is not installed is a typo, and a typo here
                    // produces a credential that is valid, listed, and silently useless — refused
                    // while the operator is still looking at the form instead.
                    if (audience is not null &&
                        !string.Equals(audience, AccessTokenScopes.CoreAudience, StringComparison.Ordinal) &&
                        await apps.GetAppAsync(audience, cancellationToken) is null)
                    {
                        return CoreJson.Json(
                            new ErrorResponse("audience_not_found", "No installed app has that id."),
                            statusCode: StatusCodes.Status400BadRequest);
                    }

                    if (AccessTokenScopes.HasFull(scopes))
                    {
                        return CoreJson.Json(
                            new ErrorResponse("scope_requires_oauth", "Full Core MCP access requires OAuth consent."),
                            statusCode: StatusCodes.Status400BadRequest);
                    }

                    // These are Core's own authority, so they pair only with the hosty:core audience.
                    // On an app audience such a scope would be one nothing ever reads — issued
                    // cleanly, listed, and silently inert, which is the same trap the unknown-scope
                    // refusal above closes. Iterated rather than checked one by one, so a scope added
                    // later cannot be guarded here and forgotten below.
                    var coreOnly = AccessTokenScopes.CoreOnly
                        .FirstOrDefault(scope => AccessTokenScopes.Grants(scopes, scope));
                    if (audience is not null &&
                        !string.Equals(audience, AccessTokenScopes.CoreAudience, StringComparison.Ordinal) &&
                        coreOnly is not null)
                    {
                        return CoreJson.Json(
                            new ErrorResponse(
                                "scope_invalid_for_audience",
                                $"The '{coreOnly}' scope applies only to the '{AccessTokenScopes.CoreAudience}' audience."),
                            statusCode: StatusCodes.Status400BadRequest);
                    }

                    // mcp:read is the entry to the MCP surface; mcp:lifecycle extends it and never
                    // replaces it. A lifecycle-only credential would pass every issuance check and
                    // then be refused on every call — minted cleanly, listed, and unable to invoke
                    // the very tools it names, which is the silently-inert trap these guards exist
                    // to refuse while the operator is still looking at the form.
                    if (coreOnly is not null && !AccessTokenScopes.Grants(scopes, AccessTokenScopes.McpRead))
                    {
                        return CoreJson.Json(
                            new ErrorResponse(
                                "scope_requires_read",
                                // The scope the caller actually asked for, not the one this guard was
                                // first written for: telling someone who requested mcp:update to pair
                                // mcp:read with mcp:lifecycle sends them to fix the wrong thing.
                                $"The '{coreOnly}' scope requires '{AccessTokenScopes.McpRead}' alongside it."),
                            statusCode: StatusCodes.Status400BadRequest);
                    }

                    // Core MCP is an administrator surface, and a credential cannot grant what its
                    // approver does not hold. Refused here so an ordinary user is told why, rather
                    // than handed a credential that every call will refuse; the authoritative check
                    // is at use, where a later role change is also caught.
                    if (string.Equals(audience, AccessTokenScopes.CoreAudience, StringComparison.Ordinal) &&
                        !AppAccessPolicy.IsAdmin(user))
                    {
                        return CoreJson.Json(
                            new ErrorResponse(
                                "admin_required",
                                "A credential for Core MCP requires a Host administrator."),
                            statusCode: StatusCodes.Status403Forbidden);
                    }

                    var credential = await IssueAsync(
                        user.Id, AccessTokenKinds.Manual, label, users, clock, lifetimes, cancellationToken, audience, scopes);
                    var fingerprint = CoreSessionAuthorization.FingerprintSessionId(credential.Id);
                    await AppendAuditAsync(audit, "auth.credential.created", fingerprint, user.Id, clock, label, AccessTokenKinds.Manual, cancellationToken, audience, scopes);

                    // The only time the value is ever returned. Nothing stores it in a form that can be
                    // read back, so a caller that loses it revokes and creates another.
                    return CoreJson.Json(new AccessTokenCreateResponse(fingerprint, label, credential.Id));
                },
                requireCsrf: true,
                cancellationToken: cancellationToken));

        app.MapDelete("/api/auth/credentials/{fingerprint}", (
            HttpRequest request,
            string fingerprint,
            UserDirectoryStore users,
            IClock clock,
            AppSessionGrantStore grants,
            OAuthStore oauth,
            CoreEventHub events,
            AuditStore audit,
            CancellationToken cancellationToken) =>
            CoreSessionAuthorization.RequireSessionAsync(
                request,
                users,
                clock,
                async user =>
                {
                    // An OAuth grant first: the listing shows chains, so a chain fingerprint is what
                    // the revoke button sends. Revoking kills the refresh token and every access
                    // token it issued — the client's next call fails, and its next refresh fails too.
                    var oauthState = await oauth.ReadAsync(cancellationToken);
                    var targetGrant = oauthState.Grants.FirstOrDefault(grant =>
                        grant.RevokedAt is null &&
                        string.Equals(CoreSessionAuthorization.FingerprintSessionId(grant.Id), fingerprint, StringComparison.OrdinalIgnoreCase));
                    if (targetGrant is not null)
                    {
                        if (!AppAccessPolicy.IsAdmin(user) && !string.Equals(targetGrant.UserId, user.Id, StringComparison.Ordinal))
                        {
                            // Same answer a missing credential gets, so this cannot probe which ids exist.
                            return CoreJson.Json(
                                new ErrorResponse("credential_not_found", "No such credential."),
                                statusCode: StatusCodes.Status404NotFound);
                        }

                        if (targetGrant.UserId != user.Id && AppManagementAuthorization.RequireAdditional(request, CoreAppPermissions.ManageUsers) is { } grantPermissionError) return grantPermissionError;
                        var revokedAt = clock.UtcNow;
                        await oauth.UpdateAsync<object?>(current => (current with
                        {
                            Grants = current.Grants
                                .Select(grant => string.Equals(grant.Id, targetGrant.Id, StringComparison.Ordinal) && grant.RevokedAt is null
                                    ? grant with { RevokedAt = revokedAt }
                                    : grant)
                                .ToArray(),
                        }, null), cancellationToken);

                        var issuedIds = new List<string>();
                        await users.UpdateAsync(current => current with
                        {
                            Sessions = current.Sessions
                                .Select(session =>
                                {
                                    if (string.Equals(session.GrantId, targetGrant.Id, StringComparison.Ordinal) && session.RevokedAt is null)
                                    {
                                        issuedIds.Add(session.Id);
                                        return session with { RevokedAt = revokedAt };
                                    }

                                    return session;
                                })
                                .ToArray(),
                        }, cancellationToken);
                        foreach (var issuedId in issuedIds)
                        {
                            events.CloseSession(issuedId);
                        }

                        await AppendAuditAsync(audit, "auth.credential.revoked", fingerprint, user.Id, clock,
                            oauthState.Clients.FirstOrDefault(client => string.Equals(client.ClientId, targetGrant.ClientId, StringComparison.Ordinal))?.Name,
                            AccessTokenKinds.OAuth, cancellationToken, targetGrant.Audience, targetGrant.Scopes);
                        return CoreJson.Json(new AccessTokenRevokeResponse("revoked"));
                    }

                    var state = await users.ReadAsync(cancellationToken);
                    // Callers hold the fingerprint the listing gave them; the real id never left Core.
                    var target = state.Sessions.FirstOrDefault(session =>
                        (session.Kind is null || AccessTokenKinds.IsAccessToken(session.Kind)) &&
                        session.RevokedAt is null &&
                        string.Equals(CoreSessionAuthorization.FingerprintSessionId(session.Id), fingerprint, StringComparison.OrdinalIgnoreCase));

                    // A missing credential and someone else's credential answer the same way, so the
                    // endpoint cannot be used to discover which ids exist.
                    if (target is null ||
                        (!AppAccessPolicy.IsAdmin(user) && !string.Equals(target.UserId, user.Id, StringComparison.Ordinal)))
                    {
                        return CoreJson.Json(
                            new ErrorResponse("credential_not_found", "No such credential."),
                            statusCode: StatusCodes.Status404NotFound);
                    }

                    if (target.UserId != user.Id && AppManagementAuthorization.RequireAdditional(request, CoreAppPermissions.ManageUsers) is { } permissionError) return permissionError;
                    await RevokeAsync(target.Id, users, clock, cancellationToken);

                    // The credential authorized app grants like any session, so revoking it cascades the
                    // same way an explicit logout does.
                    await grants.RevokeByAuthorizingSessionAsync(target.Id, clock.UtcNow, cancellationToken);

                    // And it ends the stream the credential is holding open right now, which is the
                    // window a lost device is revoked to close.
                    events.CloseSession(target.Id);

                    await AppendAuditAsync(audit, "auth.credential.revoked", fingerprint, user.Id, clock, target.Label, target.Kind, cancellationToken);
                    return CoreJson.Json(new AccessTokenRevokeResponse("revoked"));
                },
                requireCsrf: true,
                cancellationToken: cancellationToken));
    }

    // Mint the credential. Idle-only by design: ExpiresAt is the absolute cap every session carries, and
    // an access token is given the maximum so only the sliding idle window can end it. A console in a
    // pocket that stops working on a fixed date, for no reason its holder can see, is not usable.
    internal static async Task<AuthSessionRecord> IssueAsync(
        string userId,
        string kind,
        string? label,
        UserDirectoryStore users,
        IClock clock,
        AuthLifetimes lifetimes,
        CancellationToken cancellationToken,
        string? audience = null,
        IReadOnlyList<string>? scopes = null,
        // Idle-only unless the caller says otherwise. The OAuth path passes a short absolute cap,
        // because its client holds a refresh token and rotates — the opposite trade from a
        // credential in a pocket.
        TimeSpan? absoluteLifetime = null,
        string? grantId = null,
        bool fromFullCoreOAuthGrant = false)
    {
        var fullGrant = fromFullCoreOAuthGrant || AccessTokenScopes.HasFull(scopes);
        if (fullGrant && (kind != AccessTokenKinds.OAuth || audience != AccessTokenScopes.CoreAudience ||
            grantId is null || !AccessTokenScopes.Grants(scopes, AccessTokenScopes.McpRead)))
            throw new InvalidOperationException("Full Core MCP access requires an approved Core OAuth grant.");

        var now = clock.UtcNow;
        var record = new AuthSessionRecord(
            Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant(),
            userId,
            now,
            absoluteLifetime is { } cap ? now + cap : DateTimeOffset.MaxValue,
            RevokedAt: null,
            LastSeenAt: now,
            Kind: kind,
            Label: label,
            Audience: audience,
            Scopes: scopes,
            GrantId: grantId,
            FromFullCoreOAuthGrant: fullGrant ? true : null);

        await users.UpdateAsync(state =>
        {
            if (fullGrant && !state.Users.Any(user =>
                    user.Id == userId && !user.Disabled && AppAccessPolicy.IsAdmin(user)))
                throw new AppIdentityException("admin_required", "Full Core MCP access requires a current Host administrator.");

            return state with
            {
                Sessions = AuthEndpoints.PruneSessions(state.Sessions, now, lifetimes).Append(record).ToArray(),
            };
        }, cancellationToken);

        return record;
    }

    private static async Task RevokeAsync(
        string credentialId,
        UserDirectoryStore users,
        IClock clock,
        CancellationToken cancellationToken)
    {
        var now = clock.UtcNow;
        await users.UpdateAsync(state => state with
        {
            Sessions = state.Sessions
                .Select(session => string.Equals(session.Id, credentialId, StringComparison.Ordinal) && session.RevokedAt is null
                    ? session with { RevokedAt = now }
                    : session)
                .ToArray(),
        }, cancellationToken);
    }

    private static Task AppendAuditAsync(
        AuditStore audit,
        string action,
        string? credentialId,
        string actorUserId,
        IClock clock,
        string? label,
        string? kind,
        CancellationToken cancellationToken,
        string? audience = null,
        IReadOnlyList<string>? scopes = null)
    {
        var details = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!string.IsNullOrWhiteSpace(label))
        {
            details["label"] = label;
        }

        if (!string.IsNullOrWhiteSpace(kind))
        {
            details["kind"] = kind;
        }

        // Recorded on creation because it is what the credential can do: a later reader of the log
        // should not have to find the credential to learn whether an administrator was minted.
        if (!string.IsNullOrWhiteSpace(audience))
        {
            details["audience"] = audience;
        }

        if (scopes is { Count: > 0 })
        {
            details["scopes"] = string.Join(' ', scopes);
        }

        return audit.AppendAsync(
            new AuditRecord(
                Id: $"audit_{Guid.NewGuid():N}",
                Action: action,
                ResourceType: "auth.credential",
                ResourceId: credentialId,
                Outcome: "succeeded",
                ActorUserId: actorUserId,
                CreatedAt: clock.UtcNow,
                Details: details),
            cancellationToken);
    }

    // Who is asking, for the per-source cap.
    //
    // This is the connection's remote address, never a header a caller supplies — so nobody can pick
    // their own bucket. Core runs UseForwardedHeaders, so behind a proxy it *is* the real client
    // address whenever that proxy is trusted by ForwardedHeadersOptions, which covers the normal
    // deployment (cloudflared on the host, i.e. loopback).
    //
    // Residual: a proxy that is neither loopback nor a configured known proxy leaves every request
    // sharing the proxy's address, and the per-source cap degenerates into a global one — the very
    // shape this cap exists to avoid. Widening the trusted set is a Core-wide ingress decision, not
    // one this endpoint should make on its own.
    private static string ResolveSourceKey(HttpRequest request)
        => request.HttpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";

    internal static string FormatUserCode(string userCode)
        => userCode.Length == 8
            ? string.Create(CultureInfo.InvariantCulture, $"{userCode[..4]}-{userCode[4..]}")
            : userCode;
}

internal sealed record DeviceAuthorizationCodeRequest(string? Label = null);

internal sealed record DeviceAuthorizationCodeResponse(
    string DeviceCode,
    string UserCode,
    string? VerificationUri,
    int IntervalSeconds,
    int ExpiresInSeconds);

internal sealed record DeviceAuthorizationTokenRequest(string DeviceCode);

internal sealed record DeviceAuthorizationTokenResponse(string Status, string? Token);

internal sealed record DeviceAuthorizationDecisionRequest(string UserCode);

internal sealed record DeviceAuthorizationDecisionResponse(string Status);

internal sealed record DeviceAuthorizationRequestView(
    string UserCode,
    string? Label,
    DateTimeOffset CreatedAt,
    int ExpiresInSeconds);

internal sealed record DeviceAuthorizationRequestListResponse(IReadOnlyList<DeviceAuthorizationRequestView> Requests);

internal sealed record AccessTokenView(
    string Id,
    string Kind,
    string? Label,
    string UserId,
    string? UserDisplayName,
    DateTimeOffset CreatedAt,
    DateTimeOffset LastSeenAt,
    string? Audience = null,
    IReadOnlyList<string>? Scopes = null,
    [property: JsonPropertyName("oauthClientId")] string? OAuthClientId = null,
    [property: JsonPropertyName("oauthClientName")] string? OAuthClientName = null,
    DateTimeOffset? LastRequestAt = null,
    DateTimeOffset? LastRefreshAt = null,
    DateTimeOffset? ExpiresAt = null);

internal sealed record AccessTokenLabelRequest(string? Label);

internal sealed record AccessTokenListResponse(IReadOnlyList<AccessTokenView> Credentials);

internal sealed record AccessTokenCreateRequest(
    string Label,
    string? Audience = null,
    IReadOnlyList<string>? Scopes = null);

internal sealed record AccessTokenCreateResponse(string Id, string Label, string Token);

internal sealed record AccessTokenRevokeResponse(string Status);
