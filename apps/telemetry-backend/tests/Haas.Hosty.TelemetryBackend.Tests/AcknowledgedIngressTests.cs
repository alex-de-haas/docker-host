using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Haas.Hosty.TelemetryBackend;
using HostySdk.App;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace Haas.Hosty.TelemetryBackend.Tests;

public sealed class AcknowledgedIngressTests
{
    private const string AppId = "fixture.telemetry";
    private const string TraceId = "11111111111111111111111111111111";
    private static bool Supported => OperatingSystem.IsLinux() || OperatingSystem.IsMacOS();
    private static Task Allow(CancellationToken _) => Task.CompletedTask;

    [Theory]
    [InlineData("-size.jsonl")]
    [InlineData(".jsonl")]
    public async Task PreviewAndApply_RemoveOnlyCompleteDurablyConsumedRotations_AndReplayAfterRestart(string suffix)
    {
        if (!Supported) return;
        using var data = new Fixture();
        data.Write("logs", Log("original"));
        data.Write("traces", Trace());
        data.Tail("logs");
        data.Tail("traces");
        Assert.Equal(0, (await data.Cleanup.PreviewAsync("operator", Allow, default)).EligibleFiles);
        Assert.Equal("original", Assert.Single(data.Store.QueryOtlpLogs(AppId, 0, null, 20)).Body);
        Assert.Single(data.Store.QueryTraceSpans(TraceId));

        var log = data.Rotate("logs", suffix);
        var trace = data.Rotate("traces", suffix);
        data.Restart();
        // The replacement exceeds the previous file's offset before the next poll.
        data.Write("logs", Log("replacement-first") + Log("replacement-second"));
        data.Tail("logs");
        data.Tail("logs");
        Assert.Equal(3, data.Store.QueryOtlpLogs(AppId, 0, null, 20).Count);
        var plan = await data.Cleanup.PreviewAsync("operator", Allow, default);
        var bytes = new FileInfo(log).Length + new FileInfo(trace).Length;
        Assert.Equal(2, plan.EligibleFiles);
        Assert.Equal(bytes, plan.EligibleBytes);
        var request = Guid.NewGuid().ToString("D");
        var result = await data.Cleanup.ApplyAsync("operator", plan.PlanDigest, request, Allow, default);
        Assert.Equal(new IngressCleanupResult("consumed-ingress", request, bytes, 2, 0), result);
        Assert.False(File.Exists(trace));
        Assert.False(File.Exists(log));
        Assert.True(File.Exists(data.Active("logs")));

        File.WriteAllText(log, "replacement at reviewed name");
        data.Restart();
        Assert.Equal(result, await data.Cleanup.ApplyAsync("operator", plan.PlanDigest, request, Allow, default));
        Assert.Equal("replacement at reviewed name", File.ReadAllText(log));
        Assert.Equal(3, data.Store.QueryOtlpLogs(AppId, 0, null, 20).Count);
        Assert.Single(data.Store.QueryTraceSpans(TraceId));
    }

    [Theory]
    [InlineData("legacy-offset")]
    [InlineData("malformed")]
    [InlineData("unacknowledged-suffix")]
    public async Task Preview_DefersAFileWithoutCompleteAcknowledgment(string condition)
    {
        if (!Supported) return;
        using var data = new Fixture();
        var complete = Log("valid");
        if (condition == "legacy-offset")
        {
            data.Store.SaveTailOffset("logs", Encoding.UTF8.GetByteCount(complete));
            data.Write("logs", complete + Log("still ingested through legacy offset"));
        }
        else data.Write("logs", complete + (condition == "malformed" ? "}\n" : ""));
        data.Tail("logs");
        Assert.Single(data.Store.QueryOtlpLogs(AppId, 0, null, 20));
        if (condition == "unacknowledged-suffix")
            File.AppendAllText(data.Active("logs"), Log("not yet ingested"));
        var old = data.Rotate("logs");
        var unknown = Path.Combine(Path.GetDirectoryName(old)!, "logs.old");
        File.WriteAllText(unknown, complete);

        var plan = await data.Cleanup.PreviewAsync("operator", Allow, default);

        Assert.Equal(0, plan.EligibleFiles);
        Assert.True(File.Exists(old));
        Assert.True(File.Exists(unknown));
    }

    [Fact]
    public async Task Preview_PreservesAValidEnvelopeContainingASpanDroppedByTheStore()
    {
        if (!Supported) return;
        using var data = new Fixture();
        var valid = Trace();
        data.Write("traces", valid + valid.Replace(TraceId, new string(' ', TraceId.Length), StringComparison.Ordinal));
        data.Tail("traces");
        Assert.Single(data.Store.QueryTraceSpans(TraceId));
        var rotated = data.Rotate("traces");

        Assert.Equal(0, (await data.Cleanup.PreviewAsync("operator", Allow, default)).EligibleFiles);
        Assert.True(File.Exists(rotated));
    }

