using System.Security.Cryptography;

namespace Haas.Hosty.Core;

internal static class CoreAppPermissions
{
    public const string Install = "apps.install";
    public const string ReadApps = "apps.read";
    public const string ReadPanels = "apps.panels.read";
    public const string FeedbackManage = "apps.feedback.manage";
    public const string AppLogs = "apps.logs";
    public const string Notifications = "apps.notifications";
    public const string AppLifecycle = "apps.lifecycle";
    public const string ResetApps = "apps.reset";
    public const string ConfigureApps = "apps.configure";
    public const string ReadCore = "core.read";
    public const string ReadStorage = "core.storage.read";
    public const string CleanupStorage = "core.storage.cleanup";
    public const string ManageStoragePolicies = "core.storage.policy.manage";
    public const string UpdateCore = "core.update";
    public const string WorkspaceCore = "core.workspace.activate";
    public const string PrepareRepositorySource = "repositories.workspace.prepare";
    public const string PrepareCoreSource = "core.workspace.prepare";
    public const string CoreLifecycle = "core.lifecycle";
    public const string ConfigureCore = "core.configure";
    public const string CoreLogs = "core.logs";
    public const string ReadCredentials = "credentials.read";
    public const string RevokeCredentials = "credentials.revoke";
    public const string ReadUsers = "users.read";
    public const string ManageUsers = "users.manage";
    public const string Sources = "apps.sources.full";
    public const string WorkspacesCleanup = "apps.workspaces.cleanup";
    public const string WorkspacesRead = "apps.workspaces.read";
    public const string CoreEnvironmentsInspect = "core.environments.inspect";
    public const string CoreEnvironmentsOperate = "core.environments.operate";
    public const string CoreEnvironmentsRead = "core.environments.read";
    public const string CoreEnvironmentsManage = "core.environments.manage";
    public const string SourcesRead = "apps.sources.read";
    public const string LegacySources = "apps.sources";
    public const string SourceConnections = "sources.connections";
    public const string RequestMcpAccess = "apps.mcp.access.request";
    public const string UseMcp = "apps.mcp.use";
    public const string ManageSkills = "skills.manage";
    public const string ReadSkills = "apps.skills.read";
    public const string LiveProviders = "providers.live";
    public const string TextToSpeechProviders = "providers.text-to-speech";
    public const string SpeechProviders = "providers.speech-to-text";
    public const string TranslationProviders = "providers.translation";
    public const string TaskProviders = "providers.tasks";
    public const string TaskExecutors = "providers.task-executor";
    public const string AssistantProviders = "providers.assistant";
    public const string CoreEnvironmentsApi = "core.environments.api";
    public const string PublicationWrite = "core.publications.write";
    public const string RepositoryRead = "core.repositories.read";
    public const string RepositoryCreate = "core.repositories.create";
    public const string ActionsRead = "core.actions.read";
    public const string ActionsWrite = "core.actions.write";
    public const string DecisionsRequest = "decisions.request";
    public const string DecisionsRead = "decisions.read";
    public const string DecisionsRespond = "decisions.respond";
    public const string TasksRead = "core.tasks.read";
    public const string TasksWrite = "core.tasks.write";
    public const string TasksExecute = "core.tasks.execute";
    public const string HistoryProviders = "providers.conversation-history";
    public const string HistoryRead = "core.history.read";
    public const string HistoryShare = "core.history.share";
    public const string HistoryExport = "core.history.export";
    public const string AgentProviders = "providers.agent";
    public const string AgentSessionProviders = "providers.agent-sessions";
    public const string AgentSessionsRead = "core.agent-sessions.read";
    public const string AgentSessionsStart = "core.agent-sessions.start";
    public const string AgentSessionsControl = "core.agent-sessions.control";
    public static readonly string[] Known = [DecisionsRequest, DecisionsRead, DecisionsRespond, CoreEnvironmentsApi, PublicationWrite, RepositoryRead, RepositoryCreate, ActionsRead, ActionsWrite, TasksRead, TasksWrite, TasksExecute, HistoryProviders, HistoryRead, HistoryShare, HistoryExport, AgentProviders, AgentSessionProviders, AgentSessionsRead, AgentSessionsControl, AgentSessionsStart, FeedbackManage, ReadCredentials, RevokeCredentials, RequestMcpAccess, UseMcp, WorkspaceCore, PrepareCoreSource, PrepareRepositorySource, Install, ReadApps, ReadPanels, AppLogs, Notifications, AppLifecycle, ConfigureApps, ResetApps, ReadCore, ReadStorage, CleanupStorage, ManageStoragePolicies, UpdateCore, CoreLifecycle, ConfigureCore, CoreLogs, ReadUsers, ManageUsers, Sources, SourcesRead, WorkspacesRead, WorkspacesCleanup, CoreEnvironmentsRead, CoreEnvironmentsManage, CoreEnvironmentsInspect, CoreEnvironmentsOperate, SourceConnections, ReadSkills, ManageSkills, SpeechProviders, TextToSpeechProviders, LiveProviders, TranslationProviders, AssistantProviders, TaskProviders, TaskExecutors];

