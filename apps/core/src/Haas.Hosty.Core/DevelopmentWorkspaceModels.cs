using System.Text.Json.Serialization;

namespace Haas.Hosty.Core;

internal sealed record ExternalWorkspacePrincipal(string PrincipalId, string Label);

internal sealed record WorkspaceOwner(string AppId, DateTimeOffset Installation, string UserId, string SessionId)
{
    // Omitting this field for assistant owners preserves their serialized allocation identity.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ExternalWorkspacePrincipal? External { get; init; }

    [JsonIgnore]
    public bool IsExternal => External is not null;

    public static WorkspaceOwner ForExternal(string userId, string principalId, string taskId, string label)
        => new("", DateTimeOffset.UnixEpoch, userId, taskId) { External = new(principalId, label) };

    public bool SameIdentity(WorkspaceOwner other)
        => IsExternal == other.IsExternal && (External is { } principal
            ? UserId == other.UserId && SessionId == other.SessionId && principal.PrincipalId == other.External!.PrincipalId
            : this == other);
}
internal sealed record WorkspaceCoreBinding(string SourceRevision, string ProjectPath);
internal sealed record WorkspaceApp(string AppId, DateTimeOffset Installation, string? Subpath);
internal sealed record WorkspaceSourceBinding(string AppId, DateTimeOffset Installation, string[] SourceIds,
    string[] ServiceKeys, string? TargetBranch, bool Primary, bool Previous = false);
internal sealed record WorkspaceSourceTarget(string Kind, string? AppId = null, string? SourceRevision = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Repository = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ConnectionId = null)
{
    internal (string Scope, string Permission)? Authority => Kind switch
    {
        "core" => (AccessTokenScopes.McpCoreSource, CoreAppPermissions.PrepareCoreSource),
        "repository" => (AccessTokenScopes.McpRepositorySource, CoreAppPermissions.PrepareRepositorySource),
        _ => null
    };
}
internal sealed record WorkspaceCoreTarget(bool Available, string? SourceRevision = null, string? SourceRef = null, string? Reason = null);
internal sealed record WorkspacePrepare(string RequestId, string SessionId, string AppId = "", string? SessionPath = null, string? TargetBranch = null,
    string? LeaseId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ExternalLabel = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ExpectedLocalHead = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Name = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyDictionary<string, string>? SourceConnections = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] WorkspaceSourceTarget? Target = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? WorkspaceId = null)
{
    internal WorkspacePrepare NormalizeTarget()
    {
        if (Target is { Kind: "repository", AppId: null, SourceRevision: null, Repository: { Length: > 0 and <= 256 } slug,
                ConnectionId: { Length: > 0 and <= 256 } connection } && string.IsNullOrEmpty(AppId)
            && ExpectedLocalHead is null && SourceConnections is null && !string.IsNullOrWhiteSpace(connection)
            && connection == connection.Trim() && !connection.Any(char.IsControl)
            && !slug.Any(char.IsControl) && !slug.EndsWith(".git", StringComparison.OrdinalIgnoreCase)
            && (WorkspaceId is null || WorkspaceId.Length == 64 && WorkspaceId.All(char.IsAsciiHexDigitLower)))
        {
            try { GitHubPublicationProvider.Slug(slug); }
            catch (PublicationException) { throw new AppLifecycleException("workspace_target_invalid", "Use a GitHub owner/name."); }
            return this with { AppId = "" };
        }
        if (Target is { Kind: "core", AppId: null, Repository: null, ConnectionId: null } core && string.IsNullOrEmpty(AppId)
            && SourceConnections is null && (core.SourceRevision is null || !string.IsNullOrWhiteSpace(core.SourceRevision))
            && (WorkspaceId is null || WorkspaceId.Length == 64 && WorkspaceId.All(char.IsAsciiHexDigitLower)))
            return this with { AppId = "" };
        if (WorkspaceId is null)
        {
            if (Target is null && !string.IsNullOrWhiteSpace(AppId)) return this;
            if (Target is { Kind: "app", SourceRevision: null, Repository: null, ConnectionId: null } app && !string.IsNullOrWhiteSpace(app.AppId)
                && string.IsNullOrEmpty(AppId))
                return this with { AppId = app.AppId, Target = null };
        }
        throw new AppLifecycleException("workspace_target_invalid",
            "Choose appId, an app target, Core, or a GitHub repository with owner/name and a connectionId.");
    }
}
internal sealed record WorkspacePreparationFailure(string Repository, string[] SourceIds, string Code, string Error);
internal sealed record WorkspacePreparationLease(string WorktreeId, string RequestId, string LeaseId);
internal sealed record WorkspacePreparedWorktree(DevelopmentWorkspace Tree, string RequestId);
internal sealed record WorkspacePreparationResult(DevelopmentWorkspace? Primary, WorkspacePreparedWorktree[] Worktrees,
    WorkspacePreparationFailure[] Failures, WorkspacePreparationLease[] Leases, bool UsesNamedSources = false, string? WorkspaceId = null)
{
    public bool Complete => Failures.Length == 0;
}
internal sealed record WorkspacePreparationRepository(string Repository, string RequestId, string? LeaseId,
    WorkspaceSourceBinding Binding, string? ConnectionId, WorkspacePreparationFailure? AdmissionFailure = null, string? AllocationGeneration = null);
