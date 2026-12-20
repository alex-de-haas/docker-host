using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace HostySdk.App;

/// <summary>WebRTC offer with optional instructions for delegated web search.</summary>
public sealed record HostyLiveOffer(string Sdp, string Instructions, string? SearchInstructions = null);
/// <summary>Answer SDP for the offered connection.</summary>
public sealed record HostyLiveSession(string Sdp);
/// <summary>Grounded question with source labels permitted in the answer.</summary>
public sealed record HostyLiveQuestion(string Instructions, string Input, IReadOnlyList<string> SourceLabels);
/// <summary>Provider response with references to supplied sources.</summary>
public sealed record HostyLiveAnswer(string Answer, IReadOnlyList<string> Sources);

/// <summary>A confirmed, versioned provider and its current availability.</summary>
public sealed record HostyProvider(string AppId, string DisplayName, string Kind, string Key,
    int? Version, string[] Capabilities, string? Url, bool Available, string? InstallationId = null)
{
    /// <summary>Stable opaque ID within this installation, interface kind and declared key.</summary>
    public string? ImplementationId { get; init; }
    /// <summary>Current provider-owned display name for the implementation.</summary>
    public string? ImplementationName { get; init; }
}
/// <summary>The app's reviewed permission declarations and effective grants.</summary>
public sealed record HostyProviderPermissions(string[] Required, string[] Optional, string[] Granted);
/// <summary>Authority for one provider invocation, revalidated against live Core state.</summary>
public sealed record HostyProviderInvocation(string CallerAppId, string CallerInstallation, string? UserId, string? HostRole, string Kind, string Key)
{
    /// <summary>The exact implementation authorized by Core, when this is a named call.</summary>
    public string? ImplementationId { get; init; }
}
/// <summary>Display metadata for an implementation published by the owning provider installation.</summary>
public sealed record HostyProviderImplementation(string Id, string DisplayName, bool Available);
/// <summary>A complete, monotonically revisioned snapshot for a reviewed interface key.</summary>
public sealed record HostyImplementationSnapshot(string Key, long Revision, IReadOnlyList<HostyProviderImplementation> Implementations);
/// <summary>The accepted publication revision.</summary>
public sealed record HostyImplementationReceipt(long Revision);
/// <summary>The selected provider's text-to-speech capabilities and readiness.</summary>
public sealed record HostyTextToSpeechCapabilities(int Version, string[] MediaTypes, int MaxCharacters, string Backend, bool Ready)
{
    /// <summary>Whether the selected implementation advertises translation during synthesis.</summary>
    public bool? SupportsTranslation { get; init; }

    /// <summary>Supported target tags. A translation-capable provider can omit the restriction.</summary>
    public string[]? TargetLanguages { get; init; }
}
/// <summary>The acting user's optional preferred language and automatic read-aloud preference.</summary>
/// <param name="PreferredLanguage">The preferred language tag, if configured.</param>
/// <param name="AutoTranslateReadAloud">Whether to apply the preferred language to read-aloud playback.</param>
public sealed record HostySpeechLanguagePreferences(string? PreferredLanguage = null, bool AutoTranslateReadAloud = false);

internal sealed record SpeechSynthesisRequest(string Text,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TargetLanguage);
/// <summary>The recognized text. Language is absent when the engine did not report one.</summary>
public sealed record HostySpeechResult(string Text, string? Language = null);
/// <summary>A provider's speech input contract and readiness.</summary>
public sealed record HostySpeechCapabilities(int Version, string[] MediaTypes, long MaxBytes, int MaxDurationSeconds, string Backend, bool Ready);
/// <summary>Text or Markdown and language tags for one translation.</summary>
public sealed record HostyTranslationRequest(string Text, string TargetLanguage, string SourceLanguage = "auto", string Format = "text");
/// <summary>Translated text and the requested language tags.</summary>
public sealed record HostyTranslationResult(string Text, string TargetLanguage, string SourceLanguage);
/// <summary>The selected translation implementation's limits and current configuration readiness.</summary>
public sealed record HostyTranslationCapabilities(int Version, string[] Formats, int MaxCharacters, int MaxSegmentCharacters, int MaxBytes,
    int MaxOutputBytes, int TimeoutSeconds, string Backend, bool Ready, string? Reason = null);