    // The old name grants exactly the same authority. Other retired permissions remain unsupported.
    public static string Normalize(string permission) => permission == LegacySources ? Sources : permission;

    public static IReadOnlyList<string> Normalize(IReadOnlyList<string> permissions)
        => permissions.Any(p => p == LegacySources) ? permissions.Select(Normalize).ToArray() : permissions;

    public static IReadOnlyList<string> ResolveGrants(IReadOnlyList<string> required,
        IReadOnlyList<string> optional, IReadOnlyList<string>? selected, IReadOnlyList<string>? previous = null)
    {
        required = Normalize(required);
        optional = Normalize(optional);
        selected = selected is null ? null : Normalize(selected);
        previous = previous is null ? null : Normalize(previous);
        var choices = selected ?? (previous ?? []).Intersect(optional, StringComparer.Ordinal).Where(p => Known.Contains(p, StringComparer.Ordinal)).ToArray();
        if (choices.Any(p => !optional.Contains(p, StringComparer.Ordinal)))
            throw new AppLifecycleException("permission_selection_invalid", "An optional permission was not part of the reviewed declarations.");
        // Unknown declarations remain diagnostic metadata, never dormant grants
        // that could gain authority automatically after a Core upgrade.
        return required.Concat(choices).Where(p => Known.Contains(p, StringComparer.Ordinal))
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
    }

