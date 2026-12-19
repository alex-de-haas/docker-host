using Haas.Hosty.Core;
using Microsoft.Extensions.Configuration;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    private sealed class PublicationProviderFixture : IPublicationProvider
    {
        public string? RepositoryOverride;
        public int Observed;
        public string? ExpectedBranch;
        public int? FailedNumber;
        public List<int?> ObservedNumbers { get; } = [];
        public int? DelayedNumber;
        public TimeSpan ObservationDelay;
        public Func<PublicationRecord, CancellationToken, Task>? BeforeObserve;
        public string NormalizeRepository(string url) => RepositoryOverride ?? GitHubPublicationProvider.Repository(url);
        public string PullRequestUrl(string repository, int number) => $"https://github.com/{repository}/pull/{number}";
        public string Head = "";
        public string State = "open";
        public bool Complete;
        public bool LoseCreate;
        public int Created;
        public int Merged;
        public Func<PublicationRecord, CancellationToken, Task<PublicationReviewSnapshot>>? ReviewSnapshot;
        public Task<PublicationReviewSnapshot> ReadReviewSnapshotAsync(UserProviderConnection c, PublicationRecord r, CancellationToken ct)
            => ReviewSnapshot?.Invoke(r, ct) ?? throw new PublicationException("provider_unsupported", "No review snapshot fixture configured.");
        public int ReviewReplies;
        public int ReviewResolutions;
        public bool LoseReviewReply;
        public bool ReplyObserved;
        public Func<Task>? BeforeReplyAdmission;
        public Func<Task>? BeforeReviewResolution;
        public async Task<string> ReplyReviewAsync(UserProviderConnection c, PublicationRecord r, string threadId,
            string head, string body, string marker, bool recoverOnly, Func<Task> admitMutation, CancellationToken ct)
        {
            Assert.Equal(Head, head);
            Assert.Equal("thread", threadId);
            if (ReplyObserved) return "comment";
            if (recoverOnly) throw new PublicationException("reply_uncertain", "Not observed yet.");
            if (BeforeReplyAdmission is not null) await BeforeReplyAdmission();
            await admitMutation();
            ReviewReplies++;
            ReplyObserved = true;
            if (LoseReviewReply) throw new HttpRequestException("Reply response lost.");
            return "comment";
        }
        public int ReviewComments;
        public bool LoseReviewComment;
        public bool CommentObserved;
        public Func<Task>? BeforeCommentAdmission;
        public async Task<PublicationReviewCommentCreated> CreateReviewCommentAsync(UserProviderConnection c,
            PublicationRecord r, PublicationReviewCommand command, string marker, bool recoverOnly,
            Func<Task> admitMutation, CancellationToken ct)
        {
            if (CommentObserved) return new("new-thread", "new-comment");
            if (recoverOnly) throw new PublicationException("comment_uncertain", "Not observed yet.");
            Assert.Equal(Head, command.ExpectedHead);
            if (BeforeCommentAdmission is not null) await BeforeCommentAdmission();
            await admitMutation();
            ReviewComments++;
            CommentObserved = true;
            if (LoseReviewComment) throw new HttpRequestException("Comment response lost.");
            return new("new-thread", "new-comment");
        }
        public bool LoseReady;
        public int Readied;
        public PublicationReference? Reference;
        public Task<string> DestinationAsync(UserProviderConnection c, string r, bool fork, CancellationToken ct) => Task.FromResult(r);
        public string? PushFailure;
        public Action<UserProviderConnection>? BeforePush;
        public int Pushed;
        public Task PushAsync(UserProviderConnection c, DevelopmentWorkspace w, string destination, string branch, string head, CancellationToken ct)
        {
            Pushed++;
            BeforePush?.Invoke(c);
            if (PushFailure is "workflow" or "uncertain")
                GitHubPublicationProvider.RequirePushSuccess(new(1, "", PushFailure == "workflow"
                    ? "refusing to allow an OAuth App to create or update workflow without workflow scope"
                    : "unrecognized failure", false), branch);
            if (PushFailure == "rejected") throw new PublicationException("push_rejected", "Remote rejected this push.");
            Head = head;
            if (PushFailure == "lost") throw new HttpRequestException("Push response lost.");
            return Task.CompletedTask;
        }
        public Task<PublicationReference?> FindAsync(UserProviderConnection c, PublicationRecord r, CancellationToken ct) => Task.FromResult(r.History.Any(h => h.Number == Reference?.Number) ? null : Reference);
        public Task<PublicationReference> PublishAsync(UserProviderConnection c, PublicationRecord r, PublicationCommand input, CancellationToken ct)
        {
            if (r.Number is null)
            {
                var number = 42 + Created++;
                Reference = new(number, PullRequestUrl(r.Repository, number), Head, null);
            }
            if (LoseCreate) { LoseCreate = false; throw new HttpRequestException("Lost provider response"); }
            return Task.FromResult(Reference!);
        }
        public Task<PublicationObservation> ObserveAsync(UserProviderConnection c, PublicationRecord r, CancellationToken ct)
            => Observe(r, ct, requireWorkspaceBranch: true);
        public Task<PublicationObservation> ObserveReferenceAsync(UserProviderConnection c, PublicationRecord r, CancellationToken ct)
            => Observe(r, ct, requireWorkspaceBranch: false);
        private async Task<PublicationObservation> Observe(PublicationRecord r, CancellationToken ct, bool requireWorkspaceBranch)
        {
            Observed++; ObservedNumbers.Add(r.Number);
            if (requireWorkspaceBranch && ExpectedBranch is not null && r.Branch != ExpectedBranch)
                throw new PublicationException("pr_mismatch", "The PR branch does not match this workspace.");
            if (BeforeObserve is not null) await BeforeObserve(r, ct);
            if (r.Number == DelayedNumber) await Task.Delay(ObservationDelay, ct);
            if (r.Number == FailedNumber) throw new PublicationException("pr_mismatch", "The PR branch does not match this workspace.");
            return new PublicationObservation(DateTimeOffset.UtcNow, State, Head, "main", "merge-sha", MergeState: "CLEAN", ReviewDecision: "APPROVED", Complete: Complete, Checks: [new("CI", "SUCCESS")], Reviews: [new("thread", "file.cs", 1, false, ["private review body"])]);
        }
        public Task MergeAsync(UserProviderConnection c, PublicationRecord r, string head, string method, CancellationToken ct) { Assert.Equal(Head, head); State = "merged"; Merged++; return Task.CompletedTask; }
        public Task ReadyAsync(UserProviderConnection c, PublicationRecord r, CancellationToken ct)
        {
            Readied++;
            if (LoseReady) { LoseReady = false; throw new HttpRequestException("Lost ready response"); }
            return Task.CompletedTask;
        }
        public bool LoseReviewResolution;
        public bool ReviewResolved;
        public Task ResolveReviewAsync(UserProviderConnection c, PublicationRecord r, string threadId, string head, CancellationToken ct)
            => ResolveReviewAsync(c, r, threadId, head, () => Task.CompletedTask, ct);
        public async Task ResolveReviewAsync(UserProviderConnection c, PublicationRecord r, string threadId, string head,
            Func<Task> admitMutation, CancellationToken ct)
        {
            if (ReviewResolved) return;
            if (BeforeReviewResolution is not null) await BeforeReviewResolution();
            await admitMutation();
            ReviewResolutions++;
            ReviewResolved = true;
            if (LoseReviewResolution) throw new HttpRequestException("Resolution response lost.");
        }
        public Func<Task>? BeforeIdentity;
        public async Task<PublicationIdentity> IdentityAsync(UserProviderConnection c, CancellationToken ct)
        {
            if (BeforeIdentity is not null) await BeforeIdentity();
            return new("Verified Author", "verified@example.test");
        }
    }
    private static async Task<(LifecycleFixture F, DevelopmentWorkspaceService Workspaces, PublicationService Service, PublicationProviderFixture Provider, DevelopmentWorkspace W, UserDirectoryStore Users, UserConnectionService Connections)> PublicationFixture()
    {
        var (f, _) = await SourceFixtureAsync(shortPaths: true);
        var owner = WorkspaceTestOwner(f);
        var workspaces = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock);
        var w = await workspaces.PrepareAsync(owner, WorkspaceRequest(), default);
        var app = (await f.Apps.GetAppAsync(SourceTestApp))!;
        await f.Apps.UpsertAppAsync(app with { Id = owner.AppId, InstalledAt = owner.Installation, GrantedCorePermissions = [CoreAppPermissions.Sources] });
        var users = new UserDirectoryStore(f.Paths);
        await users.WriteAsync(new(1, [new(owner.UserId, "admin@example.test", "Admin", "host.admin", false, f.Clock.UtcNow, f.Clock.UtcNow)], [], [], [],
            ProviderConnections: [new("connection", owner.UserId, "GitHub", "github", "", "", "42", "owner", "pat", "secret-for-fixture", null, null, null, f.Clock.UtcNow, null, "connected", "r1")]));
        var provider = new PublicationProviderFixture { Head = w.Observation!.Head! };
        var connections = new UserConnectionService(users, new SourceProviderRegistry([new GitHubSourceProvider(new HttpClient(), new ConfigurationBuilder().Build(), f.Clock, provider)]), f.Clock, new AuditStore(f.Paths), f.CoreSettings);
        var service = new PublicationService(f.Paths, workspaces, connections, f.Apps, users, f.Clock, new AuditStore(f.Paths));
        // Seed the configured provider binding; local Git fixtures intentionally use an offline origin.
        await JsonStorage.WriteAsync(Path.Combine(f.Paths.CoreRoot, "development", "publications", w.Id + ".json"), new PublicationRecord {
            WorkspaceId = w.Id, Owner = owner, Repository = "owner/repo", HeadRepository = "owner/repo", ConnectionId = "connection", Branch = w.Branch, TargetBranch = "main" });
        return (f, workspaces, service, provider, w, users, connections);
    }
    [Fact]
    public async Task RepositoryComponent_ConfiguresCommitsAndPublishesItsOwnPullRequest()
    {
        var f = await PublicationFixture();
        var workspaces = new DevelopmentWorkspaceService(f.F.Paths, f.F.Apps, f.F.Clock,
            privateSources: new RemoteGitFixture(f.W.Path) { Connections = f.Connections });
        var publications = new PublicationService(f.F.Paths, workspaces, f.Connections, f.F.Apps, f.Users, f.F.Clock, new(f.F.Paths));
        var actor = f.W.Owner;
        var tree = (await workspaces.PrepareTargetAsync(actor, new(Guid.NewGuid().ToString(), actor.SessionId,
            Name: "Add catalog entry", TargetBranch: f.W.Branch, WorkspaceId: f.W.WorkspaceId,
            Target: new("repository", Repository: "owner/repo", ConnectionId: "connection")), default)).Primary!;
        Assert.Equal(f.W.WorkspaceId, tree.WorkspaceId);
        Assert.NotEqual(f.W.Id, tree.Id);
        Assert.True(tree.RepositoryOnly);
        var configured = await publications.CommandAsync(tree.Id, actor, "configure",
            new(Guid.NewGuid().ToString(), ConnectionId: "connection"), default);
        Assert.Equal("owner/repo", configured.Repository);
        Assert.Equal(f.W.Branch, configured.TargetBranch);
        Assert.Equal(tree.Branch, configured.Branch);
        await File.WriteAllTextAsync(Path.Combine(tree.Path, "entry.json"), "{}\n");
        await publications.CommandAsync(tree.Id, actor, "commit", new(Guid.NewGuid().ToString(),
            tree.OriginalBase, Message: "Add catalog entry", Paths: ["entry.json"]), default);
        var head = (await RunGitAsync(tree.Path, ["rev-parse", "HEAD"])).Trim();
        Assert.NotEqual(tree.OriginalBase, head);
        await publications.CommandAsync(tree.Id, actor, "push", new(Guid.NewGuid().ToString(), head), default);
        Assert.Equal(head, f.Provider.Head);
        var published = await publications.CommandAsync(tree.Id, actor, "publish",
            new(Guid.NewGuid().ToString(), head, Title: "Add catalog entry"), default);
        Assert.Equal("https://github.com/owner/repo/pull/42", published.Url);
        Assert.Contains(published.Url, (await workspaces.ObserveAsync(tree.Id, actor, default)).PullRequests);
        Assert.Empty((await workspaces.ObserveAsync(f.W.Id, f.W.Owner, default)).PullRequests);
    }

    [Fact]
    public async Task Publication_CommitDoesNotHoldConnectionWhileWaitingForConcurrentWorkspaceAdmission()
    {
        var f = await PublicationFixture();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task? concurrent = null;
        f.Provider.BeforeIdentity = async () =>
        {
            // A source admission holds the workspace gate before acquiring this user's Git
            // connection. Commit must relinquish its identity lookup lease before waiting on it.
            concurrent = f.Workspaces.WithPublicationAdmissionAsync(f.W.Owner, async _ =>
            {
                entered.SetResult();
                await f.Connections.UseForSourceAsync(f.W.Owner.UserId, "connection", _ => Task.FromResult(true), timeout.Token);
            }, timeout.Token);
            await entered.Task.WaitAsync(timeout.Token);
        };
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "README.md"), "concurrent publication");
        var result = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "commit", new(Guid.NewGuid().ToString(),
            f.W.OriginalBase, Message: "test: concurrent commit", Paths: ["README.md"]), timeout.Token);
        await concurrent!;
        Assert.Equal("succeeded", Assert.Single(result.Operations).State);
        Assert.Equal("concurrent publication", (await RunGitAsync(f.W.Path, ["show", "HEAD:README.md"])).Trim());
    }

    [Fact]
    public async Task Publication_LostCreateResponseRecoversWithoutAnotherPrAndRejectsChangedRequest()
    {
        var f = await PublicationFixture();
        f.Provider.LoseCreate = true;
        var input = new PublicationCommand(Guid.NewGuid().ToString(), f.W.Observation!.Head, Title: "Feature", Body: "Changes");
        await Assert.ThrowsAsync<HttpRequestException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", input, default));
        Assert.Equal("pending", Assert.Single((await f.Service.ListAsync(f.W.Owner, default)).Publications).Operations.Last().State);
        await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", input with { Title = "Changed" }, default));
        var result = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", input, default);
        Assert.Equal(1, f.Provider.Created); Assert.Equal(42, result.Number);
        Assert.Equal("succeeded", result.Operations.Last().State);
        Assert.Contains(result.Url!, (await f.Workspaces.ObserveAsync(f.W.Id, f.W.Owner, default)).PullRequests);
        Assert.DoesNotContain("secret-for-fixture", CoreJson.Text(result));
    }
    [Fact]
    public async Task Publication_CompleteWaitsForMergeEvidenceThenRetainsFactsAfterCleanup()
    {
        var f = await PublicationFixture();
        var head = f.W.Observation!.Head;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Feature"), default);
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "merge", new(Guid.NewGuid().ToString(), head), default);
        Assert.Equal(1, f.Provider.Merged);
        var complete = new PublicationCommand(Guid.NewGuid().ToString(), head, Outcome: "merged", Cleanup: true);
        await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", complete, default));
        f.Provider.Complete = true;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", complete, default);
        await f.Service.CleanupAsync(f.W.Id, default);
        Assert.False(Directory.Exists(f.W.Path));
        Assert.Equal("released", (await f.Workspaces.ObserveAsync(f.W.Id, f.W.Owner, default)).State);
        var retained = await f.Service.ObserveAsync(f.W.Id, f.W.Owner, default);
        Assert.Equal(42, retained.Number); Assert.Equal("merged", retained.Outcome);
    }
    [Fact]
    public async Task Publication_SubmittedCleanupRefusesDirtyFilesAndActiveLease()
    {
        var f = await PublicationFixture(); var head = f.W.Observation!.Head;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Contribution"), default);
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), head, Outcome: "submitted", Cleanup: true), default);
        var lease = Guid.NewGuid().ToString();
        await f.Workspaces.CommandAsync(f.W.Id, f.W.Owner, "lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.CleanupAsync(f.W.Id, default));
        await f.Workspaces.CommandAsync(f.W.Id, f.W.Owner, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "pending.txt"), "preserve");
        await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.CleanupAsync(f.W.Id, default));
        File.Delete(Path.Combine(f.W.Path, "pending.txt"));
        await f.Service.CleanupAsync(f.W.Id, default);
        Assert.Equal("submitted", (await f.Service.ObserveAsync(f.W.Id, f.W.Owner, default)).Outcome);
        Assert.Equal(0, f.Provider.Merged);
    }
    [Fact]
    public async Task Publication_AnotherSessionCanObserveButRevokedConnectionCannotPublish()
    {
        var f = await PublicationFixture();
        Assert.Equal(f.W.Id, (await f.Service.ObserveAsync(f.W.Id, f.W.Owner with { SessionId = "other" }, default)).WorkspaceId);
        await f.Users.UpdateAsync(s => s with { ProviderConnections = [] });
        var unavailable = await f.Service.ObserveAsync(f.W.Id, f.W.Owner, default);
        Assert.Equal("unavailable", unavailable.Observation!.State);
        await Assert.ThrowsAsync<UserConnectionException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), f.W.Observation!.Head, Title: "Feature"), default));
        Assert.Equal(0, f.Provider.Created);
    }
    [Fact]
    public async Task Publication_RevokedInstallationGrantStopsCommandsAndBackgroundReads()
    {
        var f = await PublicationFixture();
        var assistant = (await f.F.Apps.GetAppAsync(f.W.Owner.AppId))!;
        await f.F.Apps.UpsertAppAsync(assistant with { GrantedCorePermissions = [] });
        var error = await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), f.W.Observation!.Head, Title: "Feature"), default));
        Assert.Equal("publication_forbidden", error.Code);
        Assert.Equal("unavailable", (await f.Service.ObserveAsync(f.W.Id, null, default)).Observation!.State);
        Assert.Equal(0, f.Provider.Created);
    }
    [Fact]
    public async Task Publication_CommitUsesVerifiedIdentityAndRecordsContributors()
    {
        var f = await PublicationFixture();
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "README.md"), "implemented");
        var input = new PublicationCommand(Guid.NewGuid().ToString(), f.W.Observation!.Head, Message: "feat: implement feature", Paths: ["README.md"], Contributors: ["Codex <noreply@openai.com>"]);
        var committed = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "commit", input, default);
        var log = await RunGitAsync(f.W.Path, ["log", "-1", "--format=%an <%ae>%n%B"]);
        Assert.Contains("Verified Author <verified@example.test>", log);
        Assert.Contains("Co-Authored-By: Codex <noreply@openai.com>", log);
        Assert.Single(committed.Contributors);
        var repeated = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "commit", input, default);
        Assert.Single(repeated.Operations);
    }
    [Fact]
    public async Task Publication_CorrectiveAfterCompletionPreservesActiveWorkAndPublishesNextPr()
    {
        var f = await PublicationFixture();
        var head = f.W.Observation!.Head!;
        var first = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Feature"), default);
        f.Provider.State = "merged"; f.Provider.Complete = true;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), head, Outcome: "merged"), default);

        var participant = await AttachPublicationParticipantAsync(f.Workspaces, f.W);
        var lease = Guid.NewGuid().ToString();
        await f.Workspaces.CommandAsync(f.W.Id, participant, "lease", new(Guid.NewGuid().ToString(), LeaseId: lease), default);
        Task<PublicationRecord> Command(string kind, PublicationCommand input) =>
            f.Service.CommandAsync(f.W.Id, participant, kind, input, default, canonical: true);

        string[] paths = ["README.md", .. Enumerable.Range(1, 25).Select(i => $"new-{i}.txt")];
        foreach (var path in paths) await File.WriteAllTextAsync(Path.Combine(f.W.Path, path), path);
        await RunGitAsync(f.W.Path, ["add", "README.md"]);
        await File.AppendAllTextAsync(Path.Combine(f.W.Path, "README.md"), " unstaged");
        var status = await RunGitAsync(f.W.Path, ["status", "--porcelain"]);
        var command = new PublicationCommand(Guid.NewGuid().ToString(), head);
        var next = await Command("corrective", command);
        var replay = await Command("corrective", command);
        Assert.NotEqual(first.Branch, next.Branch);
        Assert.Equal(next.Branch, replay.Branch);
        Assert.Equal(first.Url, Assert.Single(replay.History).Url);
        Assert.Null(replay.Number); Assert.Null(replay.PublishedHead);
        Assert.Null(replay.Outcome); Assert.Null(replay.CompletedAt); Assert.False(replay.CleanupRequested);
        Assert.Equal(1, f.Provider.Pushed);
        Assert.Equal(status, await RunGitAsync(f.W.Path, ["status", "--porcelain"]));
        Assert.Equal("README.md", (await RunGitAsync(f.W.Path, ["show", ":README.md"])).Trim());
        Assert.Equal("README.md unstaged", await File.ReadAllTextAsync(Path.Combine(f.W.Path, "README.md")));
        var tree = await f.Workspaces.ObserveAsync(f.W.Id, f.W.Owner, default);
        Assert.Equal(lease, Assert.Single(tree.Leases));
        Assert.Equal(head, tree.Observation!.Head);
        Assert.Equal(26, tree.Observation.Local!.Files.Count);
        var dirty = await Assert.ThrowsAsync<PublicationException>(() =>
            Command("publish", new(Guid.NewGuid().ToString(), head, Title: "Follow-up")));
        Assert.Equal("publication_workspace_changed", dirty.Code);

        var review = await f.Workspaces.PrepareCommitReviewAsync(f.W.Id, participant, new(Guid.NewGuid().ToString(), head, paths), default);
        await Command("commit", new(Guid.NewGuid().ToString(), head, Message: "Follow-up", Paths: paths, ReviewId: review.Id));
        var newHead = (await f.Workspaces.ObserveAsync(f.W.Id, f.W.Owner, default)).Observation!.Head!;
        Assert.NotEqual(head, newHead);
        f.Provider.State = "open"; f.Provider.Complete = false;
        var second = await Command("publish", new(Guid.NewGuid().ToString(), newHead, Title: "Follow-up"));
        Assert.Equal(43, second.Number);
        Assert.Equal(next.Branch, second.Branch);
        Assert.Equal(newHead, second.PublishedHead);
        Assert.Equal(head, Assert.Single(second.History).Head);
        Assert.Equal(2, f.Provider.Pushed);
        var workflow = await f.Workspaces.WorkflowAsync(f.W.Owner, default);
        Assert.Equal("in-progress", workflow.State);
        Assert.Equal(0, workflow.Revision);
        Assert.Null(workflow.Operations);
    }

    [Fact]
    public async Task Publication_ExplicitResumeAllowsCorrectiveWorkAfterMergedOutcomeWithoutLosingHistory()
    {
        var f = await PublicationFixture(); var head = f.W.Observation!.Head!;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Feature"), default);
        f.Provider.State = "merged"; f.Provider.Complete = true;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), head, Outcome: "merged"), default);
        await f.Workspaces.ChangeWorkflowAsync(f.W.Owner, "admin", "complete", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string> { [f.W.Id] = head }, default);
        await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", new(Guid.NewGuid().ToString(), head), default));
        await f.Workspaces.ChangeWorkflowAsync(f.W.Owner, "admin", "resume", new(Guid.NewGuid().ToString(), 1), new Dictionary<string, string>(), default);
        var result = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", new(Guid.NewGuid().ToString(), head), default);
        Assert.Null(result.Outcome); Assert.Null(result.CompletedAt); Assert.False(result.CleanupRequested);
        Assert.Equal(42, Assert.Single(result.History).Number);
    }
    [Fact]
    public async Task Publication_OldResumeCannotAuthorizeCorrectionAfterAnotherCompletion()
    {
        var f = await PublicationFixture(); var head = f.W.Observation!.Head!;
        for (var cycle = 0; cycle < 2; cycle++)
        {
            await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Feature"), default);
            f.Provider.State = "merged"; f.Provider.Complete = true;
            await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), head, Outcome: "merged"), default);
            await f.Workspaces.ChangeWorkflowAsync(f.W.Owner, "admin", "complete", new(Guid.NewGuid().ToString(), cycle * 2), new Dictionary<string, string> { [f.W.Id] = head }, default);
            if (cycle == 0)
            {
                await f.Workspaces.ChangeWorkflowAsync(f.W.Owner, "admin", "resume", new(Guid.NewGuid().ToString(), 1), new Dictionary<string, string>(), default);
                await f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", new(Guid.NewGuid().ToString(), head), default);
            }
        }
        // A native edit does not reopen completion or grant consent to resume this cycle.
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "correction.txt"), "new correction");
        await RunGitAsync(f.W.Path, ["add", "correction.txt"]);
        await RunGitAsync(f.W.Path, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "test correction"]);
        var edited = await f.Workspaces.ObserveAsync(f.W.Id, f.W.Owner, default);
        var workflow = await f.Workspaces.WorkflowAsync(f.W.Owner, default);
        Assert.Equal("completed", workflow.State);
        var error = await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", new(Guid.NewGuid().ToString(), edited.Observation!.Head), default));
        Assert.Equal("publication_completed", error.Code);
        await f.Workspaces.ChangeWorkflowAsync(f.W.Owner, "admin", "resume", new(Guid.NewGuid().ToString(), workflow.Revision), new Dictionary<string, string>(), default);
        var result = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", new(Guid.NewGuid().ToString(), edited.Observation!.Head), default);
        Assert.Null(result.Outcome);
        Assert.Equal(2, result.History.Length);
    }
    [Fact]
    public async Task Publication_CorrectiveRechecksPauseBeforeReplacingCompletedPublication()
    {
        var f = await PublicationFixture(); var head = f.W.Observation!.Head!;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Feature"), default);
        f.Provider.State = "merged"; f.Provider.Complete = true;
        var first = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), head, Outcome: "merged", Cleanup: true), default);
        f.Provider.BeforeObserve = async (_, _) =>
        {
            f.Provider.BeforeObserve = null;
            await f.Workspaces.ChangeWorkflowAsync(f.W.Owner, "admin", "defer", new(Guid.NewGuid().ToString(), 0), new Dictionary<string, string>(), default);
        };
        var command = new PublicationCommand(Guid.NewGuid().ToString(), head);
        var error = await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", command, default));
        Assert.Equal("publication_workspace_closed", error.Code);
        var retained = Assert.Single((await f.Service.ListAsync(null, default)).Publications);
        Assert.Equal(first.Number, retained.Number);
        Assert.Equal(first.Branch, retained.Branch);
        Assert.Equal(first.CompletedAt, retained.CompletedAt);
        Assert.True(retained.CleanupRequested);
        Assert.Empty(retained.History);
        await f.Workspaces.ChangeWorkflowAsync(f.W.Owner, "admin", "resume", new(Guid.NewGuid().ToString(), 1), new Dictionary<string, string>(), default);
        var result = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", command, default);
        Assert.Equal(42, Assert.Single(result.History).Number);
        Assert.Null(result.Outcome);
        Assert.False(result.CleanupRequested);
    }

    [Theory]
    [InlineData("submitted")]
    [InlineData("abandoned")]
    public async Task Publication_CorrectiveCannotReplaceOtherFinalOutcomesEvenAfterExternalMerge(string outcome)
    {
        var f = await PublicationFixture(); var head = f.W.Observation!.Head!;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Contribution"), default);
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), head, Outcome: outcome), default);
        f.Provider.State = "merged";
        var error = await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner,
            "corrective", new(Guid.NewGuid().ToString(), head), default));
        Assert.Equal("publication_completed", error.Code);
        var retained = Assert.Single((await f.Service.ListAsync(null, default)).Publications);
        Assert.Equal(outcome, retained.Outcome);
        Assert.Empty(retained.History);
    }

    [Fact]
    public async Task Publication_CorrectiveRequiresFreshMergeAndExactLocalHead()
    {
        var f = await PublicationFixture(); var head = f.W.Observation!.Head!;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Feature"), default);
        f.Provider.State = "merged"; f.Provider.Complete = true;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), head, Outcome: "merged"), default);
        var command = new PublicationCommand(Guid.NewGuid().ToString(), head);
        f.Provider.State = "closed";
        var closed = await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", command, default));
        Assert.Equal("publication_corrective_invalid", closed.Code);
        f.Provider.State = "merged";
        f.Provider.BeforeObserve = async (_, _) =>
        {
            f.Provider.BeforeObserve = null;
            await RunGitAsync(f.W.Path, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "New work"]);
        };
        var stale = await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", command, default));
        Assert.Equal("publication_workspace_changed", stale.Code);
        var retained = Assert.Single((await f.Service.ListAsync(null, default)).Publications);
        Assert.Equal("merged", retained.Outcome);
        Assert.Empty(retained.History);
    }
    [Fact]
    public async Task Publication_CorrectiveCycleKeepsPriorPrAndChangesRemoteBranch()
    {
        var f = await PublicationFixture(); var head = f.W.Observation!.Head;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), head, Title: "Feature"), default);
        f.Provider.State = "merged";
        var corrective = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "corrective", new(Guid.NewGuid().ToString(), head), default);
        Assert.Null(corrective.Number); Assert.Null(corrective.PublishedHead);
        Assert.Equal(42, Assert.Single(corrective.History).Number);
        Assert.NotEqual(f.W.Branch, corrective.Branch);
        var remote = Path.Combine(f.F.Root, "corrective-remote.git");
        await RunGitAsync(f.F.Root, ["init", "--bare", remote]);
        await RunGitAsync(f.W.Path, ["push", remote, head + ":refs/heads/" + f.W.Branch]);
        await RunGitAsync(f.W.Path, ["push", remote, head + ":refs/heads/" + corrective.Branch]);
        var refs = await RunGitAsync(remote, ["for-each-ref", "--format=%(refname)", "refs/heads/"]);
        Assert.Contains("refs/heads/" + f.W.Branch, refs);
        Assert.Contains("refs/heads/" + corrective.Branch, refs);
    }
    [Fact]
    public async Task Publication_RejectsCyclesAndMissingOtherWorkspaceDisposition()
    {
        var f = await PublicationFixture();
        await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "configure", new(Guid.NewGuid().ToString(), Dependencies: [f.W.Id]), default));
        var otherRepo = await CreateGitRepositoryAsync(Path.Combine(f.F.Root, "other-repo"));
        var app = (await f.F.Apps.GetAppAsync(SourceTestApp))!;
        await f.F.Apps.UpsertAppAsync(app with { Id = "other-app", SourceState = app.SourceState! with { Repository = otherRepo, LocalOverridePath = otherRepo } });
        var legacy = await f.Workspaces.PrepareAsync(f.W.Owner, WorkspaceRequest() with { AppId = "other-app" }, default);
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", new(Guid.NewGuid().ToString(), f.W.Observation!.Head, Title: "Feature"), default);
        var error = await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), f.W.Observation.Head, Outcome: "submitted"), default));
        Assert.Equal("publication_session_unpublished", error.Code);
        await f.Workspaces.CommandAsync(legacy.Id, f.W.Owner, "cleanup", new(Guid.NewGuid().ToString(), legacy.OriginalBase), default);
        var completed = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", new(Guid.NewGuid().ToString(), f.W.Observation.Head, Outcome: "submitted"), default);
        Assert.Equal("submitted", completed.Outcome);
    }
    [Fact]
    public async Task Publication_UnpublishedAbandonmentIsExplicitAndPreservesWork()
    {
        var f = await PublicationFixture();
        var input = new PublicationCommand(Guid.NewGuid().ToString(), f.W.Observation!.Head, Outcome: "abandoned", Cleanup: true);
        await Assert.ThrowsAsync<PublicationException>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", input, default));
        var result = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "complete", input with { RequestId = Guid.NewGuid().ToString(), Cleanup = false }, default);
        Assert.Equal("abandoned", result.Outcome);
        Assert.Null(result.Number);
        Assert.True(Directory.Exists(f.W.Path));
        Assert.Equal(0, f.Provider.Created);
    }
    [Fact]
    public void Publication_MergeRequiresFreshMatchingSuccessfulEvidence()
    {
        var good = new PublicationObservation(DateTimeOffset.UtcNow, "open", "head", MergeState: "CLEAN", ReviewDecision: "APPROVED", Checks: [new("test", "SUCCESS")]);
        PublicationService.RequireMerge(good, "head");
        foreach (var bad in new[] { good with { Head = "old" }, good with { Draft = true }, good with { MergeState = "UNKNOWN" }, good with { UnresolvedThreads = 1 }, good with { ReviewDecision = "CHANGES_REQUESTED" }, good with { Checks = [new("test", "PENDING")] }, good with { Checks = null } })
            Assert.Throws<PublicationException>(() => PublicationService.RequireMerge(bad, "head"));
    }
    [Theory]
    [InlineData("rejected", "failed")]
    [InlineData("lost", "pending")]
    public async Task Publication_FailedPushPreservesLocalHistoryAndReplaysBeforeCreatingPr(string failure, string state)
    {
        var f = await PublicationFixture();
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "local.txt"), "local history survives");
        var committed = await f.Workspaces.CommandAsync(f.W.Id, f.W.Owner, "commit",
            new(Guid.NewGuid().ToString(), f.W.Observation!.Head, "feat: local change", ["local.txt"], "Test", "test@example.test"), default);
        var head = committed.Observation!.Head;
        f.Provider.PushFailure = failure;
        var input = new PublicationCommand(Guid.NewGuid().ToString(), head, Title: "Local feature");
        await Assert.ThrowsAnyAsync<Exception>(() => f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", input, default));
        var saved = Assert.Single((await f.Service.ListAsync(f.W.Owner, default)).Publications);
        Assert.Equal(state, saved.Operations.Last().State);
        Assert.Equal(0, f.Provider.Created);
        Assert.Equal(head, (await f.Workspaces.ObserveAsync(f.W.Id, f.W.Owner, default)).Observation!.Head);
        Assert.Equal("local history survives", await File.ReadAllTextAsync(Path.Combine(f.W.Path, "local.txt")));
        f.Provider.PushFailure = null;
        var recovered = await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", input, default);
        Assert.Equal("succeeded", recovered.Operations.Last().State);
        Assert.Equal(head, recovered.PublishedHead);
        Assert.Equal(1, f.Provider.Created);
        var pushes = f.Provider.Pushed;
        await f.Service.CommandAsync(f.W.Id, f.W.Owner, "publish", input, default);
        Assert.Equal(pushes, f.Provider.Pushed);
        Assert.Equal(1, f.Provider.Created);
    }

}