/// <summary>An error with a stable code and HTTP status.</summary>
public sealed class HostyProviderException(string code, string message, int statusCode) : Exception(message)
{
    /// <summary>Core or provider error code.</summary>
    public string Code { get; } = code;
    /// <summary>HTTP response status.</summary>
    public int StatusCode { get; } = statusCode;
}

/// <summary>Server-side discovery, speech/translation consumption and provider authorization. Never expose its service token to clients.</summary>
/// <param name="http">An HTTP client with automatic redirects disabled and a suitable inference timeout.</param>
/// <param name="options">The consuming or providing app's Core credentials.</param>
public sealed partial class HostyProviderClient(HttpClient http, HostyAppOptions options)
{
    /// <summary>Use only the task's bound workspace; the response is its source/association or activity projection.</summary>
    public Task<JsonElement> TaskWorkspaceAsync(HostyTaskWorkspaceRequest input, CancellationToken cancellationToken = default)
    {
        if (input.Kind is not ("observe" or "attach" or "lease" or "activity" or "associate_history" or "history_observe")) throw new ArgumentException("Unknown task workspace operation.", nameof(input));
        return CoreAsync<JsonElement>("/task-workspace", input, null, cancellationToken);
    }
    /// <summary>Coordinate only the exact current root generation and parent execution through Core.</summary>
    public Task<JsonElement> TaskWorkflowAsync(HostyTaskWorkflowRequest input, CancellationToken cancellationToken = default)
    {
        if (input.Operation is not ("create_child" or "edit" or "read" or "action" or "observe" or "bind_session" or "prepare_source" or "bind_source"))
            throw new ArgumentException("Unknown task workflow operation.", nameof(input));
        return CoreAsync<JsonElement>("/task-workflow", input, null, cancellationToken);
    }
    /// <summary>Observe only an existing execution authorization bound to this source or executor.</summary>
    public Task<HostyTaskDispatchAuthority> TaskDispatchAuthorityAsync(HostyTaskDispatchRef dispatch, CancellationToken cancellationToken = default)
        => CoreAsync<HostyTaskDispatchAuthority>("/task-dispatch-authority", new TaskDispatchSelection(dispatch), null, cancellationToken);
    /// <summary>Read options from the exact executor selected by the original task action.</summary>
    public Task<HostyTaskExecutorOptions> TaskDispatchOptionsAsync(HostyTaskDispatchRef dispatch, HostyTaskProviderRef executor, CancellationToken cancellationToken = default)
        => CoreAsync<HostyTaskExecutorOptions>("/task-dispatch", new HostyTaskDispatchRequest(dispatch, executor, "options"), null, cancellationToken);
    /// <summary>Read, accept or cancel the bound immutable attempt without forwarding a user credential.</summary>
    public Task<HostyTaskExecutionReceipt> DispatchTaskAsync(HostyTaskDispatchRequest input, CancellationToken cancellationToken = default)
    {
        if (input.Operation is not ("get" or "accept" or "cancel")) throw new ArgumentException("Use get, accept or cancel for execution receipts.", nameof(input));
        return CoreAsync<HostyTaskExecutionReceipt>("/task-dispatch", input, null, cancellationToken);
    }
    /// <summary>Read effective grants. No provider permission is required to read one's own grants.</summary>
    public Task<HostyProviderPermissions> PermissionsAsync(CancellationToken cancellationToken = default)
        => CoreAsync<HostyProviderPermissions>("/permissions", null, null, cancellationToken);

    /// <summary>List all confirmed providers of the requested category, including unavailable ones.</summary>
    public async Task<IReadOnlyList<HostyProvider>> ListAsync(string kind, CancellationToken cancellationToken = default)
    {
        RequireKind(kind);
        return (await CoreAsync<ProviderList>($"/providers/{kind}", null, null, cancellationToken)).Providers;
    }