    [Theory]
    [InlineData("-time.jsonl")]
    [InlineData("-size.jsonl.gz")]
    [InlineData("-other.jsonl")]
    public async Task Preview_PreservesUnconfiguredRotationNamesEvenWhenBytesAreAcknowledged(string suffix)
    {
        if (!Supported) return;
        using var data = new Fixture();
        data.Write("logs", Log("acknowledged"));
        data.Tail("logs");
        Assert.Single(data.Store.QueryOtlpLogs(AppId, 0, null, 20));
        var rotated = data.Rotate("logs", suffix);

        Assert.Equal(0, (await data.Cleanup.PreviewAsync("operator", Allow, default)).EligibleFiles);
        Assert.True(File.Exists(rotated));
    }

    [Fact]
    public async Task Apply_PreservesAnAliasInstalledAfterReview_AndDoesNotFollowIt()
    {
        if (!Supported) return;
        using var data = new Fixture();
        data.Write("logs", Log("original"));
        data.Tail("logs");
        var target = data.Rotate("logs");
        var plan = await data.Cleanup.PreviewAsync("operator", Allow, default);
        Assert.Equal(1, plan.EligibleFiles);
        var external = Path.Combine(data.Root, "outside.txt");
        File.Move(target, external);
        File.CreateSymbolicLink(target, external);

        var result = await data.Cleanup.ApplyAsync("operator", plan.PlanDigest, Guid.NewGuid().ToString("D"), Allow, default);

        Assert.Equal(0, result.RemovedFiles);
        Assert.Equal(1, result.SkippedFiles);
        Assert.True(File.Exists(target));
        Assert.Contains("original", File.ReadAllText(external));
    }

    [Fact]
    public async Task Apply_RecoversDurableDetachedWork_AndPreservesNewRotations()
    {
        if (!Supported) return;
        using var data = new Fixture();
        data.Write("logs", Log("original"));
        data.Tail("logs");
        var target = data.Rotate("logs");
        var original = await data.Cleanup.PreviewAsync("operator", Allow, default);
        var request = Guid.NewGuid().ToString("D");
        var calls = 0;
        await Assert.ThrowsAsync<InvalidOperationException>(() => data.Cleanup.ApplyAsync("operator", original.PlanDigest, request,
            _ => ++calls == 4 ? throw new InvalidOperationException("interrupted before reap") : Task.CompletedTask, default));
        Assert.False(File.Exists(target));
        Assert.Single(Directory.GetFiles(Path.GetDirectoryName(target)!, ".hosty-ingress-*"));
        File.WriteAllText(target, "new rotation");
        data.Restart();

        var complete = await data.Cleanup.ApplyAsync("operator", original.PlanDigest, request, Allow, default);

        Assert.Equal(1, complete.RemovedFiles);
        Assert.Equal("new rotation", File.ReadAllText(target));
        Assert.Empty(Directory.GetFiles(Path.GetDirectoryName(target)!, ".hosty-ingress-*"));
    }

    [Fact]
    public async Task OwnerRoute_RequiresExactCoreAdministratorAndCurrentInstallation()
    {
        if (!Supported) return;
        using var data = new Fixture();
        data.Write("logs", Log("original"));
        data.Tail("logs");
        var target = data.Rotate("logs");
        using var transport = new CoreProof();
        using var core = new HttpClient(transport);
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(data.Options);
        builder.Services.AddSingleton(data.Store);
        builder.Services.AddIngressCleanup("installed");
        builder.Services.AddSingleton(new HostyProviderClient(core, new HostyAppOptions
        { AppId = "hosty.telemetry", ServiceToken = "fixture", CoreOrigin = "http://core.invalid" }));
        await using var app = builder.Build();
        app.MapIngressCleanup();
        await app.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(Assert.Single(app.Urls)) };
        const string preview = """{"groupId":"consumed-ingress","installationId":"installed","mode":"cache"}""";

