using HostySdk.App;
using Haas.Hosty.TelemetryBackend;
using Haas.Hosty.TelemetryBackend.Query;

// Hosty telemetry backend (observability Phase 2). Ingests from the otelcol collector (Prometheus
// scrape + file sinks on the shared volume) into an embedded SQLite store and serves a query API that
// mirrors the shapes Core used to serve (appId-keyed; Core's read proxy adds display names).
//
// SECURITY (docs/features/telemetry-mcp/feature.md). Reading is authenticated: every route below
// accepts the app's own identity or a legacy delegated token verified with Core's public key.
// The MCP route separately validates scoped and assistant MCP credentials online through the SDK;
// those credentials never grant access to the ordinary query API.
//
// Writing is deliberately open to any installed app, and is confined by the network rather than by a
// credential: the OTLP port binds loopback and containers reach the collector over hosty-telemetry-net,
// so nothing off-host can inject spans attributed to a hosty.app.id. That confinement is the security
// property — do not publish the ingest port to 0.0.0.0 again without replacing it with something.
var options = TelemetryBackendOptions.FromEnvironment();

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.ConfigureKestrel(kestrel =>
{
    if (Environment.GetEnvironmentVariable("HOSTY_TELEMETRY_BIND_LOOPBACK") == "1")
        kestrel.ListenLocalhost(options.QueryPort);
    else
        kestrel.ListenAnyIP(options.QueryPort);
});
builder.Services.AddSingleton(options);
builder.Services.AddHostyScopedTokens(HostyAppOptions.FromConfiguration(builder.Configuration, "hosty.telemetry"));
builder.Services.AddSingleton<TelemetryMcpAuth>();
builder.Services.AddSingleton<SqliteTelemetryStore>();
builder.Services.AddSingleton<TelemetryQueryService>();
builder.Services.AddSingleton(new TelemetryCallerAuth(
    Environment.GetEnvironmentVariable("HOSTY_DELEGATED_TOKEN_PUBLIC_KEY"),
    Environment.GetEnvironmentVariable("HOSTY_APP_ID") ?? "hosty.telemetry"));
builder.Services.AddHostedService<TelemetryIngestService>();
builder.Services.AddIngressCleanup(Environment.GetEnvironmentVariable("HOSTY_APP_INSTALLATION_ID"));

var app = builder.Build();
app.MapIngressCleanup();

// Warm the store eagerly so schema init failures surface at startup, not on first query.
app.Services.GetRequiredService<SqliteTelemetryStore>();

// Liveness probe for the runtime (and a trivial reachability check for Core). Deliberately outside
// the gate below: a health check that needed a credential would make an unauthenticated backend look
// dead rather than look closed, and Core polls this to decide whether the app is up.
app.MapGet("/healthz", () => Results.Ok(new HealthResponse("ok")));

// The ordinary query API gate. Applied as a filter rather than repeated per route so a route added
// later is closed by default — the failure of the per-route style is the endpoint someone forgets.
var read = app.MapGroup("/api").AddEndpointFilter(async (context, next) =>
{
    var auth = context.HttpContext.RequestServices.GetRequiredService<TelemetryCallerAuth>();
    if (auth.Authenticate(context.HttpContext.Request.Headers.Authorization.ToString()) is null)
    {
        return (object?)Results.Json(
            new
            {
                code = auth.Configured ? "telemetry_unauthorized" : "telemetry_auth_unconfigured",
                message = auth.Configured
                    ? "Telemetry reads require a token Hosty Core signed for this app."
                    : "This telemetry backend received no verification key from Hosty Core, so it cannot "
                        + "authenticate anyone and refuses every read. Restart the app through Core.",
            },
            statusCode: StatusCodes.Status401Unauthorized);
    }

    return await next(context);
});

// Per-app metric series over the resolved range.
read.MapGet("/apps/{appId}/metrics", (string appId, int? range, TelemetryQueryService query)
    => Results.Ok(query.GetMetrics(appId, range)));

// Per-app OTLP structured logs (distinct from console `docker logs`, which stays in Core).
read.MapGet("/apps/{appId}/otlp-logs", (string appId, int? range, int? severity, int? limit, TelemetryQueryService query)
    => Results.Ok(query.GetOtlpLogs(appId, range, severity, limit)));

// Cross-resource OTLP logs merged across apps.
read.MapGet("/observability/logs", (int? range, int? severity, int? limit, string? apps, string? q, string? callerAppId, string? traceId, TelemetryQueryService query)
    => Results.Ok(query.GetFleetLogs(range, severity, limit, ParseAppFilter(apps), q, callerAppId, traceId)));

// Cross-resource trace summaries merged across apps.
read.MapGet("/observability/traces", (int? range, int? limit, string? apps, string? q, string? callerAppId, TelemetryQueryService query)
    => Results.Ok(query.GetFleetTraces(range, limit, ParseAppFilter(apps), q, callerAppId)));

// One trace's spans merged across apps.
read.MapGet("/observability/traces/{traceId}", (string traceId, TelemetryQueryService query)
    => Results.Ok(query.GetTrace(traceId)));

// MCP-only credentials are deliberately accepted on this route, outside the ordinary API gate.
app.MapPost("/api/mcp", async (HttpRequest request, TelemetryQueryService query, TelemetryMcpAuth auth) =>
{
    var body = await System.Text.Json.Nodes.JsonNode.ParseAsync(request.Body, cancellationToken: request.HttpContext.RequestAborted);
    var tool = body?["method"]?.GetValue<string>() == "tools/call"
        ? body?["params"]?["name"]?.GetValue<string>() : null;
    var refusal = await auth.AuthorizeAsync(request.Headers.Authorization.ToString(), tool, request.HttpContext.RequestAborted);
    return refusal ?? TelemetryMcpEndpoint.Handle(body, query);
});

app.MapTelemetryRetention();
app.Run();

static IReadOnlyCollection<string>? ParseAppFilter(string? apps)
{
    if (string.IsNullOrWhiteSpace(apps))
    {
        return null;
    }

    var ids = apps
        .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
        .Distinct(StringComparer.Ordinal)
        .ToArray();
    return ids.Length > 0 ? ids : null;
}

namespace Haas.Hosty.TelemetryBackend
{
    internal sealed record HealthResponse(string Status);
}
