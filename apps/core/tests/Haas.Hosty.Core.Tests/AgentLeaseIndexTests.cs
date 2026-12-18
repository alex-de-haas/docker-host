using System.Text.Json;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed class AgentLeaseIndexTests : IDisposable
{
    private readonly DirectoryInfo root = Directory.CreateTempSubdirectory("hosty-lease-index-");
    private CoreDataPaths Paths => new(root.FullName, Path.Combine(root.FullName, "core"), Path.Combine(root.FullName, "apps"),
        Path.Combine(root.FullName, "backups"), Path.Combine(root.FullName, "sources"), Path.Combine(root.FullName, "auth"),
        Path.Combine(root.FullName, "audit.ndjson"));
    private string Document(string id) => Path.Combine(Paths.CoreRoot, "agent-authorizations", id + ".json");
    public void Dispose() => root.Delete(recursive: true);

    private static CoreAgentAuthorization Grant(char id, string user = "user", string app = "example.runner",
        string installation = "install", string session = "session", string key = "native")
        => new(new string(id, 64), new("app"), user, "principal", "consumer", DateTimeOffset.UnixEpoch, null,
            new(new(app, installation, key), "runs.start", "PUT", "/start", new string('0', 64),
                SessionId: session, RunId: Guid.NewGuid().ToString()), null, DateTimeOffset.UnixEpoch, Admitted: true);

    private static CoreAgentLease Intent() => new("", "", "session", Guid.NewGuid().ToString(), Guid.NewGuid().ToString());

    private static async Task Conflict(Func<Task> claim)
    {
        var error = await Assert.ThrowsAsync<CoreProviderException>(claim);
        Assert.Equal(409, error.Status);
        Assert.Equal("execution_conflict", error.Error.Code);
    }

    [Fact]
    public async Task WarmClaimsPreserveIntentAndReleaseEvenAfterExpiryAndRestart()
    {
        var store = new CoreAgentAuthorizationStore(Paths);
        await store.WarmLeaseIndexAsync(default);
        var owner = await store.Put(Grant('a'), default);
        var other = await store.Put(Grant('b', key: "another-interface"), default);
        var lease = Intent();
        await store.RecordLease(owner.Id, lease, default);
        await Conflict(() => store.RecordLease(other.Id, lease, default));
        await Conflict(() => store.RecordLease(owner.Id, lease with { RequestId = "changed" }, default));
        var complete = lease with { WorkspaceId = "workspace", WorktreeId = "tree" };
        await store.RecordLease(owner.Id, complete, default);
        var replay = await store.RecordLease(owner.Id, lease, default);
        Assert.Equal(complete, Assert.Single(replay.Leases!));
        await store.Change(owner.Id, row => row with { Leases = [complete with { Released = true }] }, default);
        await Conflict(() => store.RecordLease(other.Id, lease, default));
        var reopened = new CoreAgentAuthorizationStore(Paths);
        await Conflict(() => reopened.RecordLease(other.Id, lease, default));
        await Conflict(() => reopened.RecordLease(owner.Id, lease, default));
    }

    [Fact]
    public async Task AllWritePathsRespectTheSameUserProviderInstallationAndSessionScope()
    {
        var store = new CoreAgentAuthorizationStore(Paths);
        await store.WarmLeaseIndexAsync(default);
        var lease = Intent();
        var owner = await store.Put(Grant('a') with { Leases = [lease] }, default);
        await Conflict(() => store.Put(Grant('b') with { Leases = [lease] }, default));
        var other = await store.Put(Grant('b'), default);
        await Conflict(() => store.Change(other.Id, row => row with { Leases = [lease] }, default));
        await Conflict(() => store.Change(owner.Id, row => row with { Leases = [] }, default));
        var second = Intent();
        await store.Change(owner.Id, row => row with { Leases = [lease, second] }, default);
        await Conflict(() => store.RecordLease(other.Id, second, default));
        foreach (var grant in new[] { Grant('c', user: "different"), Grant('d', app: "other.runner"),
            Grant('e', installation: "reinstalled"), Grant('f', session: "independent") })
        {
            await store.Put(grant, default);
            await store.RecordLease(grant.Id, lease with { SessionId = grant.Request.SessionId! }, default);
        }
    }

    [Fact]
    public async Task ConcurrentColdClaimsHaveOneDurableWinner()
    {
        var store = new CoreAgentAuthorizationStore(Paths);
        var first = await store.Put(Grant('a'), default);
        var second = await store.Put(Grant('b'), default);
        var lease = Intent();
        var attempts = await Task.WhenAll(new[] { first, second }.Select(row =>
            Record.ExceptionAsync(() => store.RecordLease(row.Id, lease, default))));
        Assert.Single(attempts, error => error is null);
        Assert.Single(attempts, error => error is CoreProviderException { Status: 409 });
        var reopened = new CoreAgentAuthorizationStore(Paths);
        var winner = attempts[0] is null ? first : second;
        var loser = attempts[0] is null ? second : first;
        Assert.Equal(lease, Assert.Single((await reopened.RecordLease(winner.Id, lease, default)).Leases!));
        await Conflict(() => reopened.RecordLease(loser.Id, lease, default));
    }

    [Fact]
    public async Task FailedWarmupLeavesNoPartialIndexAndWarmClaimsDoNotScanOtherFiles()
    {
        var store = new CoreAgentAuthorizationStore(Paths);
        var owner = Grant('a');
        var other = await store.Put(Grant('b'), default);
        var lease = Intent();
        await File.WriteAllTextAsync(Document(owner.Id), "{");
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => store.WarmLeaseIndexAsync(new(true)));
        await Assert.ThrowsAnyAsync<JsonException>(() => store.WarmLeaseIndexAsync(default));
        await JsonStorage.WriteOwnerFileAsync(Document(owner.Id), owner with { Leases = [lease] });
        await Conflict(() => store.RecordLease(other.Id, lease, default));

        // A second pass over the directory would trip over this unrelated, unreadable document.
        await File.WriteAllTextAsync(Document(owner.Id), "{");
        await store.WarmLeaseIndexAsync(default);
        await store.RecordLease(other.Id, Intent(), default);
        await Conflict(() => store.RecordLease(other.Id, lease, default));
    }

    [Fact]
    public async Task CanceledLeaseWriteRechecksDiskBeforeAllowingAnotherClaim()
    {
        var store = new CoreAgentAuthorizationStore(Paths);
        var owner = await store.Put(Grant('a'), default);
        var other = await store.Put(Grant('b'), default);
        await store.WarmLeaseIndexAsync(default);
        var lease = Intent();
        using var cancel = new CancellationTokenSource();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => store.Change(owner.Id, row =>
        {
            cancel.Cancel();
            return row with { Leases = [lease] };
        }, cancel.Token));

        // Simulate the ambiguous outcome where the durable replacement did become visible.
        await JsonStorage.WriteOwnerFileAsync(Document(owner.Id), owner with { Leases = [lease] });
        await Conflict(() => store.RecordLease(other.Id, lease, default));
    }
}
