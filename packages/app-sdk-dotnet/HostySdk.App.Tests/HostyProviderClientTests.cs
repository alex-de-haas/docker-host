using System.Net;
using System.Text;
using HostySdk.App;
using Xunit;
namespace HostySdk.App.Tests;

public sealed class HostyProviderClientTests
{
    [Fact]
    public async Task LiveBindsNamedConnectionBeforeSendingContext()
    {
        var target = new HostyProvider("studio", "Studio", "live", "default", 1,
            ["grounded-text"], "http://studio.test/live", true, "install") { ImplementationId = "billing" };
        using var http = new HttpClient(new LiveHandler(target));
        var client = new HostyProviderClient(http, new() { AppId = "consumer", CoreOrigin = "http://core.test", ServiceToken = "service" });
        var answer = await client.AskLiveAsync(target, new("use context", "private line", ["scene"]));
        Assert.Equal("Hi", answer.Answer);
        Assert.Equal("scene", Assert.Single(answer.Sources));
    }

    private sealed class LiveHandler(HostyProvider target) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = await request.Content!.ReadAsStringAsync(ct);
            if (request.RequestUri!.Host == "core.test")
            {
                Assert.EndsWith("/providers/live/token", request.RequestUri.AbsolutePath);
                Assert.DoesNotContain("private line", body);
                Assert.Contains("billing", body);
                Assert.Equal("service", request.Headers.Authorization?.Parameter);
                return new(HttpStatusCode.OK) { Content = System.Net.Http.Json.JsonContent.Create(new { token = "scoped", provider = target }) };
            }
            Assert.Equal("http://studio.test/live/answers", request.RequestUri.AbsoluteUri);
            Assert.Equal("scoped", request.Headers.Authorization?.Parameter);
            Assert.Contains("private line", body);
            return new(HttpStatusCode.OK) { Content = System.Net.Http.Json.JsonContent.Create(new { answer = "Hi", sources = new[] { "scene" } }) };
        }
    }

    [Fact]
    public async Task ServiceCredentialNeverReachesTheSpeechProvider()
    {
        var handler = new Handler();
        using var http = new HttpClient(handler);
        var client = new HostyProviderClient(http, new() { AppId = "ordinary", CoreOrigin = "http://core.test", ServiceToken = "private-service" });
        var provider = new HostyProvider("speech", "Speech", "speech-to-text", "default", 1, [], "http://speech.test/api/speech/v1", true);
        var result = await client.TranscribeAsync(provider, new byte[] { 1, 2, 3 });
        Assert.Equal("recognized", result.Text);
        Assert.Equal(2, handler.Calls.Count);
        Assert.Equal(("core.test", "Bearer private-service"), handler.Calls[0]);
        Assert.Equal(("speech.test", "Bearer scoped"), handler.Calls[1]);
    }
    [Fact]
    public async Task DeniedGrantDoesNotContactSpeechProvider()
    {
        var handler = new Handler { Denied = true };
        using var http = new HttpClient(handler);
        var client = new HostyProviderClient(http, new() { AppId = "ordinary", CoreOrigin = "http://core.test", ServiceToken = "private-service" });
        var error = await Assert.ThrowsAsync<HostyProviderException>(() => client.ListAsync("speech-to-text"));
        Assert.Equal(403, error.StatusCode);
        Assert.Equal("app_permission_required", error.Code);
        Assert.Single(handler.Calls);
    }
    [Fact]
    public async Task TaskDispatchUsesOnlyTheBoundReceiptAndServiceIdentityAtCore()
    {
        using var handler = new DispatchHandler(); using var http = new HttpClient(handler);
        var client = new HostyProviderClient(http, new() { AppId = "task.source", CoreOrigin = "http://core.test", ServiceToken = "source-service" });
        var dispatch = new HostyTaskDispatchRef("owner", "manual:original", Guid.NewGuid().ToString());
        var executor = new HostyTaskProviderRef("unrelated.executor", "installation", "selected");
        Assert.Empty((await client.TaskDispatchOptionsAsync(dispatch, executor)).Options);
        var result = await client.DispatchTaskAsync(new(dispatch, executor, "get", "execution-one"));
        Assert.False(result.StopConfirmed); Assert.Equal("running", result.State);
        Assert.Equal(2, handler.Bodies.Count);
        foreach (var body in handler.Bodies)
        {
            Assert.Contains(dispatch.RequestId, body); Assert.Contains(dispatch.PrincipalId, body);
            Assert.Contains(executor.InstallationId, body); Assert.DoesNotContain("source-service", body);
        }
    }
    [Fact]
    public async Task TaskWorkspaceUsesOnlyTheExactReceiptAndServiceIdentity()
    {
        using var handler = new WorkspaceHandler(); using var http = new HttpClient(handler);
        var client = new HostyProviderClient(http, new() { AppId = "executor", CoreOrigin = "http://core.test", ServiceToken = "executor-service" });
        var input = new HostyTaskWorkspaceRequest(new("owner", "manual:original", "action-id"), "execution-id", "native-session", "lease-id", "activity",
            Activity: new("idle", "lease-id", Stopped: true, Sequence: 2));
        var response = await client.TaskWorkspaceAsync(input);
        Assert.Equal("idle", response.GetProperty("state").GetString());
        Assert.Contains("action-id", handler.Body); Assert.Contains("lease-id", handler.Body); Assert.DoesNotContain("executor-service", handler.Body);
    }
    [Theory]
    [InlineData("task-executor", false)]
    [InlineData("task-executor", true)]
    [InlineData("agent-sessions", false)]
    [InlineData("agent-sessions", true)]
    public async Task SessionWorkflowRequiresAnExactNativeExecution(string kind, bool includeExecution)
    {
        using var handler = new WorkflowHandler(kind, includeExecution); using var http = new HttpClient(handler);
        var client = new HostyProviderClient(http, new() { AppId = "coordinator", CoreOrigin = "http://core.test", ServiceToken = "private-service" });
        var input = new HostyMediatedProviderRequest("session.workflow", "POST", "/sessions/" + Guid.NewGuid() + "/workflow", Encoding.UTF8.GetBytes("{\"action\":\"task-result\"}"));
        if (includeExecution)
        {
            var result = await client.ValidateMediatedAsync("hosty_provider.2.test", kind, input);
            Assert.Equal("native", result.AgentExecution!.Provider.AppId);
        }
        else Assert.Equal("token_invalid", (await Assert.ThrowsAsync<HostyProviderException>(() =>
            client.ValidateMediatedAsync("hosty_provider.2.test", kind, input))).Code);
    }
    [Fact]
    public async Task AgentTaskBusinessCommandUsesOnlyProviderServiceAndAdmittedReference()
    {
        using var handler = new BusinessWorkflowHandler(); using var http = new HttpClient(handler);
        var client = new HostyProviderClient(http, new() { AppId = "native", CoreOrigin = "http://core.test", ServiceToken = "private-service" });
        var result = await client.AgentWorkflowAsync(new("admission", "task-result", System.Text.Json.JsonSerializer.SerializeToElement(new { requestId = Guid.NewGuid().ToString(), completed = true })));
        Assert.True(result.GetProperty("recorded").GetBoolean());
    }
    private sealed class BusinessWorkflowHandler : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("http://core.test/api/internal/apps/native/agent/workflow", request.RequestUri!.AbsoluteUri);
            Assert.Equal("Bearer private-service", request.Headers.Authorization!.ToString());
            Assert.False(request.Headers.Contains("X-Hosty-User-Token"));
            using var body = System.Text.Json.JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            Assert.Equal("admission", body.RootElement.GetProperty("admissionRef").GetString());
            Assert.Equal("task-result", body.RootElement.GetProperty("action").GetString());
            Assert.True(body.RootElement.GetProperty("input").GetProperty("completed").GetBoolean());
            return new(HttpStatusCode.OK) { Content = new StringContent("{\"recorded\":true}", Encoding.UTF8, "application/json") };
        }
    }

    private sealed class WorkflowHandler(string kind, bool includeExecution) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var agent = includeExecution ? ",\"agentExecution\":{\"provider\":{\"appId\":\"native\",\"installationId\":\"install\",\"key\":\"default\"},\"sessionId\":\"" + Guid.NewGuid() + "\",\"runId\":\"" + Guid.NewGuid() + "\"}" : "";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(
                "{\"version\":2,\"userId\":\"owner\",\"hostRole\":\"host.admin\",\"principalId\":\"original\",\"kind\":\"" + kind + "\",\"key\":\"default\",\"operation\":\"session.workflow\",\"resourceIds\":[]" + agent + "}", Encoding.UTF8, "application/json") });
        }
    }

    private sealed class WorkspaceHandler : HttpMessageHandler
    {
        internal string Body = "";
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("http://core.test/api/internal/apps/executor/task-workspace", request.RequestUri!.AbsoluteUri);
            Assert.Equal("Bearer executor-service", request.Headers.Authorization!.ToString());
            Assert.False(request.Headers.Contains("X-Hosty-User-Token"));
            Body = await request.Content!.ReadAsStringAsync(ct);
            return new(HttpStatusCode.OK) { Content = new StringContent("{\"state\":\"idle\",\"stopRequested\":false}", Encoding.UTF8, "application/json") };
        }
    }

    private sealed class DispatchHandler : HttpMessageHandler
    {
        internal List<string> Bodies = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("http://core.test/api/internal/apps/task.source/task-dispatch", request.RequestUri!.AbsoluteUri);
            Assert.Equal("Bearer source-service", request.Headers.Authorization!.ToString());
            Assert.False(request.Headers.Contains("X-Hosty-User-Token"));
            Bodies.Add(await request.Content!.ReadAsStringAsync(ct));
            var value = Bodies.Count == 1 ? """{"options":[],"defaultId":null}"""
                : """{"executionId":"execution-one","revision":1,"state":"running","stopConfirmed":false,"createdAt":"now","updatedAt":"now"}""";
            return new(HttpStatusCode.OK) { Content = new StringContent(value, Encoding.UTF8, "application/json") };
        }
    }
    [Theory]
    [InlineData("work", true, null, null)]
    [InlineData("personal", false, null, null)]
    [InlineData("work", true, "nl-nl", "nl-NL")]
    public async Task StreamsOnlyFromTheSelectedImplementation(string issuedId, bool matches, string? targetLanguage, string? expectedLanguage)
    {
        using var handler = new SynthesisHandler(issuedId, expectedLanguage);
        using var http = new HttpClient(handler);
        var client = new HostyProviderClient(http, new() { AppId = "reader", CoreOrigin = "http://core.test", ServiceToken = "private-service" });
        var provider = new HostyProvider("voice", "Voice · Work", "text-to-speech", "default", 1, [], null, true, "install") { ImplementationId = "work" };
        if (matches)
        {
            using var response = targetLanguage is null
                ? await client.SynthesizeAsync(provider, "Москва")
                : await client.SynthesizeAsync(provider, "Москва", targetLanguage, default);
            Assert.Equal(new byte[] { 1, 2 }, await response.Content.ReadAsByteArrayAsync());
            Assert.Equal(2, handler.Calls);
        }
        else
        {
            var error = await Assert.ThrowsAsync<HostyProviderException>(() => client.SynthesizeAsync(provider, "Москва"));
            Assert.Equal("provider_changed", error.Code);
            Assert.Equal(1, handler.Calls);
        }
    }

    private sealed class SynthesisHandler(string issuedId, string? expectedLanguage) : HttpMessageHandler
    {
        public int Calls { get; private set; }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            using var json = System.Text.Json.JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            if (request.RequestUri!.Host == "core.test")
            {
                Assert.Equal("install", json.RootElement.GetProperty("installationId").GetString());
                Assert.Equal("work", json.RootElement.GetProperty("implementationId").GetString());
                var reply = $$$"""{"token":"scoped","provider":{"appId":"voice","key":"default","kind":"text-to-speech","version":1,"url":"http://voice.test/v1","installationId":"install","implementationId":"{{{issuedId}}}"}}""";
                return new(HttpStatusCode.OK) { Content = new StringContent(reply, Encoding.UTF8, "application/json") };
            }
            Assert.Equal("http://voice.test/v1/speech", request.RequestUri.AbsoluteUri);
            Assert.Equal("Bearer scoped", request.Headers.Authorization!.ToString());
            Assert.Equal("Москва", json.RootElement.GetProperty("text").GetString());
            if (expectedLanguage is null)
                Assert.False(json.RootElement.TryGetProperty("targetLanguage", out _));
            else
                Assert.Equal(expectedLanguage, json.RootElement.GetProperty("targetLanguage").GetString());
            var audio = new ByteArrayContent([1, 2]);
            audio.Headers.ContentType = System.Net.Http.Headers.MediaTypeHeaderValue.Parse("audio/pcm;rate=24000");
            return new(HttpStatusCode.OK) { Content = audio };
        }
    }

    private sealed class Handler : HttpMessageHandler
    {
        public bool Denied { get; init; }
        public List<(string, string?)> Calls { get; } = [];
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Calls.Add((request.RequestUri!.Host, request.Headers.Authorization?.ToString()));
            var json = Denied ? """{"code":"app_permission_required","message":"Denied"}""" : Calls.Count == 1
                ? """{"token":"scoped","provider":{"appId":"speech","kind":"speech-to-text","key":"default","version":1,"url":"http://speech.test/api/speech/v1"}}"""
                : """{"text":"recognized"}""";
            return Task.FromResult(new HttpResponseMessage(Denied ? HttpStatusCode.Forbidden : HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        }
    }
}