    public static string Describe(string permission) => permission switch
    {
        CoreEnvironmentsApi => "Set up test identity and access the full JSON API of an authorized child Core",
        RepositoryRead => "List accessible repositories, including private repositories, with the acting user's selected connection",
        ActionsRead => "Inspect GitHub Actions runs, jobs and log excerpts, including private repositories",
        ActionsWrite => "Re-run failed GitHub Actions jobs and their dependents, including deployments",
        RepositoryCreate => "Create empty public or private repositories under the acting user's selected account",
        PublicationWrite => "Push source and create or change pull requests with the acting user’s reviewed repository access",
        DecisionsRequest => "Create and manage your own addressed questions and receive their responses",
        DecisionsRead => "Read decisions currently addressed to you",
        DecisionsRespond => "Submit answers to decisions currently addressed to you; no security permissions are granted",
        TasksRead => "Read provider-owned tasks as the acting user",
        TasksWrite => "Create and modify provider-owned tasks as the acting user",
        TasksExecute => "Dispatch or cancel authorized task execution",
        HistoryProviders => "Discover and use declared conversation history providers",
        HistoryRead => "Read and search your own or explicitly shared conversation history",
        HistoryShare => "Provide or revoke named-user access to your conversation history",
        HistoryExport => "Export an explicitly approved conversation corpus to its designated index consumer",
        AgentProviders => "Invoke independently installed agent providers on your behalf",
        AgentSessionProviders => "Discover and use declared agent session providers",
        AgentSessionsRead => "Observe authorized agent sessions and execution runs",
        AgentSessionsStart => "Start an ordinary agent conversation on behalf of the current user",
        AgentSessionsControl => "Cancel authorized execution runs",
        FeedbackManage => "Read user feedback and screenshots, reassign reports and record agent processing as the initiating administrator",
        Sources => "Access and modify application source code, including code Hosty executes on this host in development mode; create, read, edit and delete all Core workspaces as the initiating user; use separately authorized source-provider connections",
        WorkspacesCleanup => "Delete this assistant installation's explicitly completed workspaces and owned temporary resources in the background after fresh Core verification",
        WorkspacesRead => "Read all Core development workspaces and retained source as the initiating administrator; no mutations",
        CoreEnvironmentsInspect => "Inspect child Core environments and application status across creating apps as an administrator",
        CoreEnvironmentsOperate => "Create and control trusted child Core environments across creating apps and permanently delete their temporary resources",
        CoreEnvironmentsRead => "Inspect owned child Core environments and their local preview addresses",
        CoreEnvironmentsManage => "Launch trusted child Core processes sharing Docker, configure their full API, and finish their temporary resources",
        SourcesRead => "Read repository documentation and development workspace document changes as the current administrator; no source edits or workspace mutations",
        SourceConnections => "Manage your own source-provider accounts and Git identity; select connections for reviewed installations",
        ReadApps => "List applications and read their state",
        ReadPanels => "Discover accessible application panels and open them beside this app",
        AppLogs => "Read application logs",
        Notifications => "Read application notifications",
        AppLifecycle => "Start, stop and restart applications; change autostart and select reviewed runtimes and managed dev mode. Other source folder changes require Core confirmation",
        ResetApps => "Reset one reviewed installation, including its private files, settings and app-owned secrets",
        ConfigureApps => "Read and change application settings, including sensitive values, mounts and backups",
        ReadCore => "Read Core state",
        ReadStorage => "Read host-wide disk usage, resource labels, relative paths and app/workspace associations as the initiating administrator; no file contents or source mutations",
        CleanupStorage => "Apply a reviewed Storage cleanup as the initiating administrator",
        ManageStoragePolicies => "Authorize bounded recurring cleanup for reviewed disposable cache groups as the initiating administrator",
        UpdateCore => "Update Core",
        PrepareRepositorySource => "Attach independent GitHub repositories, including private source, to workspaces using the acting user’s selected connection",
        PrepareCoreSource => "Attach the configured Core source to workspaces for development without changing the running Core",
        WorkspaceCore => "Activate and Return reviewed workspace Core builds on ordinary host data, including Core interruption and recovery",
        CoreLifecycle => "Restart Core",
        ConfigureCore => "Read and change Core settings, shared mounts and ingress",
        CoreLogs => "Read Core logs",
        ReadCredentials => "Read authorized token and device metadata without their secrets",
        RevokeCredentials => "Request user-confirmed token and device revocation",
        ReadUsers => "Read user-management information",
        ManageUsers => "Manage users and their access",
        LiveProviders => "Start billable live audio and video sessions and send context for answers to current and future Live providers",
        TextToSpeechProviders => "Send text for spoken playback to all current and future text-to-speech providers",
        SpeechProviders => "List and use all current and future speech-to-text providers",
        TranslationProviders => "Send text to all current and future translation providers, using their configured accounts",
        TaskProviders => "Create, read and manage tasks through authorized task providers",
        TaskExecutors => "Submit tasks to authorized executors and observe or cancel their executions",
        AssistantProviders => "Create draft assistant conversations on your behalf",
        UseMcp => "List MCP tools and request access. Each tool stays disabled until you approve it in Core.",
        RequestMcpAccess => "Request user-reviewed changes to this assistant installation’s MCP access; cannot approve changes",
        ReadSkills => "Read shared agent skills and prepare native skill exports",
        ManageSkills => "Manage the shared skill library as an administrator",
        Install => "Install, update and remove applications; routine updates need no confirmation, other changes require Core review",
        _ => permission,
    };
}

// The app sees a request ID, never a decision credential. Only the Core-origin page receives the
// nonce. Settings are frozen before that page can approve; claiming a decision is atomic.
internal sealed class InstallationApprovalStore(IClock clock)
{
    private readonly object gate = new();
    private readonly Dictionary<string, InstallationApproval> entries = new(StringComparer.Ordinal);
    internal static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(15);
    internal const int Capacity = 64;

    public InstallationApproval Add(InstallationApproval entry)
    {
        lock (gate)
        {
            foreach (var id in entries.Where(pair => pair.Value.ExpiresAt <= clock.UtcNow && pair.Value.Status != "executing").Select(pair => pair.Key).ToArray())
                entries.Remove(id);
            if (entry.McpRequestId is { } requestId &&
                FindMcpRequest(entry.UserId, entry.CallerAppId, requestId, entry.McpRequestDigest!, entry.McpTools?.InstalledAt) is { } previous)
                return previous;
            if (entries.Count >= Capacity)
                throw new AppLifecycleException("approval_limit", "Too many pending requests. Try again later.");
            entries.Add(entry.Id, entry);
            return entry;
        }
    }

    internal InstallationApproval? FindMcpRequest(string userId, string? callerAppId, string requestId, string digest, DateTimeOffset? installation = null)
    {
        lock (gate)
        {
            var entry = entries.Values.FirstOrDefault(e => e.UserId == userId && e.CallerAppId == callerAppId &&
                e.McpRequestId is not null && e.McpRequestId == requestId && e.McpTools?.InstalledAt == installation &&
                (e.ExpiresAt > clock.UtcNow || e.Status == "executing"));
            if (entry is not null && entry.McpRequestDigest != digest)
                throw new AppLifecycleException("mcp_replay_conflict", "Reuse the request ID only with the original changes.");
            return entry;
        }
    }

