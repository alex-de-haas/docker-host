using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Fact]
    public async Task Publication_CommitReviewRejectionSettlesBothReceipts()
    {
        var f = await PublicationFixture();
        await AttachPublicationParticipantAsync(f.Workspaces, f.W);
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "README.md"), "unreviewed changes");
        var input = new PublicationCommand(Guid.NewGuid().ToString(), f.W.OriginalBase,
            Message: "test: requires review", Paths: ["README.md"]);

        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            f.Service.CommandAsync(f.W.Id, f.W.Owner, "commit", input, default));

        Assert.Equal("workspace_commit_review_required", error.Code);
        var tree = await f.Workspaces.Read(f.W.Id, f.W.Owner, default);
        var workspaceCommit = Assert.Single(tree.Operations, operation => operation.Id == input.RequestId);
        Assert.Equal("failed", workspaceCommit.State);
        Assert.Null(workspaceCommit.ResultHead);
        var publication = Assert.Single((await f.Service.ListAsync(f.W.Owner, default)).Publications);
        Assert.Equal("failed", Assert.Single(publication.Operations).State);
        var replay = await Assert.ThrowsAsync<PublicationException>(() =>
            f.Service.CommandAsync(f.W.Id, f.W.Owner, "commit", input, default));
        Assert.Equal("publication_commit_failed", replay.Code);
        Assert.Equal(f.W.OriginalBase, (await RunGitAsync(f.W.Path, ["rev-parse", "HEAD"])).Trim());
        Assert.Equal(0, f.Provider.Pushed);
    }

    [Theory]
    [InlineData("matching")]
    [InlineData("different actor")]
    [InlineData("different command")]
    [InlineData("missing receipt")]
    public async Task Publication_CommitLegacyRecoveryRequiresMatchingFailedReceipt(string evidence)
    {
        var f = await PublicationFixture();
        var participant = await AttachPublicationParticipantAsync(f.Workspaces, f.W);
        await File.WriteAllTextAsync(Path.Combine(f.W.Path, "README.md"), "reviewed changes");
        var rejected = new PublicationCommand(Guid.NewGuid().ToString(), f.W.OriginalBase,
            Message: "test: requires review", Paths: ["README.md"], Contributors: ["Agent <agent@example.test>"]);
        var error = await Assert.ThrowsAsync<AppLifecycleException>(() =>
            f.Service.CommandAsync(f.W.Id, f.W.Owner, "commit", rejected, default));
        Assert.Equal("workspace_commit_review_required", error.Code);

        // Simulate the pending receipt written by older Core versions, in the test store only.
        var publication = Assert.Single((await f.Service.ListAsync(f.W.Owner, default)).Publications);
        var receipt = Assert.Single(publication.Operations);
        var legacyInput = evidence switch
        {
            "different command" => receipt.Input with { Message = "test: unrelated command" },
            "missing receipt" => receipt.Input with { RequestId = Guid.NewGuid().ToString() },
            _ => receipt.Input
        };
        var legacyReceipt = receipt with
        {
            Id = legacyInput.RequestId,
            State = "pending",
            Error = null,
            ErrorCode = null,
            Input = legacyInput,
            Fingerprint = DevelopmentWorkspaceService.Hash(CoreJson.Text(legacyInput)),
            Actor = evidence == "different actor" ? participant : receipt.Actor
        };
        var journal = Path.Combine(f.F.Paths.CoreRoot, "development", "publications", f.W.Id + ".json");
        await JsonStorage.WriteAsync(journal, publication with { Operations = [legacyReceipt] });

        var review = await f.Workspaces.PrepareCommitReviewAsync(f.W.Id, participant,
            new(Guid.NewGuid().ToString(), f.W.OriginalBase, ["README.md"]), default);
        var committed = await f.Workspaces.CommandAsync(f.W.Id, participant, "commit",
            new(Guid.NewGuid().ToString(), f.W.OriginalBase, "test: reviewed commit", ["README.md"],
                "Test", "test@example.test", ReviewId: review.Id), default);
        var head = committed.Observation!.Head;
        Assert.NotEqual(f.W.OriginalBase, head);
        var publish = new PublicationCommand(Guid.NewGuid().ToString(), head, Title: "Reviewed change");

        if (evidence == "matching")
        {
            var result = await f.Service.CommandAsync(f.W.Id, participant, "publish", publish, default, canonical: true);
            Assert.Equal(head, result.PublishedHead);
            Assert.Equal(1, f.Provider.Pushed);
            Assert.Equal(1, f.Provider.Created);
        }
        else
        {
            var blocked = await Assert.ThrowsAsync<PublicationException>(() =>
                f.Service.CommandAsync(f.W.Id, participant, "publish", publish, default, canonical: true));
            Assert.Equal("publication_operation_pending", blocked.Code);
            Assert.Equal(0, f.Provider.Pushed);
            Assert.Equal(0, f.Provider.Created);
        }

        var saved = Assert.Single((await f.Service.ListAsync(null, default)).Publications);
        var recovered = Assert.Single(saved.Operations, operation => operation.Id == legacyReceipt.Id);
        Assert.Equal(evidence == "matching" ? "failed" : "pending", recovered.State);
        Assert.Equal(head, (await RunGitAsync(f.W.Path, ["rev-parse", "HEAD"])).Trim());
    }

    private static async Task<WorkspaceOwner> AttachPublicationParticipantAsync(DevelopmentWorkspaceService workspaces, DevelopmentWorkspace tree)
    {
        var participation = await workspaces.ParticipationAsync(tree.WorkspaceId, tree.Owner.UserId, default);
        var participant = tree.Owner with { SessionId = "parallel" };
        await workspaces.ChangeSessionAsync(participation.Id, participant, "attach",
            new(Guid.NewGuid().ToString(), participation.Revision, "Parallel", "/parallel"), default);
        return participant;
    }
}
