using System.ComponentModel;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;

namespace Haas.Hosty.Core;

// HTTP and MCP share the same aggregate lookup and mutation path. Each authenticates
// through its existing workspace boundary before resolving any workspace data.
internal sealed class CoreWorkspaceProgressApi(CoreCapabilityAuthorization authorization,
    WorkspaceInspectionService inspection, DevelopmentWorkspaceService workspaces)
{
    internal const string Root = "/api/workspaces/v1/{workspaceId}/progress";

    internal static void Map(WebApplication app)
    {
        app.MapGet(Root, (string workspaceId, HttpRequest request, CoreWorkspaceProgressApi service, CancellationToken ct)
            => service.Handle(request, workspaceId, null, ct));
        app.MapPost(Root + "/create", (string workspaceId, WorkspaceProgressCreate input, HttpRequest request,
            CoreWorkspaceProgressApi service, CancellationToken ct) => service.Handle(request, workspaceId, input, ct));
        app.MapPost(Root + "/update", (string workspaceId, WorkspaceProgressUpdate input, HttpRequest request,
            CoreWorkspaceProgressApi service, CancellationToken ct) => service.Handle(request, workspaceId, input, ct));
        app.MapPost(Root + "/step", (string workspaceId, WorkspaceProgressStep input, HttpRequest request,
            CoreWorkspaceProgressApi service, CancellationToken ct) => service.Handle(request, workspaceId, input, ct));
        app.MapPost(Root + "/complete", (string workspaceId, WorkspaceProgressComplete input, HttpRequest request,
            CoreWorkspaceProgressApi service, CancellationToken ct) => service.Handle(request, workspaceId, input, ct));
    }

    private Task<IResult> Handle(HttpRequest request, string workspaceId, WorkspaceProgressCommand? input, CancellationToken ct)
    {
        request.HttpContext.Response.Headers.CacheControl = "no-store";
        return CoreWorkspaceEndpoints.Handle(async () =>
            await Execute(await CoreSourceApi.Caller(request, authorization, ct), workspaceId, input, ct));
    }

    internal async Task<WorkspaceProgressView> Execute(ExternalWorkspaceMcpCaller caller, string workspaceId,
        WorkspaceProgressCommand? input, CancellationToken ct)
    {
        var owner = await inspection.WorkflowOwnerAsync(workspaceId, caller.UserId, ct);
        if (input is null) return await workspaces.GetProgressAsync(owner, ct);

        // Only a verified session can claim a step as that session. For other clients,
        // scope the current principal to this workspace without borrowing the owner's identity.
        var actor = caller.App is { } app && caller.Authority is { Kind: "assistant", Mcp.SessionId: { Length: > 0 } session }
            ? new WorkspaceOwner(app.Id, app.InstalledAt, caller.UserId, session)
            : WorkspaceOwner.ForExternal(caller.UserId, caller.PrincipalId, workspaceId, caller.Label);
        return await workspaces.ChangeProgressAsync(owner, actor, input, ct);
    }
}

[McpServerToolType]
internal sealed class CoreWorkspaceProgressMcpTools(IHttpContextAccessor accessor,
    ExternalWorkspaceMcpAuthorization authorization, CoreWorkspaceProgressApi service)
{
    private Task<CallToolResult> Run(string workspaceId, WorkspaceProgressCommand? input, CancellationToken ct)
        => CoreCapabilityResults.Run(async () =>
            await service.Execute(await authorization.RequireAsync(accessor.HttpContext, ct), workspaceId, input, ct));

    [McpServerTool(Name = "workspace_progress_get", ReadOnly = true, Destructive = false)]
    [Description("Read the optional checklist for an aggregate workspaceId. Revision 0 means no checklist exists. Pass allocation as expectedAllocation on every change. Check current steps, their revisions, results and next actions before resuming. Requires workspace authority.")]
    public Task<CallToolResult> Get(string workspaceId, CancellationToken cancellationToken)
        => Run(workspaceId, null, cancellationToken);

    [McpServerTool(Name = "workspace_progress_create", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Create one shared checklist for an aggregate workspaceId with expectedAllocation from workspace_progress_get. Provide a goal and steps with stable ids, titles and optional phases. Reuse an existing checklist. Keep the same requestId UUID and input after an uncertain response.")]
    public Task<CallToolResult> Create(string workspaceId, WorkspaceProgressCreate input, CancellationToken cancellationToken)
        => Run(workspaceId, input, cancellationToken);

    [McpServerTool(Name = "workspace_progress_update", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Change the goal or add and edit steps by stable id at the checklist's expectedRevision. Omitted steps remain. Use workspace_progress_step for status changes. Retry uncertain calls with the same requestId UUID and input.")]
    public Task<CallToolResult> Update(string workspaceId, WorkspaceProgressUpdate input, CancellationToken cancellationToken)
        => Run(workspaceId, input, cancellationToken);

    [McpServerTool(Name = "workspace_progress_step", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Change one step at its expectedStepRevision. Use pending or in_progress for open work. Supply result for completed or skipped, and both result and nextAction for blocked or waiting_for_input. Set takeOver only for a deliberate handoff of another actor's active step. Retry uncertain calls with the same requestId UUID and input.")]
    public Task<CallToolResult> Step(string workspaceId, WorkspaceProgressStep input, CancellationToken cancellationToken)
        => Run(workspaceId, input, cancellationToken);

    [McpServerTool(Name = "workspace_progress_complete", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Close the checklist at expectedRevision after all steps are completed or explicitly skipped. This leaves the workspace workflow and resources unchanged. Retry uncertain calls with the same requestId UUID and input.")]
    public Task<CallToolResult> Complete(string workspaceId, WorkspaceProgressComplete input, CancellationToken cancellationToken)
        => Run(workspaceId, input, cancellationToken);
}
