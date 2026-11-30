using System.Text.Json;
using HostySdk.App;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Haas.Hosty.TelemetryBackend;

internal static class IngressCleanupEndpoints
{
    private const string Role = "storage-maintenance";
    private const string Route = "/api/storage/v1";
    private const int MaximumBody = 16 * 1024;

    internal static void AddIngressCleanup(this IServiceCollection services, string? installation)
    {
        services.TryAddSingleton<IngressCleanup>();
        services.TryAddSingleton(new IngressCleanupInstallation(installation));
        services.AddHttpClient<HostyProviderClient>(http => http.Timeout = TimeSpan.FromSeconds(5));
    }

    internal static void MapIngressCleanup(this IEndpointRouteBuilder routes)
    {
        routes.MapPost(Route + "/preview", static (HttpRequest request, IngressCleanup owner,
            HostyProviderClient core, IngressCleanupInstallation installation, CancellationToken ct) =>
            HandleAsync("preview", request, owner, core, installation, ct));
        routes.MapPost(Route + "/apply", static (HttpRequest request, IngressCleanup owner,
            HostyProviderClient core, IngressCleanupInstallation installation, CancellationToken ct) =>
            HandleAsync("apply", request, owner, core, installation, ct));
    }

    private static async Task<IResult> HandleAsync(string operation, HttpRequest request, IngressCleanup owner,
        HostyProviderClient core, IngressCleanupInstallation installation, CancellationToken ct)
    {
        request.HttpContext.Response.Headers.CacheControl = "no-store";
        try
        {
            if (request.Headers.Authorization is not { Count: 1 } ||
                request.Headers.Authorization[0] is not { } bearer ||
                !bearer.StartsWith("Bearer hosty_provider.2.", StringComparison.Ordinal) ||
                bearer.Length > 16_384 || bearer.AsSpan(7).ContainsAny(' ', '\t', '\n') ||
                request.Headers.ContainsKey("Cookie") || request.QueryString.HasValue ||
                request.PathBase.HasValue || request.Path.Value != Route + "/" + operation || request.Method != "POST")
                throw new HostyProviderException("token_invalid", "An exact Core storage credential is required.", 401);
            if (!request.HasJsonContentType()) throw new HostyProviderException("unsupported_media_type", "Send application/json.", 415);
            var body = await ReadBoundedAsync(request, ct);
            var message = ReadCommand(body, operation);
            if (installation.Id is not { Length: > 0 } current || current != message.Installation)
                throw new HostyProviderException("storage_installation_changed", "Refresh the installed Telemetry service.", 409);

            // Core signs the operation relative to the reviewed interface URL. The exact
            // full HTTP request path was checked above before stripping the interface prefix.
            var input = new HostyMediatedProviderRequest(operation, "POST", "/" + operation, body);
            async Task<HostyMediatedProviderInvocation> Lookup(CancellationToken token)
                => await core.ValidateMediatedAsync(bearer[7..], Role, input, cancellationToken: token);
            var original = await Lookup(ct);
            ValidateActor(original);
            var binding = AcknowledgedIngress.Digest(JsonSerializer.SerializeToUtf8Bytes(
                new[] { current, IngressCleanup.GroupId, message.Mode, original.UserId, original.PrincipalId,
                    original.CallerAppId ?? "", original.CallerInstallation ?? "", original.ResourceIds[2] },
                IngressCleanupJson.Default.StringArray));

            async Task Authorize(CancellationToken token)
            {
                var renewed = await Lookup(token);
                ValidateActor(renewed);
                if (renewed.ResourceIds[2] != original.ResourceIds[2] || renewed.UserId != original.UserId ||
                    renewed.PrincipalId != original.PrincipalId || renewed.CallerAppId != original.CallerAppId ||
                    renewed.CallerInstallation != original.CallerInstallation) throw Denied();
            }

            return operation == "apply"
                ? Results.Json(await owner.ApplyAsync(binding, message.Plan!, message.RequestId!, Authorize, ct),
                    IngressCleanupJson.Default.IngressCleanupResult)
                : Results.Json(await owner.PreviewAsync(binding, Authorize, ct), IngressCleanupJson.Default.IngressCleanupPreview);

            void ValidateActor(HostyMediatedProviderInvocation actor)
            {
                if (actor.HostRole != "host.admin" || actor.ResourceIds is not [IngressCleanup.GroupId, var mode, var stamp] ||
                    mode != message.Mode || !IngressCleanup.Hex(stamp)) throw Denied();
            }
        }
        catch (HostyProviderException problem)
        {
            return Results.Json(new { code = problem.Code, message = problem.Message }, statusCode: problem.StatusCode);
        }
        catch (JsonException)
        {
            return Results.Json(new { code = "invalid_input", message = "Provide the exact storage command." }, statusCode: 400);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or Microsoft.Data.Sqlite.SqliteException ||
            error is OperationCanceledException && !ct.IsCancellationRequested)
        {
            var problem = IngressCleanup.Busy();
            return Results.Json(new { code = problem.Code, message = problem.Message }, statusCode: problem.StatusCode);
        }
    }

    private static HostyProviderException Denied()
        => new("permission_denied", "An administrator must select this exact installed storage group.", 403);

    private static async Task<ReadOnlyMemory<byte>> ReadBoundedAsync(HttpRequest request, CancellationToken ct)
    {
        var buffer = new byte[MaximumBody + 1];
        var offset = 0;
        while (offset < buffer.Length)
        {
            var read = await request.Body.ReadAsync(buffer.AsMemory(offset), ct);
            if (read == 0) return buffer.AsMemory(0, offset);
            offset += read;
        }
        throw new HostyProviderException("body_budget", "The storage command is too large.", 413);
    }

    private static CleanupCommand ReadCommand(ReadOnlyMemory<byte> raw, string operation)
    {
        using var document = JsonDocument.Parse(raw);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw IngressCleanup.Invalid("Provide the exact storage command.");
        var fields = operation == "apply" ? new[] { "groupId", "installationId", "mode", "planDigest", "requestId" }
            : ["groupId", "installationId", "mode"];
        if (!root.EnumerateObject().Select(field => field.Name).Order(StringComparer.Ordinal).SequenceEqual(fields) ||
            Text("groupId") != IngressCleanup.GroupId || Text("mode") is not ("cache" or "recoverable" or "optional") ||
            Text("installationId") is not { Length: > 0 } installation)
            throw IngressCleanup.Invalid("Choose this Telemetry storage group and cleanup mode.");
        var plan = Text("planDigest");
        var request = Text("requestId");
        if (operation == "apply" && (plan is null || request is null))
            throw IngressCleanup.Invalid("Provide the reviewed plan and request ID.");
        return new(installation, Text("mode")!, plan, request);

        string? Text(string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() : null;
    }

    private sealed record CleanupCommand(string Installation, string Mode, string? Plan, string? RequestId);
    internal sealed record IngressCleanupInstallation(string? Id);
}