    /// <summary>Discover static and named implementations. Pass the complete selection when invoking it.</summary>
    public async Task<IReadOnlyList<HostyProvider>> ListImplementationsAsync(string kind, CancellationToken cancellationToken = default)
    {
        RequireKind(kind);
        return (await CoreAsync<ProviderList>($"/providers/{kind}?named=true", null, null, cancellationToken)).Providers;
    }

    /// <summary>Publish this installation's complete snapshot for one reviewed interface entry.</summary>
    public Task<HostyImplementationReceipt> PublishImplementationsAsync(string kind, HostyImplementationSnapshot snapshot, CancellationToken cancellationToken = default)
    {
        RequireKind(kind);
        return CoreAsync<HostyImplementationReceipt>($"/providers/{kind}/implementations", snapshot, null, cancellationToken);
    }

    /// <summary>Validate a credential for this provider on every request. Do not cache the result.</summary>
    public Task<HostyProviderInvocation> ValidateAsync(string token, string kind, string key = "default", CancellationToken cancellationToken = default)
    {
        RequireKind(kind);
        return CoreAsync<HostyProviderInvocation>("/provider/introspect", new ProviderValidation(token, kind, key), null, cancellationToken);
    }

    /// <summary>Read control metadata for an export explicitly approved for this installation.</summary>
    public Task<HostyHistoryExportGrant> GetHistoryExportAsync(string exportGrantId, CancellationToken cancellationToken = default)
        => CoreAsync<HostyHistoryExportGrant>("/history-exports/get", new HistoryExportSelection(exportGrantId), null, cancellationToken);
    /// <summary>Acknowledge a source cursor or completed purge without granting new content access.</summary>
    public Task<HostyHistoryExportGrant> AcknowledgeHistoryExportAsync(HostyHistoryExportAcknowledge input, CancellationToken cancellationToken = default)
        => CoreAsync<HostyHistoryExportGrant>("/history-exports/acknowledge", input, null, cancellationToken);
    /// <summary>Read a bounded initial snapshot of an owner-approved source partition.</summary>
    public Task<HostyHistoryExportSnapshot> ReadHistoryExportSnapshotAsync(HostyHistoryExportQuery input, CancellationToken cancellationToken = default)
        => CoreAsync<HostyHistoryExportSnapshot>("/history-exports/snapshot", input, null, cancellationToken);
    /// <summary>Read replacements, tombstones and explicit access resets from the approved source.</summary>
    public Task<HostyHistoryChangePage> ReadHistoryExportChangesAsync(HostyHistoryExportQuery input, CancellationToken cancellationToken = default)
        => CoreAsync<HostyHistoryChangePage>("/history-exports/changes", input, null, cancellationToken);

