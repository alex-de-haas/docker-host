using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Haas.Hosty.Core;
using Haas.Hosty.Core.Tests.Http;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests;

public sealed partial class CoreLifecycleServiceTests
{
    [Theory]
    [InlineData("direct")]
    [InlineData("mcp-prepare")]
    [InlineData("mcp-lease")]
    public async Task AgentLeaseCleanupWaitsForActualAcquisitionAndNeverLeavesAWriter(string route)
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var requestId = Guid.NewGuid().ToString(); var leaseId = Guid.NewGuid().ToString();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = f.Workspaces.WithIdleSourceAsync(f.Tree.Owner, async () =>
        {
            entered.TrySetResult(); await proceed.Task.WaitAsync(TimeSpan.FromSeconds(15)); return true;
        }, default);
        Task? acquiring = null; Task<CoreAgentWorkspaceResult>? cleanup = null;
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            acquiring = f.Acquire(route, requestId, leaseId);
            await f.WaitFor(record => record.Leases?.Any(lease => lease.LeaseId == leaseId) == true);
            Assert.DoesNotContain(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
            // The admission gate must not hold the metadata store's global gate across the effect.
            await f.Store.Change(f.Reference, record => record, default).WaitAsync(TimeSpan.FromSeconds(5));
            cleanup = f.ReleaseAll();
            await Task.WhenAny(cleanup, Task.Delay(100));
            Assert.False(cleanup.IsCompleted);
            Assert.False((await f.Store.Get(f.Reference, default)).Leases!.Single().Released);
        }
        finally
        {
            proceed.TrySetResult(); await held.WaitAsync(TimeSpan.FromSeconds(10));
            if (acquiring is not null) await acquiring.WaitAsync(TimeSpan.FromSeconds(10));
            if (cleanup is not null) await cleanup.WaitAsync(TimeSpan.FromSeconds(10));
        }
        var record = await f.Store.Get(f.Reference, default);
        Assert.True(record.WorkspaceLeasesClosed); Assert.True(Assert.Single(record.Leases!).Released);
        Assert.DoesNotContain(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
        await f.AssertAcquireRejected(route, requestId, leaseId);
        Assert.DoesNotContain(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
        var reopened = new CoreAgentAuthorizationStore(f.Paths);
        Assert.True((await reopened.Get(f.Reference, default)).WorkspaceLeasesClosed);
        await Assert.ThrowsAsync<CoreProviderException>(() => reopened.RecordLease(f.Reference,
            new(f.Tree.WorkspaceId, f.Tree.Id, f.Owner.SessionId, Guid.NewGuid().ToString(), Guid.NewGuid().ToString()), default));
    }

    [Fact]
    public async Task AgentMcpIndividualReleaseWaitsForAcquireAndPreservesIndependentClaims()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var requestId = Guid.NewGuid().ToString(); var leaseId = Guid.NewGuid().ToString(); var releaseId = Guid.NewGuid().ToString();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = f.Workspaces.WithIdleSourceAsync(f.Tree.Owner, async () =>
        {
            entered.TrySetResult(); await proceed.Task.WaitAsync(TimeSpan.FromSeconds(15)); return true;
        }, default);
        Task? acquiring = null; Task<JsonElement>? releasing = null;
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            acquiring = f.Acquire("mcp-lease", requestId, leaseId);
            await f.WaitFor(record => record.Leases?.Any(lease => lease.LeaseId == leaseId) == true);
            releasing = f.McpRelease(releaseId, leaseId);
            await Task.WhenAny(releasing, Task.Delay(100));
            Assert.False(releasing.IsCompleted);
        }
        finally
        {
            proceed.TrySetResult(); await held.WaitAsync(TimeSpan.FromSeconds(10));
            if (acquiring is not null) await acquiring.WaitAsync(TimeSpan.FromSeconds(10));
            if (releasing is not null)
            {
                var released = await releasing.WaitAsync(TimeSpan.FromSeconds(10));
                Assert.False(released.TryGetProperty("error", out var error), error.ToString());
            }
        }
        var record = await f.Store.Get(f.Reference, default);
        Assert.False(record.WorkspaceLeasesClosed); Assert.True(Assert.Single(record.Leases!).Released);
        Assert.DoesNotContain(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
        await f.AssertAcquireRejected("mcp-lease", requestId, leaseId);
        var unrelated = Guid.NewGuid().ToString(); await f.Acquire("mcp-lease", Guid.NewGuid().ToString(), unrelated);
        var repeated = await f.McpRelease(releaseId, leaseId);
        Assert.False(repeated.TryGetProperty("error", out var repeatedError), repeatedError.ToString());
        var actual = await f.Workspaces.Read(f.Tree.Id, null, default);
        Assert.DoesNotContain(leaseId, actual.Leases); Assert.Contains(unrelated, actual.Leases);
        Assert.False((await f.Store.Get(f.Reference, default)).Leases!.Single(lease => lease.LeaseId == unrelated).Released);
        await f.ReleaseAll();
    }

