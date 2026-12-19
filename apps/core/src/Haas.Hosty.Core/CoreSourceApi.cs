using System.Text.Json;
using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

internal sealed record CanonicalWorkspacePrepare(string RequestId, string TaskId, string AppId = "", string LeaseId = "",
    string Name = "", string? TargetBranch = null, string? NavigationPath = null,
    Dictionary<string, string>? SourceConnections = null, WorkspaceSourceTarget? Target = null, string? WorkspaceId = null);
internal sealed record CoreWorkspaceQuery(string? TaskId = null, bool IncludeReleased = true, string? WorkflowState = null, bool? HasCore = null, bool Summary = false);
internal sealed record WorkspaceListPage(int Limit, string? Cursor, string? AppId, string? WorkspaceId);
internal sealed record WorkspaceSummaryRow(string Id, string WorkspaceId, string? Name, string Branch, string State,
    bool HasCore, string[] AppIds, string? WorkflowState, DateTimeOffset? CompletedAt,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] int AdditionalAppCount = 0,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? StandaloneRepository = null);
internal sealed record WorkspaceSummaryList(WorkspaceSummaryRow[] Workspaces, WorkspacePermissions Permissions,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? NextCursor = null);

// Allocation context is opaque client metadata. A chat, agent runner or first-party app is not
// required. Legacy session routes retain their filters; these routes address the Core collection.
internal static class CoreSourceApi
{
    private const string Root = "/api/workspaces/v1";
    internal static async Task<ExternalWorkspaceMcpCaller> Caller(HttpRequest request, CoreCapabilityAuthorization authorization, CancellationToken ct, WorkspaceSourceTarget? target = null)
    {
        var caller = await authorization.RequireAsync(request, [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces],
            [CoreAppPermissions.Sources], ct);
        if (target?.Authority is { } required) caller.Require(required.Scope, required.Permission);
        return new(caller.User.Id, caller.PrincipalId, caller.App?.DisplayName ?? "Core workspace client", caller.App, caller.Authority);
    }
    internal static async Task<WorkspaceOwner> Actor(ExternalWorkspaceMcpCaller caller, string worktreeId,
        DevelopmentWorkspaceService workspaces, CancellationToken ct)
    {
        var tree = (await workspaces.ListAsync(null, true, ct)).Workspaces.FirstOrDefault(w => w.Id == worktreeId)
            ?? throw new AppLifecycleException("workspace_not_found", "No registered worktree has that ID.");
        return caller.Owner(tree.Owner.SessionId);
    }
    internal static async Task<T> ListAsync<T>(CoreWorkspaceQuery query, ExternalWorkspaceMcpCaller caller,
        DevelopmentWorkspaceService service, CancellationToken ct, Func<WorkspaceList, T> details, Func<WorkspaceSummaryList, T> summary,
        WorkspaceListPage? page = null)
    {
        if (page is { Limit: < 1 or > 25 })
            throw DevelopmentWorkspaceService.Error("limit_invalid", "Use a limit between 1 and 25.");
        if (page?.Cursor is { } cursor && (cursor.Length != 64 || !cursor.All(char.IsAsciiHexDigitLower)))
            throw DevelopmentWorkspaceService.Error("cursor_invalid", "Pass the nextCursor from the preceding workspace page.");

        var found = new List<DevelopmentWorkspace>();
        var rows = new List<WorkspaceSummaryRow>();
        var workflows = new Dictionary<string, WorkspaceWorkflow?>();
        string? nextCursor = null;
        using var scope = service.ReadScope();
        await foreach (var tree in service.EnumerateRecordsAsync(null, query.IncludeReleased, ct, page))
        {
            if (query.TaskId is not null && tree.Owner.SessionId != query.TaskId) continue;
            if (query.HasCore is { } hasCore && (tree.Core is not null) != hasCore) continue;
            if (page?.WorkspaceId is { } workspaceId && tree.WorkspaceId != workspaceId) continue;
            if (page?.AppId is { } appId && !tree.Apps.Any(app => app.AppId == appId)) continue;
            if (!workflows.TryGetValue(tree.WorkspaceId, out var workflow))
            {
                try { workflow = await service.WorkflowAsync(tree.Owner, ct); }
                catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
                {
                    // Retain the source row with its workflow metadata unavailable.
                }
                workflows.Add(tree.WorkspaceId, workflow);
            }
            if (query.WorkflowState is not null && workflow?.State != query.WorkflowState) continue;
            var actor = caller.Owner(tree.Owner.SessionId);
            try
            {
                // Look ahead for one authorized match, without observing Git beyond this page.
                if (page is not null && rows.Count + found.Count == page.Limit)
                {
                    if (!await service.SessionCanReadAsync(tree, actor, ct)) continue;
                    nextCursor = query.Summary ? rows[^1].Id : found[^1].Id;
                    break;
                }
                if (query.Summary)
                {
                    // Authorize each record without Git observation or returning stored operation data.
                    if (!await service.SessionCanReadAsync(tree, actor, ct)) continue;
                    var apps = tree.Apps.Select(app => app.AppId).Distinct().ToArray();
                    var visible = page is null || apps.Length <= 5 ? apps
                        : apps.OrderByDescending(id => id == page.AppId).Take(5).ToArray();
                    rows.Add(new(tree.Id, tree.WorkspaceId, tree.Name, tree.Branch, tree.State, tree.Core is not null,
                        visible, workflow?.State, workflow?.CompletedAt, apps.Length - visible.Length, tree.StandaloneRepository));
                    continue;
                }
                var observed = await service.ObserveAsync(tree.Id, actor, ct);
                var projected = await service.SessionProjectionAsync(observed, actor, ct);
                found.Add(projected with { WorkflowState = workflow?.State, CompletedAt = workflow?.CompletedAt });
            }
            catch (Exception ex) when (ex is AppLifecycleException or IOException or UnauthorizedAccessException)
            {
                // An unavailable record must not hide unrelated workspaces.
            }
        }
        var permissions = new WorkspacePermissions(true, true, caller.UserId, caller.PrincipalId);
        return query.Summary ? summary(new(rows.ToArray(), permissions, nextCursor)) : details(new(found.ToArray(), permissions, nextCursor));
    }

