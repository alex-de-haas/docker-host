using System.Text.Json;
using System.Text.Json.Serialization;
using HostySdk.App;

namespace Haas.Hosty.Core;

internal sealed record CoreAgentProfiles(HostyProviderRef Provider);
// Omit the new fields on connection-only requests to preserve existing replay digests.
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
internal sealed record CoreAgentDirectLaunch(string ConnectionId, string BindingRevision,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] HostyProviderRef? Provider = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Model = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Effort = null)
{
    internal bool ValidSelection()
    {
        if (Provider is null && Model is null && Effort is null) return true;
        if (Provider is null || !ValidId(Model, 512) || Effort is not null && !ValidId(Effort, 128)) return false;
        CoreProviderMediation.ValidateReference(Provider);
        return true;
    }

    private static bool ValidId(string? value, int maxBytes) =>
        !string.IsNullOrWhiteSpace(value) && !value.Any(char.IsControl)
        && System.Text.Encoding.UTF8.GetByteCount(value) <= maxBytes;
}
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
internal sealed record CoreAgentSessionContinuation(string SessionId, string ExpectedRevision);
// Keep the legacy serialized field order for retained operation fingerprints.
internal sealed record CoreAgentSessionStart(HostyProviderRef Provider,
    [property: JsonPropertyOrder(3)] string Prompt,
    [property: JsonPropertyOrder(4)] string RequestId,
    [property: JsonPropertyOrder(1), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ProfileId = null,
    [property: JsonPropertyOrder(2), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ProfileRevision = null,
    [property: JsonPropertyOrder(5), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] CoreAgentDirectLaunch? Direct = null,
    [property: JsonPropertyOrder(6), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] CoreAgentSessionContinuation? Continuation = null);
internal sealed record CoreAgentSessionStartReceipt(HostyConversationRef Conversation, HostyRunRef Run);
internal sealed record CoreAgentSessionQuery(HostyProviderRef Provider, HostyConversationRef? Conversation = null, string? Cursor = null, int Limit = 50);
internal sealed record CoreAgentSessionGet(HostyNativeSessionRef NativeSession);
internal sealed record CoreAgentRunGet(HostyRunRef Run);
internal sealed record CoreAgentRunCancel(HostyRunRef Run, string RequestId, string ExpectedRevision);
internal sealed partial class CoreAgentSessionAdapter(CoreProviderMediation providers) : ICoreAgentRunAccess
{
    internal Task<ProviderDirectory> ProvidersAsync(CoreCapabilityCaller caller, CancellationToken ct, bool named = false) => providers.ListAsync(caller, "agent-sessions", ct, named);
    internal Task<JsonElement> ProfilesAsync(CoreCapabilityCaller caller, CoreAgentProfiles input, CancellationToken ct)
        => providers.SendAsync(caller, input.Provider, CoreProviderPolicy.For("agent-sessions", "profiles.list"), "POST", "/profiles/list", input, [], null, ct);

    internal Task<JsonElement> LaunchOptionsAsync(CoreCapabilityCaller caller, CoreAgentProfiles input, CancellationToken ct)
        => providers.SendAsync(caller, input.Provider, CoreProviderPolicy.For("agent-sessions", "launch.options"), "POST", "/launch/options", input, [], null, ct);

    internal async Task<JsonElement> StartAsync(CoreCapabilityCaller caller, CoreAgentSessionStart input, CancellationToken ct)
    {
        if (caller.Authority?.Kind is not ("operator" or "scoped" or "app"))
            throw new AppIdentityException("permission_denied", "Start requires an external user credential or reviewed application authority.");
        var continuation = input.Continuation;
        if (continuation is not null) Revision(continuation.ExpectedRevision);
        var validChoice = continuation is not null
            ? input.Direct is null && input.ProfileId is null && input.ProfileRevision is null
                && Guid.TryParseExact(continuation.SessionId, "D", out var session) && session.ToString("D") == continuation.SessionId
            : input.Direct is { } direct
            ? input.ProfileId is null && input.ProfileRevision is null
                && direct.ConnectionId is { Length: > 0 and <= 128 } idValue
                && char.IsAsciiLetterOrDigit(idValue[0])
                && idValue.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or '/' or '-')
                && direct.BindingRevision is { Length: 64 } binding
                && binding.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f')
                && direct.ValidSelection()
            : Guid.TryParseExact(input.ProfileId, "D", out _) && input.ProfileRevision is >= 1 and <= 9007199254740991;
        if (!validChoice || string.IsNullOrWhiteSpace(input.Prompt) || input.Prompt.Length > 32768)
            throw new CoreProviderException("invalid_input", "Select exactly one profile, direct connection or session continuation. For model selection use the advertised provider, model and optional effort. Supply a non-empty prompt up to 32768 characters.", 400);
        var requestId = CoreProviderOperationStore.Normalize(input.RequestId);
        var scope = CoreProviderMediation.Hash(System.Text.Encoding.UTF8.GetBytes(CoreJson.Text(new[] { caller.User.Id, caller.PrincipalId, requestId })));
        var id = Guid.ParseExact(scope[..32], "N").ToString("D");
        if (id == continuation?.SessionId)
            throw new CoreProviderException("request_conflict", "Each new turn needs a new request UUID.", 409);
        var result = await providers.SendAsync(caller, input.Provider, CoreProviderPolicy.For("agent-sessions", "sessions.start"), "POST", "/sessions/start",
            input, continuation is null ? [id] : [id, continuation.SessionId], requestId, ct,
            requiredCapability: continuation is not null ? "session.continue" : input.Direct is null ? null : "session.launch-options");
        var receipt = result.Deserialize(CoreJson.TypeInfo<CoreAgentSessionStartReceipt>()) ?? throw Invalid();
        if (receipt.Run != new HostyRunRef(input.Provider, id) || receipt.Conversation?.Id != (continuation?.SessionId ?? id)
            || receipt.Conversation.Provider?.AppId != input.Provider.AppId
            || receipt.Conversation.Provider?.InstallationId != input.Provider.InstallationId
            || !await providers.DeclaresConversationHistoryAsync(receipt.Conversation.Provider, ct))
            throw Invalid();
        return result;
    }

    internal async Task<JsonElement> ListAsync(CoreCapabilityCaller caller, CoreAgentSessionQuery input, CancellationToken ct)
    {
        if (input.Limit is < 1 or > 200 || input.Cursor?.Length > 4096) throw new CoreProviderException("invalid_input", "Use page size 1–200 and a bounded cursor.", 400);
        var result = await providers.SendAsync(caller, input.Provider, CoreProviderPolicy.For("agent-sessions", "sessions.query"), "POST", "/sessions/query", input,
            input.Conversation is null ? [] : [input.Conversation.Id], null, ct);
        var page = result.Deserialize(CoreJson.TypeInfo<HostyAgentSessionPage>()) ?? throw Invalid();
        if (page.Sessions is null || page.Sessions.Length > input.Limit || page.Availability is not ("available" or "partial" or "unavailable")) throw Invalid();
        foreach (var session in page.Sessions) Check(session, input.Provider);
        return result;
    }
    internal async Task<JsonElement> GetAsync(CoreCapabilityCaller caller, CoreAgentSessionGet input, CancellationToken ct)
    {
        if (input.NativeSession is null) throw new CoreProviderException("invalid_reference", "Select a qualified native session.", 400);
        CoreProviderMediation.ValidateId(input.NativeSession.Id);
        var result = await providers.SendAsync(caller, input.NativeSession.Provider, CoreProviderPolicy.For("agent-sessions", "sessions.get"), "POST", "/sessions/get", input, [input.NativeSession.Id], null, ct);
        var session = result.Deserialize(CoreJson.TypeInfo<HostyAgentSession>()) ?? throw Invalid();
        Check(session, input.NativeSession.Provider);
        if (session.Ref != input.NativeSession) throw Invalid();
        return result;
    }
    public async Task<HostyAgentRun> ReadRunAsync(CoreCapabilityCaller caller, HostyRunRef run, CancellationToken ct)
    {
        if (run is null) throw new CoreProviderException("invalid_reference", "Select a qualified run.", 400);
        CoreProviderMediation.ValidateId(run.Id);
        var result = await providers.SendAsync(caller, run.Provider, CoreProviderPolicy.For("agent-sessions", "runs.get"), "POST", "/runs/get", new CoreAgentRunGet(run), [run.Id], null, ct);
        var value = result.Deserialize(CoreJson.TypeInfo<HostyAgentRun>()) ?? throw Invalid();
        Check(value, run); return value;
    }
    internal async Task<HostyRunCancelReceipt> CancelAsync(CoreCapabilityCaller caller, CoreAgentRunCancel input, CancellationToken ct)
    {
        if (input.Run is null) throw new CoreProviderException("invalid_reference", "Select a qualified run.", 400);
        CoreProviderMediation.ValidateId(input.Run.Id); Revision(input.ExpectedRevision);
        var result = await providers.SendAsync(caller, input.Run.Provider, CoreProviderPolicy.For("agent-sessions", "runs.cancel"), "POST", "/runs/cancel", input, [input.Run.Id], input.RequestId, ct);
        var receipt = result.Deserialize(CoreJson.TypeInfo<HostyRunCancelReceipt>()) ?? throw Invalid();
        Check(receipt.Run, input.Run);
        if (!Guid.TryParse(receipt.RequestId, out var request) || request != Guid.Parse(input.RequestId) || receipt.State is not ("accepted" or "completed")) throw Invalid();
        return receipt;
    }
    private static void Check(HostyAgentSession session, HostyProviderRef provider)
    {
        if (session.Ref?.Provider != provider || session.ActiveRuns is null || session.Capabilities is null
            || session.ActiveRuns.Length > 200 || session.ActiveRuns.Any(r => r.Provider != provider)) throw Invalid();
        CoreProviderMediation.ValidateId(session.Ref.Id); Revision(session.Revision);
    }
    private static void Check(HostyAgentRun run, HostyRunRef expected)
    {
        if (run.Ref != expected || run.State is not ("queued" or "running" or "waiting_for_input" or "succeeded" or "failed" or "cancelled" or "unknown")
            || run.Freshness is not ("current" or "last_known" or "unavailable") || run.StopConfirmed && run.Freshness != "current" || run.WriterScopeClosed == true && !run.StopConfirmed) throw Invalid();
        Revision(run.Revision);
    }
    internal static void Revision(string? revision)
    {
        if (string.IsNullOrEmpty(revision) || revision.Length > 40 || revision.Any(c => c is < '0' or > '9'))
            throw new CoreProviderException("invalid_revision", "Revisions are bounded decimal strings.", 400);
    }
    private static CoreProviderException Invalid() => new("provider_response_invalid", "The execution provider returned an invalid or differently qualified observation.", 502);
}