    internal InstallationApproval? FindEnvironmentRequest(CoreEnvironmentConsentPlan plan)
    {
        lock (gate)
        {
            var matches = entries.Values.Where(entry => (entry.ExpiresAt > clock.UtcNow || entry.Status == "executing")
                && entry.EnvironmentPlan is { } prior && prior.AppId == plan.AppId && prior.UserId == plan.UserId
                && prior.Installation == plan.Installation && prior.AuthRevision == plan.AuthRevision
                && prior.Request.RequestId == plan.Request.RequestId).ToArray();
            if (matches.Any(entry => entry.EnvironmentPlan!.Policy.RequestDigest != plan.Policy.RequestDigest))
                throw new SandboxException("environment_replay_conflict", "Reuse the original creation UUID with unchanged arguments.", 409);
            return matches.LastOrDefault(entry => entry.EnvironmentPlan!.Policy == plan.Policy
                && entry.Status is "draft" or "pending" or "executing" or "succeeded");
        }
    }

    public InstallationApproval Get(string id)
    {
        lock (gate)
        {
            if (!entries.TryGetValue(id, out var entry) || (entry.ExpiresAt <= clock.UtcNow && entry.Status != "executing"))
                throw new AppLifecycleException("approval_expired", "This request expired. Prepare a new plan.");
            return entry;
        }
    }

    public void Submit(InstallationApproval entry, InstallationSubmit input, AppInstallPlan? reviewedInstall = null)
    {
        lock (gate)
        {
            _ = Get(entry.Id);
            if (entry.Status != "draft")
                throw new AppLifecycleException("approval_frozen", "This request has already been submitted.");
            if (reviewedInstall is not null) entry.InstallPlan = reviewedInstall;
            entry.Settings = input.Settings is null ? new Dictionary<string, string?>() : new Dictionary<string, string?>(input.Settings, StringComparer.Ordinal);
            entry.Autostart = input.Autostart ?? entry.InstallPlan?.DefaultAutostart ?? true;
            entry.Status = "pending";
        }
    }

    public string IssueNonce(InstallationApproval entry, string sessionId)
    {
        lock (gate)
        {
            _ = Get(entry.Id);
            if (entry.Status != "pending") return "";
            entry.DecisionNonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
            entry.DecisionSession = sessionId;
            entry.RemovalReviewed = false;
            return entry.DecisionNonce;
        }
    }

    public void RequireDecisionNonce(InstallationApproval entry, string nonce, string sessionId)
    {
        lock (gate)
        {
            _ = Get(entry.Id);
            if (entry.Status != "pending" || string.IsNullOrEmpty(entry.DecisionNonce) ||
                !string.Equals(entry.DecisionSession, sessionId, StringComparison.Ordinal) ||
                !CryptographicOperations.FixedTimeEquals(System.Text.Encoding.UTF8.GetBytes(entry.DecisionNonce), System.Text.Encoding.UTF8.GetBytes(nonce)))
                throw new AppLifecycleException("approval_invalid", "The confirmation is invalid or has already been used.");
        }
    }

    public void ChangeInstallRuntime(InstallationApproval entry, string nonce, string sessionId,
        AppInstallPlan plan, bool? autostart)
    {
        lock (gate)
        {
            RequireDecisionNonce(entry, nonce, sessionId);
            if (entry.InstallPlan is null || entry.InstallPlan.AppId != plan.AppId ||
                entry.InstallPlan.TargetManifestDigest != plan.TargetManifestDigest)
                throw new AppLifecycleException("approval_invalid", "The reviewed installation changed. Prepare a new request.");
            entry.InstallPlan = plan;
            if (autostart is not null) entry.Autostart = autostart.Value;
            entry.DecisionNonce = null;
            entry.DecisionSession = null;
        }
    }

    // Consume this page's nonce before starting the potentially slow filesystem review.
    // Reopening the page while it runs invalidates the reservation just like any other decision.
    public string BeginRemovalReview(InstallationApproval entry, string nonce, string sessionId)
    {
        lock (gate)
        {
            RequireDecisionNonce(entry, nonce, sessionId);
            return IssueNonce(entry, sessionId);
        }
    }