        using var direct = await Send("preview", preview, "hosty_provider.1.ordinary");
        Assert.Equal(HttpStatusCode.Unauthorized, direct.StatusCode);
        transport.Role = "host.user";
        using var denied = await Send("preview", preview);
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        transport.Role = "host.admin";
        using var stale = await Send("preview", preview.Replace("installed", "old-install", StringComparison.Ordinal));
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        using var review = await Send("preview", preview);
        Assert.Equal(HttpStatusCode.OK, review.StatusCode);
        using var plan = JsonDocument.Parse(await review.Content.ReadAsStringAsync());
        Assert.Equal(1, plan.RootElement.GetProperty("eligibleFiles").GetInt32());
        var command = JsonSerializer.Serialize(new { groupId = IngressCleanup.GroupId, installationId = "installed", mode = "cache",
            planDigest = plan.RootElement.GetProperty("planDigest").GetString(), requestId = Guid.NewGuid().ToString("D") });
        using var applied = await Send("apply", command);
        Assert.Equal(HttpStatusCode.OK, applied.StatusCode);
        using var replay = await Send("apply", command);
        Assert.Equal(await applied.Content.ReadAsStringAsync(), await replay.Content.ReadAsStringAsync());
        Assert.False(File.Exists(target));

        async Task<HttpResponseMessage> Send(string operation, string body, string token = "hosty_provider.2.fixture")
        {
            transport.Operation = operation;
            transport.ExpectedDigest = AcknowledgedIngress.Digest(Encoding.UTF8.GetBytes(body));
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/storage/v1/" + operation)
            { Content = new StringContent(body, Encoding.UTF8, "application/json") };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            return await http.SendAsync(request);
        }
    }

    private static object Resource() => new { attributes = new[] { new { key = "hosty.app.id", value = new { stringValue = AppId } } } };
    private static string Nanos() => (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 1_000_000L).ToString(System.Globalization.CultureInfo.InvariantCulture);

    private static string Log(string message) => JsonSerializer.Serialize(new
    {
        resourceLogs = new[] { new { resource = Resource(),
            scopeLogs = new[] { new { logRecords = new[] { new { timeUnixNano = Nanos(), body = new { stringValue = message } } } } } } }
    }) + "\n";

    private static string Trace() => JsonSerializer.Serialize(new
    {
        resourceSpans = new[] { new { resource = Resource(),
            scopeSpans = new[] { new { spans = new[] { new { traceId = TraceId, spanId = "1212121212121212", startTimeUnixNano = Nanos() } } } } } }
    }) + "\n";

    private sealed class Fixture : IDisposable
    {
        private readonly DirectoryInfo directory = Directory.CreateTempSubdirectory("hosty-acknowledged-ingress-");
        internal string Root => directory.FullName;
        internal TelemetryBackendOptions Options { get; }
        internal SqliteTelemetryStore Store { get; private set; }
        internal IngressCleanup Cleanup => new(Options, Store);

        internal Fixture()
        {
            Options = new() { ManagedIngressRoot = Root, DatabasePath = Path.Combine(Root, "store", "telemetry.db"),
                LogsFilePath = Active("logs"), TracesFilePath = Active("traces") };
            Store = new(Options);
        }

        internal void Restart() { Store.Dispose(); Store = new(Options); }
        internal string Active(string signal) => Path.Combine(Root, "otlp-" + signal, signal + ".jsonl");

        internal void Write(string signal, string content)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Active(signal))!);
            File.WriteAllText(Active(signal), content);
        }

        internal string Rotate(string signal, string suffix = "-size.jsonl")
        {
            var target = Path.Combine(Path.GetDirectoryName(Active(signal))!, signal + "-2026-11-30T05-02-14.173" + suffix);
            File.Move(Active(signal), target);
            return target;
        }

        internal void Tail(string signal) => Assert.True(new AcknowledgedIngress(Options, Store).Tail(signal, DateTimeOffset.UtcNow, default));
        public void Dispose() { Store.Dispose(); directory.Delete(recursive: true); }
    }

    private sealed class CoreProof : HttpMessageHandler
    {
        internal string Role { get; set; } = "host.admin";
        internal string Operation { get; set; } = "";
        internal string ExpectedDigest { get; set; } = "";
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("/api/internal/apps/hosty.telemetry/provider/introspect-v2", request.RequestUri!.AbsolutePath);
            using var body = JsonDocument.Parse(await request.Content!.ReadAsByteArrayAsync(ct));
            Assert.Equal(Operation, body.RootElement.GetProperty("operation").GetString());
            Assert.Equal("/" + Operation, body.RootElement.GetProperty("path").GetString());
            Assert.Contains(ExpectedDigest, body.RootElement.GetRawText(), StringComparison.Ordinal);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new { version = 2, userId = "user", hostRole = Role,
                    principalId = "principal", kind = "storage-maintenance", key = "default", operation = Operation,
                    resourceIds = new[] { IngressCleanup.GroupId, "cache", new string('a', 64) } }), Encoding.UTF8, "application/json")
            };
        }
    }
}
