using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Cors;

namespace Haas.Hosty.Core;

// An app with Decisions access can answer ordinary questions. Only a trusted browser
// confirmation may release this specific pending call. Its arguments stay in memory.
internal sealed class McpInvocationApproval(NotificationService notifications, CorePublicOriginResolver origins,
    IClock clock, UserDirectoryStore users, AppRegistryStore apps, ILogger<McpInvocationApproval> logger)
{
    private const string Prefix = "/install/confirm/mcp/";
    private static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(2);
    private readonly object gate = new();
    private readonly Dictionary<string, Pending> pending = new(StringComparer.Ordinal);

    private sealed record Pending(string UserId, string Consumer, string Target, string Key, string Name,
        string Arguments, DateTimeOffset ExpiresAt)
    {
        internal TaskCompletionSource<bool> Decision { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal string? Session { get; set; }
        internal string? Nonce { get; set; }
    }

    internal async Task RequireApprovalAsync(string userId, string consumerId, string targetId, string key,
        string name, JsonElement arguments, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (arguments.ValueKind != JsonValueKind.Object || arguments.GetRawText().Length > 16_384)
            throw Denied("The complete tool arguments must fit in the confirmation page.");
        var json = CoreJson.Text(arguments);
        if (json.Length > 16_384) throw Denied("Tool arguments are too large for safe confirmation.");
        var id = Guid.NewGuid().ToString("N");
        var noticeKey = "mcp-call:" + id;
        var call = new Pending(userId, consumerId, targetId, key, name, json, clock.UtcNow.Add(Lifetime));
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(Lifetime);
        lock (gate)
        {
            if (pending.Count >= 256 || pending.Values.Count(item => item.UserId == userId) >= 32)
                throw Denied("Too many pending MCP confirmations.");
            pending.Add(id, call);
        }
        try
        {
            var notice = await notifications.PublishAsync(new CoreScope(), userId, NotificationService.AudienceUser,
                "warning", "Review an MCP tool call", $"{consumerId} wants to call {targetId} / {name}. Review within two minutes.",
                origins.Effective.TrimEnd('/') + Prefix + id, noticeKey, deadline.Token);
            if (notice.RecipientCount != 1 || !await call.Decision.Task.WaitAsync(deadline.Token) || clock.UtcNow >= call.ExpiresAt)
                throw Denied("The MCP tool call was not approved.");
            deadline.Token.ThrowIfCancellationRequested();
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        { throw Denied("The MCP confirmation expired."); }
        finally
        {
            lock (gate) pending.Remove(id);
            // Cancelled and expired prompts should not remain actionable in the Shell inbox.
            using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            try { await notifications.PurgeByDedupePrefixAsync([noticeKey], cleanup.Token); }
            catch (Exception ex) { logger.LogWarning(ex, "Unable to remove a completed MCP confirmation notification."); }
        }
        ct.ThrowIfCancellationRequested();
    }

    private static AppIdentityException Denied(string message) => new("permission_denied", message);

    internal static bool IsConfirmationPath(ReadOnlySpan<char> path)
        => path.StartsWith(Prefix, StringComparison.Ordinal) && path.Length == Prefix.Length + 32 &&
           path[Prefix.Length..].IndexOfAnyExcept("0123456789abcdef") < 0;

    internal static void Map(WebApplication app)
    {
        app.MapGet(Prefix + "{id}", (string id, HttpContext ctx, McpInvocationApproval service) => service.Handle(id, ctx, false))
            .WithMetadata(new DisableCorsAttribute());
        app.MapPost(Prefix + "{id}", (string id, HttpContext ctx, McpInvocationApproval service) => service.Handle(id, ctx, true))
            .WithMetadata(new DisableCorsAttribute());
    }

    private async Task<IResult> Handle(string id, HttpContext ctx, bool submit)
    {
        InstallationApprovalEndpoints.ProtectPage(ctx.Response);
        var request = ctx.Request;
        var ct = ctx.RequestAborted;
        if (!IsConfirmationPath(Prefix + id) ||
            !(submit ? InstallationApprovalEndpoints.IsSameOriginDecision(request) : InstallationApprovalEndpoints.IsPageNavigation(request)) ||
            !await InstallationApprovalEndpoints.HasIsolatedCookieHostAsync(request, apps, ct))
            return Results.StatusCode(403);
        var form = submit ? await request.ReadFormAsync(ct) : null;
        var actor = await InstallationApprovalEndpoints.BrowserActorAsync(request, users, clock, ct);
        if (actor is null) return submit ? Results.StatusCode(403) : Results.Redirect("/login?returnTo=" + Uri.EscapeDataString(Prefix + id));
        var session = CoreSessionAuthorization.ReadSessionId(request)!;
        lock (gate)
        {
            if (!pending.TryGetValue(id, out var call) || call.Decision.Task.IsCompleted || clock.UtcNow >= call.ExpiresAt)
                return Results.Text("This tool call is no longer waiting for confirmation.", statusCode: 410);
            if (call.UserId != actor.Id || call.Target == AgentMcpDirectory.CoreId && !AppAccessPolicy.IsAdmin(actor))
                return Results.StatusCode(403);
            if (form is null)
            {
                call.Session = session;
                call.Nonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
                return Results.Content(Render(call), "text/html");
            }
            if (call.Session != session || call.Nonce is null ||
                !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(call.Nonce), Encoding.UTF8.GetBytes(form["nonce"].ToString())))
                return Results.StatusCode(403);
            var allow = form["decision"] == "approve";
            call.Decision.SetResult(allow);
            return Results.Text(allow ? "Tool call approved once. You can close this page." : "Tool call denied. You can close this page.");
        }
    }

    private static string Render(Pending call) => CoreBrowserPages.Approval(
        "Review an MCP tool call", call.Name, $"{call.Target} / {call.Key}", call.Consumer, $$"""
            <h2>Arguments</h2><pre>{{WebUtility.HtmlEncode(call.Arguments)}}</pre>
            <p>Approve only if you trust this operation and its arguments. The tool will still ask next time.</p>
            <form method="post"><input type="hidden" name="nonce" value="{{call.Nonce}}">
            <div class="actions"><button type="submit" name="decision" value="deny">Deny</button>
            <button type="submit" class="primary" name="decision" value="approve">Allow once</button></div></form>
            """, "pre { white-space: pre-wrap; overflow-wrap: anywhere; }");
}
