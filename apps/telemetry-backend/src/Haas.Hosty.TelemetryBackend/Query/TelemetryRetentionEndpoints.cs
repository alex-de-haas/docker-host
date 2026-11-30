namespace Haas.Hosty.TelemetryBackend.Query;

internal static class TelemetryRetentionEndpoints
{
    public static void MapTelemetryRetention(this WebApplication app)
    {
        var group = app.MapGroup("/api/retention").AddEndpointFilter(async (context, next) =>
        {
            var http = context.HttpContext;
            var auth = http.RequestServices.GetRequiredService<TelemetryCallerAuth>();
            if (auth.Authenticate(http.Request.Headers.Authorization.ToString()) is not { IsApp: true })
                return Results.Unauthorized();
            var actor = http.Request.Headers["X-Hosty-Telemetry-Actor"].ToString();
            if (string.IsNullOrWhiteSpace(actor) || actor.Length > 200) return Results.StatusCode(StatusCodes.Status403Forbidden);
            try { return await next(context); }
            catch (ArgumentException ex) { return Results.BadRequest(new { message = ex.Message }); }
            catch (RetentionConflictException)
            {
                return Results.Conflict(new { message = "The retention review expired or the settings changed. Refresh and review again." });
            }
        });

        group.MapGet("", (SqliteTelemetryStore store) => store.GetRetention());
        group.MapPost("/preview", (HttpRequest request, RetentionDraft draft, SqliteTelemetryStore store) =>
            store.PreviewRetention(request.Headers["X-Hosty-Telemetry-Actor"].ToString(), draft, DateTimeOffset.UtcNow));
        group.MapPost("/apply", (HttpRequest request, RetentionConfirmation confirmation, SqliteTelemetryStore store) =>
            store.ConfirmRetention(request.Headers["X-Hosty-Telemetry-Actor"].ToString(), confirmation.ReviewId, DateTimeOffset.UtcNow));
    }
}