    public string ChangeRemovalOptions(InstallationApproval entry, string nonce, string sessionId,
        string digest, AppRemovalPlan plan)
    {
        lock (gate)
        {
            RequireDecisionNonce(entry, nonce, sessionId);
            if (entry.RemovalPlan is not { } prior || prior.DecisionDigest != digest ||
                prior.AppId != plan.AppId || prior.Identity != plan.Identity)
                throw new AppLifecycleException("approval_invalid", "The removal review changed. Open its Core page again.");
            entry.RemovalPlan = plan;
            var nextNonce = IssueNonce(entry, sessionId);
            entry.RemovalReviewed = !plan.Options.DeleteSource ||
                (!plan.Options.IgnoreRuntimeErrors && plan.SourceReview?.Unknown != true);
            return nextNonce;
        }
    }

    public void Decide(InstallationApproval entry, string nonce, string sessionId, bool approve, IReadOnlyList<string>? optionalPermissions = null, bool agentEnabled = false, IReadOnlyList<string>? agentSkills = null,
        bool? autostart = null, bool saveEnvironmentConsent = false, string? removalDigest = null)
    {
        lock (gate)
        {
            RequireDecisionNonce(entry, nonce, sessionId);
            if (approve)
            {
                // Old clients may approve their frozen granular choices, never a full-folder review.
                if (entry.RemovalPlan?.Options.DeleteAppDirectory == true && (!entry.RemovalReviewed || removalDigest is null))
                    throw new AppLifecycleException("approval_invalid", "Review full removal before confirming.");
                if (removalDigest is not null && entry.RemovalPlan?.DecisionDigest != removalDigest)
                    throw new AppLifecycleException("approval_invalid", "The removal review changed. Open its Core page again.");
                entry.SaveEnvironmentConsent = entry.EnvironmentPlan is not null && saveEnvironmentConsent;
                if (entry.AssistantAccessPlan is { } agent)
                {
                    var selectedSkills = agentSkills ?? [];
                    if (selectedSkills.Any(key => !agent.Target.Skills.Any(skill => skill.Key == key && skill.Digest is not null)))
                        throw new AppLifecycleException("agent_skill_changed", "Select only instructions shown in this review.");
                    entry.AgentEnabled = agentEnabled;
                    entry.AgentSkills = selectedSkills.Distinct(StringComparer.Ordinal).ToArray();
                }
                var declared = entry.WorkspaceManifest?.OptionalPermissions ?? entry.PermissionPlan?.Optional ?? entry.InstallPlan?.OptionalCorePermissions ?? entry.UpdatePlan?.TargetOptionalCorePermissions ?? [];
                var selected = optionalPermissions ?? [];
                _ = CoreAppPermissions.ResolveGrants([], declared, selected);
                if (entry.InstallPlan is { RuntimeChoices.Count: > 0 } install &&
                    !install.RuntimeChoices.Any(choice => choice.Key == install.TargetRuntime && choice.Available))
                    throw new AppLifecycleException("runtime_adapter_missing", "Choose an available runtime and review it before installing.");
                entry.SelectedOptionalPermissions = selected.Distinct(StringComparer.Ordinal).ToArray();
                if (entry.InstallPlan is not null && autostart is not null) entry.Autostart = autostart.Value;
            }
            entry.DecisionNonce = null;
            entry.DecisionSession = null;
            entry.Status = approve ? "executing" : "denied";
            if (!approve) { entry.Settings = null; entry.IdentityToken = null; }
        }
    }

    public void Complete(InstallationApproval entry, string? error)
    {
        lock (gate)
        {
            entry.Error = error;
            entry.Status = error is null ? "succeeded" : "failed";
            entry.Settings = null;
            entry.IdentityToken = null;
        }
    }

    public InstallationRequestView View(InstallationApproval entry, string origin)
    {
        lock (gate)
            return new(entry.Id, entry.Status, entry.InstallPlan, entry.UpdatePlan,
                $"{origin.TrimEnd('/')}/install/confirm/{entry.Id}", entry.ExpiresAt, entry.Error, entry.PermissionPlan, entry.RemovalPlan, entry.HostPathPlan, entry.EnvironmentPlan, entry.WorkspaceManifest);
    }
}

