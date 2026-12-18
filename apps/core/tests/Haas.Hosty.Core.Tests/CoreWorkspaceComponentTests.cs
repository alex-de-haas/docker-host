using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    private static WorkspacePrepare CoreComponentRequest(WorkspaceOwner actor, string? revision = null, string? workspaceId = null)
        => new(Guid.NewGuid().ToString(), actor.SessionId, LeaseId: Guid.NewGuid().ToString(), Name: "Develop Core",
            Target: new("core", SourceRevision: revision), WorkspaceId: workspaceId);

    [Fact]
    public async Task CoreWorkspace_ComponentSharesAppTreeAndRecordsNativeOriginAndLease()
    {
        var (f, remote) = await SourceFixtureAsync();
        await AddCoreProject(remote);
        var git = new RemoteGitFixture(remote);
        var core = CoreSourceService(f, git);
        var source = await core.SaveAsync(new(null, "initial", new(RemoteGitFixture.Url, "main", ConnectionId: "connection")), default, "admin");
        var app = (await f.Apps.GetAppAsync(SourceTestApp))!;
        var grant = await git.BindAsync("admin", "connection", RemoteGitFixture.Url, false, default);
        await f.Apps.UpsertAppAsync(app with { Id = "independent.reader", PrivateSources = new(Git: grant),
            SourceState = app.SourceState! with { Repository = RemoteGitFixture.Url, LocalOverridePath = null } });
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock, privateSources: git, coreDevelopment: core);
        var chat = new WorkspaceOwner("thirdparty.chat", f.Clock.UtcNow, "admin", "chat");
        var appRequest = new WorkspacePrepare(Guid.NewGuid().ToString(), chat.SessionId,
            Target: new("app", "independent.reader"), Name: "Original task");
        var existing = (await service.PrepareTargetAsync(chat, appRequest, default)).Primary!;
        var collision = CoreComponentRequest(chat) with { RequestId = appRequest.RequestId };
        Assert.Equal("workspace_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(chat, collision, default))).Code);
        Assert.Equal(existing.Id, (await service.PrepareTargetAsync(chat, appRequest, default)).Primary!.Id);
        var file = Path.Combine(existing.Path, "local.txt");
        await File.WriteAllTextAsync(file, "unfinished");
        var native = new WorkspaceOwner("thirdparty.provider", f.Clock.UtcNow, "admin", "native");
        var origin = new WorkspaceChatOrigin(chat, new(chat.SessionId, "/activity", "Review"), "admission", "run", "generation");
        var input = CoreComponentRequest(native, source.Revision, existing.WorkspaceId);
        var intentRecorded = false;
        var prepared = await service.PrepareTargetAsync(native, input, default, origin, nativeExecution: true,
            recordLeaseIntent: async (request, lease) =>
            {
                Assert.Equal(input.RequestId, request);
                Assert.Equal(input.LeaseId, lease);
                Assert.Null((await service.Read(existing.Id, chat, default)).Core);
                intentRecorded = true;
            });
        Assert.True(intentRecorded);
        var tree = prepared.Primary!;
        Assert.Equal(existing.Id, tree.Id);
        Assert.Equal(existing.Owner, tree.Owner);
        Assert.Equal(existing.Branch, tree.Branch);
        Assert.Equal("Original task", tree.Name);
        Assert.Equal("independent.reader", Assert.Single(tree.Apps).AppId);
        Assert.Equal(source.ProjectPath, tree.Core!.ProjectPath);
        Assert.Equal(native, Assert.Single(tree.LeaseClaims!).Session);
        Assert.Equal(input.LeaseId, Assert.Single(prepared.Leases).LeaseId);
        Assert.Equal(native, tree.Operations.Single(o => o.Id == input.RequestId).Actor);
        var participation = (await service.SessionParticipationAsync(native, default))!;
        Assert.Equal(existing.WorkspaceId, participation.Id);
        Assert.Contains(participation.Operations, op => op.Preparation?.PrepareRequestId == input.RequestId);
        Assert.Contains(participation.Sessions, s => s.Session == native && s.Origin == chat);

        var replay = await service.PrepareTargetAsync(native, input, default, origin, nativeExecution: true);
        Assert.Single(replay.Primary!.Leases);
        Assert.Equal(participation.Revision, (await service.SessionParticipationAsync(native, default))!.Revision);
        Assert.Single((await service.ListAsync(null, false, default)).Workspaces);
        Assert.Equal("unfinished", await File.ReadAllTextAsync(file));
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.ReleaseAgentLeaseAsync(tree.Id, chat, input.LeaseId!, default));
        await service.ReleaseAgentLeaseAsync(tree.Id, native, input.LeaseId!, default);
        Assert.Empty((await service.Read(tree.Id, native, default)).Leases);
        // Replaying the original request after release must not create another writer.
        var afterRelease = await service.PrepareTargetAsync(native, input, default, origin, nativeExecution: true);
        Assert.Empty(afterRelease.Primary!.Leases);
        Assert.Empty(afterRelease.Leases);
        Assert.Equal("workspace_base_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(native, input with { RequestId = Guid.NewGuid().ToString(), TargetBranch = "other" }, default, origin))).Code);
        git.Revoked = true;
        await Assert.ThrowsAsync<AppLifecycleException>(() => service.PrepareTargetAsync(native, input, default, origin));
    }

    [Fact]
    public async Task CoreWorkspace_ComponentFirstInChatPinsConfigurationAndRejectsCrossWorkspaceRequests()
    {
        var (f, remote) = await SourceFixtureAsync();
        await AddCoreProject(remote);
        var git = new RemoteGitFixture(remote);
        var core = CoreSourceService(f, git);
        var source = await core.SaveAsync(new(null, "initial", new(RemoteGitFixture.Url, "main", ConnectionId: "connection")), default, "admin");
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock, privateSources: git, coreDevelopment: core);
        var chat = new WorkspaceOwner("independent.chat", f.Clock.UtcNow, "admin", "first");
        var native = new WorkspaceOwner("independent.provider", f.Clock.UtcNow, "admin", "native-first");
        var origin = new WorkspaceChatOrigin(chat, new(chat.SessionId, "/activity", "Core changes"), "admission", "run", "generation");
        var input = CoreComponentRequest(native);
        var tree = (await service.PrepareTargetAsync(native, input, default, origin, nativeExecution: true)).Primary!;
        Assert.Empty(tree.Apps);
        Assert.Equal(source.Revision, tree.Core!.SourceRevision);
        Assert.Equal(tree.WorkspaceId, (await service.SessionParticipationAsync(chat, default))!.Id);
        Assert.Equal(tree.WorkspaceId, (await service.SessionParticipationAsync(native, default))!.Id);
        var fromUi = CoreComponentRequest(chat, source.Revision, tree.WorkspaceId) with { LeaseId = null };
        var attached = await service.PrepareTargetAsync(chat, fromUi, default);
        Assert.Equal(tree.Id, attached.Primary!.Id);
        Assert.Empty(attached.Leases);
        Assert.Equal("workspace_session_bound", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(native, CoreComponentRequest(native, workspaceId: new string('a', 64)), default, origin))).Code);
        Assert.Equal("workspace_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(native, input with { LeaseId = Guid.NewGuid().ToString() }, default, origin))).Code);
        await core.SaveAsync(new(null, source.Revision, new("https://github.com/other/fork")), default, "admin");
        Assert.Equal("workspace_core_source_changed", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(chat, fromUi, default))).Code);
        Assert.Equal("workspace_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(native, input, default, origin))).Code);
        var changed = CoreComponentRequest(chat, workspaceId: tree.WorkspaceId);
        Assert.Equal("workspace_core_source_changed", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(chat, changed, default))).Code);
        Assert.Equal(source.Revision, (await service.Read(tree.Id, chat, default)).Core!.SourceRevision);
        Assert.Single((await service.ListAsync(null, false, default)).Workspaces);
    }

    [Fact]
    public async Task CoreWorkspace_ComponentDirectClientAddsSeparateRepositoryOnlyToOwnedActiveWorkspace()
    {
        var (f, remote) = await SourceFixtureAsync();
        await AddCoreProject(remote);
        var git = new RemoteGitFixture(remote);
        var core = CoreSourceService(f, git);
        var source = await core.SaveAsync(new(null, "initial", new(RemoteGitFixture.Url, "main", ConnectionId: "connection")), default, "admin");
        var service = new DevelopmentWorkspaceService(f.Paths, f.Apps, f.Clock, privateSources: git, coreDevelopment: core);
        var chat = new WorkspaceOwner("thirdparty.chat", f.Clock.UtcNow, "admin", "workspace-owner");
        var appRequest = WorkspaceRequest(chat.SessionId);
        var first = await service.PrepareAsync(chat, appRequest, default);
        var collision = CoreComponentRequest(chat) with { RequestId = appRequest.RequestId };
        Assert.Equal("workspace_request_conflict", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(chat, collision, default))).Code);
        Assert.Equal(first.Id, (await service.PrepareTargetAsync(chat, appRequest, default)).Primary!.Id);
        Assert.Single((await service.ListAsync(null, false, default)).Workspaces);
        var client = ExternalOwner("review");
        var input = CoreComponentRequest(client, source.Revision, first.WorkspaceId);
        Assert.Equal("workspace_not_found", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(client with { UserId = "other" }, input, default))).Code);
        Assert.Equal("workspace_not_found", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareTargetAsync(client, input with { WorkspaceId = first.Id }, default))).Code);
        Assert.Equal("workspace_core_source_changed", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            service.PrepareCoreSourceAsync(client, new(input.RequestId, client.SessionId, input.LeaseId!, null!), default))).Code);
        var second = (await service.PrepareTargetAsync(client, input, default)).Primary!;
        Assert.NotEqual(first.Id, second.Id);
        Assert.Equal(first.WorkspaceId, second.WorkspaceId);
        Assert.Equal(first.Owner, second.Owner);
        Assert.Equal(client, Assert.Single(second.LeaseClaims!).Session);
        Assert.Empty(second.Apps);
        Assert.NotNull(second.Core);
        Assert.Null((await service.Read(first.Id, chat, default)).Core);
        var replay = await service.PrepareTargetAsync(client, input, default);
        Assert.Equal(second.Id, replay.Primary!.Id);
        var released = await service.CommandAsync(second.Id, client with { SessionId = first.Owner.SessionId }, "release-lease",
            new(Guid.NewGuid().ToString(), LeaseId: input.LeaseId), default);
        Assert.Empty(released.Leases);
    }
}