    [Fact]
    public async Task AgentLeaseReleaseFencesTheOriginalUuidWithoutClosingOtherAcquisition()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var requestId = Guid.NewGuid().ToString(); var leaseId = Guid.NewGuid().ToString();
        await f.Acquire("direct", requestId, leaseId);
        await f.Service.Workspace(f.Provider, new(f.Reference, "release", new(f.Tree.Id,
            LeaseId: leaseId, RequestId: Guid.NewGuid().ToString())), default);
        Assert.False((await f.Store.Get(f.Reference, default)).WorkspaceLeasesClosed);
        await f.AssertAcquireRejected("direct", requestId, leaseId);
        var second = Guid.NewGuid().ToString();
        await f.Acquire("direct", Guid.NewGuid().ToString(), second);
        Assert.Contains(second, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
        await f.ReleaseAll();
        Assert.DoesNotContain(second, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
    }

    [Fact]
    public async Task AgentLeaseCleanupBeforeAnyIntentDurablyRejectsLaterDirectAndMcpAcquisition()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        Assert.Empty((await f.Store.Get(f.Reference, default)).Leases ?? []);
        await f.ReleaseAll();
        var reopened = new CoreAgentAuthorizationStore(f.Paths);
        Assert.True((await reopened.Get(f.Reference, default)).WorkspaceLeasesClosed);
        var service = ActivatorUtilities.CreateInstance<CoreAgentExecution>(f.Host.Services, reopened);
        var request = new CoreAgentWorkspaceRequest(f.Reference, "lease", new(f.Tree.Id,
            LeaseId: Guid.NewGuid().ToString(), RequestId: Guid.NewGuid().ToString()));
        await Assert.ThrowsAsync<CoreProviderException>(() => service.Workspace(f.Provider, request, default));
        foreach (var route in new[] { "mcp-prepare", "mcp-lease" })
            await f.AssertAcquireRejected(route, Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
        Assert.Empty((await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
    }

    [Fact]
    public async Task AgentLeaseOperatorRecoveryKeepsTheOriginalProviderClaimForAutomaticCleanup()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var lease = Guid.NewGuid().ToString();
        await f.Acquire("direct", Guid.NewGuid().ToString(), lease);
        var tree = await f.Workspaces.Read(f.Tree.Id, null, default);
        var owner = tree.Owner;
        var workflow = await f.Workspaces.WorkflowAsync(owner, default);
        await f.Workspaces.ChangeWorkflowAsync(owner, owner.UserId, "pause", new(Guid.NewGuid().ToString(), workflow.Revision),
            new Dictionary<string, string>(), default, prepareOnly: true);
        var recovery = new WorkspaceLeaseRecovery(Guid.NewGuid().ToString(), tree.Observation!.Head!, lease, true);
        Assert.Equal("workspace_provider_lease_active", (await Assert.ThrowsAsync<AppLifecycleException>(() =>
            f.Workspaces.RecoverExternalLeaseAsync(tree.Id, owner, owner.UserId, recovery, default))).Code);
        Assert.Contains(lease, (await f.Workspaces.Read(tree.Id, null, default)).Leases);
        await f.ReleaseAll();
        Assert.DoesNotContain(lease, (await f.Workspaces.Read(tree.Id, null, default)).Leases);
    }

    [Fact]
    public async Task AgentLeaseReleaseClosesOnlyTheAdmittedGenerationAndKeepsItsStrongestEvidence()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var generation = Guid.NewGuid().ToString();
        await f.Store.Change(f.Reference, prior => prior with { Generation = generation }, default);
        var input = new CoreAgentWorkspaceRequest(f.Reference, "release_all",
            new("", RequestId: Guid.NewGuid().ToString(), Generation: generation, WriterScopeClosed: false));
        var wrong = input with { Input = input.Input with { Generation = Guid.NewGuid().ToString(), WriterScopeClosed = true } };
        Assert.Equal("execution_conflict", (await Assert.ThrowsAsync<CoreProviderException>(() => f.Service.Workspace(f.Provider, wrong, default))).Error.Code);
        Assert.False((await f.Store.Get(f.Reference, default)).WorkspaceLeasesClosed);

        await f.Service.Workspace(f.Provider, input, default);
        var logical = await f.Store.Get(f.Reference, default);
        Assert.True(logical.WorkspaceLeasesClosed);
        Assert.False(logical.WriterScopeClosed);

        await f.Service.Workspace(f.Provider, input with { Input = input.Input with { WriterScopeClosed = true } }, default);
        await f.Service.Workspace(f.Provider, input, default);
        Assert.True((await new CoreAgentAuthorizationStore(f.Paths).Get(f.Reference, default)).WriterScopeClosed);
    }

    [Fact]
    public async Task AgentLeaseUncertainMcpReplyRecoversOnlyItsExactClaimAfterRevocation()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var requestId = Guid.NewGuid().ToString(); var leaseId = Guid.NewGuid().ToString(); var unrelated = Guid.NewGuid().ToString();
        var context = new DefaultHttpContext(); context.Request.Path = "/api/mcp";
        context.Request.Headers.Authorization = "Bearer " + f.McpToken;
        var caller = await f.Host.Services.GetRequiredService<CoreCapabilityAuthorization>().RequireAsync(context.Request,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces], [CoreAppPermissions.Sources], default);
        await Assert.ThrowsAsync<IOException>(() => f.Service.McpLease(caller.Authority, f.Owner.UserId,
            f.Owner, requestId, leaseId, async () =>
            {
                await f.Workspaces.CommandAsync(f.Tree.Id, f.Owner, "lease", new(requestId, LeaseId: leaseId), default);
                throw new IOException("The actual claim committed before its reply was lost.");
            }, default));
        Assert.Empty(Assert.Single((await f.Store.Get(f.Reference, default)).Leases!).WorktreeId);
        await f.Workspaces.CommandAsync(f.Tree.Id, f.Owner, "lease", new(Guid.NewGuid().ToString(), LeaseId: unrelated), default);
        await f.Host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(f.Consumer with { GrantedCorePermissions = [] });
        var reopened = new CoreAgentAuthorizationStore(f.Paths);
        var service = ActivatorUtilities.CreateInstance<CoreAgentExecution>(f.Host.Services, reopened);
        var cleanup = new CoreAgentWorkspaceRequest(f.Reference, "release_all", new("", RequestId: Guid.NewGuid().ToString()));
        await service.Workspace(f.Provider, cleanup, default); await service.Workspace(f.Provider, cleanup, default);
        var actual = await f.Workspaces.Read(f.Tree.Id, null, default);
        Assert.DoesNotContain(leaseId, actual.Leases); Assert.Contains(unrelated, actual.Leases);
        Assert.True((await reopened.Get(f.Reference, default)).WorkspaceLeasesClosed);
        Assert.True(Assert.Single((await reopened.Get(f.Reference, default)).Leases!).Released);
    }

    [Fact]
    public async Task AgentLeaseCanceledCleanupRetainsItsFenceAndUnreleasedIntentForExactRecovery()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var leaseId = Guid.NewGuid().ToString(); await f.Acquire("direct", Guid.NewGuid().ToString(), leaseId);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = f.Workspaces.WithPublicationAdmissionAsync(f.Owner, async _ =>
        {
            entered.TrySetResult(); await proceed.Task.WaitAsync(TimeSpan.FromSeconds(15));
        }, default);
        using var cancel = new CancellationTokenSource();
        var cleanup = new CoreAgentWorkspaceRequest(f.Reference, "release_all", new("", RequestId: Guid.NewGuid().ToString()));
        Task<CoreAgentWorkspaceResult>? pending = null;
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            pending = f.Service.Workspace(f.Provider, cleanup, cancel.Token);
            await f.WaitFor(record => record.WorkspaceLeasesClosed);
            cancel.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
            Assert.False(Assert.Single((await f.Store.Get(f.Reference, default)).Leases!).Released);
            Assert.Contains(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
        }
        finally
        {
            cancel.Cancel(); proceed.TrySetResult(); await held.WaitAsync(TimeSpan.FromSeconds(10));
            if (pending is not null)
                try { await pending.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
        }
        var reopened = new CoreAgentAuthorizationStore(f.Paths);
        var service = ActivatorUtilities.CreateInstance<CoreAgentExecution>(f.Host.Services, reopened);
        await service.Workspace(f.Provider, cleanup, default);
        Assert.True(Assert.Single((await reopened.Get(f.Reference, default)).Leases!).Released);
        Assert.DoesNotContain(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
        await f.AssertAcquireRejected("direct", Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
    }

    [Fact]
    public async Task AgentMcpOwnedReleaseRejectsForeignReclaimInsideTheActualMutationLock()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var leaseId = Guid.NewGuid().ToString(); await f.Acquire("direct", Guid.NewGuid().ToString(), leaseId);
        var context = new DefaultHttpContext(); context.Request.Path = "/api/mcp";
        context.Request.Headers.Authorization = "Bearer " + f.McpToken;
        var caller = await f.Host.Services.GetRequiredService<CoreCapabilityAuthorization>().RequireAsync(context.Request,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces], [CoreAppPermissions.Sources], default);
        Assert.Equal(f.Reference, caller.Authority!.Mcp!.AgentAdmissionRef);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new WorkspaceCommand(Guid.NewGuid().ToString(), LeaseId: leaseId);
        var releasing = f.Service.McpRelease(caller.Authority, f.Owner.UserId, f.Owner, f.Tree.Id,
            release.RequestId, leaseId, async () =>
            {
                entered.TrySetResult(); await proceed.Task.WaitAsync(TimeSpan.FromSeconds(15));
                return await f.Workspaces.ReleaseAgentLeaseCommandAsync(f.Tree.Id, f.Owner, release, default);
            }, default);
        var foreign = f.Owner with { SessionId = Guid.NewGuid().ToString() };
        AppLifecycleException? rejected = null;
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await f.Workspaces.CommandAsync(f.Tree.Id, f.Owner, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: leaseId), default);
            await f.Workspaces.CommandAsync(f.Tree.Id, foreign, "lease", new(Guid.NewGuid().ToString(), LeaseId: leaseId), default);
        }
        finally
        {
            proceed.TrySetResult();
            try { await releasing.WaitAsync(TimeSpan.FromSeconds(10)); } catch (AppLifecycleException error) { rejected = error; }
        }
        Assert.NotNull(rejected); Assert.Equal("workspace_lease_owner", rejected.Code);
        var actual = await f.Workspaces.Read(f.Tree.Id, null, default);
        Assert.Contains(leaseId, actual.Leases);
        Assert.True(Assert.Single(actual.LeaseClaims!, claim => claim.Id == leaseId).Session.SameIdentity(foreign));
        Assert.False(Assert.Single((await f.Store.Get(f.Reference, default)).Leases!).Released);
        var ordinary = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Workspaces.CommandAsync(f.Tree.Id,
            f.Owner, "release-lease", release, default));
        Assert.Equal("workspace_request_conflict", ordinary.Code);
        Assert.Contains(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
    }

    [Fact]
    public async Task AgentOwnedReleasePendingReceiptRecoversAsUnknownWithoutReplayingForeignRemoval()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var leaseId = Guid.NewGuid().ToString(); await f.Acquire("direct", Guid.NewGuid().ToString(), leaseId);
        var foreign = f.Owner with { SessionId = Guid.NewGuid().ToString() };
        await f.Workspaces.CommandAsync(f.Tree.Id, f.Owner, "release-lease", new(Guid.NewGuid().ToString(), LeaseId: leaseId), default);
        await f.Workspaces.CommandAsync(f.Tree.Id, foreign, "lease", new(Guid.NewGuid().ToString(), LeaseId: leaseId), default);
        var input = new WorkspaceCommand(Guid.NewGuid().ToString(), LeaseId: leaseId);
        var current = await f.Workspaces.Read(f.Tree.Id, null, default);
        var pending = new WorkspaceOperation(input.RequestId, "release-agent-lease", DevelopmentWorkspaceService.Hash(CoreJson.Text(input)),
            "pending", current.OriginalBase, Command: input, Actor: f.Owner);
        var file = Path.Combine(f.Paths.CoreRoot, "development", "workspaces", f.Tree.Id + ".json");
        await JsonStorage.WriteAsync(file, current with { Operations = [.. current.Operations, pending] }, restrictToOwner: true);
        var recovered = await f.Workspaces.ReleaseAgentLeaseCommandAsync(f.Tree.Id, f.Owner, input, default);
        Assert.Equal("unknown", Assert.Single(recovered.Operations, operation => operation.Id == input.RequestId).State);
        Assert.Contains(leaseId, recovered.Leases);
        Assert.True(Assert.Single(recovered.LeaseClaims!, claim => claim.Id == leaseId).Session.SameIdentity(foreign));
        Assert.False(Assert.Single((await f.Store.Get(f.Reference, default)).Leases!).Released);
        var ordinary = await Assert.ThrowsAsync<AppLifecycleException>(() => f.Workspaces.CommandAsync(f.Tree.Id, f.Owner,
            "release-lease", input, default));
        Assert.Equal("workspace_request_conflict", ordinary.Code);
        Assert.Contains(leaseId, (await f.Workspaces.Read(f.Tree.Id, null, default)).Leases);
    }

    [Fact]
    public async Task AgentLeaseCanceledGateWaiterPreservesOwnerSerializationAndOtherAdmissionProgress()
    {
        await using var f = await AgentLeaseRaceFixture.Create();
        var other = new string('d', 64);
        await f.Store.Put((await f.Store.Get(f.Reference, default)) with { Id = other, Leases = [] }, default);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var owning = f.Store.WithWorkspaceLease(f.Reference, async _ =>
        {
            entered.TrySetResult(); await proceed.Task.WaitAsync(TimeSpan.FromSeconds(15)); return true;
        }, default);
        using var cancel = new CancellationTokenSource();
        Task<bool>? waiting = null; Task<bool>? following = null;
        var canceledInvoked = false; var followingInvoked = false;
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            waiting = f.Store.WithWorkspaceLease(f.Reference, _ => Task.FromResult(canceledInvoked = true), cancel.Token);
            await Task.WhenAny(waiting, Task.Delay(100)); Assert.False(waiting.IsCompleted);
            cancel.Cancel(); await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
            Assert.False(canceledInvoked);
            Assert.True(await f.Store.WithWorkspaceLease(other, _ => Task.FromResult(true), default).WaitAsync(TimeSpan.FromSeconds(5)));
            following = f.Store.WithWorkspaceLease(f.Reference, _ => Task.FromResult(followingInvoked = true), default);
            await Task.WhenAny(following, Task.Delay(100)); Assert.False(following.IsCompleted); Assert.False(followingInvoked);
        }
        finally
        {
            cancel.Cancel(); proceed.TrySetResult(); await owning.WaitAsync(TimeSpan.FromSeconds(10));
            if (waiting is not null) try { await waiting.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            if (following is not null) Assert.True(await following.WaitAsync(TimeSpan.FromSeconds(10)));
        }
        Assert.True(followingInvoked);
        Assert.True(await f.Store.WithWorkspaceLease(f.Reference, _ => Task.FromResult(true), default).WaitAsync(TimeSpan.FromSeconds(5)));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task NativeWorkspacePreparationKeepsOriginAndExecutionSeparateAndRecoversLegacyReceipts(bool atAdmission)
    {
        var origin = new CoreAgentConversation(Guid.NewGuid().ToString(), "/chats/initial", "Originating conversation");
        await using var f = await AgentLeaseRaceFixture.Create(atAdmission ? origin : null);
        var chat = new WorkspaceOwner(f.Consumer.Id, f.Consumer.InstalledAt, f.Owner.UserId, origin.SessionId);
        var requestId = Guid.NewGuid().ToString();
        var lease = Guid.NewGuid().ToString();
        await f.Acquire("mcp-prepare", requestId, lease);
        var state = await f.Workspaces.ParticipationAsync(f.Tree.WorkspaceId, chat.UserId, default);
        var admission = await f.Store.Get(f.Reference, default);
        if (!atAdmission)
            await f.Store.Change(f.Reference, r => r with { Leases = r.Leases?.Select(l => l.LeaseId == lease
                ? l with { WorktreeId = "", WorkspaceId = "" } : l).ToArray() }, default);
        var repair = new CoreAgentWorkspaceRecovery(Guid.NewGuid().ToString(), state.Revision,
            new(f.Provider.Id, PanelIdentity.Installation(f.Provider), "native"), f.Owner.SessionId, origin.ViewerPath, origin.Title,
            new Dictionary<string, string> { [admission.Request.RunId!] = "reported-generation" });
        if (atAdmission)
        {
            await f.Acquire("mcp-prepare", requestId, lease);
            Assert.Equal(state.Revision, (await f.Workspaces.ParticipationAsync(f.Tree.WorkspaceId, chat.UserId, default)).Revision);
        }
        else
        {
            Assert.DoesNotContain(state.Sessions, s => s.Session.SameIdentity(chat));
            var missing = await Assert.ThrowsAsync<CoreProviderException>(() => f.Service.RecoverWorkspace(chat, f.Tree.WorkspaceId,
                repair with { Runs = null }, default));
            Assert.Equal("origin_unresolved", missing.Error.Code);
            var foreign = await Assert.ThrowsAsync<CoreProviderException>(() => f.Service.RecoverWorkspace(
                chat with { UserId = "another-user" }, f.Tree.WorkspaceId, repair, default));
            Assert.Equal("origin_unresolved", foreign.Error.Code);
            var apps = f.Host.Services.GetRequiredService<AppRegistryStore>();
            await apps.UpsertAppAsync(f.Consumer with { ConfirmedRoles = ["assistant"] });
            var grant = await BrowserAuthorityFixture.Grant(f.Host, chat.AppId, chat.UserId);
            using var http = f.Host.CreateClient();
            http.DefaultRequestHeaders.Authorization = new("Bearer", f.Host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(chat.AppId));
            http.DefaultRequestHeaders.Add("X-Hosty-User-Token", grant.AccessToken);
            using var recovered = await http.PostAsJsonAsync($"/api/internal/apps/{chat.AppId}/sessions/{chat.SessionId}/workspace-association/{f.Tree.WorkspaceId}/recover-origin", repair);
            Assert.Equal(HttpStatusCode.OK, recovered.StatusCode);
            var view = (await recovered.Content.ReadFromJsonAsync<WorkspaceAssociationView>())!;
            Assert.Equal(chat.SessionId, Assert.Single(view.Workspace!.Sessions, s => s.CanOpen).SessionId);
            state = await f.Workspaces.ParticipationAsync(f.Tree.WorkspaceId, chat.UserId, default);
            Assert.Equal(state.Revision, (await f.Service.RecoverWorkspace(chat, f.Tree.WorkspaceId, repair, default)).Revision);
        }
        var evidence = Assert.Single(state.Operations, o => o.Preparation is not null).Preparation!;
        Assert.Equal(f.Reference, evidence.AdmissionRef);
        Assert.Equal(admission.Request.RunId, evidence.RunId);
        Assert.Equal(requestId, evidence.PrepareRequestId);
        var installed = await WorkspaceParticipationEndpoints.Project(state, chat.UserId, chat.AppId, null,
            f.Host.Services.GetRequiredService<AppRegistryStore>(), default);
        Assert.Equal(origin.ViewerPath, Assert.Single(installed.Sessions, s => s.CanOpen).ViewerPath);
        var execution = Assert.Single(installed.Sessions, s => s.Kind == "execution");
        Assert.False(execution.CanOpen);
        Assert.Null(execution.ViewerPath);
        Assert.Equal(Assert.Single(installed.Sessions, s => s.CanOpen).ActivityGroup, execution.ActivityGroup);
        var tree = await f.Workspaces.Read(f.Tree.Id, null, default);
        Assert.Equal(f.Owner, Assert.Single(tree.LeaseClaims!, l => l.Id == lease).Session);
        Assert.DoesNotContain(tree.LeaseClaims!, c => c.Session.SameIdentity(chat));
        var detached = await f.Workspaces.ChangeSessionAsync(f.Tree.WorkspaceId, chat, "detach",
            new(Guid.NewGuid().ToString(), state.Revision), default);
        await Assert.ThrowsAsync<AppLifecycleException>(() => f.Service.RecoverWorkspace(chat, f.Tree.WorkspaceId,
            repair with { RequestId = Guid.NewGuid().ToString(), ExpectedRevision = detached.Revision }, default));
        Assert.Null(await f.Workspaces.SessionParticipationAsync(chat, default));
    }

    [Fact]
    public async Task NativeWorkspacePreparationGroupsTwoSourceRepositoriesAndAdmittedSessionsInOneOriginatingChat()
    {
        const string secondApp = "unrelated.second-source";
        var conversation = new CoreAgentConversation(Guid.NewGuid().ToString(), "/conversations/working", "Edit two repositories");
        await using var first = await AgentLeaseRaceFixture.Create(conversation);
        await ExternalWorkspaceMcpHttpTests.SeedSourceAsync(first.Host, secondApp);
        await first.Acquire("mcp-prepare", Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
        var firstAdmission = await first.Store.Get(first.Reference, default);
        var native = first.Owner with { SessionId = Guid.NewGuid().ToString() };
        var run = Guid.NewGuid().ToString();
        var request = firstAdmission.Request with { SessionId = native.SessionId, RunId = run, Path = $"/sessions/{native.SessionId}/runs/{run}" };
        var grant = await BrowserAuthorityFixture.Grant(first.Host, first.Consumer.Id, native.UserId);
        var authorization = await first.Service.Authorize(first.Consumer, grant.AccessToken, request, default);
        await first.Service.Admit(first.Provider, authorization.AdmissionRef, default, "second-generation");
        var token = await first.Service.McpToken(first.Provider, new(authorization.AdmissionRef, new("core")), default);
        var second = first with { Owner = native, Reference = authorization.AdmissionRef, McpToken = token.Token };
        var prepareId = Guid.NewGuid().ToString();
        var lease = Guid.NewGuid().ToString();
        var source = await second.PrepareSource(secondApp, prepareId, lease);
        Assert.False(source.TryGetProperty("error", out var error), error.ToString());
        var worktreeId = source.GetProperty("id").GetString()!;
        Assert.NotEqual(first.Tree.Id, worktreeId);
        Assert.Equal(first.Tree.WorkspaceId, source.GetProperty("workspaceId").GetString());
        var replay = await second.PrepareSource(secondApp, prepareId, lease);
        Assert.Equal(worktreeId, replay.GetProperty("id").GetString());
        var state = await first.Workspaces.ParticipationAsync(first.Tree.WorkspaceId, native.UserId, default);
        var views = await WorkspaceParticipationEndpoints.Project(state, native.UserId, first.Consumer.Id, null,
            first.Host.Services.GetRequiredService<AppRegistryStore>(), default);
        Assert.Equal(conversation.SessionId, Assert.Single(views.Sessions, s => s.CanOpen).SessionId);
        Assert.Equal(2, views.Sessions.Count(s => s.Kind == "execution"));
        Assert.Equal("second-generation", Assert.Single(state.Operations, o => o.Id == prepareId).Preparation!.Generation);
        Assert.Equal(native, Assert.Single((await first.Workspaces.Read(worktreeId, null, default)).LeaseClaims!).Session);
    }

    [Fact]
    public async Task NamedWorkspaceSourcesRetainAndReleaseEveryNativeLease()
    {
        await using var fixture = await AgentLeaseRaceFixture.Create();
        var apps = fixture.Host.Services.GetRequiredService<AppRegistryStore>();
        const string sourceApp = "com.example.external-source";
        var primary = (await apps.GetAppAsync(sourceApp))!.SourceState!.Repository!;
        var secondary = await ExternalWorkspaceMcpHttpTests.SeedSourceAsync(fixture.Host, "unrelated.git-fixture");
        await ExternalWorkspaceMcpHttpTests.SetNamedSourceManifestAsync(fixture.Host, primary, secondary);

        var requestId = Guid.NewGuid().ToString();
        var leaseId = Guid.NewGuid().ToString();
        var response = await fixture.PrepareSource(sourceApp, requestId, leaseId);
        Assert.False(response.TryGetProperty("error", out var error), error.ToString());
        Assert.Equal(fixture.Tree.WorkspaceId, response.GetProperty("workspaceId").GetString());
        var prep = response.GetProperty("preparation");
        Assert.True(prep.GetProperty("complete").GetBoolean());
        var leases = prep.GetProperty("leases").Deserialize<WorkspacePreparationLease[]>(JsonSerializerOptions.Web)!;
        Assert.Equal(2, leases.Select(lease => lease.LeaseId).Distinct().Count());
        Assert.Contains(leases, lease => lease.RequestId == requestId && lease.LeaseId == leaseId);
        var admission = await fixture.Store.Get(fixture.Reference, default);
        foreach (var lease in leases)
        {
            var claim = Assert.Single(admission.Leases!, retained => retained.LeaseId == lease.LeaseId);
            Assert.Equal(lease.WorktreeId, claim.WorktreeId);
            Assert.Contains(lease.LeaseId, (await fixture.Workspaces.Read(lease.WorktreeId, null, default)).Leases);
        }
        await fixture.ReleaseAll();
        foreach (var lease in leases)
            Assert.DoesNotContain(lease.LeaseId, (await fixture.Workspaces.Read(lease.WorktreeId, null, default)).Leases);
        Assert.All((await fixture.Store.Get(fixture.Reference, default)).Leases!, lease => Assert.True(lease.Released));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CoreWorkspace_ComponentMcpChecksConsumerPermissionAndReleasesAdmittedLease(bool granted)
    {
        var (_, remote) = await SourceFixtureAsync();
        await AddCoreProject(remote);
        var conversation = new CoreAgentConversation(Guid.NewGuid().ToString(), "/activity", "Review Core");
        await using var f = await AgentLeaseRaceFixture.Create(conversation, new RemoteGitFixture(remote), granted);
        var core = f.Host.Services.GetRequiredService<CoreDevelopmentService>();
        var source = await core.SaveAsync(new(null, (await core.SourceSettingsAsync(default)).Revision,
            new(RemoteGitFixture.Url, "main", ConnectionId: "connection")), default, f.Owner.UserId);
        var requestId = Guid.NewGuid().ToString();
        var leaseId = Guid.NewGuid().ToString();
        var command = new { requestId, leaseId, taskId = "client-label", name = "Review Core",
            workspaceId = f.Tree.WorkspaceId, target = new { kind = "core", sourceRevision = source.Revision } };
        var result = await f.McpTool("prepare_workspace", command);
        if (!granted)
        {
            Assert.True(result.TryGetProperty("error", out _), result.ToString());
            Assert.Single((await f.Workspaces.ListAsync(null, false, default)).Workspaces);
            Assert.Empty((await f.Store.Get(f.Reference, default)).Leases ?? []);
            // Existing application preparation still works without the additional permission.
            await f.Acquire("mcp-prepare", Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
            await f.ReleaseAll();
            return;
        }

        Assert.False(result.TryGetProperty("error", out var error), error.ToString());
        var id = result.GetProperty("id").GetString()!;
        Assert.NotEqual(f.Tree.Id, id);
        Assert.Equal(f.Tree.WorkspaceId, result.GetProperty("workspaceId").GetString());
        Assert.Equal(source.ProjectPath, result.GetProperty("core").GetProperty("projectPath").GetString());
        Assert.Empty(result.GetProperty("apps").EnumerateArray());
        Assert.Equal(id, (await f.McpTool("prepare_workspace", command)).GetProperty("id").GetString());
        var lease = Assert.Single((await f.Store.Get(f.Reference, default)).Leases!);
        Assert.Equal((id, requestId, leaseId), (lease.WorktreeId, lease.RequestId, lease.LeaseId));
        var tree = await f.Workspaces.Read(id, null, default);
        Assert.Equal(f.Owner, Assert.Single(tree.LeaseClaims!).Session);
        var chat = new WorkspaceOwner(f.Consumer.Id, f.Consumer.InstalledAt, f.Owner.UserId, conversation.SessionId);
        Assert.Equal(f.Tree.WorkspaceId, (await f.Workspaces.SessionParticipationAsync(chat, default))!.Id);
        await f.ReleaseAll();
        Assert.DoesNotContain(leaseId, (await f.Workspaces.Read(id, null, default)).Leases);
        Assert.True(Assert.Single((await f.Store.Get(f.Reference, default)).Leases!).Released);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RepositoryComponent_AttachesToAdmittedWorkspaceWithConsumerGrant(bool granted)
    {
        var (_, remote) = await SourceFixtureAsync();
        var conversation = new CoreAgentConversation(Guid.NewGuid().ToString(), "/activity", "Review catalog");
        await using var f = await AgentLeaseRaceFixture.Create(conversation, new RemoteGitFixture(remote), prepareRepository: granted);
        var command = new { requestId = Guid.NewGuid(), leaseId = Guid.NewGuid(), taskId = "client-label",
            name = "Review catalog", workspaceId = f.Tree.WorkspaceId,
            target = new { kind = "repository", repository = "owner/repo", connectionId = "connection" } };
        var result = await f.McpTool("prepare_workspace", command);
        if (!granted)
        {
            Assert.True(result.TryGetProperty("error", out _), result.ToString());
            Assert.Single((await f.Workspaces.ListAsync(null, false, default)).Workspaces);
            Assert.Empty((await f.Store.Get(f.Reference, default)).Leases ?? []);
            return;
        }
        Assert.False(result.TryGetProperty("error", out var error), error.ToString());
        var id = result.GetProperty("id").GetString()!;
        Assert.NotEqual(f.Tree.Id, id);
        Assert.Equal(f.Tree.WorkspaceId, result.GetProperty("workspaceId").GetString());
        Assert.Equal("owner/repo", result.GetProperty("standaloneRepository").GetString());
        Assert.Equal(id, (await f.McpTool("prepare_workspace", command)).GetProperty("id").GetString());
        Assert.Equal(2, (await f.Workspaces.ListAsync(null, false, default)).Workspaces.Length);
        await f.ReleaseAll();
        Assert.Empty((await f.Workspaces.Read(id, null, default)).Leases);
    }

    private sealed record AgentLeaseRaceFixture(CoreHttpHarness Host, CoreAgentExecution Service,
        CoreAgentAuthorizationStore Store, DevelopmentWorkspaceService Workspaces, CoreDataPaths Paths,
        AppRecord Provider, AppRecord Consumer, WorkspaceOwner Owner, DevelopmentWorkspace Tree,
        string Reference, string McpToken) : IAsyncDisposable
    {
        internal static async Task<AgentLeaseRaceFixture> Create(CoreAgentConversation? conversation = null,
            ISourceGitAccess? transport = null, bool prepareCore = false, bool prepareRepository = false)
        {
            var host = await CoreHttpHarness.StartAsync(configure: services =>
            {
                if (transport is not null) services.AddSingleton<ISourceGitAccess>(transport);
            });
            try
            {
                var services = host.Services; var now = services.GetRequiredService<IClock>().UtcNow;
                await services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1,
                    [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [], []));
                await ExternalWorkspaceMcpHttpTests.SeedSourceAsync(host);
                var consumer = AssistantMcpAccessHttpTests.Record("independent.lease.consumer", now) with
                    { GrantedCorePermissions = prepareRepository
                        ? [CoreAppPermissions.AgentProviders, CoreAppPermissions.Sources, CoreAppPermissions.PrepareRepositorySource]
                        : prepareCore
                        ? [CoreAppPermissions.AgentProviders, CoreAppPermissions.Sources, CoreAppPermissions.PrepareCoreSource]
                        : [CoreAppPermissions.AgentProviders, CoreAppPermissions.Sources] };
                var provider = AssistantMcpAccessHttpTests.Record("independent.lease.provider", now) with
                {
                    ConfirmedRoles = ["agent"], Endpoints = [new("api", "http", "http://127.0.0.1:3999", true)],
                    Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { ["agent"] = [new("native", "api", "/api/agent/v2", 2, [])] }
                };
                var apps = services.GetRequiredService<AppRegistryStore>();
                await apps.UpsertAppAsync(consumer); await apps.UpsertAppAsync(provider);
                var owner = new WorkspaceOwner(provider.Id, provider.InstalledAt, "admin", Guid.NewGuid().ToString());
                var workspaces = services.GetRequiredService<DevelopmentWorkspaceService>();
                var tree = await workspaces.PrepareAsync(owner, new(Guid.NewGuid().ToString(), owner.SessionId,
                    "com.example.external-source", null, TargetBranch: "main", Name: "Verify agent lease cleanup"), default);
                var participation = await workspaces.ParticipationAsync(tree.WorkspaceId, owner.UserId, default);
                var credential = await BrowserAuthorityFixture.Grant(host, consumer.Id, owner.UserId);
                await services.GetRequiredService<AgentPolicyStore>().ChangeAsync(AgentMcpDirectory.CoreId,
                    new(null, true, new Dictionary<string, string>(), new Dictionary<string, AssistantTargetGrant>
                        { [consumer.Id] = new(consumer.InstalledAt, "lease-review") }));
                var service = services.GetRequiredService<CoreAgentExecution>(); var run = Guid.NewGuid().ToString();
                var request = new CoreAgentAuthorizeRequest(new(provider.Id, PanelIdentity.Installation(provider), "native"),
                    "runs.start", "PUT", $"/sessions/{owner.SessionId}/runs/{run}", new string('a', 64),
                    Resources: JsonSerializer.SerializeToElement(new[] { new { kind = "worktree", id = tree.Id, revision = participation.Revision.ToString() } }),
                    SessionId: owner.SessionId, RunId: run, Conversation: conversation,
                    Ceiling: JsonSerializer.SerializeToElement(new { mcp = new { targets = new[] { new { target = new { kind = "core" },
                        tools = new[] { "prepare_workspace", "acquire_workspace_lease", "release_workspace_lease" } } } } }));
                var binding = await service.Authorize(consumer, credential.AccessToken, request, default);
                await service.Admit(provider, binding.AdmissionRef, default);
                var mcp = await service.McpToken(provider, new(binding.AdmissionRef, new("core")), default);
                return new(host, service, services.GetRequiredService<CoreAgentAuthorizationStore>(), workspaces,
                    services.GetRequiredService<CoreDataPaths>(), provider, consumer, owner, tree, binding.AdmissionRef, mcp.Token);
            }
            catch { await host.DisposeAsync(); throw; }
        }

        internal async Task WaitFor(Func<CoreAgentAuthorization, bool> predicate)
        {
            var timer = Stopwatch.StartNew();
            while (!predicate(await Store.Get(Reference, default)))
            {
                Assert.True(timer.Elapsed < TimeSpan.FromSeconds(5), "The exact durable lease checkpoint was not reached.");
                await Task.Delay(10);
            }
        }
        internal Task<CoreAgentWorkspaceResult> ReleaseAll() => Service.Workspace(Provider,
            new(Reference, "release_all", new("", RequestId: Guid.NewGuid().ToString())), default);
        internal async Task Acquire(string route, string requestId, string leaseId)
        {
            if (route == "direct")
            {
                var result = await Service.Workspace(Provider, new(Reference, "lease", new(Tree.Id,
                    LeaseId: leaseId, RequestId: requestId)), default);
                Assert.Equal(leaseId, result.LeaseId); return;
            }
            var resultJson = await McpAcquire(route, requestId, leaseId);
            Assert.False(resultJson.TryGetProperty("error", out var error), error.ToString());
            Assert.Equal(Tree.Id, resultJson.GetProperty("id").GetString());
        }
        internal async Task AssertAcquireRejected(string route, string requestId, string leaseId)
        {
            if (route == "direct")
            {
                var error = await Assert.ThrowsAsync<CoreProviderException>(() => Service.Workspace(Provider,
                    new(Reference, "lease", new(Tree.Id, LeaseId: leaseId, RequestId: requestId)), default));
                Assert.Equal("execution_conflict", error.Error.Code); return;
            }
            var result = await McpAcquire(route, requestId, leaseId);
            Assert.True(result.TryGetProperty("error", out _), "A closed acquisition was unexpectedly accepted.");
        }
        private async Task<JsonElement> McpAcquire(string route, string requestId, string leaseId)
        {
            var tool = route == "mcp-prepare" ? "prepare_workspace" : "acquire_workspace_lease";
            object arguments = route == "mcp-prepare"
                ? new { requestId, taskId = Owner.SessionId, appId = "com.example.external-source", leaseId,
                    name = "Verify agent lease cleanup", targetBranch = "main" }
                : new { requestId, workspaceId = Tree.Id, leaseId };
            return await McpTool(tool, arguments);
        }
        internal Task<JsonElement> PrepareSource(string appId, string requestId, string leaseId)
            => McpTool("prepare_workspace", new { requestId, taskId = "caller-provided-label", appId, leaseId, name = "Edit two repositories", targetBranch = "main" });
        internal Task<JsonElement> McpRelease(string requestId, string leaseId)
            => McpTool("release_workspace_lease", new { requestId, workspaceId = Tree.Id, leaseId });
        internal async Task<JsonElement> McpTool(string tool, object arguments)
        {
            using var client = Host.CreateClient();
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/mcp")
                { Content = JsonContent.Create(new { jsonrpc = "2.0", id = 1, method = "tools/call", @params = new { name = tool, arguments } }) };
            request.Headers.Authorization = new("Bearer", McpToken);
            request.Headers.Accept.Add(new("application/json")); request.Headers.Accept.Add(new("text/event-stream"));
            using var response = await client.SendAsync(request);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var body = await response.Content.ReadAsStringAsync();
            var json = body.TrimStart().StartsWith('{') ? body : body.Split('\n').Select(line => line.Trim())
                .First(line => line.StartsWith("data:", StringComparison.Ordinal))["data:".Length..];
            using var envelope = JsonDocument.Parse(json);
            Assert.False(envelope.RootElement.TryGetProperty("error", out var error), error.ToString());
            return JsonDocument.Parse(envelope.RootElement.GetProperty("result").GetProperty("content")[0].GetProperty("text").GetString()!).RootElement.Clone();
        }
        public ValueTask DisposeAsync() => Host.DisposeAsync();
    }
}