internal sealed class InstallationApproval
{
    public string Id { get; } = Convert.ToHexString(RandomNumberGenerator.GetBytes(24)).ToLowerInvariant();
    public required string UserId { get; init; }
    public string? CallerAppId { get; init; }
    public string? IdentityToken { get; set; }
    public required string CallerName { get; init; }
    public required DateTimeOffset ExpiresAt { get; init; }
    public AppInstallPlan? InstallPlan { get; set; }
    public AppUpdatePlan? UpdatePlan { get; init; }
    public AppPermissionPlan? PermissionPlan { get; init; }
    public AppDevelopmentAccessPlan? WorkspaceManifest { get; init; }
    public AssistantAccessPlan? AssistantAccessPlan { get; init; }
    public AssistantAccessBatchPlan? AssistantAccessBatch { get; init; }
    public McpToolReview? McpTools { get; init; }
    internal string? McpRequestId => McpTools?.RequestId ?? AssistantAccessBatch?.RequestId;
    public string? McpRequestDigest { get; init; }
    public bool AgentEnabled { get; set; }
    public IReadOnlyList<string> AgentSkills { get; set; } = [];
    public AppRemovalPlan? RemovalPlan { get; set; }
    public HostPathApprovalPlan? HostPathPlan { get; init; }
    public CoreEnvironmentConsentPlan? EnvironmentPlan { get; init; }
    public bool SaveEnvironmentConsent { get; set; }
    public IReadOnlyList<string>? SelectedOptionalPermissions { get; set; }
    public string? FeedsUrl { get; init; }
    public string? FeedId { get; init; }
    public string Status { get; set; } = "draft";
    public IReadOnlyDictionary<string, string?>? Settings { get; set; }
    public bool Autostart { get; set; } = true;
    public string? Error { get; set; }
    internal bool RemovalReviewed { get; set; }
    internal string? DecisionNonce { get; set; }
    internal string? DecisionSession { get; set; }
    public bool RequiresSources { get; init; }
    public string? Permission => McpTools is not null ? CoreAppPermissions.UseMcp
        : AssistantAccessBatch is { } batch ? (CallerAppId == batch.AssistantId ? CoreAppPermissions.RequestMcpAccess : CoreAppPermissions.ConfigureCore) : WorkspaceManifest is not null ? CoreAppPermissions.AppLifecycle : EnvironmentPlan is not null ? CoreAppPermissions.CoreEnvironmentsManage : PermissionPlan is not null || AssistantAccessPlan is not null ? null : HostPathPlan?.Change.Permission ?? CoreAppPermissions.Install;
}

internal sealed record InstallationPrepare(string? ManifestPath = null, string? FeedsUrl = null,
    string? FeedId = null, string? SelectedRuntime = null, string? UpdateAppId = null, string? PlanDigest = null, PrivateSourceChoice? SourceConnections = null, string? PermissionsAppId = null,
    string? RemoveAppId = null, AppRemoveRequest? RemovalOptions = null, HostPathChange? HostPathChange = null, AppDevelopmentAccessPlan? WorkspaceManifest = null, AssistantAccessChange? AssistantAccess = null,
    McpToolChangeRequest? McpTools = null);
internal sealed record InstallationSubmit(IReadOnlyDictionary<string, string?>? Settings = null, bool? Autostart = null);
internal sealed record InstallationRequestView(string Id, string Status, AppInstallPlan? Plan, AppUpdatePlan? UpdatePlan,
    string ApprovalUrl, DateTimeOffset ExpiresAt, string? Error, AppPermissionPlan? PermissionPlan = null, AppRemovalPlan? RemovalPlan = null, HostPathApprovalPlan? HostPathPlan = null, CoreEnvironmentConsentPlan? EnvironmentPlan = null, AppDevelopmentAccessPlan? WorkspaceManifest = null);

internal sealed record AppRemovalPlan(string AppId, string DisplayName, string Version,
    AppRemoveRequest Options, AppRemovalImpact Impact)
{
    internal string Identity { get; init; } = "";
    public AppSourceReview? SourceReview { get; init; }
    internal string DecisionDigest => DevelopmentWorkspaceService.Hash(Identity + "\n" + CoreJson.Text(this));
}

internal sealed record AppPermissionPlan(string AppId, string DisplayName, DateTimeOffset InstalledAt,
    string? Revision, IReadOnlyList<string> Required, IReadOnlyList<string> Optional, IReadOnlyList<string> Granted,
    string? Source = null, string? Runtime = null, string? ManifestDigest = null, string? Identity = null,
    IReadOnlyList<string>? AcceptedRequired = null, IReadOnlyList<string>? AcceptedOptional = null)
{
    // Server-side binding for this one-use review, never supplied by the requesting app.
    internal string? DevelopmentOperationId { get; init; }
}
