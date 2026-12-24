using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record ActionsRerunReceipt(string Fingerprint, string State, ErrorResponse? Rejected = null);

internal sealed class ActionsRerunService(CoreDataPaths paths, AuditStore audit, IClock clock)
{
    // UseForSourceAsync serializes one user's UUIDs. The same run may also be
    // accessible through another user's connection while GitHub still shows the old attempt.
    private readonly SemaphoreSlim attempts = new(1, 1);

    internal async Task<ActionsRerunResult> RequestAsync(IActionsProvider provider, UserProviderConnection connection,
        ActionsRerun input, Func<Task> revalidate, CancellationToken ct)
    {
        if (!Guid.TryParse(input.RequestId, out var id) || id == Guid.Empty)
            throw new PublicationException("request_invalid", "Supply a non-empty request UUID.");
        input = input with { RequestId = id.ToString("D") };
        var root = Path.Combine(paths.CoreRoot, "development", "actions-reruns");
        var key = DevelopmentWorkspaceService.Hash(connection.UserId + "\n" + input.RequestId);
        var file = Path.Combine(root, key + ".json");
        var fingerprint = DevelopmentWorkspaceService.Hash(CoreJson.Text(input) + "\n" + connection.Provider + "\n" + connection.AccountId);
        var result = new ActionsRerunResult(input.RequestId, input.RunId, input.ExpectedAttempt, "accepted");
        var prior = await JsonStorage.ReadAsync<ActionsRerunReceipt>(file, ct);
        if (prior is not null)
        {
            if (prior.Fingerprint != fingerprint)
                throw new PublicationException("request_conflict", "This retry UUID belongs to different arguments.");
            if (prior.Rejected is { } failure) throw new UserConnectionException(failure.Code, failure.Message, 409);
            return prior.State == "accepted" ? result : throw Uncertain();
        }
        if (File.Exists(file)) throw Uncertain();

        Task Audit(string outcome) => audit.AppendAsync(new("audit_" + Guid.NewGuid().ToString("N"),
            "development.actions.rerun_failed", "repository", input.Repository, outcome, connection.UserId,
            clock.UtcNow, new Dictionary<string, string>
            {
                ["requestId"] = input.RequestId, ["provider"] = connection.Provider, ["runId"] = input.RunId.ToString(),
                ["headSha"] = input.ExpectedHeadSha, ["attempt"] = input.ExpectedAttempt.ToString()
            }));

        var receipt = new ActionsRerunReceipt(fingerprint, "pending");
        string? reservation = null;
        async Task BeforeSend()
        {
            // The provider has verified access, repository, SHA, attempt and failure.
            var attempt = DevelopmentWorkspaceService.Hash($"{connection.Provider}\n{input.Repository.ToLowerInvariant()}\n{input.RunId}\n{input.ExpectedAttempt}");
            var marker = Path.Combine(root, "attempts", attempt + ".json");
            await attempts.WaitAsync(ct);
            try
            {
                await revalidate();
                var existing = await JsonStorage.ReadAsync<ActionsRerunReceipt>(marker, ct);
                if (existing is not null ? existing.State != "rejected" : File.Exists(marker))
                    throw new PublicationException("actions_attempt_reserved",
                        "A retry may already have been submitted for this attempt. Inspect actions_get_run.");
                await JsonStorage.WriteDurablePrivateAsync(file, receipt, ct);
                await Audit("accepted");
                await JsonStorage.WriteDurablePrivateAsync(marker, receipt, ct);
                reservation = marker;
            }
            finally { attempts.Release(); }
        }

        try { await provider.RerunFailedAsync(connection, input, BeforeSend, ct); }
        catch (UserConnectionException ex) when (reservation is not null)
        {
            // Only a definitive provider refusal releases this attempt for a new request.
            var rejected = receipt with { State = "rejected", Rejected = new(ex.Code, ex.Message) };
            await JsonStorage.WriteDurablePrivateAsync(file, rejected, default);
            await JsonStorage.WriteDurablePrivateAsync(reservation, rejected, default);
            await Audit("refused");
            throw;
        }
        catch (Exception ex) when (reservation is not null && ex is HttpRequestException or OperationCanceledException
            or IOException or PublicationException or JsonException)
        {
            await Audit("failed");
            throw Uncertain();
        }
        await JsonStorage.WriteDurablePrivateAsync(file, receipt with { State = result.State }, default);
        await Audit("succeeded");
        return result;
    }

    private static PublicationException Uncertain() => new("actions_rerun_uncertain",
        "Submission could not be confirmed. Inspect actions_get_run for a newer attempt. Replaying this UUID never reissues the request.");
}