internal sealed record WorkspacePreparationReceipt(string Fingerprint, string ManifestRevision, DateTimeOffset Installation, string WorkspaceId,
    WorkspacePreparationRepository[] Repositories, WorkspacePreparationFailure[]? Failures = null, string? AllocationGeneration = null);
internal sealed record WorkspaceCommand(string RequestId, string? ExpectedHead = null, string? Message = null,
    string[]? Paths = null, string? AuthorName = null, string? AuthorEmail = null, string? LeaseId = null,
    string[]? PullRequests = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ExpectedRemoteHead = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? AllowUnrelatedHistories = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReviewId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ConnectionId = null);
internal sealed record WorkspaceDiffRequest(string Path, string View = "session");
internal sealed record WorkspaceMergeConflict(string[]? Paths, bool Truncated = false);
internal sealed record WorkspaceOperation(string Id, string Kind, string Fingerprint, string State,
    string? BeforeHead = null, string? ResultHead = null, string? Error = null, WorkspaceCommand? Command = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] LocalRemoteCommand? RemoteCommand = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] WorkspaceOwner? Actor = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] WorkspaceMergeConflict? MergeConflict = null);
internal sealed record WorkspaceObservation(DateTimeOffset At, string State, string? Head = null,
    string? TargetHead = null, int? Ahead = null, int? Behind = null, bool Conflict = false,
    AppSourceStatus? Local = null, string[]? SessionFiles = null, string? Error = null);
internal sealed record DevelopmentWorkspace
{
    public required string Id { get; init; }
    public required WorkspaceOwner Owner { get; init; }
    // Projection only; canonical display metadata belongs to the aggregate workspace.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Name { get; init; }
    // Derived from the persisted owner; existing worktree allocation and replay IDs stay unchanged.
    public string WorkspaceId => DevelopmentWorkspaceService.Hash("workspace\n" + DevelopmentWorkspaceService.OwnerIdentity(Owner));
    public required string Repository { get; init; }
    public required string RepositoryId { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? AllocationGeneration { get; init; }
    public required string Path { get; init; }
    public required string Branch { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public WorkspaceBranchNaming? BranchNaming { get; init; }
    public required string TargetBranch { get; init; }
    public required string OriginalBase { get; init; }
    public required string IntegrationBase { get; init; }
    public required string? SessionPath { get; init; }
    public SourceReadGrant? SourceGrant { get; init; }
    public string State { get; init; } = "preparing";
    // Collection projection only; the logical workspace owns the workflow record.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? WorkflowState { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public DateTimeOffset? CompletedAt { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public WorkspaceCoreBinding? Core { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? StandaloneRepository { get; init; }
    [JsonIgnore]
    public bool RepositoryOnly => StandaloneRepository is not null && Core is null && Apps.Length == 0 && ServiceSources is not { Length: > 0 };
    public WorkspaceApp[] Apps { get; init; } = [];
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public WorkspaceSourceBinding[]? ServiceSources { get; init; }
    public WorkspaceOperation[] Operations { get; init; } = [];
    public string[] Leases { get; init; } = [];
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public WorkspaceLeaseClaim[]? LeaseClaims { get; init; }
    // Only Core resource owners can release persistent consumer references.
    public string[] SandboxConsumers { get; init; } = [];
    public string[] PullRequests { get; init; } = [];
    public LocalRemoteObservation? RemoteObservation { get; init; }
    public WorkspaceObservation? Observation { get; init; }
    public DateTimeOffset? UpdatedAt { get; init; }
    public string? SourceStamp { get; init; }
}
internal sealed record WorkspaceList(DevelopmentWorkspace[] Workspaces, WorkspacePermissions? Permissions = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? NextCursor = null);
