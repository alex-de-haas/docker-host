using System.Text;
using System.Text.Json;
using HostySdk.App;

namespace Haas.Hosty.Core;

internal sealed record RetainAgentLaunch(string Token, string RunId, HostyProviderRef? Executor = null);
internal sealed record AgentLaunchRef(string LaunchRef, string RunId);
internal sealed record AgentLaunchToken(string Token, DateTimeOffset ExpiresAt);
internal sealed record AgentLaunchRelease(bool Released);

// The reference is not a bearer credential. Calls require the original installation's
// service identity, and every new execution authorization rechecks the initiating grant.
// Retain a tombstone so retrying the signed opening cannot revive a released run.
internal sealed record RetainedAgentLaunch(string Ref, string RunId, string Identity,
    CoreProviderClaims? Claims, HostyProviderRef? Executor = null, string? Incarnation = null,
    string? ExecutorRevision = null);

internal sealed partial class CoreProviderMediation
{
    private readonly SemaphoreSlim launchGate = new(1, 1);

    private static AppIdentityException LaunchDenied() =>
        new("permission_denied", "This installation has no active authorization for the requested launch.");

    private static string LaunchId(AppRecord consumer, string runId)
    {
        if (!Guid.TryParseExact(runId, "D", out var id) || id.ToString("D") != runId) throw LaunchDenied();
        return Hash(Encoding.UTF8.GetBytes(CoreJson.Text(new[] {
            "launch-v1", consumer.Id, PanelIdentity.Installation(consumer), runId
        })));
    }

    private string LaunchFile(string reference) =>
        Path.Combine(storagePaths.CoreRoot, "agent-launches", reference + ".json");

    private async Task<RetainedAgentLaunch> ReadLaunchAsync(AppRecord consumer, AgentLaunchRef input, CancellationToken ct)
    {
        var reference = LaunchId(consumer, input.RunId);
        if (input.LaunchRef != reference) throw LaunchDenied();
        var stored = await JsonStorage.ReadAsync<RetainedAgentLaunch>(LaunchFile(reference), ct);
        if (stored is null || stored.Ref != reference || stored.RunId != input.RunId) throw LaunchDenied();
        return stored;
    }

    private async Task<(CoreProviderClaims Claims, string Identity)> RetentionAsync(
        CoreProviderClaims claims, string reference, CancellationToken ct)
    {
        var origin = await authorization.RetainLaunchOriginAsync(claims, ct);
        var retained = claims with { Origin = origin, Expires = 0, LaunchRef = reference };
        return (retained, Hash(JsonSerializer.SerializeToUtf8Bytes(retained, CoreJson.TypeInfo<CoreProviderClaims>())));
    }

    // A launcher can lose its local transaction after Core retained the opening. Permit
    // the identical retry to repeat discovery only. Execution still requires a renewed token.
    internal async Task<AgentLaunchRef?> MatchDiscoveryRetryAsync(AppRecord consumer,
        CoreProviderClaims claims, string operation, CancellationToken ct)
    {
        var runId = claims.ResourceIds.Single();
        var reference = LaunchId(consumer, runId);
        if (!File.Exists(LaunchFile(reference))) return null;
        if (operation is not ("connections.list" or "connections.models" or "capabilities")) throw LaunchDenied();
        var handle = new AgentLaunchRef(reference, runId);
        var stored = await ReadLaunchAsync(consumer, handle, ct);
        if (stored.Claims is null || stored.Identity != (await RetentionAsync(claims, reference, ct)).Identity)
            throw LaunchDenied();
        return handle;
    }

    // The opening grant may already have been released. Its admitted command
    // provides the original principal and executor, never fresh authority.
    private async Task<CoreAgentAuthorization?> OpeningAsync(AppRecord consumer, CoreProviderClaims claims,
        HostyProviderRef? executor, CancellationToken ct)
    {
        if (claims.ResourceIds.Length == 1) return executor is null ? null : throw LaunchDenied();
        if (executor is null) throw LaunchDenied();
        ValidateReference(executor);
        var session = claims.ResourceIds[1];
        var principal = CoreCapabilityAuthorization.AppPrincipal(consumer);
        var id = CoreAgentExecution.OriginalStartId(consumer, claims.UserId, principal, executor, session, session);
        CoreAgentAuthorization opening;
        try { opening = await services.GetRequiredService<CoreAgentAuthorizationStore>().Get(id, ct); }
        catch (CoreProviderException e) when (e.Status == 404) { throw LaunchDenied(); }
        if (!opening.Admitted || opening.Request.Operation != "runs.start"
            || opening.UserId != claims.UserId || opening.ExternalSessionPrincipal != claims.PrincipalId
            || opening.ExternalSessionProvider != claims.Provider || opening.ExternalSessionIncarnation != claims.ImplementationIncarnation
            || opening.Request.SessionId != session || opening.Request.RunId != session
            || opening.Request.Conversation?.SessionId != session || opening.Request.Provider != executor)
            throw LaunchDenied();
        return opening;
    }

