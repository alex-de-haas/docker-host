using System.ComponentModel;
using System.Text.Json.Serialization;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;

namespace Haas.Hosty.Core;

internal sealed record RepositoryLookup(string ConnectionId, string FullName);
internal sealed record RepositoryQuery(string ConnectionId, int Page = 1, int Limit = 30);

// Reject misspelled visibility or a foreign "private" flag instead of silently publishing.
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
internal sealed record RepositoryCreation(string RequestId, string ConnectionId, string Name, string Visibility = "public");

internal sealed record RepositorySummary(string FullName, string Repository, string Visibility, string DefaultBranch, bool? CanPush);
internal sealed record RepositoryPage(RepositorySummary[] Repositories, int? NextPage);

internal interface IRepositoryProvider
{
    Task<RepositorySummary> GetRepositoryAsync(UserProviderConnection connection, string fullName, CancellationToken ct);
    Task<RepositoryPage> ListRepositoriesAsync(UserProviderConnection connection, RepositoryQuery query, CancellationToken ct);
    Task<RepositorySummary> CreateRepositoryAsync(UserProviderConnection connection, RepositoryCreation input,
        Func<Task> beforeSend, CancellationToken ct);
}

[McpServerToolType]
internal sealed class CoreRepositoryMcpTools(CoreSourceMcpAccess<IRepositoryProvider> access, RepositoryService repositories)
{
    [McpServerTool(Name = "repository_get", ReadOnly = true, Destructive = false)]
    [Description("Look up a GitHub repository by fullName (owner/name) using a connectionId from pr_connections. A missing result can also mean access was denied. Returns an HTTPS URL for remote_connect.")]
    public Task<CallToolResult> Get(RepositoryLookup input, CancellationToken cancellationToken) =>
        access.Run("repository_get", input.ConnectionId, (provider, connection, _) =>
            provider.GetRepositoryAsync(connection, input.FullName, cancellationToken), cancellationToken);

    [McpServerTool(Name = "repository_list", ReadOnly = true, Destructive = false)]
    [Description("List repositories accessible to a selected GitHub connectionId from pr_connections, including private repositories. Start at page 1, limit 1-100. Follow nextPage with the same limit.")]
    public Task<CallToolResult> List(RepositoryQuery input, CancellationToken cancellationToken) =>
        access.Run("repository_list", input.ConnectionId, (provider, connection, _) =>
            provider.ListRepositoriesAsync(connection, input, cancellationToken), cancellationToken);

    [McpServerTool(Name = "repository_create", ReadOnly = false, Destructive = false, Idempotent = true)]
    [Description("Create an empty GitHub repository under the selected account. Use connectionId from pr_connections, name without owner, and a fresh UUID requestId. Visibility is public by default or private. Ask about unspecified visibility and licensing before creating an app repository. No license, files, remote binding or push are added. Requires separate repository-create authority. Reuse the same UUID and input after uncertainty.")]
    public Task<CallToolResult> Create(RepositoryCreation input, CancellationToken cancellationToken) =>
        access.Run("repository_create", input.ConnectionId, (provider, connection, revalidate) =>
            repositories.CreateAsync(provider, connection, input, revalidate, cancellationToken), cancellationToken);
}

internal sealed class CoreSourceMcpAccess<TProvider>(IHttpContextAccessor accessor, CoreCapabilityAuthorization authorization,
    UserConnectionService connections) where TProvider : class
{
    internal Task<CallToolResult> Run<T>(string tool, string connectionId,
        Func<TProvider, UserProviderConnection, Func<Task>, Task<T>> action, CancellationToken ct) =>
        CorePublicationResults.Run(async () =>
        {
            var request = accessor.HttpContext?.Request ?? throw new AppIdentityException("scope_required", "A current caller is required.");
            var policy = CoreMcpCatalog.Tools[tool];
            Task<CoreCapabilityCaller> Authorize() => authorization.RequireAsync(request, policy.DirectScopes, policy.InvocationPermissions!, ct);
            var caller = await Authorize();
            async Task Revalidate()
            {
                var current = await Authorize();
                if (current.User.Id != caller.User.Id || current.PrincipalId != caller.PrincipalId || current.PermissionSource != caller.PermissionSource)
                    throw new AppIdentityException("permission_denied", "The initiating caller changed.");
            }
            return await connections.UseForSourceAsync(caller.User.Id, connectionId, async connection =>
            {
                if (connection.Status != "connected")
                    throw new UserConnectionException("connection_unavailable", "Check or reconnect the selected account.", 409);
                if (connections.Providers.Resolve(connection.Provider).Publication is not TProvider provider)
                    throw new PublicationException("provider_unsupported", "The connection does not support this operation.");
                await Revalidate();
                var result = await action(provider, connection, Revalidate);
                await Revalidate();
                return result;
            }, ct);
        });
}