    internal static void Map(WebApplication app)
    {
        app.MapPost(Root + "/prepare", async (CanonicalWorkspacePrepare input, HttpRequest request,
            CoreCapabilityAuthorization auth, DevelopmentWorkspaceService service, AuditStore audit, IClock clock, CancellationToken ct) =>
            await CoreWorkspaceEndpoints.Handle(async () =>
            {
                var caller = await Caller(request, auth, ct, input.Target);
                DevelopmentWorkspaceService.ValidateWorkspaceName(input.Name);
                if (!Guid.TryParse(input.LeaseId, out _)) throw DevelopmentWorkspaceService.Error("lease_invalid", "An activity lease UUID is required.");
                var owner = caller.Owner(input.TaskId);
                var preparation = new WorkspacePrepare(input.RequestId, input.TaskId, input.AppId,
                    input.NavigationPath, input.TargetBranch, input.LeaseId, Name: input.Name,
                    SourceConnections: input.SourceConnections, Target: input.Target, WorkspaceId: input.WorkspaceId).NormalizeTarget();
                var result = await service.PrepareTargetAsync(owner, preparation, ct);
                await WorkspacePreparationAudit.RecordAsync(audit, clock, caller.UserId, preparation, result);
                return await WorkspacePreparationResponse.ProjectAsync(service, result, owner, ct);
            }));
        app.MapPost(Root + "/query", async (CoreWorkspaceQuery input, HttpRequest request,
            CoreCapabilityAuthorization auth, DevelopmentWorkspaceService service, CancellationToken ct) =>
            await CoreWorkspaceEndpoints.HandleResult(async () =>
                await ListAsync<IResult>(input, await Caller(request, auth, ct), service, ct,
                    list => CoreJson.Json(list), list => CoreJson.Json(list))));
        app.MapGet(Root + "/{worktreeId}", async (string worktreeId, HttpRequest request,
            CoreCapabilityAuthorization auth, DevelopmentWorkspaceService service, CancellationToken ct) =>
            await CoreWorkspaceEndpoints.Handle(async () =>
            {
                var actor = await Actor(await Caller(request, auth, ct), worktreeId, service, ct);
                return await service.SessionProjectionAsync(await service.ObserveAsync(worktreeId, actor, ct), actor, ct);
            }));
        app.MapPost(Root + "/{worktreeId}/diff", async (string worktreeId, WorkspaceDiffRequest input, HttpRequest request,
            CoreCapabilityAuthorization auth, DevelopmentWorkspaceService service, CancellationToken ct) =>
            await CoreWorkspaceEndpoints.Handle(async () => await service.DiffAsync(worktreeId,
                await Actor(await Caller(request, auth, ct), worktreeId, service, ct), input, ct)));
        app.MapPost(Root + "/{worktreeId}/commands/{kind}", async (string worktreeId, string kind, WorkspaceCommand input,
            HttpRequest request, CoreCapabilityAuthorization auth, DevelopmentWorkspaceService service, AuditStore audit, IClock clock, CancellationToken ct) =>
            await CoreWorkspaceEndpoints.Handle(async () =>
            {
                var caller = await Caller(request, auth, ct);
                if (kind is not ("refresh" or "commit" or "merge" or "merge-upstream" or "abort-merge" or "lease" or "release-lease" or "references"))
                    throw DevelopmentWorkspaceService.Error("command_invalid", "Use an explicitly supported source command.");
                var actor = await Actor(caller, worktreeId, service, ct);
                var result = await service.CommandAsync(worktreeId, actor, kind, input, ct);
                await ExternalWorkspaceMcpTools.AuditAsync(audit, clock, caller, result, input.RequestId, kind, "api");
                return await service.SessionProjectionAsync(result, actor, ct);
            }));
        app.MapPost(Root + "/{worktreeId}/commit-review", async (string worktreeId, WorkspaceCommitReviewRequest input,
            HttpRequest request, CoreCapabilityAuthorization auth, DevelopmentWorkspaceService service, CancellationToken ct) =>
            await CoreWorkspaceEndpoints.Handle(async () => await service.PrepareCommitReviewAsync(worktreeId,
                await Actor(await Caller(request, auth, ct), worktreeId, service, ct), input, ct)));
        app.MapGet(Root + "/{workspaceId}/participants", async (string workspaceId, HttpRequest request,
            CoreCapabilityAuthorization auth, DevelopmentWorkspaceService service, UserDirectoryStore users, AppRegistryStore apps, CancellationToken ct) =>
            await CoreWorkspaceEndpoints.Handle(async () =>
            {
                var caller = await Caller(request, auth, ct);
                return await WorkspaceParticipationEndpoints.Project(await service.ParticipationAsync(workspaceId, caller.UserId, ct),
                    caller.UserId, caller.App?.Id ?? "", users, apps, ct);
            }));
    }
}