    internal async Task<AgentLaunchRef> RetainLaunchAsync(AppRecord consumer, RetainAgentLaunch input, CancellationToken ct)
    {
        var claims = await SessionStartClaimsAsync(consumer, input.Token, ct);
        if (claims.LaunchRef is not null || claims.ResourceIds[0] != input.RunId ||
            !AppManagementAuthorization.HasPermission(consumer, CoreAppPermissions.AgentProviders))
            throw LaunchDenied();
        var opening = await OpeningAsync(consumer, claims, input.Executor, ct);
        var reference = LaunchId(consumer, input.RunId);
        var (retained, identity) = await RetentionAsync(claims, reference, ct);
        var file = LaunchFile(reference);
        await launchGate.WaitAsync(ct);
        try
        {
            var previous = await JsonStorage.ReadAsync<RetainedAgentLaunch>(file, ct);
            if (previous is null)
                await JsonStorage.WriteOwnerFileAsync(file, new RetainedAgentLaunch(reference, input.RunId, identity, retained,
                    input.Executor, opening?.ImplementationIncarnation, opening?.ProviderRevision), ct);
            else if (previous.Claims is null || previous.Identity != identity
                || opening is not null && previous.Executor != input.Executor)
                throw LaunchDenied();
            return new(reference, input.RunId);
        }
        finally { launchGate.Release(); }
    }

    internal async Task<AgentLaunchToken> RenewLaunchAsync(AppRecord consumer, AgentLaunchRef input, CancellationToken ct)
    {
        var launch = await ReadLaunchAsync(consumer, input, ct);
        var claims = launch.Claims ?? throw LaunchDenied();
        if (claims.ProviderRevision != consumer.PermissionRevision ||
            !AppManagementAuthorization.HasPermission(consumer, CoreAppPermissions.AgentProviders))
            throw LaunchDenied();
        var expires = clock.UtcNow.AddSeconds(120).ToUnixTimeSeconds();
        var current = claims with { Expires = expires };
        var data = Prefix + Encode(JsonSerializer.SerializeToUtf8Bytes(current, CoreJson.TypeInfo<CoreProviderClaims>()));
        var token = data + "." + Encode(signing.Sign(Encoding.UTF8.GetBytes(data)));
        await SessionStartClaimsAsync(consumer, token, ct);
        return new(token, DateTimeOffset.FromUnixTimeSeconds(expires));
    }

    internal async Task<AgentLaunchRelease> ReleaseLaunchAsync(AppRecord consumer, AgentLaunchRef input, CancellationToken ct)
    {
        await launchGate.WaitAsync(ct);
        try
        {
            var stored = await ReadLaunchAsync(consumer, input, ct);
            if (stored.Claims is not null)
                await JsonStorage.WriteOwnerFileAsync(LaunchFile(stored.Ref),
                    new RetainedAgentLaunch(stored.Ref, stored.RunId, stored.Identity, null), ct);
            return new(true);
        }
        finally { launchGate.Release(); }
    }

    // Discovery can consult several providers. Bind session operations atomically
    // to the first chosen executor and its reviewed implementation.
    internal async Task RequireExecutorAsync(AppRecord consumer, AgentLaunchRef input,
        CoreAgentAuthorizeRequest request, string? incarnation, string? revision, bool bind, CancellationToken ct)
    {
        var discovery = request.Operation is "connections.list" or "connections.models" or "capabilities";
        await launchGate.WaitAsync(ct);
        try
        {
            var stored = await ReadLaunchAsync(consumer, input, ct);
            if (stored.Claims is not { } claims || claims.ProviderRevision != consumer.PermissionRevision)
                throw LaunchDenied();
            if (claims.ResourceIds.Length == 2)
            {
                var current = ProviderAccessService.Find(consumer, "agent-sessions", claims.Provider.Key, claims.Provider.ImplementationId);
                if (current is null || !current.Capabilities.Contains("session.continue")) throw LaunchDenied();
            }
            else if (discovery) return;
            if (stored.Executor is null && bind && request.Operation is "sessions.create" or "runs.start")
            {
                await JsonStorage.WriteOwnerFileAsync(LaunchFile(stored.Ref), stored with {
                    Executor = request.Provider, Incarnation = incarnation, ExecutorRevision = revision
                }, ct);
                return;
            }
            if (stored.Executor != request.Provider || stored.Incarnation != incarnation ||
                stored.ExecutorRevision != revision) throw LaunchDenied();
        }
        finally { launchGate.Release(); }
    }
}
