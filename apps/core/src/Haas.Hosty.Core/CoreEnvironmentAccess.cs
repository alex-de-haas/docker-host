using System.Net;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.Core;

// The parent owns transport to a selected child, never credentials to the main Core. Setup invokes
// the ordinary password bootstrap and login contracts; the resulting child cookie stays private.
internal sealed class CoreEnvironmentAccess(CoreEnvironmentStore store, CoreEnvironmentService service,
    DevelopmentWorkspaceService? workspaces = null, ILogger<CoreEnvironmentAccess>? logger = null)
{
    private static HttpClient Client(bool previewCheck = false) => new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
        { Timeout = TimeSpan.FromMinutes(previewCheck ? 6 : 3) };
    private static Uri Origin(CoreEnvironmentRecord record) => new($"http://localhost:{record.Port}");
    private string SessionPath(string id) => Path.Combine(store.Root(id), "core", "parent-session.json");
    public async Task<T> InitializationAsync<T>(SandboxActor actor, string id, string operation, CancellationToken ct)
    {
        var record = await service.RequireAsync(actor, id, ct);
        await service.RequireConsentAsync(actor, record, false, ct);
        RequireRunning(record); store.VerifyRoot(record);
        if (record.Request.Initialization is null)
            throw new SandboxException("environment_initialization_unavailable", "This environment uses the existing manual setup flow.", 409);
        var path = operation == "setup-link" ? "core/initialization/setup-link" : "core/initialization";
        string? body = null;
        if (operation == "resume")
        {
            var current = await CoreEnvironmentInitialization.SendAsync<Haas.Hosty.Initialization.InitializationStatus>(
                record, store.Root(id), "core/initialization", false, null, ct);
            body = CoreJson.Text(current.Request ?? record.Request.Initialization);
        }
        return await CoreEnvironmentInitialization.SendAsync<T>(record, store.Root(id), path, operation != "status", body, ct);
    }
    public async Task<AuthBootstrapTokenResponse> AccessLinkAsync(SandboxActor actor, string id, CancellationToken ct)
    {
        using var stopping = CancellationTokenSource.CreateLinkedTokenSource(ct, service.Stopping);
        ct = stopping.Token;
        var gate = service.Gate(id); await gate.WaitAsync(ct);
        try
        {
            var record = await service.RequireAsync(actor, id, ct);
            await service.RequireConsentAsync(actor, record, false, ct);
            RequireRunning(record); store.VerifyRoot(record);
            // This observation also works for agent-created children without initialization intent.
            var status = await CoreEnvironmentInitialization.SendAsync<Haas.Hosty.Initialization.InitializationStatus>(
                record, store.Root(id), "core/initialization", false, null, ct);
            var recovery = status.HasAdministrator || status.RecoveryRequired;
            var link = await CoreEnvironmentInitialization.SendAsync<AuthBootstrapTokenResponse>(record, store.Root(id),
                recovery ? "auth/recovery-token" : "auth/setup-token", true, null, ct);
            // The manager owns the destination. Never navigate to a child-supplied public origin.
            var origin = service.View(record).PreviewUrl;
            var token = Uri.EscapeDataString(link.Token);
            return link with
            {
                SetupUrl = recovery ? null : origin + "/setup?setupToken=" + token,
                RecoveryUrl = recovery ? origin + "/recovery?recoveryToken=" + token : null,
            };
        }
        finally { gate.Release(); }
    }
    public async Task<CoreEnvironmentApiResponse> SetupAsync(SandboxActor actor, string id, CoreEnvironmentSetup input, CancellationToken ct)
    {
        using var stopping = CancellationTokenSource.CreateLinkedTokenSource(ct, service.Stopping);
        ct = stopping.Token;
        var gate = service.Gate(id); await gate.WaitAsync(ct);
        try
        {
            var record = await service.RequireAsync(actor, id, ct);
            await service.RequireConsentAsync(actor, record, false, ct);
            RequireRunning(record); store.VerifyRoot(record);
            using var client = Client();
            var discovery = await JsonStorage.ReadAsync<ControlDiscoveryDocument>(Path.Combine(store.Root(id), "core", "run", "control.json"), ct)
                ?? throw new SandboxException("environment_not_ready", "Child Core control discovery is unavailable.", 409);
            if (!Uri.TryCreate(discovery.ControlBaseUrl, UriKind.Absolute, out var control) || !control.IsLoopback || control.Scheme != "http")
                throw new SandboxException("environment_control_invalid", "Child control discovery is invalid.", 409);
            using var setup = new HttpRequestMessage(HttpMethod.Post, discovery.ControlBaseUrl.TrimEnd('/') + "/auth/setup-token");
            foreach (var header in discovery.RequiredHeaders) setup.Headers.TryAddWithoutValidation(header.Key, header.Value);
            using var tokenResponse = await client.SendAsync(setup, ct);
            if (tokenResponse.IsSuccessStatusCode)
            {
                using var token = JsonDocument.Parse(await tokenResponse.Content.ReadAsStringAsync(ct));
                using var bootstrap = new HttpRequestMessage(HttpMethod.Post, new Uri(Origin(record), "/api/auth/bootstrap"))
                { Content = new StringContent(CoreJson.Text(new AuthBootstrapRequest(token.RootElement.GetProperty("token").GetString()!, input.Email, input.DisplayName, input.Password)), Encoding.UTF8, "application/json") };
                using var result = await client.SendAsync(bootstrap, ct);
                if (!result.IsSuccessStatusCode) return await ResultAsync(result, ct);
            }
            // Repeated setup on an initialized root performs a normal password login; it cannot
            // replace the existing administrator or reset credentials through the parent API.
            using var login = new HttpRequestMessage(HttpMethod.Post, new Uri(Origin(record), "/login"))
            { Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["email"] = input.Email, ["password"] = input.Password }) };
            using var loggedIn = await client.SendAsync(login, ct);
            var cookie = loggedIn.Headers.TryGetValues("Set-Cookie", out var cookies)
                ? cookies.Select(c => c.Split(';')[0]).FirstOrDefault(c => c.StartsWith("hosty_session=", StringComparison.Ordinal)) : null;
            if (cookie is null) throw new SandboxException("environment_login_failed", "Child Core password login failed.", 401);
            using var csrfResponse = await client.GetAsync(new Uri(Origin(record), "/api/auth/csrf"), ct);
            var csrfCookie = csrfResponse.Headers.GetValues("Set-Cookie").Select(c => c.Split(';')[0]).First(c => c.StartsWith("hosty_csrf=", StringComparison.Ordinal));
            await JsonStorage.WriteAsync(SessionPath(id), new CoreEnvironmentSession(cookie + "; " + csrfCookie, csrfCookie["hosty_csrf=".Length..]), true, ct);
            using var ready = JsonDocument.Parse("{\"ready\":true}");
            return new(200, ready.RootElement.Clone());
        }
        finally { gate.Release(); }
    }
    public Task<CoreEnvironmentApiResponse> SendAsync(SandboxActor actor, string id, CoreEnvironmentApiRequest input, CancellationToken ct, WorkspaceOwner? idleOwner = null)
        => SendCoreAsync(actor, id, input, serialize: true, ct, idleOwner);

    internal async Task<CoreEnvironmentApiResponse> SendMcpAsync(SandboxActor actor, string id, CoreEnvironmentApiRequest input,
        CancellationToken ct, TimeSpan? launchWait = null)
    {
        if (input is not { Method: "GET", Path: "/api/apps", Body: null })
            return await SendCoreAsync(actor, id, input, serialize: true, ct, mcpWait: launchWait ?? TimeSpan.FromSeconds(15));

        // As in ApplicationsAsync, only the fixed inventory read can bypass an active launch.
        // Bound this probe too, so checking progress cannot consume the MCP call's whole budget.
        using var probe = CancellationTokenSource.CreateLinkedTokenSource(ct);
        probe.CancelAfter(TimeSpan.FromSeconds(15));
        try { return await SendCoreAsync(actor, id, input, serialize: false, probe.Token); }
        catch (OperationCanceledException) when (probe.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            return new(504, JsonElement.Parse("""
                {"state":"unavailable","message":"Inventory timed out. Retry GET /api/apps later without resubmitting a launch."}
                """));
        }
    }

    private async Task<CoreEnvironmentApiResponse> SendCoreAsync(SandboxActor actor, string id, CoreEnvironmentApiRequest input,
        bool serialize, CancellationToken ct, WorkspaceOwner? idleOwner = null, TimeSpan? mcpWait = null)
    {
        using var stopping = CancellationTokenSource.CreateLinkedTokenSource(ct, service.Stopping);
        ct = stopping.Token;
        var gate = service.Gate(id);
        var launch = mcpWait.HasValue && input.Method == "POST"
            && input.Path.Split('?', 2)[0].TrimEnd('/').Split('/') is ["", "api", "apps", var appId, "start" or "restart"]
            && AppManifestService.IsSafeIdentifier(appId);
        if (serialize)
        {
            // Never queue a second launch behind one that may outlive its MCP call.
            var wait = !mcpWait.HasValue ? Timeout.InfiniteTimeSpan : launch ? TimeSpan.Zero : TimeSpan.FromSeconds(10);
            if (!await gate.WaitAsync(wait, ct))
            {
                var busy = await service.RequireAsync(actor, id, ct);
                await service.RequireConsentAsync(actor, busy, false, ct);
                throw new SandboxException("environment_busy", "Request not sent. Check GET /api/apps for a pending operation.", 409);
            }
        }
        var releaseGate = serialize;
        try
        {
            var record = await service.RequireAsync(actor, id, ct);
            await service.RequireConsentAsync(actor, record, false, ct);
            RequireRunning(record); store.VerifyRoot(record);
            if (input.Method is not ("GET" or "POST" or "PUT" or "DELETE" or "PATCH") || !input.Path.StartsWith("/api/", StringComparison.Ordinal)
                || input.Path.Contains('\\') || input.Path.Contains('#') || input.Path.Any(char.IsControl))
                throw new SandboxException("environment_api_invalid", "Use a relative /api/ path and a JSON HTTP method.", 400);
            var origin = Origin(record); var uri = new Uri(origin, input.Path);
            if (uri.Authority != origin.Authority || !uri.AbsolutePath.StartsWith("/api/", StringComparison.Ordinal)
                || uri.AbsolutePath is "/api/mcp" or "/api/events")
                throw new SandboxException("environment_api_invalid", "Only bounded JSON requests to the selected child Core are supported.", 400);
            var session = await JsonStorage.ReadAsync<CoreEnvironmentSession>(SessionPath(id), ct)
                ?? throw new SandboxException("environment_setup_required", "Complete normal child Core setup/password login first.", 409);
            async Task<CoreEnvironmentApiResponse> Send(CancellationToken token)
            {
                using var client = Client(uri.AbsolutePath.EndsWith("/preview-checks/run", StringComparison.Ordinal));
                if (launch) client.Timeout = Timeout.InfiniteTimeSpan; // The launch deadline covers the body too.
                using var request = new HttpRequestMessage(new HttpMethod(input.Method), uri);
                request.Headers.Add("Cookie", session.Cookie); request.Headers.Add("X-Hosty-CSRF", session.Csrf);
                request.Headers.Add("Origin", origin.ToString().TrimEnd('/'));
                if (input.Body is { } body) request.Content = new StringContent(body.GetRawText(), Encoding.UTF8, "application/json");
                using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
                return await ResultAsync(response, token);
            }
            if (launch && mcpWait is { } waitForResponse)
            {
                ct.ThrowIfCancellationRequested();
                // Hand off only after all checks. The original POST owns the gate through completion,
                // including when the MCP caller disconnects or gets a pending response.
                releaseGate = false;
                var operation = LaunchAsync(id, gate, Send);
                try { return await operation.WaitAsync(waitForResponse, ct); }
                catch (TimeoutException)
                {
                    if (operation.IsCompleted) return await operation;
                    return new(202, JsonElement.Parse("""
                        {"state":"pending","message":"App launch pending. Do not repeat the POST. Check GET /api/apps for launchProgress, runtimeState, health and lastError."}
                        """));
                }
            }
            // Keep environment -> source-owner lock order, also used by Finish when it releases
            // source consumers. The ordinary agent API gets the same check/writer serialization.
            if (idleOwner is null && input.Method == "POST" && uri.AbsolutePath.EndsWith("/preview-checks/run", StringComparison.Ordinal) && workspaces is not null)
                idleOwner = (await workspaces.ListAsync(null, true, ct)).Workspaces.FirstOrDefault(w =>
                    w.Owner.UserId == record.Owner.UserId && (w.WorkspaceId == record.WorkspaceContext?.WorkspaceId || record.Request.WorktreeIds?.Contains(w.Id) == true))?.Owner;
            return idleOwner is not null && workspaces is not null ? await workspaces.WithIdleSourceAsync(idleOwner, () => Send(ct), ct) : await Send(ct);
        }
        finally { if (releaseGate) gate.Release(); }
    }

    private async Task<CoreEnvironmentApiResponse> LaunchAsync(string id, SemaphoreSlim gate,
        Func<CancellationToken, Task<CoreEnvironmentApiResponse>> send)
    {
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(service.Stopping);
            deadline.CancelAfter(TimeSpan.FromMinutes(10));
            var result = await send(deadline.Token);
            if (result.Status >= 400)
                logger?.LogWarning("Child app launch in {EnvironmentId} returned HTTP {Status}.", id, result.Status);
            return result;
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            logger?.LogWarning("Child app launch in {EnvironmentId} lost its response ({Reason}).", id, ex.GetType().Name);
            return new(502, JsonElement.Parse("""
                {"state":"unknown","message":"Child launch response unavailable. Check GET /api/apps before taking further action."}
                """));
        }
        finally { gate.Release(); }
    }
    public async Task<CoreEnvironmentApplications> ApplicationsAsync(SandboxActor actor, string id, CancellationToken ct)
    {
        var view = await service.ReadAsync(actor, id, ct);
        if (view.State != "running") return new(view.State, []);
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct, service.Stopping);
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            // This fixed read-only projection must remain observable while an app start/build
            // holds the mutation gate. Authorization, consent, ownership and process checks
            // still run; concurrent stop/finish is reported as unavailable.
            CoreEnvironmentApiResponse response;
            if (view.InitializationRequested)
            {
                var record = await service.RequireAsync(actor, id, timeout.Token);
                await service.RequireConsentAsync(actor, record, false, timeout.Token);
                RequireRunning(record); store.VerifyRoot(record);
                var inventoryBody = await CoreEnvironmentInitialization.SendAsync<JsonElement>(record, store.Root(id), "apps", false, null, timeout.Token);
                response = new(200, inventoryBody);
            }
            else response = await SendCoreAsync(actor, id, new("GET", "/api/apps"), serialize: false, timeout.Token);
            if (response.Status is 401 or 403) return new("sign-in-required", [], "Sign in with a sandbox administrator to inspect its apps.");
            if (response.Status != 200 || response.Body is not { } body || !body.TryGetProperty("apps", out var apps)
                || apps.ValueKind != JsonValueKind.Array) return new("unavailable", [], "The child Core did not return its application inventory.");
            return new("ready", apps.EnumerateArray().Select(app => ProjectApp(app, view.PreviewUrl)).ToArray());
        }
        catch (SandboxException ex) when (ex.Code == "environment_setup_required") { return new("setup-required", []); }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or SandboxException)
        { if (ct.IsCancellationRequested) throw; return new("unavailable", [], "Application status is unavailable. Refresh to try again."); }
    }
    internal static CoreEnvironmentApp ProjectApp(JsonElement app, string origin)
    {
        static string? Text(JsonElement value, string key) => value.ValueKind == JsonValueKind.Object
            && value.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String ? field.GetString() : null;
        var appId = Text(app, "id") ?? "";
        var health = app.ValueKind == JsonValueKind.Object && app.TryGetProperty("health", out var snapshot) ? Text(snapshot, "status") : null;
        // Use Core's existing installation-bound navigation contract. It performs normal login,
        // verifies the installed app/surface, and lets the destination SDK obtain its own identity.
        var installation = Text(app, "installationId");
        var endpoint = Text(app, "entryEndpoint");
        var route = Text(app, "entryPath");
        var preview = Text(app, "embeddedUrl") is not null && installation is not null && endpoint is not null && route is not null
            ? Microsoft.AspNetCore.WebUtilities.QueryHelpers.AddQueryString(origin + "/api/apps/" + Uri.EscapeDataString(appId) + "/open",
                new Dictionary<string, string?> { ["installationId"] = installation, ["endpoint"] = endpoint, ["route"] = route }) : null;
        static T? Read<T>(JsonElement value, string key, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> type)
            => value.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.Object ? field.Deserialize(type) : default;
        bool? restart = app.TryGetProperty("restartRequired", out var pending) && pending.ValueKind is JsonValueKind.True or JsonValueKind.False ? pending.GetBoolean() : null;
        return new(appId, Text(app, "displayName") ?? appId, Text(app, "version"), Text(app, "runtimeState") ?? "unknown", health, preview,
            restart, Read(app, "launchProgress", CoreJsonSerializerContext.Default.AppLaunchProgress),
            Read(app, "development", CoreJsonSerializerContext.Default.AppDevelopmentStatus), Text(app, "manifestError"), Text(app, "lastError"),
            Read(app, "health", CoreJsonSerializerContext.Default.AppHealthSummary)?.Services);
    }
    private static void RequireRunning(CoreEnvironmentRecord record)
    {
        if (record.State != "running" || !CoreEnvironmentRuntime.Alive(record.Process))
            throw new SandboxException("environment_not_running", "Start the child Core first.", 409);
    }
    private static async Task<CoreEnvironmentApiResponse> ResultAsync(HttpResponseMessage response, CancellationToken ct)
    {
        await response.Content.LoadIntoBufferAsync(4 * 1024 * 1024, ct);
        var text = await response.Content.ReadAsStringAsync(ct);
        if (string.IsNullOrWhiteSpace(text)) return new((int)response.StatusCode, null);
        try { using var document = JsonDocument.Parse(text); return new((int)response.StatusCode, document.RootElement.Clone()); }
        catch (JsonException) { throw new SandboxException("environment_api_not_json", "The selected child endpoint did not return JSON.", 409); }
    }
}
