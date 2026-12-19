namespace Haas.Hosty.Core;

// Keep only the mapping and display projection between batches. Source records, permissions
// and provider observations are read afresh for each affected group.
internal sealed class WorkspaceSummaryStream(DevelopmentWorkspaceService workspaces, WorkspaceInspectionService inspection,
    string user, HashSet<string> requested, UserDirectoryStore users)
{
    private readonly Dictionary<string, string> membership = new(StringComparer.Ordinal);
    private readonly Dictionary<string, WorkspaceSummary?> previous = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DateTimeOffset> deadlines = new(StringComparer.Ordinal);
    private (string Id, string Revision, bool Expired)[] connections = [];

    internal async Task<Dictionary<string, WorkspaceSummary?>> RefreshAsync(HashSet<string> hints, DateTimeOffset now, CancellationToken ct)
    {
        using var scope = workspaces.ReadScope();
        await workspaces.RequireWorkspaceUserAsync(user, ct);
        var affected = deadlines.Where(pair => pair.Value <= now).Select(pair => pair.Key).ToHashSet(StringComparer.Ordinal);
        // A disconnect or expiry can invalidate even a merged PR without a workspace event.
        // Compare only local access metadata. Never retain credentials or trust this as a grant.
        var current = ((await users.ReadAsync(ct)).ProviderConnections ?? [])
            .Where(c => c.UserId == user && c.Status == "connected")
            .Select(c => (c.Id, c.Revision, Expired: c.ExpiresAt <= now)).ToArray();
        if (!connections.SequenceEqual(current))
        {
            affected.UnionWith(membership.Values);
            connections = current;
        }
        var records = new Dictionary<string, DevelopmentWorkspace>(StringComparer.Ordinal);
        if (hints.Contains("*"))
        {
            membership.Clear();
            affected.UnionWith(requested);
            await foreach (var tree in workspaces.EnumerateRecordsAsync(null, true, ct))
                if (requested.Contains(tree.WorkspaceId))
                {
                    membership[tree.Id] = tree.WorkspaceId;
                    records[tree.Id] = tree;
                }
        }
        else
        {
            foreach (var id in hints)
            {
                if (membership.Remove(id, out var old)) affected.Add(old);
                try
                {
                    var tree = await workspaces.Read(id, null, ct);
                    if (!requested.Contains(tree.WorkspaceId)) continue;
                    membership[id] = tree.WorkspaceId;
                    affected.Add(tree.WorkspaceId);
                    records[id] = tree;
                }
                catch (AppLifecycleException ex) when (ex.Code == "workspace_not_found") { }
            }
            foreach (var (id, workspace) in membership)
                if (affected.Contains(workspace) && !records.ContainsKey(id))
                    records[id] = await workspaces.Read(id, null, ct);
        }

        var groups = records.Values.ToLookup(tree => tree.WorkspaceId);
        var delta = new Dictionary<string, WorkspaceSummary?>();
        foreach (var id in affected)
        {
            var group = groups[id].ToArray();
            deadlines.Remove(id);
            WorkspaceSummary? summary = null;
            if (group.Length > 0)
            {
                var result = await inspection.SummarizeAsync(group, user, ct);
                summary = result.Summary;
                if (result.Expires is { } expires) deadlines[id] = expires;
            }
            if (!previous.TryGetValue(id, out var last) || last != summary)
                delta[id] = previous[id] = summary;
        }
        return delta;
    }

    internal static async Task<IResult> RunAsync(string appId, WorkspaceSummaryRequest input, HttpRequest request,
        HttpResponse response, WorkspaceInspectionAuthorization auth, WorkspaceInspectionService inspection,
        DevelopmentWorkspaceService workspaces, UserDirectoryStore users, CoreEventHub events, IClock clock,
        IHostApplicationLifetime lifetime, CancellationToken ct)
    {
        using var stopping = CancellationTokenSource.CreateLinkedTokenSource(ct, lifetime.ApplicationStopping);
        ct = stopping.Token;
        try
        {
            var user = await auth.RequireAsync(request, appId, ct);
            if (input.WorkspaceIds is not { Length: > 0 and <= 1024 } ids ||
                ids.Any(id => id is not { Length: 64 } || !id.All(char.IsAsciiHexDigitLower)))
                return CoreJson.Json(new ErrorResponse("workspace_scope_invalid", "Supply up to 1024 workspace IDs."), 400);
            using var subscription = events.Subscribe(user, false, workspaces: true);
            var summaries = new WorkspaceSummaryStream(workspaces, inspection, user, ids.ToHashSet(StringComparer.Ordinal), users);
            response.ContentType = "text/event-stream";
            response.Headers["X-Accel-Buffering"] = "no";
            long dropped = 0;
            var hints = new HashSet<string>(StringComparer.Ordinal) { "*" };
            while (!ct.IsCancellationRequested)
            {
                var delta = await summaries.RefreshAsync(hints, clock.UtcNow, ct);
                if (delta.Count > 0) await response.WriteAsync($"data: {CoreJson.Text(delta)}\n\n", ct);
                else await response.WriteAsync(": keep-alive\n\n", ct);
                await response.Body.FlushAsync(ct);

                hints.Clear();
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeout.CancelAfter(TimeSpan.FromSeconds(20));
                try
                {
                    if (!await subscription.Reader.WaitToReadAsync(timeout.Token)) break;
                    await Task.Delay(150, ct);
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
                while (subscription.Reader.TryRead(out var entry))
                    if (entry.Name == CoreEventHub.WorkspaceChanged) hints.Add(entry.Data);
                var currentDropped = subscription.Dropped;
                if (currentDropped != dropped) hints.Add("*");
                dropped = currentDropped;
                if (await auth.RequireAsync(request, appId, ct) != user) break;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (AppIdentityException ex)
        {
            if (!response.HasStarted) return CoreJson.Json(new ErrorResponse(ex.Code, ex.Message), AuthEndpoints.MapIdentityErrorStatus(ex.Code));
        }
        catch (AppLifecycleException ex)
        {
            if (!response.HasStarted) return CoreJson.Json(new ErrorResponse(ex.Code, ex.Message), 403);
        }
        return Results.Empty;
    }
}
