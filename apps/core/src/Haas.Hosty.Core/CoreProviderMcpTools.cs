using System.ComponentModel;
using System.Text.Json;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;

namespace Haas.Hosty.Core;

internal static class CoreProviderResults
{
    internal static async Task<CallToolResult> Run<T>(Func<Task<T>> action)
    {
        try { return CoreCapabilityResults.Success(await action()); }
        catch (Exception ex) when (ex is CoreProviderException or AppIdentityException or SandboxException or System.Text.Json.JsonException)
        {
            var error = ex switch
            {
                CoreProviderException provider => provider.Error,
                AppIdentityException identity => new CoreProviderError(identity.Code, identity.Message, false),
                SandboxException sandbox => new CoreProviderError(sandbox.Code, sandbox.Message, false),
                _ => new CoreProviderError("provider_response_invalid", "The provider returned an invalid response.", false),
            };
            var result = CoreCapabilityResults.Success(new CoreProviderFailure(error)); result.IsError = true; return result;
        }
    }
}
[McpServerToolType]
internal sealed class CoreProviderMcpTools(IHttpContextAccessor accessor, CoreCapabilityAuthorization auth,
    CoreTaskAdapter tasks, CoreAgentSessionAdapter sessions, CoreProviderMediation workflows)
{
    private Task<CoreCapabilityCaller> Caller(string kind, string operation, CancellationToken ct)
        => CoreProviderApi.Caller((accessor.HttpContext ?? throw new AppIdentityException("permission_denied", "A current Core caller is required.")).Request, auth, kind, operation, ct);

    private static System.Text.Json.JsonElement WorkflowInput<T>(T value, params string[] remove)
    {
        var node = System.Text.Json.Nodes.JsonNode.Parse(CoreJson.Text(value))!.AsObject();
        foreach (var key in remove) node.Remove(key);
        return System.Text.Json.JsonDocument.Parse(node.ToJsonString()).RootElement.Clone();
    }
    private static System.Text.Json.JsonElement WorkflowTaskInput<T>(T value, string taskId)
    {
        var node = System.Text.Json.Nodes.JsonNode.Parse(CoreJson.Text(value))!.AsObject(); node["taskId"] = taskId;
        return System.Text.Json.JsonDocument.Parse(node.ToJsonString()).RootElement.Clone();
    }

    [McpServerTool(Name = "task_providers", ReadOnly = true, Destructive = false)]
    [Description("Discover reviewed task providers accessible to the current user, including installation IDs and availability. Core does not select a default provider or store task records.")]
    public Task<CallToolResult> TaskProviders(CancellationToken cancellationToken,
        [Description("Include named implementations in addition to static entries.")] bool named = false)
        => CoreProviderResults.Run(async () => await tasks.ProvidersAsync(await Caller("tasks", "list", cancellationToken), cancellationToken, named));

    [McpServerTool(Name = "task_options", ReadOnly = true, Destructive = false)]
    [Description("Read the explicitly selected task provider's capabilities and accessible executor directory. Supply an executor reference for that executor's opaque options. Profiles and runtime settings remain private to their provider.")]
    public Task<CallToolResult> TaskOptions([Description("Explicit task provider and optional executor, each qualified by installation and interface key.")] CoreTaskOptions input, CancellationToken cancellationToken,
        [Description("Include named implementations in the executor directory.")] bool named = false)
         => CoreProviderResults.Run(async () =>
        {
            var caller = await Caller("tasks", "options", cancellationToken);
            return await workflows.SessionWorkflowAsync(caller, "task-options", WorkflowInput(input, "provider", "executor"), cancellationToken, input.Provider)
                ?? await tasks.OptionsAsync(caller, input, cancellationToken, named);
        });

    [McpServerTool(Name = "task_list", ReadOnly = true, Destructive = false)]
    [Description("List visible tasks from one explicitly selected provider. Results preserve provider-owned IDs and revisions; unavailable providers are errors, not empty task collections. No Harness conversation is needed.")]
    public Task<CallToolResult> TaskList([Description("Provider reference, optional status/cursor and page size 1–100.")] CoreTaskQuery input, CancellationToken cancellationToken)
         => CoreProviderResults.Run(async () =>
        {
            var caller = await Caller("tasks", "list", cancellationToken);
            return await workflows.SessionWorkflowAsync(caller, "task-list", WorkflowInput(input, "provider"), cancellationToken, input.Provider)
                ?? await tasks.ListAsync(caller, input, cancellationToken);
        });

    [McpServerTool(Name = "task_get", ReadOnly = true, Destructive = false)]
    [Description("Read a task through its qualified provider/installation/key/ID reference. The provider enforces current user access and returns its authoritative revision.")]
    public Task<CallToolResult> TaskGet([Description("Qualified task reference.")] CoreTaskGet input, CancellationToken cancellationToken)
         => CoreProviderResults.Run(async () =>
        {
            var caller = await Caller("tasks", "get", cancellationToken);
            return await workflows.SessionWorkflowAsync(caller, "task-get", WorkflowTaskInput<JsonElement>(System.Text.Json.JsonDocument.Parse("{}").RootElement, input.TaskRef.Id), cancellationToken, new(input.TaskRef.AppId, input.TaskRef.InstallationId, input.TaskRef.Key) { ImplementationId = input.TaskRef.ImplementationId })
                ?? await tasks.GetAsync(caller, input, cancellationToken);
        });

    [McpServerTool(Name = "task_create", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Create a provider-owned Draft task with a stable request UUID. Requires explicit task write authority. Retain the provider selection and unchanged input when recovering an uncertain reply; references do not grant resource access.")]
    public Task<CallToolResult> TaskCreate([Description("Provider and replayable creation input, including title, markdown, assignee and resources.")] CoreTaskCreate input, CancellationToken cancellationToken)
         => CoreProviderResults.Run(async () =>
        {
            var caller = await Caller("tasks", "create", cancellationToken);
            return await workflows.SessionWorkflowAsync(caller, "task-create", System.Text.Json.JsonSerializer.SerializeToElement(input.Input, CoreJson.TypeInfo<HostySdk.App.HostyTaskCreate>()), cancellationToken, input.Provider)
                ?? await tasks.CreateAsync(caller, input, cancellationToken);
        });

    [McpServerTool(Name = "task_edit", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Replace editable Draft task inputs using the provider's current expectedRevision and original request UUID. Active or uncertain execution must stop according to provider policy before editing.")]
    public Task<CallToolResult> TaskEdit([Description("Qualified task reference and revision-checked full replacement.")] CoreTaskEdit input, CancellationToken cancellationToken)
         => CoreProviderResults.Run(async () =>
        {
            var caller = await Caller("tasks", "edit", cancellationToken);
            return await workflows.SessionWorkflowAsync(caller, "task-edit", WorkflowTaskInput(input.Input, input.TaskRef.Id), cancellationToken, new(input.TaskRef.AppId, input.TaskRef.InstallationId, input.TaskRef.Key) { ImplementationId = input.TaskRef.ImplementationId })
                ?? await tasks.EditAsync(caller, input, cancellationToken);
        });

    [McpServerTool(Name = "task_action", ReadOnly = false, Destructive = true, Idempotent = true)]
    [Description("Apply ready, draft, start, complete, cancel, accept, request_changes, retry or disposition. To accept a delegated result, use action accept and its exact resultRef. Ready/start that dispatches executor work and cancellation of an active attempt require separate execute authority and current executor access. Execution results remain bound to their original executor; acceptance never proves native termination.")]
    public Task<CallToolResult> TaskAction([Description("One outer input object containing taskRef (an object, not JSON text) and input (the action object with requestId, expectedRevision, action and optional exact resultRef). Preserve both nested input levels.")] CoreTaskAction input, CancellationToken cancellationToken)
         => CoreProviderResults.Run(async () =>
        {
            var caller = await Caller("tasks", "action", cancellationToken);
            return await workflows.SessionWorkflowAsync(caller, "task-action", WorkflowTaskInput(input.Input, input.TaskRef.Id), cancellationToken, new(input.TaskRef.AppId, input.TaskRef.InstallationId, input.TaskRef.Key) { ImplementationId = input.TaskRef.ImplementationId })
                ?? await tasks.ActionAsync(caller, input, cancellationToken);
        });

    [McpServerTool(Name = "agent_session_providers", ReadOnly = true, Destructive = false)]
    [Description("Discover accessible reviewed agent-session providers independently of conversation-history providers. Native state stays at its owning provider; no Harness installation is required.")]
    public Task<CallToolResult> SessionProviders(CancellationToken cancellationToken,
        [Description("Include named implementations in addition to static entries.")] bool named = false)
        => CoreProviderResults.Run(async () => await sessions.ProvidersAsync(await Caller("agent-sessions", "sessions.get", cancellationToken), cancellationToken, named));

    [McpServerTool(Name = "agent_session_profiles", ReadOnly = true, Destructive = false)]
    [Description("List saved profile IDs, revisions, names and descriptions visible to the acting user at the selected reviewed agent-session provider.")]
    public Task<CallToolResult> SessionProfiles(CoreAgentProfiles input, CancellationToken cancellationToken)
        => CoreProviderResults.Run(async () => await sessions.ProfilesAsync(await Caller("agent-sessions", "profiles.list", cancellationToken), input, cancellationToken));

    [McpServerTool(Name = "agent_session_launch_options", ReadOnly = true, Destructive = false)]
    [Description("List approved profiles and direct connections at the selected session launcher. Connections may include the native provider reference, models and reasoning efforts. Use only returned choices with start_session.")]
    public Task<CallToolResult> SessionLaunchOptions(CoreAgentProfiles input, CancellationToken cancellationToken)
        => CoreProviderResults.Run(async () => await sessions.LaunchOptionsAsync(await Caller("agent-sessions", "launch.options", cancellationToken), input, cancellationToken));

    [McpServerTool(Name = "start_session", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Start a separate chat. Set provider to the session launcher. Choose either profileId and profileRevision or direct from agent_session_launch_options. For direct use connectionId and bindingRevision, plus the returned native provider as direct.provider, a model ID as direct.model and optionally a supported direct.effort when models are listed. Keep the same request UUID and input on retry. Observe the qualified run with agent_run_get and read the actual reply through history_read.")]
    public Task<CallToolResult> StartSession(CoreAgentSessionStart input, CancellationToken cancellationToken)
        => CoreProviderResults.Run(async () => await sessions.StartAsync(await Caller("agent-sessions", "sessions.start", cancellationToken), input, cancellationToken));

    [McpServerTool(Name = "agent_session_list", ReadOnly = true, Destructive = false)]
    [Description("Query bounded native-session metadata from one qualified provider, optionally for a conversation. Availability and coverage must remain explicit; no transcript or hidden native state is included.")]
    public Task<CallToolResult> SessionList([Description("Explicit provider, optional conversation/cursor and page size 1–200.")] CoreAgentSessionQuery input, CancellationToken cancellationToken)
        => CoreProviderResults.Run(async () => await sessions.ListAsync(await Caller("agent-sessions", "sessions.query", cancellationToken), input, cancellationToken));

    [McpServerTool(Name = "agent_session_get", ReadOnly = true, Destructive = false)]
    [Description("Observe one provider-native session, its revision, conversation reference and active runs. Conversation sharing grants no execution access.")]
    public Task<CallToolResult> SessionGet([Description("Native session reference with explicit provider and opaque native ID.")] CoreAgentSessionGet input, CancellationToken cancellationToken)
        => CoreProviderResults.Run(async () => await sessions.GetAsync(await Caller("agent-sessions", "sessions.get", cancellationToken), input, cancellationToken));

    [McpServerTool(Name = "agent_run_get", ReadOnly = true, Destructive = false)]
    [Description("Read current execution state, freshness and provider-confirmed native termination. Terminal text/state, a missing heartbeat or an unavailable provider never implies stopConfirmed.")]
    public Task<CallToolResult> RunGet([Description("Qualified execution run reference.")] CoreAgentRunGet input, CancellationToken cancellationToken)
        => CoreProviderResults.Run(async () => await sessions.ReadRunAsync(await Caller("agent-sessions", "runs.get", cancellationToken), input.Run, cancellationToken));

    [McpServerTool(Name = "agent_run_cancel", ReadOnly = false, Destructive = true, Idempotent = true)]
    [Description("Request cancellation of an authorized run using a stable UUID and expected revision. Requires separate execution control authority. Inspect the retained run until the provider confirms its native consumers exited before releasing resource claims.")]
    public Task<CallToolResult> RunCancel([Description("Run reference, stable request UUID and decimal-string expected revision.")] CoreAgentRunCancel input, CancellationToken cancellationToken)
        => CoreProviderResults.Run(async () => await sessions.CancelAsync(await Caller("agent-sessions", "runs.cancel", cancellationToken), input, cancellationToken));
}
