using System.Text.Json;

namespace Haas.Hosty.Core;

internal sealed record RepositoryCreationReceipt(string Fingerprint, RepositorySummary? Created = null, ErrorResponse? Rejected = null);

internal sealed class RepositoryService(CoreDataPaths paths, AuditStore audit, IClock clock)
{
    // Called under UseForSourceAsync's per-user lock, including replay across different connections.
    internal async Task<RepositorySummary> CreateAsync(IRepositoryProvider provider, UserProviderConnection connection,
        RepositoryCreation input, Func<Task> revalidate, CancellationToken ct)
    {
        if (!Guid.TryParse(input.RequestId, out var id) || id == Guid.Empty)
            throw new PublicationException("request_invalid", "Supply a non-empty request UUID.");
        if (input.Visibility is not ("public" or "private"))
            throw new PublicationException("visibility_invalid", "Choose public or private visibility.");
        if (string.IsNullOrEmpty(input.Name) || input.Name.Length > 100 || input.Name is "." or ".." ||
            input.Name.EndsWith(".git", StringComparison.OrdinalIgnoreCase) ||
            input.Name.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('.' or '-' or '_')))
            throw new PublicationException("repository_invalid", "Supply a repository name of up to 100 letters, digits, dots, hyphens or underscores without an owner or .git suffix.");

        var key = DevelopmentWorkspaceService.Hash(connection.UserId + "\n" + id.ToString("D"));
        var file = Path.Combine(paths.CoreRoot, "development", "repository-creations", key + ".json");
        var fingerprint = DevelopmentWorkspaceService.Hash(CoreJson.Text(input with { RequestId = id.ToString("D") })
            + "\n" + connection.Provider + "\n" + connection.AccountId);
        var prior = await JsonStorage.ReadAsync<RepositoryCreationReceipt>(file, ct);
        if (prior is not null)
        {
            if (prior.Fingerprint != fingerprint)
                throw new PublicationException("request_conflict", "This repository creation UUID belongs to different arguments.");
            if (prior.Rejected is { } failure) throw new UserConnectionException(failure.Code, failure.Message, 409);
            return prior.Created ?? throw Uncertain();
        }
        if (File.Exists(file)) throw Uncertain();

        Task Audit(string outcome) => audit.AppendAsync(new("audit_" + Guid.NewGuid().ToString("N"),
            "development.repository.create", "repository", connection.AccountName + "/" + input.Name, outcome,
            connection.UserId, clock.UtcNow, new Dictionary<string, string>
            {
                ["requestId"] = id.ToString("D"), ["provider"] = connection.Provider, ["visibility"] = input.Visibility
            }));
        var receipt = new RepositoryCreationReceipt(fingerprint);
        var dispatched = false;
        async Task BeforeSend()
        {
            await revalidate();
            await JsonStorage.WriteDurablePrivateAsync(file, receipt, ct);
            await Audit("accepted");
            dispatched = true;
        }

        RepositorySummary created;
        try { created = await provider.CreateRepositoryAsync(connection, input, BeforeSend, ct); }
        catch (UserConnectionException ex) when (dispatched)
        {
            await JsonStorage.WriteDurablePrivateAsync(file, receipt with { Rejected = new(ex.Code, ex.Message) }, default);
            await Audit("refused");
            throw;
        }
        catch (Exception ex) when (dispatched && ex is HttpRequestException or OperationCanceledException or IOException or PublicationException or JsonException)
        {
            // An existing name alone cannot prove who created it. Never replay a possibly sent POST.
            await Audit("failed");
            throw Uncertain();
        }
        await JsonStorage.WriteDurablePrivateAsync(file, receipt with { Created = created }, default);
        await Audit("succeeded");
        return created;
    }

    private static PublicationException Uncertain() => new("repository_create_uncertain",
        "Creation could not be confirmed. Check owner/name with repository_get before taking further action. Replaying this UUID never sends another create request.");
}