    /// <summary>Validate a Core-mediated invocation against the actual request bytes and route.
    /// Apply source resource ownership and sharing rules after introspection; never cache this result.</summary>
    public async Task<HostyMediatedProviderInvocation> ValidateMediatedAsync(string token, string kind,
        HostyMediatedProviderRequest input, string key = "default", CancellationToken cancellationToken = default)
    {
        RequireKind(kind);
        if (!token.StartsWith("hosty_provider.2.", StringComparison.Ordinal) || !input.Path.StartsWith('/')
            || input.Path.StartsWith("//", StringComparison.Ordinal) || input.Body.Length > 1024 * 1024
            || input.Method is not ("GET" or "POST" or "PATCH" or "PUT" or "DELETE"))
            throw new HostyProviderException("token_invalid", "An exact bounded mediated request is required.", 401);
        var request = new MediatedProviderValidation(token, kind, key, input.Operation, input.Method, input.Path,
            Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(input.Body.Span)).ToLowerInvariant());
        var result = await CoreAsync<HostyMediatedProviderInvocation>("/provider/introspect-v2", request, null, cancellationToken);
        if (result.Version != 2 || result.Kind != kind || result.Key != key || result.Operation != input.Operation
            || string.IsNullOrWhiteSpace(result.UserId) || string.IsNullOrWhiteSpace(result.PrincipalId) || result.ResourceIds is null)
            throw new HostyProviderException("token_invalid", "Core returned an invalid mediated invocation.", 401);
        if (input.Operation == "session.workflow" && (kind is not ("task-executor" or "agent-sessions") || result.AgentExecution is not { } execution
            || !Guid.TryParse(execution.SessionId, out _) || !Guid.TryParse(execution.RunId, out _)
            || execution.Provider is null || string.IsNullOrWhiteSpace(execution.Provider.AppId) || string.IsNullOrWhiteSpace(execution.Provider.InstallationId)
            || string.IsNullOrWhiteSpace(execution.Provider.Key)))
            throw new HostyProviderException("token_invalid", "Core returned no exact native execution for this workflow.", 401);
        return result;
    }

    /// <summary>Read the selected speech provider's supported formats, limits and readiness.</summary>
    public async Task<HostySpeechCapabilities> SpeechCapabilitiesAsync(HostyProvider provider, CancellationToken cancellationToken = default)
    {
        var binding = await ConnectAsync(provider, "speech-to-text", null, cancellationToken);
        using var request = ProviderRequest(binding, HttpMethod.Get, "/capabilities");
        using var response = await http.SendAsync(request, cancellationToken);
        return await ReadAsync<HostySpeechCapabilities>(response, cancellationToken);
    }

    /// <summary>Read the selected provider's text limits, audio formats and readiness.</summary>
    public async Task<HostyTextToSpeechCapabilities> TextToSpeechCapabilitiesAsync(HostyProvider provider, CancellationToken cancellationToken = default)
    {
        var binding = await ConnectAsync(provider, "text-to-speech", null, cancellationToken);
        using var request = ProviderRequest(binding, HttpMethod.Get, "/capabilities");
        using var response = await http.SendAsync(request, cancellationToken);
        return await ReadAsync<HostyTextToSpeechCapabilities>(response, cancellationToken);
    }

    /// <summary>Stream 24 kHz mono PCM16LE. Dispose the response to stop playback and supply a cancellation token when reading.</summary>
    public Task<HttpResponseMessage> SynthesizeAsync(HostyProvider provider, string text, CancellationToken cancellationToken = default)
        => SynthesizeAsync(provider, text, null, cancellationToken);

    /// <summary>Stream the passage, translated first when a resolved target language is supplied.</summary>
    /// <param name="provider">The selected speech provider and implementation.</param>
    /// <param name="text">The original text to read or translate.</param>
    /// <param name="targetLanguage">A target resolved against the selected provider, or null to read the original.</param>
    /// <param name="cancellationToken">Cancels the synthesis request.</param>
    /// <returns>A 24 kHz mono PCM16LE stream. Dispose the response to stop playback.</returns>
    public async Task<HttpResponseMessage> SynthesizeAsync(HostyProvider provider, string text, string? targetLanguage, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(text) || text.Length > 4000)
            throw new ArgumentException("Provide between 1 and 4000 UTF-16 code units of text.", nameof(text));
        var normalizedLanguage = LanguageTag.Normalize(targetLanguage);
        if (targetLanguage is not null && normalizedLanguage is null)
            throw InvalidSpeechTargetLanguage();
        var binding = await ConnectAsync(provider, "text-to-speech", null, cancellationToken);
        using var request = ProviderRequest(binding, HttpMethod.Post, "/speech");
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("audio/pcm"));
        request.Content = JsonContent.Create(new SpeechSynthesisRequest(text, normalizedLanguage), ProviderJsonContext.Default.SpeechSynthesisRequest);
        var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        try
        {
            if (!response.IsSuccessStatusCode) await ReadAsync<ProviderFailure>(response, cancellationToken);
            var format = response.Content.Headers.ContentType;
            if (!string.Equals(format?.MediaType, "audio/pcm", StringComparison.OrdinalIgnoreCase)
                || !format!.Parameters.Any(p => p.Name.Equals("rate", StringComparison.OrdinalIgnoreCase) && p.Value == "24000"))
                throw new HostyProviderException("provider_response_invalid", "Expected a 24 kHz PCM audio stream.", 502);
            return response;
        }
        catch
        {
            response.Dispose();
            throw;
        }
    }

    /// <summary>Transcribe a completed recording. Audio is sent directly to the chosen provider.</summary>
    public async Task<HostySpeechResult> TranscribeAsync(HostyProvider provider, ReadOnlyMemory<byte> audio,
        string mediaType = "audio/wav", string? language = null, CancellationToken cancellationToken = default)
    {
        var binding = await ConnectAsync(provider, "speech-to-text", null, cancellationToken);
        var suffix = "/transcriptions" + (language is null ? "" : "?language=" + Uri.EscapeDataString(language));
        using var request = ProviderRequest(binding, HttpMethod.Post, suffix);
        request.Content = new ReadOnlyMemoryContent(audio);
        request.Content.Headers.ContentType = new MediaTypeHeaderValue(mediaType);
        using var response = await http.SendAsync(request, cancellationToken);
        return await ReadAsync<HostySpeechResult>(response, cancellationToken);
    }

    /// <summary>Read the selected translation provider's input contract and readiness.</summary>
    public async Task<HostyTranslationCapabilities> TranslationCapabilitiesAsync(HostyProvider provider, CancellationToken cancellationToken = default)
    {
        var binding = await ConnectAsync(provider, "translation", null, cancellationToken);
        using var request = ProviderRequest(binding, HttpMethod.Get, "/capabilities");
        using var response = await http.SendAsync(request, cancellationToken);
        return await ReadAsync<HostyTranslationCapabilities>(response, cancellationToken);
    }

    /// <summary>Translate text through the selected provider without retry or fallback.</summary>
    public async Task<HostyTranslationResult> TranslateAsync(HostyProvider provider, HostyTranslationRequest input, CancellationToken cancellationToken = default)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(610));
        var binding = await ConnectAsync(provider, "translation", null, deadline.Token);
        using var request = ProviderRequest(binding, HttpMethod.Post, "/translations");
        request.Content = JsonContent.Create(input, ProviderJsonContext.Default.HostyTranslationRequest);
        using var response = await http.SendAsync(request, deadline.Token);
        var result = await ReadAsync<HostyTranslationResult>(response, deadline.Token);
        if (result.Text is null || result.TargetLanguage != input.TargetLanguage || result.SourceLanguage != input.SourceLanguage)
            throw new HostyProviderException("provider_response_invalid", "Invalid translation response.", 502);
        return result;
    }

    /// <summary>Send a version-one assistant handoff operation, authenticated as the supplied acting user.
    /// The relative route must be within /handoffs. The caller owns content and response disposal.</summary>
    public async Task<HttpResponseMessage> SendAssistantAsync(HostyProvider provider, string userToken,
        HttpMethod method, string route, HttpContent? content = null, CancellationToken cancellationToken = default)
    {
        if (!(route == "/handoffs" || route.StartsWith("/handoffs/", StringComparison.Ordinal))
            || route.Contains("..", StringComparison.Ordinal) || route.Contains('\\') || route.Contains('#'))
            throw new ArgumentException("Use a relative assistant handoff route.", nameof(route));
        var binding = await ConnectAsync(provider, "assistant", userToken, cancellationToken);
        using var request = ProviderRequest(binding, method, route);
        request.Content = content;
        try { return await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken); }
        finally { request.Content = null; }
    }

    /// <summary>Send a bounded task operation to an explicitly selected installation.</summary>
    public async Task<HttpResponseMessage> SendTaskAsync(HostyTaskProviderRef provider, string kind, string? userToken,
        HttpMethod method, string route, HttpContent? content = null, CancellationToken cancellationToken = default)
    {
        var pattern = kind == "tasks" ? @"^(?:/capabilities|/tasks(?:\?[a-zA-Z0-9%=&_.~-]*|/[a-zA-Z0-9-]+(?:/actions)?)?)$"
            : kind == "task-executor" ? @"^(?:/options|/executions/[a-zA-Z0-9-]+(?:/cancel)?)$" : "(?!)";
        if (!System.Text.RegularExpressions.Regex.IsMatch(route, pattern)
            || method != HttpMethod.Get && method != HttpMethod.Post && method != HttpMethod.Put && method != HttpMethod.Patch)
            throw new ArgumentException("Use a version-one task operation.", nameof(route));
        var selection = new HostyProvider(provider.AppId, "", kind, provider.Key, 1, [], null, false, provider.InstallationId) { ImplementationId = provider.ImplementationId };
        var binding = await ConnectAsync(selection, kind, userToken, cancellationToken);
        using var request = ProviderRequest(binding, method, route);
        request.Content = content;
        try { return await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken); }
        finally { request.Content = null; }
    }

    /// <summary>Exchange an offer for a WebRTC answer on a Live v1 provider.</summary>
    public Task<HostyLiveSession> StartLiveAsync(HostyProvider provider, HostyLiveOffer offer, CancellationToken cancellationToken = default)
        => LiveAsync<HostyLiveSession>(provider, "/sessions", offer, cancellationToken);

    /// <summary>Ask a Live v1 provider to answer from supplied context.</summary>
    public Task<HostyLiveAnswer> AskLiveAsync(HostyProvider provider, HostyLiveQuestion question, CancellationToken cancellationToken = default)
        => LiveAsync<HostyLiveAnswer>(provider, "/answers", question, cancellationToken);

    private async Task<T> LiveAsync<T>(HostyProvider provider, string path, object payload, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(25));
        var binding = await ConnectAsync(provider, "live", null, deadline.Token);
        using var request = ProviderRequest(binding, HttpMethod.Post, path);
        request.Content = JsonContent.Create(payload, ProviderJsonContext.Default.GetTypeInfo(payload.GetType())!);
        using var response = await http.SendAsync(request, deadline.Token);
        return await ReadAsync<T>(response, deadline.Token);
    }

    private async Task<ProviderBinding> ConnectAsync(HostyProvider provider, string kind, string? userToken, CancellationToken ct)
    {
        if (provider.Kind != kind) throw new ArgumentException("Provider category does not match the operation.", nameof(provider));
        if (provider.ImplementationId is not null && string.IsNullOrEmpty(provider.InstallationId))
            throw new ArgumentException("A named implementation requires an installation.", nameof(provider));
        var selection = new ProviderSelection(provider.AppId, provider.Key, provider.InstallationId, provider.ImplementationId);
        var binding = await CoreAsync<ProviderBinding>($"/providers/{kind}/token", selection, userToken, ct);
        if (provider.AppId != binding.Provider.AppId || kind != binding.Provider.Kind || provider.Key != binding.Provider.Key
            || provider.ImplementationId != binding.Provider.ImplementationId)
            throw new HostyProviderException("provider_changed", "The selected provider binding changed.", 409);
        if (binding.Provider.Version != 1 || binding.Provider.Url is null)
            throw new HostyProviderException("provider_incompatible", "Provider does not support interface version 1.", 409);
        if (provider.InstallationId is not null && binding.Provider.InstallationId != provider.InstallationId)
            throw new HostyProviderException("provider_changed", "The selected provider installation changed.", 409);
        return binding;
    }
    private HttpRequestMessage ProviderRequest(ProviderBinding binding, HttpMethod method, string suffix)
    {
        var uri = new UriBuilder(binding.Provider.Url!);
        if (uri.Scheme is not ("http" or "https") || uri.UserName.Length != 0 || uri.Password.Length != 0)
            throw new HostyProviderException("provider_url_invalid", "Invalid provider URL.", 409);
        if ((options.RunningInContainer || new Uri(options.CoreOrigin).Host == "host.docker.internal") && uri.Host is "localhost" or "127.0.0.1" or "[::1]")
            uri.Host = "host.docker.internal";
        var request = new HttpRequestMessage(method, uri.Uri.AbsoluteUri.TrimEnd('/') + suffix);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", binding.Token);
        return request;
    }
    private async Task<T> CoreAsync<T>(string route, object? body, string? userToken, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(options.ServiceToken)) throw new HostyProviderException("hosty_misconfigured", "App service credentials are missing.", 503);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(10));
        using var request = new HttpRequestMessage(body is null ? HttpMethod.Get : HttpMethod.Post,
            new Uri(new Uri(options.CoreOrigin), $"/api/internal/apps/{Uri.EscapeDataString(options.AppId)}{route}"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", options.ServiceToken);
        if (userToken is not null) request.Headers.Add("X-Hosty-User-Token", userToken);
        if (body is not null) request.Content = JsonContent.Create(body, ProviderJsonContext.Default.GetTypeInfo(body.GetType())!);
        using var response = await http.SendAsync(request, deadline.Token);
        return await ReadAsync<T>(response, deadline.Token);
    }
    private static async Task<T> ReadAsync<T>(HttpResponseMessage response, CancellationToken ct)
    {
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        if (!response.IsSuccessStatusCode)
        {
            ProviderFailure? failure = null;
            try { failure = await JsonSerializer.DeserializeAsync(stream, ProviderJsonContext.Default.ProviderFailure, ct); }
            catch (JsonException) { }
            failure = failure?.Error ?? failure;
            throw new HostyProviderException(failure?.Code ?? "provider_failed", failure?.Message ?? "Provider request failed.", (int)response.StatusCode);
        }
        var value = await JsonSerializer.DeserializeAsync(stream, ProviderJsonContext.Default.GetTypeInfo(typeof(T))!, ct);
        return value is T result ? result : throw new HostyProviderException("provider_response_invalid", "Invalid provider response.", 502);
    }
    private static void RequireKind(string kind)
    {
        if (kind is not ("speech-to-text" or "text-to-speech" or "live" or "assistant" or "translation" or "tasks" or "task-executor" or "conversation-history" or "agent-sessions" or "agent" or "storage-maintenance")) throw new ArgumentException("Unknown provider category.", nameof(kind));
    }
}

