using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed partial class DevelopmentWorkspaceService
{
    private string ProgressPath(WorkspaceOwner owner)
        => System.IO.Path.Combine(Root, "progress", WorkspaceIdFor(owner) + ".json");

    private async Task<WorkspaceProgressRecord?> ReadProgressAsync(WorkspaceOwner owner, CancellationToken ct)
    {
        WorkspaceProgressRecord? record;
        try
        {
            var path = ProgressPath(owner);
            if (CoreDataPaths.ContainsSymbolicLink(Root, path))
                throw Error("progress_unavailable", "Workspace progress storage cannot contain symbolic links.");
            record = await recordCache.ReadAsync<WorkspaceProgressRecord>(path, ct);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            throw Error("progress_unavailable", "Cannot read the workspace progress record.");
        }
        if (record is not null && (record.Revision < 1 || record.Progress?.Steps is not { Length: > 0 } steps
            || steps.Any(step => step is null) || record.Operations is null || record.Operations.Any(op => op is null)))
            throw Error("progress_unavailable", "Workspace progress needs recovery.");
        return record;
    }

    // Authorization and group lookup happen in the caller, including for a read with no checklist.
    internal Task<WorkspaceProgressView> GetProgressAsync(WorkspaceOwner owner, CancellationToken ct)
        => Locked(Hash(OwnerIdentity(owner)), async () =>
        {
            var record = await ReadProgressAsync(owner, ct);
            return new WorkspaceProgressView(WorkspaceIdFor(owner), record?.Revision ?? 0, record?.Progress,
                await ProgressAllocationAsync(owner, ct));
        }, ct);

    // Re-creating a deleted workspace can reuse its logical ID. Bind requests to this
    // allocation, even before a checklist exists and when a session changes workspace.
    private async Task<string> ProgressAllocationAsync(WorkspaceOwner owner, CancellationToken ct)
        => Hash(WorkspaceIdFor(owner) + "\n" + await JsonStorage.ReadAsync<string>(AllocationGenerationPath(owner), ct));

    internal async Task<WorkspaceProgressWarning?> ProgressWarningAsync(WorkspaceOwner owner, CancellationToken ct)
    {
        WorkspaceProgressRecord? record;
        try { record = await ReadProgressAsync(owner, ct); }
        catch (AppLifecycleException ex) when (ex.Code == "workspace_progress_unavailable")
        {
            // Completion needs positive evidence. Delete can still show this warning and proceed.
            return new(0, 0, "Workspace progress is unavailable. Check for unfinished work before continuing.");
        }
        if (record?.Progress is not { CompletedAt: null } progress) return null;
        var remaining = progress.Steps.Count(s => !Finished(s));
        var blocked = progress.Steps.Count(s => s.Status is "blocked" or "waiting_for_input");
        return new(remaining, blocked, remaining == 0
            ? "All steps are accounted for, but workspace progress has not been marked complete."
            : $"Workspace progress is unfinished. {remaining} of {progress.Steps.Length} steps remain, including {blocked} blocked or waiting for input.");
    }

    internal Task<WorkspaceProgressView> ChangeProgressAsync(WorkspaceOwner owner, WorkspaceOwner actor,
        WorkspaceProgressCommand input, CancellationToken ct)
        => Locked(Hash(OwnerIdentity(owner)), async () =>
        {
            RequestId(input.RequestId);
            var workspaceId = WorkspaceIdFor(owner);
            await RequireWorkspaceUserAsync(actor.UserId, ct);
            var trees = (await ListAsync(null, true, ct)).Workspaces.Where(t => t.WorkspaceId == workspaceId).ToArray();
            if (trees.Length == 0) throw Error("not_found", "Workspace not found.");

            var allocation = await ProgressAllocationAsync(owner, ct);
            if (input.ExpectedAllocation != allocation)
                throw Error("allocation_conflict", "Workspace allocation changed. Read progress again before deciding what applies.");
            var snapshot = await ReadProgressAsync(owner, ct);
            var actorId = Hash(OwnerIdentity(actor));
            var requestId = Guid.Parse(input.RequestId).ToString("N");
            var arguments = input switch
            {
                WorkspaceProgressCreate cmd => "create:" + CoreJson.Text(cmd),
                WorkspaceProgressUpdate cmd => "update:" + CoreJson.Text(cmd),
                WorkspaceProgressStep cmd => "step:" + CoreJson.Text(cmd),
                WorkspaceProgressComplete cmd => "complete:" + CoreJson.Text(cmd),
                _ => throw Error("operation_invalid", "Unknown progress command.")
            };
            var fingerprint = Hash(actorId + "\n" + arguments);
            var prior = snapshot?.Operations.FirstOrDefault(o => o.Id == requestId);
            if (prior is not null)
            {
                if (prior.Fingerprint != fingerprint)
                    throw Error("request_conflict", "Reuse the original actor, action and arguments with this requestId.");
                return new WorkspaceProgressView(workspaceId, snapshot!.Revision, snapshot.Progress, allocation);
            }

            await RequireOpenWorkflow(owner, ct);
            if (trees.All(t => t.State == "released")) throw Error("workflow_closed", "This workspace has been released.");
            var author = actor.IsExternal
                ? new WorkspaceProgressActor(actorId, null, null, actor.External!.Label)
                : new WorkspaceProgressActor(actorId, actor.AppId, actor.SessionId, null);
            var progress = ApplyProgress(snapshot, input, author, clock.UtcNow);
            var next = new WorkspaceProgressRecord((snapshot?.Revision ?? 0) + 1, progress,
                [.. snapshot?.Operations ?? [], new(requestId, fingerprint)]);
            ct.ThrowIfCancellationRequested();
            await JsonStorage.WriteAsync(ProgressPath(owner), next, restrictToOwner: true);
            // The inspection stream filters by worktree ID. Any one child invalidates this group.
            observationState?.Publish(trees[0].Id);
            return new WorkspaceProgressView(workspaceId, next.Revision, progress, allocation);
        }, ct);

    private static WorkspaceProgress ApplyProgress(WorkspaceProgressRecord? record, WorkspaceProgressCommand input,
        WorkspaceProgressActor actor, DateTimeOffset now)
    {
        if (input is WorkspaceProgressCreate create)
        {
            if (record is not null) throw Error("progress_exists", "This workspace already has progress. Read it before updating.");
            ValidateProgressText(create.Goal, 500);
            return new(create.Goal, MergeSteps([], create.Steps, now), now);
        }
        if (record is null) throw Error("progress_not_found", "Create workspace progress before updating it.");
        var progress = record.Progress;
        if (progress.CompletedAt is not null && input is not WorkspaceProgressStep { Status: "pending" })
            throw Error("progress_completed", "Return a step to pending explicitly to reopen this progress.");
        if (input is WorkspaceProgressStep change)
        {
            // Step revisions allow independent agents to submit changes from the same observation.
            var index = Array.FindIndex(progress.Steps, step => step.Id == change.StepId);
            if (index < 0) throw Error("step_not_found", "Unknown workspace progress step.");
            var steps = progress.Steps.ToArray();
            steps[index] = ChangeStep(steps[index], change, actor, now);
            return progress with { Steps = steps, UpdatedAt = now, CompletedAt = null, Summary = null };
        }

        if (input is WorkspaceProgressUpdate update)
        {
            RequireProgressRevision(update.ExpectedRevision, record.Revision);
            if (update.Goal is null && update.Steps is not { Length: > 0 })
                throw Error("progress_invalid", "Supply a goal or one or more step definitions.");
            if (update.Goal is not null) ValidateProgressText(update.Goal, 500);
            return progress with
            {
                Goal = update.Goal ?? progress.Goal, UpdatedAt = now,
                Steps = update.Steps is null ? progress.Steps : MergeSteps(progress.Steps, update.Steps, now)
            };
        }

        var complete = (WorkspaceProgressComplete)input;
        RequireProgressRevision(complete.ExpectedRevision, record.Revision);
        if (progress.Steps.Any(s => !Finished(s)))
            throw Error("progress_incomplete", "Complete or explicitly account for each unfinished step before finishing progress.");
        if (complete.Summary is not null) ValidateProgressText(complete.Summary, 2048, multiline: true);
        return progress with { CompletedAt = now, Summary = complete.Summary, UpdatedAt = now };
    }

    private static bool Finished(WorkspaceProgressStepState step) => step.Status is "completed" or "skipped";

    private static void RequireProgressRevision(long expected, long actual)
    {
        if (actual != expected)
            throw Error("revision_conflict", "Workspace progress changed. Read the current steps and reconcile before retrying.");
    }

    private static WorkspaceProgressStepState[] MergeSteps(WorkspaceProgressStepState[] current,
        WorkspaceProgressItem[] changes, DateTimeOffset now)
    {
        const int maxSteps = 128;
        if (changes is null || changes.Length is 0 or > maxSteps)
            throw Error("progress_invalid", $"Supply between one and {maxSteps} step definitions.");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var steps = current.ToList();
        foreach (var item in changes)
        {
            if (item is null || string.IsNullOrEmpty(item.Id) || item.Id.Length > 64 ||
                item.Id.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_' or '.')) || !ids.Add(item.Id))
                throw Error("progress_invalid", "Use unique step IDs of up to 64 ASCII letters, digits, periods, underscores or hyphens.");
            ValidateProgressText(item.Title, 300);
            if (item.Phase is not null) ValidateProgressText(item.Phase, 120);
            var index = steps.FindIndex(s => s.Id == item.Id);
            if (index < 0)
            {
                if (steps.Count >= maxSteps) throw Error("progress_invalid", $"Use at most {maxSteps} steps per workspace.");
                steps.Add(new(item.Id, item.Title, item.Phase, UpdatedAt: now));
                continue;
            }

            var previous = steps[index];
            if (previous.Title == item.Title && previous.Phase == item.Phase) continue;
            if (previous.Status != "pending")
                throw Error("step_conflict", "Return the step to pending before changing its definition.");
            steps[index] = previous with { Title = item.Title, Phase = item.Phase, Revision = previous.Revision + 1, UpdatedAt = now };
        }
        // Omitting a step never removes it or discards another session's result.
        return steps.ToArray();
    }

    private static WorkspaceProgressStepState ChangeStep(WorkspaceProgressStepState step, WorkspaceProgressStep change,
        WorkspaceProgressActor actor, DateTimeOffset now)
    {
        RequireProgressRevision(change.ExpectedStepRevision, step.Revision);
        if (change.Status is not ("pending" or "in_progress" or "completed" or "skipped" or "blocked" or "waiting_for_input"))
            throw Error("progress_invalid", "Unknown step status.");
        if (step.Status == "in_progress" && step.Actor?.Id != actor.Id && !change.TakeOver)
            throw Error("step_conflict", "Another session claimed this step. Check its activity and explicitly take over if needed.");
        if (Finished(step) && change.Status != "pending")
            throw Error("step_conflict", "Return this step to pending before starting new work.");
        if (change.Status is "completed" or "skipped" or "blocked" or "waiting_for_input" && string.IsNullOrWhiteSpace(change.Result))
            throw Error("progress_invalid", "Supply the verified result, reason for skipping or blocker.");
        if (change.Status is "blocked" or "waiting_for_input" && string.IsNullOrWhiteSpace(change.NextAction))
            throw Error("progress_invalid", "State the next action needed to resume this step.");
        if (change.Result is not null) ValidateProgressText(change.Result, 2048, multiline: true);
        if (change.NextAction is not null) ValidateProgressText(change.NextAction, 1024, multiline: true);
        return step with
        {
            Status = change.Status, Actor = actor, Revision = step.Revision + 1, UpdatedAt = now,
            Result = change.Result ?? (change.Status == "in_progress" ? step.Result : null),
            NextAction = change.NextAction ?? (change.Status == "in_progress" ? step.NextAction : null)
        };
    }

    private static void ValidateProgressText(string? value, int limit, bool multiline = false)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > limit ||
            value.Any(c => char.IsControl(c) && !(multiline && c is '\r' or '\n' or '\t')))
            throw Error("progress_invalid", $"Use nonempty text up to {limit} characters without unexpected control characters.");
    }
}
