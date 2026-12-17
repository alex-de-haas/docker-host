namespace Haas.Hosty.Core;

// Commands contain only work data. The transport resolves both the allocation and the acting identity.
internal abstract record WorkspaceProgressCommand(string RequestId, string ExpectedAllocation);
internal sealed record WorkspaceProgressItem(string Id, string Title, string? Phase = null);
internal sealed record WorkspaceProgressCreate(string RequestId, string ExpectedAllocation, string Goal, WorkspaceProgressItem[] Steps)
    : WorkspaceProgressCommand(RequestId, ExpectedAllocation);
internal sealed record WorkspaceProgressUpdate(string RequestId, string ExpectedAllocation, long ExpectedRevision, string? Goal = null,
    WorkspaceProgressItem[]? Steps = null) : WorkspaceProgressCommand(RequestId, ExpectedAllocation);
internal sealed record WorkspaceProgressStep(string RequestId, string ExpectedAllocation, string StepId, long ExpectedStepRevision, string Status,
    string? Result = null, string? NextAction = null, bool TakeOver = false) : WorkspaceProgressCommand(RequestId, ExpectedAllocation);
internal sealed record WorkspaceProgressComplete(string RequestId, string ExpectedAllocation, long ExpectedRevision, string? Summary = null)
    : WorkspaceProgressCommand(RequestId, ExpectedAllocation);

internal sealed record WorkspaceProgressActor(string Id, string? AppId, string? SessionId, string? Label);
internal sealed record WorkspaceProgressStepState(string Id, string Title, string? Phase, long Revision = 1,
    string Status = "pending", string? Result = null, string? NextAction = null, WorkspaceProgressActor? Actor = null,
    DateTimeOffset? UpdatedAt = null);
internal sealed record WorkspaceProgress(string Goal, WorkspaceProgressStepState[] Steps, DateTimeOffset UpdatedAt,
    DateTimeOffset? CompletedAt = null, string? Summary = null);
internal sealed record WorkspaceProgressView(string WorkspaceId, long Revision, WorkspaceProgress? Progress, string Allocation);
internal sealed record WorkspaceProgressWarning(int RemainingSteps, int BlockedSteps, string Message);

// Persist the snapshot and its receipts atomically. Never send the receipt log to clients.
internal sealed record WorkspaceProgressReceipt(string Id, string Fingerprint);
internal sealed record WorkspaceProgressRecord(long Revision, WorkspaceProgress Progress, WorkspaceProgressReceipt[] Operations);