internal sealed record TaskDispatchSelection(HostyTaskDispatchRef Dispatch);
internal sealed record HistoryExportSelection(string ExportGrantId);
internal sealed record ProviderList(HostyProvider[] Providers);
internal sealed record ProviderSelection(string ProviderAppId, string Key, string? InstallationId, string? ImplementationId);
internal sealed record ProviderBinding(string Token, DateTimeOffset ExpiresAt, HostyProvider Provider);
internal sealed record ProviderValidation(string Token, string Kind, string Key);
internal sealed record ProviderFailure(string? Code = null, string? Message = null, ProviderFailure? Error = null);
internal sealed record MediatedProviderValidation(string Token, string Kind, string Key, string Operation, string Method, string Path, string BodyHash);
/// <summary>Actual provider request metadata and bytes, computed by the receiving application.</summary>
public record HostyMediatedProviderRequest(string Operation, string Method, string Path, ReadOnlyMemory<byte> Body);
/// <summary>The current original caller. Direct principals have no fabricated application identity.</summary>
public record HostyMediatedProviderInvocation(int Version, string UserId, string HostRole, string PrincipalId,
    string? CallerAppId, string? CallerInstallation, string Kind, string Key, string Operation, string[] ResourceIds, HostyHistoryExportScope? Export = null, HostyTaskDispatchRef? TaskDispatch = null, HostyTaskExecutorDelegation? TaskDelegation = null, HostyTaskWorkflowBinding? TaskWorkflow = null, HostyAgentWorkflowInvocation? AgentExecution = null)
{
    /// <summary>Authorized named implementation for the mediated operation, when selected.</summary>
    public string? ImplementationId { get; init; }
}
[JsonSourceGenerationOptions(JsonSerializerDefaults.Web)]
[JsonSerializable(typeof(HostyAgentWorkflowRequest))]
[JsonSerializable(typeof(HostyAgentAuthorize))]
[JsonSerializable(typeof(HostyAgentHistoryBinding))]
[JsonSerializable(typeof(HostyAgentHistoryOwner))]
[JsonSerializable(typeof(HostyAgentHistorySelection))]
[JsonSerializable(typeof(HostyAgentRecoveryRequest))]
[JsonSerializable(typeof(HostyAgentHistoryIntrospection))]
[JsonSerializable(typeof(HostyAgentAuthorization))]
[JsonSerializable(typeof(HostyAgentInvocation))]
[JsonSerializable(typeof(HostyAgentIntrospection))]
[JsonSerializable(typeof(HostyAgentAdmission))]
[JsonSerializable(typeof(HostyAgentMcpTokenRequest))]
[JsonSerializable(typeof(HostyAgentMcpToken))]
[JsonSerializable(typeof(HostyAgentSkillSnapshotRequest))]
[JsonSerializable(typeof(HostyAgentSkillSnapshot))]
[JsonSerializable(typeof(HostyAgentWorkspaceRequest))]
[JsonSerializable(typeof(HostyAgentWorkspace))]
[JsonSerializable(typeof(ProviderList))]
[JsonSerializable(typeof(HostyLiveOffer))]
[JsonSerializable(typeof(HostyLiveSession))]
[JsonSerializable(typeof(HostyLiveQuestion))]
[JsonSerializable(typeof(HostyLiveAnswer))]
[JsonSerializable(typeof(TaskDispatchSelection))]
[JsonSerializable(typeof(HostyTaskDispatchRequest))]
[JsonSerializable(typeof(HostyTaskWorkspaceRequest))]
[JsonSerializable(typeof(HostyTaskWorkflowRequest))]
[JsonSerializable(typeof(HostyTaskDispatchAuthority))]
[JsonSerializable(typeof(HostyTaskExecutorOptions))]
[JsonSerializable(typeof(HostyTaskExecutionReceipt))]
[JsonSerializable(typeof(ProviderSelection))]
[JsonSerializable(typeof(ProviderBinding))]
[JsonSerializable(typeof(ProviderValidation))]
[JsonSerializable(typeof(HistoryExportSelection))]
[JsonSerializable(typeof(HostyHistoryExportQuery))]
[JsonSerializable(typeof(HostyHistoryExportAcknowledge))]
[JsonSerializable(typeof(HostyHistoryExportGrant))]
[JsonSerializable(typeof(HostyHistoryExportSnapshot))]
[JsonSerializable(typeof(HostyHistoryChangePage))]
[JsonSerializable(typeof(MediatedProviderValidation))]
[JsonSerializable(typeof(HostyMediatedProviderInvocation))]
[JsonSerializable(typeof(ProviderFailure))]
[JsonSerializable(typeof(HostyProviderPermissions))]
[JsonSerializable(typeof(HostyProviderInvocation))]
[JsonSerializable(typeof(HostySpeechResult))]
[JsonSerializable(typeof(HostySpeechCapabilities))]
[JsonSerializable(typeof(HostyTextToSpeechCapabilities))]
[JsonSerializable(typeof(SpeechSynthesisRequest))]
[JsonSerializable(typeof(HostyImplementationSnapshot))]
[JsonSerializable(typeof(HostyImplementationReceipt))]
[JsonSerializable(typeof(HostyTranslationRequest))]
[JsonSerializable(typeof(HostyTranslationResult))]
[JsonSerializable(typeof(HostyTranslationCapabilities))]
internal partial class ProviderJsonContext : JsonSerializerContext;

/// <summary>The exact owner-approved source partition for a mediated export invocation.</summary>
public sealed record HostyHistoryExportScope(string GrantId, string Revision, string OwnerUserId, HostyProviderRef Provider, string[]? ConversationIds);

/// <summary>Exact, non-secret root and coordinator provenance supplied by Core.</summary>
public record HostyTaskWorkflowBinding(HostyTaskDispatchRef RootDispatch, HostyTaskRef RootTaskRef, HostyTaskRef ParentTaskRef,
    string ParentExecutionId, long CoordinatorEpoch, long RootGeneration);
/// <summary>A generic operation within the retained root and its current coordinator.</summary>
public record HostyTaskWorkflowRequest(HostyTaskDispatchRef RootDispatch, HostyTaskRef ParentTaskRef, string ParentExecutionId,
    long CoordinatorEpoch, long RootGeneration, string Operation, string RequestId, JsonElement Payload);
