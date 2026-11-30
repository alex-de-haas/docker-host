using Haas.Hosty.Launch;
using Haas.Hosty.Releases;

namespace Haas.Hosty.Cli.Tests.Commands;

public sealed class PlatformUpdateTransactionTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "hosty-platform-update-" + Guid.NewGuid().ToString("N"));
    private readonly HttpClient client = new();
    private string Cli => Path.Combine(root, "bin", "hosty");
    private string Core => Path.Combine(root, "core", "bin", "hosty-core");
    private const string Hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    public PlatformUpdateTransactionTests()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Cli)!);
        Directory.CreateDirectory(Path.GetDirectoryName(Core)!);
        File.WriteAllText(Cli, "old-cli"); File.WriteAllText(Core, "old-core");
    }
    public void Dispose() { client.Dispose(); Directory.Delete(root, recursive: true); }

    [Fact]
    public async Task BadSecondAssetLeavesBothExecutablesAndRunningCoreUntouched()
    {
        var selection = Selection();
        File.WriteAllText(selection.Release.Assets.Single(a => a.Role == "cli").Url, "corrupt-cli");
        var host = new Host();
        await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(host).ExecuteAsync(root, Cli, Core, selection));
        Assert.Equal(0, host.Stops); Assert.Equal(0, host.Starts);
        Assert.Equal("old-cli", File.ReadAllText(Cli)); Assert.Equal("old-core", File.ReadAllText(Core));
        Assert.Equal("preparing", PlatformUpdateTransaction.Pending(root)!.Phase);
    }

    [Fact]
    public async Task FailedStopDoesNotReplaceEitherExecutableAndRetryUsesFrozenRelease()
    {
        var selection = Selection();
        var host = new Host { CanStop = false };
        await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(host).ExecuteAsync(root, Cli, Core, selection));
        var id = PlatformUpdateTransaction.Pending(root)!.Id;
        Assert.Equal("old-cli", File.ReadAllText(Cli)); Assert.Equal("old-core", File.ReadAllText(Core));
        host.CanStop = true;
        var complete = await Transaction(host).ExecuteAsync(root, Cli, Core, null);
        Assert.Equal(id, complete.Id); Assert.Equal("completed", complete.Phase);
        Assert.Equal("new-cli", File.ReadAllText(Cli)); Assert.Equal("new-core", File.ReadAllText(Core));
        Assert.Equal(1, host.Starts);
    }

    [Theory]
    [InlineData(false)] [InlineData(true)]
    public async Task StoppedAndDevelopmentCoresStayInTheirOriginalState(bool dev)
    {
        var host = new Host { Live = dev ? Observation("dev", 42, "old") : null };
        await Transaction(host).ExecuteAsync(root, Cli, Core, Selection());
        Assert.Equal(0, host.Stops); Assert.Equal(0, host.Starts);
        Assert.Equal("new-core", File.ReadAllText(Core));
        Assert.Equal(dev, host.Live is not null);
    }

    [Fact]
    public async Task StartupFailureIsRetainedAndRecoveryDoesNotRefetchTheFeedOrRollBackData()
    {
        var host = new Host { CanStart = false };
        await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(host).ExecuteAsync(root, Cli, Core, Selection()));
        var operation = PlatformUpdateTransaction.Pending(root)!;
        Assert.Equal("launching", operation.Phase);
        Assert.Equal("new-core", File.ReadAllText(Core)); Assert.Equal("new-cli", File.ReadAllText(Cli));
        host.CanStart = true;
        var completed = await Transaction(host).ExecuteAsync(root, Cli, Core, null);
        Assert.Equal(operation.Id, completed.Id); Assert.Equal("completed", completed.Phase);
        Assert.NotNull(completed.ReadyCore);
    }

    [Fact]
    public async Task SharedCliCannotBeUpdatedByAnotherDataRootDuringPendingOperation()
    {
        var host = new Host { CanStop = false };
        await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(host).ExecuteAsync(root, Cli, Core, Selection()));
        var other = Path.Combine(root, "other");
        var error = await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(new Host()).ExecuteAsync(other, Cli, Path.Combine(other, "core"), Selection()));
        Assert.Equal("platform_cli_update_pending", error.Code);
    }

    [Fact]
    public async Task OtherLifecycleCommandsAreBlockedWhileAnUpdateNeedsRecovery()
    {
        await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(new Host { CanStop = false }).ExecuteAsync(root, Cli, Core, Selection()));
        Assert.Throws<InvalidOperationException>(() => CoreLaunchFiles.AssertNoPendingOperations(root));
        CoreLaunchFiles.AssertNoPendingOperations(root, ownPlatformUpdateId: PlatformUpdateTransaction.Pending(root)!.Id);
    }

    [Fact]
    public async Task RestartAndRecoveryPreserveTheObservedListenerAndPublicOrigins()
    {
        var observed = Observation("release", 42, "1.0.0") with { ListenUrl = "http://localhost:23456", CorePublicOrigin = "https://core.example.test", RuntimePublicHost = "apps.example.test" };
        var host = new Host { Live = observed, CanStart = false };
        await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(host).ExecuteAsync(root, Cli, Core, Selection()));
        host.CanStart = true;
        await Transaction(host).ExecuteAsync(root, Cli, Core, null);
        Assert.Equal(observed, host.StartedFrom);
    }

    [Fact]
    public async Task ExactInstalledPairNeedsNoAssetsStagingOrRestart()
    {
        var selection = Selection();
        foreach (var asset in selection.Release.Assets)
        {
            File.Copy(asset.Url, asset.Role == "cli" ? Cli : Core, overwrite: true);
            File.Delete(asset.Url);
        }
        var host = new Host();
        var requestId = Guid.NewGuid().ToString("N");
        CoreLaunchFiles.Write(PlatformAcceptedUpdates.PathFor(root, requestId),
            new PlatformUpdateAcceptance(requestId, "offer", root, selection, DateTimeOffset.UtcNow),
            PlatformAcceptanceJson.Default.PlatformUpdateAcceptance);

        var result = await Transaction(host).ExecuteAsync(root, Cli, Core, selection, requestId: requestId);

        Assert.True(result.Unchanged);
        Assert.Equal("completed", result.Phase);
        Assert.Equal("completed", PlatformAcceptedUpdates.Read(root, requestId)!.Status);
        Assert.Equal(0, host.Stops);
        Assert.Equal(0, host.Starts);
        var evidence = PlatformUpdateArtifacts.Inspect(root, Cli, Core);
        Assert.Equal(2, evidence.Count);
        Assert.All(evidence, item => Assert.Equal("installed-executable", item.Reason));
        Assert.False(File.Exists(PlatformUpdateTransaction.JournalPath(root)));
    }

    [Fact]
    public async Task CompletionRetainsOneVerifiedPairAndPreservesUnownedFiles()
    {
        var host = new Host { Live = null };
        var first = await Transaction(host).ExecuteAsync(root, Cli, Core, Selection());
        var firstCore = first.Replacements.Single(replacement => replacement.Role == "core");
        var unowned = Core + "." + Guid.NewGuid().ToString("N") + ".previous";
        File.WriteAllText(unowned, "unknown-origin");
        // Simulate a completed transaction from before the separate artifact receipts.
        File.Delete(Path.Combine(root, "core", "platform-update-artifacts", first.Id + ".json"));
        File.WriteAllText(firstCore.Staged, "new-core");

        var second = await Transaction(host).ExecuteAsync(root, Cli, Core, Selection("latest-"));
        var third = await Transaction(host).ExecuteAsync(root, Cli, Core, Selection("latest-"));

        Assert.False(second.Unchanged);
        Assert.True(third.Unchanged);
        Assert.Equal(second.Id, CoreLaunchFiles.Read(PlatformUpdateTransaction.JournalPath(root),
            PlatformUpdateJson.Default.PlatformUpdateOperation)!.Id);
        Assert.All(first.Replacements, replacement => Assert.False(File.Exists(replacement.Backup)));
        Assert.False(File.Exists(firstCore.Staged));
        Assert.All(second.Replacements, replacement => Assert.Equal("new-" + replacement.Role, File.ReadAllText(replacement.Backup)));
        Assert.Equal("unknown-origin", File.ReadAllText(unowned));
        var evidence = PlatformUpdateArtifacts.Inspect(root, Cli, Core);
        Assert.Equal(2, evidence.Count(item => item.State == "protected" && item.Reason == "previous-release"));
        Assert.Contains(evidence, item => item.Path == unowned && item.State == "unknown");
    }

    [Fact]
    public async Task InFlightAndChangedSidecarsRemainUntouched()
    {
        var host = new Host { Live = null };
        var first = await Transaction(host).ExecuteAsync(root, Cli, Core, Selection());
        var oldCore = first.Replacements.Single(replacement => replacement.Role == "core");
        File.WriteAllText(oldCore.Backup, "unexpected-bytes");
        var second = await Transaction(host).ExecuteAsync(root, Cli, Core, Selection("latest-"));
        host.Live = Observation("release", 42, "2.0.0");
        host.CanStop = false;
        await Assert.ThrowsAsync<PlatformReleaseException>(() => Transaction(host).ExecuteAsync(root, Cli, Core, Selection("pending-")));

        var pending = PlatformUpdateTransaction.Pending(root)!;
        Assert.All(pending.Replacements, replacement =>
        {
            Assert.True(File.Exists(replacement.Staged));
            Assert.True(File.Exists(replacement.Backup));
        });
        Assert.Equal("unexpected-bytes", File.ReadAllText(oldCore.Backup));
        Assert.All(second.Replacements, replacement => Assert.True(File.Exists(replacement.Backup)));
        Assert.Contains(PlatformUpdateArtifacts.Inspect(root, Cli, Core), item => item.Reason == "update-in-progress");
    }

    private PlatformUpdateTransaction Transaction(Host host) => new(new PlatformReleaseReader(client), host);
    private PlatformReleaseSelection Selection(string contents = "new-")
    {
        var assets = new List<PlatformReleaseAsset>();
        foreach (var role in new[] { "cli", "core" })
        {
            var path = Path.Combine(root, "published-" + role);
            File.WriteAllText(path, contents + role);
            var bytes = File.ReadAllBytes(path);
            assets.Add(new(role, PlatformFeedSource.CurrentRid, role, path, bytes.Length, PlatformReleaseReader.Hash(bytes), Hash, "build"));
        }
        var source = new PlatformUpdateSource("hosty-platform-update-source.0.1", Path.Combine(root, "feeds.json"), "publisher-custom", "revision");
        return new(source, new(source.FeedId, Path.Combine(root, "release.json"), Hash),
            new("hosty-platform-release.0.1", Hash, "2.0.0", new string('b', 40), assets), Hash, Hash);
    }
    private static PlatformCoreObservation Observation(string mode, int pid, string version)
        => new(new(mode, mode == "dev" ? "/project/core.csproj" : null, null, pid, DateTimeOffset.UtcNow), version);
    private sealed class Host : IPlatformUpdateHost
    {
        public PlatformCoreObservation? Live = Observation("release", 42, "1.0.0");
        public bool CanStop = true, CanStart = true;
        public int Stops, Starts;
        public Task<PlatformCoreObservation?> ObserveAsync(CancellationToken ct) => Task.FromResult(Live);
        public Task<bool> StopAsync(CancellationToken ct) { Stops++; if (CanStop) Live = null; return Task.FromResult(CanStop); }
        public PlatformCoreObservation? StartedFrom;
        public Task<bool> StartAsync(PlatformCoreObservation? previous, CancellationToken ct) { StartedFrom = previous; Starts++; if (CanStart) Live = Observation("release", 84, "2.0.0"); return Task.FromResult(CanStart); }
    }
}
