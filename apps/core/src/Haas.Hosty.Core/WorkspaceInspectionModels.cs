namespace Haas.Hosty.Core;

// A read projection, deliberately excluding source credentials, transcripts and replay command bodies.
internal sealed record WorkspacePermissions(bool Read, bool Manage, string UserId, string? ApplicationId);
internal sealed record WorkspaceInventory(InspectedWorkspace[] Workspaces, DateTimeOffset ObservedAt, WorkspacePermissions? Permissions = null, WorkspaceRemovalView[]? Removals = null);
internal sealed record WorkspaceRemovalView(string WorkspaceId, string RequestId, string Name, string? Reason);
internal sealed record InspectedWorkspace(string Id, string State, InspectionOwner Owner, InspectedWorktree[] Worktrees)
{
    public WorkspacePermissions? Permissions { get; init; }
    public WorkspaceParticipationView? Participation { get; init; }
    public string Name { get; init; } = "Workspace";
    public WorkspaceWorkflow Workflow { get; init; } = new();
    public WorkspacePullRequestSummary? PullRequestSummary { get; init; }
    public DateTimeOffset? UpdatedAt { get; init; }
}
internal sealed record InspectionOwner(string Kind, string Label, string Reference, string? AppId, string? SessionUrl, string? SessionUnavailable);
internal sealed record WorkspaceDestination(string? Url, string? Unavailable);
internal sealed record InspectionApp(string AppId, string Name, string? Subpath, bool Installed, bool LocalGit = false);
internal sealed record InspectionOperation(string Id, string Kind, string State, string? Error);
internal sealed record InspectionCommit(string Sha, string Author, string At, string Subject);
internal sealed record InspectionConsumer(string Kind, string Reference, string? Name = null, string? ManagementUrl = null);
internal sealed record InspectionPullRequest(string Url, string? PublishedHead, PublicationObservation? Observation, string? Unavailable,
    bool Historical = false);
internal sealed record InspectedWorktree(string Id, string WorkspaceId, string Repository, string Branch, string TargetBranch,
    string OriginalBase, string IntegrationBase, string Path, string State, InspectionApp[] Apps,
    WorkspaceObservation? Observation, InspectionOperation[] Operations, string[] Leases,
    InspectionPullRequest[] PullRequests, InspectionConsumer[] Consumers, InspectionCommit[] Commits,
    bool CommitsTruncated = false, string? DetailError = null)
{
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public WorkspaceSourceBinding[]? ServiceSources { get; init; }
    public AppSourceFile[] SessionChanges { get; init; } = [];
    public bool Core { get; init; }
    public string? StandaloneRepository { get; init; }
    public bool RepositoryOnly { get; init; }
    public bool HasSandboxConsumers { get; init; }
    public string ObservationRevision { get; init; } = "";
    public string ObservationHealth { get; init; } = "unknown";
}
