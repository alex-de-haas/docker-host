namespace Haas.Hosty.Core;

internal static class WorkspacePreparationAudit
{
    internal static async Task RecordAsync(AuditStore audit, IClock clock, string userId, WorkspacePrepare input,
        WorkspacePreparationResult result, bool includeAssistant = false)
    {
        foreach (var (tree, worktreeRequestId) in result.Worktrees)
        {
            var preparations = tree.Operations.Where(operation => operation.Kind == "prepare");
            var operation = preparations.FirstOrDefault(operation => operation.Id == worktreeRequestId);
            var details = new Dictionary<string, string>
            {
                ["requestId"] = input.RequestId,
                ["targetKind"] = input.Target?.Kind ?? "app",
            };
            if (input.Target is null) details["appId"] = input.AppId;
            if (input.Target?.Kind == "repository") details["repository"] = tree.StandaloneRepository!;
            if (operation is not null)
            {
                // Allocation writes the first preparation receipt before materializing the worktree.
                // A replay retains its original allocation outcome, including on older worktrees.
                details["disposition"] = preparations.First().Id == worktreeRequestId ? "created" : "reused";
            }
            if (includeAssistant) details["assistant"] = tree.Owner.AppId;
            try
            {
                await audit.AppendAsync(new("audit_" + Guid.NewGuid().ToString("N"), "development.workspace.prepare",
                    "workspace", tree.Id, operation?.State ?? tree.State, userId, clock.UtcNow, details), CancellationToken.None);
            }
            catch (Exception ex) { Console.Error.WriteLine("[audit] Cannot record workspace preparation: " + ex.Message); }
        }
    }
}
