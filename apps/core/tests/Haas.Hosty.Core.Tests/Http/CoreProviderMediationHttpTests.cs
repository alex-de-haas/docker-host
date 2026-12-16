using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Haas.Hosty.Core;
using Haas.Hosty.Launch;
using HostySdk.App;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Haas.Hosty.Core.Tests.Http;

public sealed class CoreProviderMediationHttpTests
{
    [Fact]
    public void CanonicalTaskWireOmitsOptionalNullsButRetainsExplicitUnassignment()
    {
        var provider = new HostyTaskProviderRef("independent.executor", "installation", "default");
        var input = new HostyTaskCreate(Guid.NewGuid().ToString(), new("Task", "Body",
            new("app", Executor: provider, Selection: new("option", "opaque", 1)), []));
        using var encoded = JsonDocument.Parse(CoreJson.Text(input));
        var assignee = encoded.RootElement.GetProperty("input").GetProperty("assignee");
        Assert.Equal("app", assignee.GetProperty("kind").GetString());
        Assert.False(assignee.TryGetProperty("name", out _));
        Assert.False(assignee.TryGetProperty("userId", out _));
        Assert.False(encoded.RootElement.GetProperty("input").TryGetProperty("workspaceId", out _));
        using var unassigned = JsonDocument.Parse(CoreJson.Text(input with { Input = input.Input with { Assignee = null } }));
        Assert.Equal(JsonValueKind.Null, unassigned.RootElement.GetProperty("input").GetProperty("assignee").ValueKind);
    }

    [Fact]
    public async Task TaskMcp_ExplainsNestedArgumentsBeforeDispatch()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await Issue(host,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite]));
        var result = await DirectEnvironmentHttpTests.Tool(client, "task_action", new {
            taskRef = "serialized-reference", input = new { requestId = Guid.NewGuid().ToString(), expectedRevision = 1, action = "accept" }
        });
        Assert.True(result.GetProperty("isError").GetBoolean());
        Assert.Contains("input.taskRef", result.ToString());
        Assert.Contains("mcp_argument_required", result.ToString());
        Assert.Equal(0, transport.Calls);
        result = await DirectEnvironmentHttpTests.Tool(client, "task_action", new {
            input = new { taskRef = "serialized-reference", input = new { requestId = Guid.NewGuid().ToString(), expectedRevision = 1, action = "accept" } }
        });
        Assert.True(result.GetProperty("isError").GetBoolean());
        Assert.Contains("input.taskRef", result.ToString());
        Assert.Contains("mcp_argument_invalid", result.ToString());
        Assert.Equal(0, transport.Calls);
    }

    [Fact]
    public async Task DirectTasks_UseQualifiedProviderAndSourceIntrospectionWithoutSyntheticApplication()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var directory = await client.GetFromJsonAsync<ProviderDirectory>("/api/tasks/v1/providers");
        Assert.Empty(directory!.Providers);
        var provider = await AddProvider(host, "independent.archive", "tasks", []);
        transport.Provider = provider; transport.Services = host.Services;
        transport.Reply = JsonSerializer.SerializeToElement(new HostyTaskPage([], null), JsonSerializerOptions.Web);
        var reference = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        using var response = await client.PostAsJsonAsync("/api/tasks/v1/list", new CoreTaskQuery(reference));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Empty((await response.Content.ReadFromJsonAsync<HostyTaskPage>())!.Tasks);
        Assert.NotNull(transport.Invocation);
        Assert.Equal("admin", transport.Invocation.UserId);
        Assert.Null(transport.Invocation.CallerAppId);
        Assert.StartsWith("manual:", transport.Invocation.PrincipalId);
        Assert.Equal(2, transport.Invocation.Version);
        var mcp = await DirectEnvironmentHttpTests.Tool(client, "task_list", new { input = new CoreTaskQuery(reference) });
        Assert.False(mcp.TryGetProperty("isError", out var error) && error.GetBoolean(), mcp.ToString());
        Assert.Equal(0, mcp.GetProperty("structuredContent").GetProperty("tasks").GetArrayLength());
        directory = await client.GetFromJsonAsync<ProviderDirectory>("/api/tasks/v1/providers");
        Assert.Null(Assert.Single(directory!.Providers).Url);
        Assert.Equal(provider.Id, directory.Providers[0].AppId);
        var before = transport.Calls;
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/api/tasks/v1/list", new { provider = (object?)null })).StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PostAsJsonAsync("/api/tasks/v1/list", new CoreTaskQuery(reference with { InstallationId = "old" }))).StatusCode);
        Assert.Equal(before, transport.Calls);
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(provider with { RuntimeState = "stopped" });
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PostAsJsonAsync("/api/tasks/v1/list", new CoreTaskQuery(reference))).StatusCode);
        Assert.False(Assert.Single((await client.GetFromJsonAsync<ProviderDirectory>("/api/tasks/v1/providers"))!.Providers).Available);
    }

    [Fact]
    public async Task NarrowedFullGrantKeepsItsOwnScopesAndRequiresACurrentAdministrator()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        var provider = await AddProvider(host, "independent.oauth-tasks", "tasks", []);
        var reference = new HostyProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var oauth = host.Services.GetRequiredService<OAuthStore>();
        var grant = new OAuthGrantRecord("fixture-grant", "fixture-client", "admin", AccessTokenScopes.CoreAudience,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpFull], "unused", now, now.AddHours(1));
        await oauth.UpdateAsync<object?>(state => (state with
        {
            Grants = [grant],
            Clients = [new(grant.ClientId, "Fixture", [], now)],
        }, null));
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        var credential = await AccessTokenEndpoints.IssueAsync(grant.UserId, AccessTokenKinds.OAuth, "Fixture", users,
            host.Services.GetRequiredService<IClock>(), host.Services.GetRequiredService<AuthLifetimes>(), default,
            audience: grant.Audience, scopes: [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead], grantId: grant.Id);
        var http = new DefaultHttpContext();
        http.Request.Headers.Authorization = "Bearer " + credential.Id;
        var authorization = host.Services.GetRequiredService<CoreCapabilityAuthorization>();
        Task<CoreCapabilityCaller> Admit() => authorization.RequireAsync(http.Request,
            [AccessTokenScopes.McpTasksRead], [], default, administrator: false);

        var caller = await Admit();
        Task<CoreCapabilityCaller> Revalidate() => authorization.RevalidateAsync(caller.Authority!, caller.User.Id,
            caller.PrincipalId, "tasks", reference, "task_list", default, retainedTask: true);
        var retained = await Revalidate();
        retained.Require(AccessTokenScopes.McpTasksRead, "");
        Assert.Equal("scope_required", Assert.Throws<AppIdentityException>(() => retained.Require(AccessTokenScopes.McpTasksWrite, "")).Code);

        await users.UpdateAsync(state => state with
        { Users = state.Users.Select(user => user with { Role = "host.user" }).ToArray() });
        Assert.Equal("admin_required", (await Assert.ThrowsAsync<AppIdentityException>(Admit)).Code);
        Assert.Equal("permission_denied", (await Assert.ThrowsAsync<AppIdentityException>(Revalidate)).Code);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DirectTaskMcpIsOverriddenOnlyByATaskWorkflow(bool withTaskWorkflow)
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        var source = await AddProvider(host, "independent.source", "tasks", []);
        var native = await AddProvider(host, "independent.native", "agent", ["workflow.subagents"]);
        var chat = await AddProvider(host, "independent.chat", "agent-sessions", ["session.subagents"]);
        var permissions = new List<string> { CoreAppPermissions.AgentProviders, CoreAppPermissions.TaskProviders, CoreAppPermissions.TasksRead };
        if (withTaskWorkflow)
        {
            permissions.Add(CoreAppPermissions.TaskExecutors);
            chat = chat with { ConfirmedRoles = ["agent-sessions", "task-executor"], Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>>(chat.Interfaces!) {
                ["task-executor"] = [new("custom", "api", "/v1", 1, ["session-workflow"])] } };
        }
        chat = chat with { GrantedCorePermissions = permissions.ToArray() };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(chat);
        var credential = await BrowserAuthorityFixture.Grant(host, chat.Id, "admin");
        await host.Services.GetRequiredService<AgentPolicyStore>().ChangeAsync(AgentMcpDirectory.CoreId,
            new(null, true, new Dictionary<string, string>(), new Dictionary<string, AssistantTargetGrant> { [chat.Id] = new(chat.InstalledAt, "reviewed") }));
        var sessionId = Guid.NewGuid().ToString(); var runId = Guid.NewGuid().ToString();
        string[] tools = ["task_list", "task_get"];
        var workflow = new CoreTaskSessionWorkflowBinding(new(chat.Id, PanelIdentity.Installation(chat), "custom"), sessionId,
            withTaskWorkflow ? ["subagent_wait", .. tools] : ["subagent_wait"],
            withTaskWorkflow ? JsonSerializer.SerializeToElement(new { @default = "ask", tools = new { task_get = new { mode = "disabled" } } }) : null);
        var ceiling = JsonSerializer.SerializeToElement(new { workflow, mcp = new { targets = new[] { new { target = new { kind = "core" }, tools } } } }, JsonSerializerOptions.Web);
        var agents = host.Services.GetRequiredService<CoreAgentExecution>();
        var grant = await agents.Authorize(chat, credential.AccessToken, new(new(native.Id, PanelIdentity.Installation(native), "custom"),
            "runs.start", "PUT", $"/sessions/{sessionId}/runs/{runId}", new string('c', 64), SessionId: sessionId, RunId: runId,
            Ceiling: ceiling, Conversation: new(sessionId, "/chats/" + sessionId, "Parent")), default);
        await agents.Admit(native, grant.AdmissionRef, default);
        var token = await agents.McpToken(native, new(grant.AdmissionRef, new("core")), default);
        using var client = host.CreateClient(); client.DefaultRequestHeaders.Authorization = new("Bearer", token.Token);
        transport.Services = host.Services; transport.Provider = source;
        var reference = new HostyTaskProviderRef(source.Id, PanelIdentity.Installation(source), "custom");
        var task = Task(reference);
        transport.Reply = JsonSerializer.SerializeToElement(new HostyTaskPage([task], null), JsonSerializerOptions.Web);
        var list = await DirectEnvironmentHttpTests.Tool(client, "task_list", new { input = new CoreTaskQuery(reference) });
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        var get = await DirectEnvironmentHttpTests.Tool(client, "task_get", new { input = new CoreTaskGet(task.Ref) });
        if (withTaskWorkflow)
        {
            Assert.Contains("current selected task provider", list.ToString());
            Assert.Contains("disabled by its admitted selection or policy", get.ToString());
            Assert.Empty(transport.Operations);
        }
        else
        {
            Assert.Equal(task.Ref.Id, list.GetProperty("structuredContent").GetProperty("tasks")[0].GetProperty("ref").GetProperty("id").GetString());
            Assert.Equal(task.Ref.Id, get.GetProperty("structuredContent").GetProperty("ref").GetProperty("id").GetString());
            Assert.Equal(["list", "get"], transport.Operations);
        }
    }

    [Theory]
    [InlineData("tasks", "task_providers", AccessTokenScopes.McpTasksRead)]
    [InlineData("agent-sessions", "agent_session_providers", AccessTokenScopes.McpAgentSessionsRead)]
    [InlineData("conversation-history", "history_providers", AccessTokenScopes.McpHistoryRead)]
    public async Task McpDirectoriesRequireExplicitNamedDiscovery(string kind, string tool, string scope)
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        var provider = await AddProvider(host, "independent.publisher", kind, [NamedProviderImplementations.Capability]);
        await host.Services.GetRequiredService<AppRegistryStore>().PublishImplementationsAsync(provider, kind,
            new("custom", 1, [new("personal", "Personal", true)]), default);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await Issue(host, [AccessTokenScopes.McpRead, scope]));
        var legacy = await DirectEnvironmentHttpTests.Tool(client, tool, new { });
        Assert.Empty(legacy.GetProperty("structuredContent").GetProperty("providers").EnumerateArray());
        var selected = await DirectEnvironmentHttpTests.Tool(client, tool, new { named = true });
        var item = Assert.Single(selected.GetProperty("structuredContent").GetProperty("providers").EnumerateArray());
        Assert.Equal("personal", item.GetProperty("implementationId").GetString());
    }

    [Fact]
    public async Task TaskOptionsReturnsNamedExecutorsOnlyWhenRequestedOverHttpOrMcp()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        transport.Services = host.Services;
        transport.Provider = await AddProvider(host, "independent.tasks", "tasks", []);
        transport.Reply = JsonSerializer.SerializeToElement(new { version = 1 });
        var executor = await AddProvider(host, "independent.executor", "task-executor", [NamedProviderImplementations.Capability]);
        await host.Services.GetRequiredService<AppRegistryStore>().PublishImplementationsAsync(executor, "task-executor",
            new("custom", 1, [new("personal", "Personal", true)]), default);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead]));
        var input = new CoreTaskOptions(new(transport.Provider.Id, PanelIdentity.Installation(transport.Provider), "custom"));
        foreach (var named in new[] { false, true })
        {
            using var http = await client.PostAsJsonAsync("/api/tasks/v1/options" + (named ? "?named=true" : ""), input);
            http.EnsureSuccessStatusCode();
            var api = await http.Content.ReadFromJsonAsync<JsonElement>();
            var mcp = await DirectEnvironmentHttpTests.Tool(client, "task_options", named ? (object)new { input, named } : new { input });
            var implementations = api.GetProperty("executors").GetProperty("providers").EnumerateArray().Select(p => p.GetProperty("implementationId").GetString()).ToArray();
            Assert.Equal(named ? ["personal"] : Array.Empty<string>(), implementations);
            Assert.Equal(api.GetProperty("executors").GetRawText(), mcp.GetProperty("structuredContent").GetProperty("executors").GetRawText());
        }
    }

    [Fact]
    public async Task NamedTaskDirectoryAndMediatedInvocationUseTheSameImplementation()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var provider = await AddProvider(host, "other.tasks", "tasks", [NamedProviderImplementations.Capability]);
        await apps.PublishImplementationsAsync(provider, "tasks", new("custom", 1, [new("first", "Home", true), new("second", "Work", true)]), default);
        transport.Provider = (await apps.GetAppAsync(provider.Id))!;
        transport.Services = host.Services;
        transport.Reply = JsonSerializer.SerializeToElement(new HostyTaskPage([], null), JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead]));
        var legacy = await client.GetFromJsonAsync<ProviderDirectory>("/api/tasks/v1/providers");
        Assert.Empty(legacy!.Providers);
        var directory = await client.GetFromJsonAsync<ProviderDirectory>("/api/tasks/v1/providers?named=true");
        Assert.Equal(["first", "second"], directory!.Providers.Select(p => p.ImplementationId));
        Assert.All(directory.Providers, p => Assert.Null(p.Url));
        var selected = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom") { ImplementationId = "second" };
        using var result = await client.PostAsJsonAsync("/api/tasks/v1/list", new CoreTaskQuery(selected));
        result.EnsureSuccessStatusCode();
        Assert.Equal("second", transport.Invocation!.ImplementationId);
        Assert.Equal("list", transport.Invocation.Operation);
        Assert.Equal("admin", transport.Invocation.UserId);
        await apps.PublishImplementationsAsync(provider, "tasks", new("custom", 2, [new("first", "Home", true)]), default);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PostAsJsonAsync("/api/tasks/v1/list", new CoreTaskQuery(selected))).StatusCode);
        Assert.Equal(1, transport.Calls);
    }

    [Fact]
    public async Task SourceCredential_IsBoundToExactOperationBodyAndCurrentGrants()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        var provider = await AddProvider(host, "independent.execution", "agent-sessions", ["session.read", "run.cancel"]);
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpAgentSessionsRead]);
        var context = new Microsoft.AspNetCore.Http.DefaultHttpContext { RequestServices = host.Services };
        context.Request.Headers.Authorization = "Bearer " + token;
        var caller = await host.Services.GetRequiredService<CoreCapabilityAuthorization>().RequireAsync(context.Request,
            [AccessTokenScopes.McpAgentSessionsRead], [], default);
        var mediation = host.Services.GetRequiredService<CoreProviderMediation>();
        var reference = new HostyProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var body = Encoding.UTF8.GetBytes("{\"run\":\"run-one\"}");
        var binding = await mediation.IssueAsync(caller, reference, CoreProviderPolicy.For("agent-sessions", "runs.get"),
            "POST", "/runs/get", body, ["run-one"], default);
        var input = new CoreProviderIntrospectionRequest(binding.Token, "agent-sessions", "custom", "runs.get", "POST", "/runs/get", CoreProviderMediation.Hash(body));
        Assert.Equal("admin", (await mediation.IntrospectAsync(provider, input, default)).UserId);
        foreach (var changed in new[] { input with { Path = "/runs/cancel" }, input with { Operation = "runs.cancel" }, input with { BodyHash = CoreProviderMediation.Hash([]) }, input with { Key = "other" } })
            await Assert.ThrowsAsync<AppIdentityException>(() => mediation.IntrospectAsync(provider, changed, default));
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.IntrospectAsync(provider with { InstalledAt = provider.InstalledAt.AddMinutes(1) }, input, default));
        await Scope(host, token, [AccessTokenScopes.McpRead]);
        Assert.Equal("scope_required", (await Assert.ThrowsAsync<AppIdentityException>(() => mediation.IntrospectAsync(provider, input, default))).Code);
    }

    [Fact]
    public async Task MutationsRequireWriteAndRetainContentFreeReceiptsWithExactReplay()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        var provider = await AddProvider(host, "another.task.provider", "tasks", []);
        transport.Provider = provider; transport.Services = host.Services;
        var reference = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var task = Task(reference);
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var request = new CoreTaskCreate(reference, new(Guid.NewGuid().ToString(), new("Private title", "Private body", null, [])));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/tasks/v1/create", request)).StatusCode);
        Assert.Equal(0, transport.Calls);
        await Scope(host, token, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite]);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/create", request)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/create", request)).StatusCode);
        Assert.Equal(2, transport.Calls); // The source receives the same UUID and owns exact result replay.
        Assert.Single(transport.RequestIds.Distinct());
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync("/api/tasks/v1/create", request with { Input = request.Input with { Input = request.Input.Input with { Title = "Changed" } } })).StatusCode);
        Assert.Equal(2, transport.Calls);
        var root = host.Services.GetRequiredService<CoreDataPaths>().CoreRoot;
        var receiptText = await File.ReadAllTextAsync(Assert.Single(Directory.GetFiles(Path.Combine(root, "provider-operations"), "*.json", SearchOption.AllDirectories)));
        Assert.DoesNotContain("Private title", receiptText); Assert.DoesNotContain("Private body", receiptText); Assert.DoesNotContain(token, receiptText);
        Assert.Contains("completed", receiptText);
        await Scope(host, token, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead]);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/tasks/v1/create", request)).StatusCode);
        Assert.Equal(2, transport.Calls);
    }

    [Fact]
    public async Task TaskWriteDoesNotAuthorizeExecutorDispatchOrCancellation()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        var provider = await AddProvider(host, "task.archive", "tasks", []);
        var executor = await AddProvider(host, "unrelated.runner", "task-executor", []);
        transport.Provider = provider; transport.Services = host.Services;
        var reference = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var task = Task(reference) with { Assignee = new("app", Executor: new(executor.Id, PanelIdentity.Installation(executor), "custom")) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var input = new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "ready"));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/tasks/v1/action", input)).StatusCode);
        Assert.Equal(["get"], transport.Operations);
        await Scope(host, token, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        transport.ActionOperation = "execute";
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", input)).StatusCode);
        Assert.Equal("execute", transport.Operations.Last());
    }

    [Fact]
    public async Task TaskActionReplay_RetainsOriginalExecutionClassificationAndCannotRetargetRequest()
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        var provider = await AddProvider(host, "source.archive", "tasks", []);
        var executor = await AddProvider(host, "source.runner", "task-executor", []);
        transport.Provider = provider; transport.Services = host.Services; transport.ActionOperation = "execute";
        var reference = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var task = Task(reference) with { Assignee = new("app", Executor: new(executor.Id, PanelIdentity.Installation(executor), "custom")) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var input = new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "ready"));
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", input)).StatusCode);
        transport.Reply = JsonSerializer.SerializeToElement(task with { Revision = 9, Assignee = new("human", "admin") }, JsonSerializerOptions.Web);
        var before = transport.Calls;
        await Scope(host, token, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite]);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/tasks/v1/action", input)).StatusCode);
        Assert.Equal(before, transport.Calls);
        await Scope(host, token, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", input)).StatusCode);
        Assert.Equal(before + 1, transport.Calls); Assert.Equal("execute", transport.Operations.Last());
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync("/api/tasks/v1/action", input with { Input = input.Input with { Action = "cancel" } })).StatusCode);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Removal_RequiresAnIndependentProvidersDeclaredCapability(bool supported)
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        var provider = await AddProvider(host, "independent.task.archive", "tasks", supported ? ["removal"] : []);
        transport.Provider = provider; transport.Services = host.Services;
        var reference = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var task = Task(reference); transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await Issue(host,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite]));
        var input = new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "remove",
            RemovalScope: [new(task.Ref, 1)]));
        var response = await client.PostAsJsonAsync("/api/tasks/v1/action", input);
        Assert.Equal(supported ? HttpStatusCode.OK : HttpStatusCode.UnprocessableEntity, response.StatusCode);
        if (supported) Assert.Equal(task.Ref.Id, transport.LastAction!.Value.GetProperty("removalScope")[0].GetProperty("taskRef").GetProperty("id").GetString());
    }

    [Fact]
    public async Task Ready_SelectsAndRetainsAnIndependentExecutorsDefaultOption()
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        var provider = await AddProvider(host, "source.archive", "tasks", []);
        var executor = await AddProvider(host, "independent.runner", "task-executor", ["options"]);
        transport.Provider = provider; transport.Executor = executor; transport.Services = host.Services;
        transport.ActionOperation = "execute"; transport.PublicOptions = true;
        var reference = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var task = Task(reference) with { Assignee = new("app", Executor: new(executor.Id, PanelIdentity.Installation(executor), "custom")) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await Issue(host,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]));
        var input = new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "ready"));
        var response = await client.PostAsJsonAsync("/api/tasks/v1/action", input);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("opaque-default", transport.LastAction!.Value.GetProperty("selection").GetProperty("id").GetString());
        Assert.Equal(7, transport.LastAction.Value.GetProperty("selection").GetProperty("revision").GetInt64());
        Assert.Contains("options", transport.Operations);
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(true, true)]
    public async Task Retry_UsesTheForwardedSelectionRevisionForDispatch(bool savedSelection, bool explicitSelection)
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        var provider = (await AddProvider(host, "independent.task.store", "tasks", [])) with { GrantedCorePermissions = [CoreAppPermissions.TaskExecutors] };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(provider);
        var executor = await AddProvider(host, "independent.native.runner", "task-executor", ["options"]);
        var executorRef = new HostyTaskProviderRef(executor.Id, PanelIdentity.Installation(executor), "custom");
        var choice = new HostyTaskSelection("option", "opaque-default", 7);
        transport.Provider = provider; transport.Executor = executor; transport.Services = host.Services;
        transport.ActionOperation = "execute"; transport.PublicOptions = true;
        var task = Task(new(provider.Id, PanelIdentity.Installation(provider), "custom")) with
        { Status = "Blocked", Assignee = new("app", Executor: executorRef, Selection: savedSelection ? choice : null) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new("Bearer", await Issue(host,
            [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]));
        var action = new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), task.Revision, "retry", Selection: explicitSelection ? choice : null));
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", action)).StatusCode);
        var dispatch = transport.Invocation!.TaskDispatch!;
        Assert.Equal(choice.Id, transport.LastAction!.Value.GetProperty("selection").GetProperty("id").GetString());
        var executionId = Guid.NewGuid().ToString();
        var input = new HostyTaskExecutionInput(1, task.Ref, task.InputRevision + 1, new(task.Title, task.Markdown, [], new("none")),
            new(task.RootTaskRef, null, 1), [], choice);
        task = task with { Revision = task.Revision + 1, InputRevision = input.InputRevision, Status = "Ready",
            Attempts = [new(executionId, executorRef, input, false, "now")] };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        var mediation = host.Services.GetRequiredService<CoreProviderMediation>();
        var call = new CoreTaskDispatchRequest(dispatch, executorRef, "accept", executionId, input);
        await mediation.DispatchTaskAsync(provider, call, default);
        Assert.Equal(input.InputRevision, (await mediation.TaskDispatchAuthorityAsync(executor, dispatch, default)).Scope.InputRevision);
        await mediation.DispatchTaskAsync(provider, call with { Operation = "get", Input = null }, default);
        await mediation.DispatchTaskAsync(provider, call with { Operation = "cancel", Input = null, RequestId = Guid.NewGuid().ToString() }, default);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", action)).StatusCode);
    }

    [Fact]
    public async Task Dispatch_RequiresOriginalLiveAuthorityAndPinsSourceExecutorInputAndAttempt()
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        var provider = (await AddProvider(host, "independent.task.store", "tasks", [])) with { GrantedCorePermissions = [CoreAppPermissions.TaskExecutors] };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(provider);
        var executor = await AddProvider(host, "independent.native.runner", "task-executor", []);
        var executorRef = new HostyTaskProviderRef(executor.Id, PanelIdentity.Installation(executor), "custom");
        transport.Provider = provider; transport.Executor = executor; transport.Services = host.Services; transport.ActionOperation = "execute";
        var reference = new HostyTaskProviderRef(provider.Id, PanelIdentity.Installation(provider), "custom");
        var task = Task(reference) with { Assignee = new("app", Executor: executorRef, Selection: new("option", "explicit", 1)) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var action = new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "ready"));
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", action)).StatusCode);
        var dispatch = transport.Invocation!.TaskDispatch!; Assert.NotNull(dispatch);
        var executionId = Guid.NewGuid().ToString();
        var input = new HostyTaskExecutionInput(1, task.Ref, 1, new(task.Title, task.Markdown, [], new("none")), new(task.RootTaskRef, null, 1), [], new("option", "explicit", 1));
        task = task with { Revision = 2, Status = "Ready", Attempts = [new(executionId, executorRef, input, false, DateTimeOffset.UtcNow.ToString("O"))] };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        var mediation = host.Services.GetRequiredService<CoreProviderMediation>();
        var call = new CoreTaskDispatchRequest(dispatch, executorRef, "accept", executionId, input);
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.DispatchTaskAsync(executor, call, default));
        await Assert.ThrowsAsync<CoreProviderException>(() => mediation.DispatchTaskAsync(provider, call with { Executor = executorRef with { InstallationId = "replaced" } }, default));
        await Assert.ThrowsAsync<CoreProviderException>(() => mediation.DispatchTaskAsync(provider, call with { Input = input with { Content = input.Content with { Markdown = "Substituted" } } }, default));
        await mediation.DispatchTaskAsync(provider, call, default);
        var observed = transport.Invocation!;
        Assert.Null(observed.CallerAppId); Assert.Equal(dispatch.PrincipalId, observed.PrincipalId);
        Assert.Equal(task.Ref, observed.TaskDelegation!.TaskRef); Assert.Equal(executionId, observed.TaskDelegation.ExecutionId);
        Assert.Equal(executionId, (await mediation.TaskDispatchAuthorityAsync(executor, dispatch, default)).Scope.ExecutionId);
        var replacement = Guid.NewGuid().ToString();
        transport.Reply = JsonSerializer.SerializeToElement(task with { Attempts = [new(replacement, executorRef, input, false, DateTimeOffset.UtcNow.ToString("O"))] }, JsonSerializerOptions.Web);
        await Assert.ThrowsAsync<CoreProviderException>(() => mediation.DispatchTaskAsync(provider, call with { ExecutionId = replacement }, default));
        await Scope(host, token, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite]);
        await Assert.ThrowsAsync<AppIdentityException>(() => mediation.TaskDispatchAuthorityAsync(executor, dispatch, default));
        var receipt = await host.Services.GetRequiredService<CoreProviderOperationStore>().TaskDispatchAsync(dispatch, default);
        var serialized = CoreJson.Text(receipt);
        Assert.DoesNotContain(task.Markdown, serialized); Assert.DoesNotContain(token, serialized);
    }

    [Fact]
    public async Task TaskWorkspace_RestrictsNativeAdmissionToTheAttemptAndAllowsOnlyExactStopAfterRevocation()
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        await ExternalWorkspaceMcpHttpTests.SeedSourceAsync(host);
        var provider = (await AddProvider(host, "independent.task.store", "tasks", [])) with { GrantedCorePermissions = [CoreAppPermissions.TaskExecutors] };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(provider);
        var executor = await AddProvider(host, "independent.native.runner", "task-executor", []);
        var executorRef = new HostyTaskProviderRef(executor.Id, PanelIdentity.Installation(executor), "custom");
        transport.Provider = provider; transport.Executor = executor; transport.Services = host.Services; transport.ActionOperation = "execute";
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces,
            AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var prepare = new CanonicalWorkspacePrepare(Guid.NewGuid().ToString(), "allocated-work", "com.example.external-source", Guid.NewGuid().ToString(), "Implement task");
        using var prepared = await client.PostAsJsonAsync("/api/workspaces/v1/prepare", prepare);
        Assert.Equal(HttpStatusCode.OK, prepared.StatusCode);
        var tree = (await prepared.Content.ReadFromJsonAsync<DevelopmentWorkspace>())!;
        var task = Task(new(provider.Id, PanelIdentity.Installation(provider), "custom")) with {
            Assignee = new("app", Executor: executorRef) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        var action = new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "ready"));
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", action)).StatusCode);
        var dispatch = transport.Invocation!.TaskDispatch!;
        var executionId = Guid.NewGuid().ToString();
        var input = new HostyTaskExecutionInput(1, task.Ref, 1, new(task.Title, task.Markdown, [], new("none")), new(task.RootTaskRef, null, 1), []);
        task = task with { Revision = 2, Status = "Ready", Attempts = [new(executionId, executorRef, input, false, DateTimeOffset.UtcNow.ToString("O"))] };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        await host.Services.GetRequiredService<CoreProviderMediation>().DispatchTaskAsync(provider, new(dispatch, executorRef, "accept", executionId, input), default);
        await host.Services.GetRequiredService<CoreProviderOperationStore>().BindTaskSourceAsync(dispatch, executionId, tree.WorkspaceId, default);
        using var service = host.CreateClient();
        service.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(executor.Id));
        var route = $"/api/internal/apps/{executor.Id}/task-workspace";
        var request = new CoreTaskWorkspaceRequest(dispatch, executionId, "provider-session", Guid.NewGuid().ToString(), "observe");
        Assert.Equal(HttpStatusCode.Forbidden, (await service.PostAsJsonAsync(route, request)).StatusCode);
        executor = executor with { GrantedCorePermissions = [CoreAppPermissions.Sources] };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(executor);
        using var observed = await service.PostAsJsonAsync(route, request);
        Assert.Equal(HttpStatusCode.OK, observed.StatusCode);
        var view = (await observed.Content.ReadFromJsonAsync<CoreTaskWorkspaceView>())!;
        Assert.Equal(tree.Id, Assert.Single(view.Sources.Workspaces).Id);
        Assert.Equal(tree.WorkspaceId, view.Association.Workspace!.Id);
        Assert.Equal(HttpStatusCode.Conflict, (await service.PostAsJsonAsync(route, request with { SessionId = "another-session" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await service.PostAsJsonAsync(route, request with { ExecutionId = Guid.NewGuid().ToString() })).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await service.PostAsJsonAsync(route, request with { Kind = "attach", RequestId = executionId,
            ExpectedRevision = view.Association.Workspace.Revision, Title = "Independent execution", NavigationPath = "/runs/selected" })).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await service.PostAsJsonAsync(route, request with { Kind = "lease", RequestId = Guid.NewGuid().ToString() })).StatusCode);
        var activity = request with { Kind = "activity", Activity = new("running", request.LeaseId, Sequence: 1) };
        Assert.Equal(HttpStatusCode.OK, (await service.PostAsJsonAsync(route, activity)).StatusCode);
        transport.Reply = JsonSerializer.SerializeToElement(task with { CancelRequested = true }, JsonSerializerOptions.Web);
        Assert.Equal(HttpStatusCode.Forbidden, (await service.PostAsJsonAsync(route, activity with { Activity = activity.Activity! with { Sequence = 2 } })).StatusCode);
        await Scope(host, token, [AccessTokenScopes.McpRead]);
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(executor with { GrantedCorePermissions = [] });
        Assert.Equal(HttpStatusCode.Forbidden, (await service.PostAsJsonAsync(route, request)).StatusCode);
        var stop = request with { Kind = "activity", Activity = new("idle", request.LeaseId, Stopped: true, Sequence: 3) };
        Assert.Equal(HttpStatusCode.Forbidden, (await service.PostAsJsonAsync(route, stop with { LeaseId = prepare.LeaseId, Activity = stop.Activity! with { LeaseId = prepare.LeaseId } })).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await service.PostAsJsonAsync(route, stop)).StatusCode);
        var retained = (await host.Services.GetRequiredService<DevelopmentWorkspaceService>().ListAsync(null, true, default)).Workspaces.Single(w => w.Id == tree.Id);
        Assert.DoesNotContain(request.LeaseId, retained.Leases); Assert.Contains(prepare.LeaseId, retained.Leases);
    }

    [Fact]
    public async Task WorkflowAndSources_RequireCurrentCoordinatorAndRetainContextAcrossRootAttempts()
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        await ExternalWorkspaceMcpHttpTests.SeedSourceAsync(host);
        var provider = (await AddProvider(host, "independent.task.store", "tasks", ["parent-child"])) with { GrantedCorePermissions = [CoreAppPermissions.TaskExecutors] };
        var executor = (await AddProvider(host, "independent.coordinator", "task-executor", [])) with { GrantedCorePermissions = [CoreAppPermissions.Sources] };
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(provider); await apps.UpsertAppAsync(executor);
        var executorRef = new HostyTaskProviderRef(executor.Id, PanelIdentity.Installation(executor), "custom");
        transport.Provider = provider; transport.Executor = executor; transport.Services = host.Services; transport.ActionOperation = "execute";
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpWorkspaces, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        var prepared = await client.PostAsJsonAsync("/api/workspaces/v1/prepare", new CanonicalWorkspacePrepare(Guid.NewGuid().ToString(), "workflow-context", "com.example.external-source", Guid.NewGuid().ToString(), "Workflow source"));
        Assert.Equal(HttpStatusCode.OK, prepared.StatusCode);
        var tree = (await prepared.Content.ReadFromJsonAsync<DevelopmentWorkspace>())!;
        var task = Task(new(provider.Id, PanelIdentity.Installation(provider), "custom")) with { Assignee = new("app", Executor: executorRef) };
        async Task<(CoreTaskDispatchRef Dispatch, string Execution)> Admit(long epoch)
        {
            transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
            var response = await client.PostAsJsonAsync("/api/tasks/v1/action", new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), task.Revision, epoch == 1 ? "ready" : "retry")));
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var dispatch = transport.Invocation!.TaskDispatch!; var executionId = Guid.NewGuid().ToString();
            var input = new HostyTaskExecutionInput(1, task.Ref, 1, new(task.Title, task.Markdown, [], new("none")), new(task.RootTaskRef, null, 1), []);
            var receipt = new HostyTaskExecutionReceipt(executionId, 1, "awaiting_input", false, "now", "now", SessionRef: new("session-" + epoch, "/sessions/" + epoch), NativeStopConfirmed: true);
            task = task with { Revision = task.Revision + 1, Status = "InProgress", Coordination = new(1, epoch, executionId),
                Attempts = [.. task.Attempts, new(executionId, executorRef, input, false, "now", Receipt: receipt)] };
            transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
            await host.Services.GetRequiredService<CoreProviderMediation>().DispatchTaskAsync(provider, new(dispatch, executorRef, "accept", executionId, input), default);
            return (dispatch, executionId);
        }
        var first = await Admit(1);
        using var service = host.CreateClient();
        service.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(executor.Id));
        var route = $"/api/internal/apps/{executor.Id}/task-workflow";
        var command = new CoreTaskWorkflowRequest(first.Dispatch, task.Ref, first.Execution, 1, 1, "observe", Guid.NewGuid().ToString(), JsonSerializer.SerializeToElement(new { }));
        Assert.Equal(HttpStatusCode.OK, (await service.PostAsJsonAsync(route, command)).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await service.PostAsJsonAsync(route, command with { CoordinatorEpoch = 2 })).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await service.PostAsJsonAsync(route, command with { RootGeneration = 2 })).StatusCode);
        var contextId = Guid.NewGuid().ToString();
        command = command with { Operation = "bind_source", RequestId = Guid.NewGuid().ToString(), Payload = JsonSerializer.SerializeToElement(new CoreTaskSourceInput(contextId, 0, "session-1", tree.WorkspaceId)) };
        using var selected = await service.PostAsJsonAsync(route, command);
        Assert.Equal(HttpStatusCode.OK, selected.StatusCode);
        var source = (await selected.Content.ReadFromJsonAsync<CoreTaskSourceReference>())!;
        Assert.Equal(source, await (await service.PostAsJsonAsync(route, command)).Content.ReadFromJsonAsync<CoreTaskSourceReference>());
        task = task with { Status = "Blocked", Attempts = [task.Attempts[0] with { Receipt = task.Attempts[0].Receipt! with { State = "failed", StopConfirmed = true } }] };
        var second = await Admit(2);
        var next = command with { RootDispatch = second.Dispatch, ParentExecutionId = second.Execution, CoordinatorEpoch = 2, RequestId = Guid.NewGuid().ToString(),
            Payload = JsonSerializer.SerializeToElement(new CoreTaskSourceInput(contextId, 1, "session-2", tree.WorkspaceId)) };
        using var recovered = await service.PostAsJsonAsync(route, next with { Operation = "observe_source", Payload = JsonSerializer.SerializeToElement(new { }) });
        Assert.Equal(HttpStatusCode.OK, recovered.StatusCode);
        Assert.Equal(source, await recovered.Content.ReadFromJsonAsync<CoreTaskSourceReference>());
        using var rebound = await service.PostAsJsonAsync(route, next);
        Assert.Equal(HttpStatusCode.OK, rebound.StatusCode);
        var current = (await rebound.Content.ReadFromJsonAsync<CoreTaskSourceReference>())!;
        Assert.Equal(source.ContextId, current.ContextId); Assert.Equal(2, current.ContextRevision); Assert.Equal(second.Dispatch, current.RootDispatch);
        Assert.Equal(HttpStatusCode.Conflict, (await service.PostAsJsonAsync(route, command)).StatusCode);
        await Assert.ThrowsAsync<CoreProviderException>(() => host.Services.GetRequiredService<CoreTaskSources>().Validate(executor, source, "acquire_workspace_lease", default));
        await Scope(host, token, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        Assert.Equal(HttpStatusCode.Forbidden, (await service.PostAsJsonAsync(route, next)).StatusCode);
    }

    [Fact]
    public async Task RetainedTaskMcp_MintsWithoutBrowserCredentialAndRechecksAttemptAndGrantsAtUse()
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        var provider = (await AddProvider(host, "independent.task.archive", "tasks", ["parent-child"])) with { GrantedCorePermissions = [CoreAppPermissions.TaskExecutors] };
        var executor = await AddProvider(host, "independent.task.assistant", "task-executor", []);
        executor = executor with { ConfirmedRoles = ["task-executor", "assistant"],
            GrantedCorePermissions = [CoreAppPermissions.TaskProviders, CoreAppPermissions.TasksRead, CoreAppPermissions.TasksWrite, CoreAppPermissions.TasksExecute, CoreAppPermissions.TaskExecutors],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>>(executor.Interfaces!) { ["assistant"] = [new("default", null, "/assistant")] } };
        var target = await AddProvider(host, "third.party.tools", "mcp", []);
        var apps = host.Services.GetRequiredService<AppRegistryStore>(); await apps.UpsertAppAsync(provider); await apps.UpsertAppAsync(executor);
        transport.Provider = provider; transport.Executor = executor; transport.Services = host.Services; transport.ActionOperation = "execute";
        var policies = host.Services.GetRequiredService<AgentPolicyStore>();
        var link = new AgentTargetPolicy(target.InstalledAt, true, new Dictionary<string, string>(),
            new Dictionary<string, AssistantTargetGrant> { [executor.Id] = new(executor.InstalledAt, "reviewed-link") });
        await policies.ChangeAsync(target.Id, link);
        var grant = await BrowserAuthorityFixture.Grant(host, executor.Id, "admin");
        var serviceToken = host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(executor.Id);
        using var client = host.CreateClient(); client.DefaultRequestHeaders.Authorization = new("Bearer", serviceToken);
        var executorRef = new HostyTaskProviderRef(executor.Id, PanelIdentity.Installation(executor), "custom");
        var task = Task(new(provider.Id, PanelIdentity.Installation(provider), "custom")) with { Assignee = new("app", Executor: executorRef) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var launch = new HttpRequestMessage(HttpMethod.Post, "/api/tasks/v1/action") { Content = JsonContent.Create(new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "ready"))) };
        launch.Headers.Add("X-Hosty-App-Identity", grant.AccessToken);
        using var started = await client.SendAsync(launch); Assert.True(started.StatusCode == HttpStatusCode.OK, await started.Content.ReadAsStringAsync());
        var dispatch = transport.Invocation!.TaskDispatch!; var execution = Guid.NewGuid().ToString();
        var input = new HostyTaskExecutionInput(1, task.Ref, 1, new(task.Title, task.Markdown, [], new("none")), new(task.Ref, null, 1), []);
        task = task with { Status = "InProgress", Coordination = new(1, 1, execution), Attempts = [new(execution, executorRef, input, false, "now",
            Receipt: new(execution, 1, "running", false, "now", "now", SessionRef: new("exact-session", "/assistant?session=exact-session")))] };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        await host.Services.GetRequiredService<CoreProviderMediation>().DispatchTaskAsync(provider, new(dispatch, executorRef, "accept", execution, input), default);
        var binding = new CoreTaskMcpBinding(dispatch, execution, "exact-session");
        var route = $"/api/internal/apps/{executor.Id}/task-mcp";
        using var issued = await client.PostAsJsonAsync(route, new CoreTaskMcpRequest(binding, target.Id));
        Assert.True(issued.StatusCode == HttpStatusCode.OK, await issued.Content.ReadAsStringAsync());
        var token = (await issued.Content.ReadFromJsonAsync<DelegatedTokenResponse>())!.Token;
        var access = host.Services.GetRequiredService<AssistantMcpAccess>();
        Assert.NotNull(await access.ValidateAsync(token, target.Id, default));
        Assert.Null(await access.ValidateAsync(token, AgentMcpDirectory.CoreId, default));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(route, new CoreTaskMcpRequest(binding with { SessionId = "borrowed-session" }, target.Id))).StatusCode);
        transport.Reply = JsonSerializer.SerializeToElement(task with { CancelRequested = true }, JsonSerializerOptions.Web);
        Assert.Null(await access.ValidateAsync(token, target.Id, default));
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        Assert.NotNull(await access.ValidateAsync(token, target.Id, default));
        await policies.ChangeAsync(target.Id, link with { Assistants = null });
        Assert.Null(await access.ValidateAsync(token, target.Id, default));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(route, new CoreTaskMcpRequest(binding, target.Id))).StatusCode);
    }

    [Fact]
    public async Task AgentTaskChainReusesOriginalPrincipalAndRevokesOnTaskCancellation()
    {
        using var transport = new ProviderTransport(); await using var host = await Start(transport);
        var apps = host.Services.GetRequiredService<AppRegistryStore>();
        var source = (await AddProvider(host, "unrelated.tasks", "tasks", [])) with { GrantedCorePermissions = [CoreAppPermissions.TaskExecutors] };
        var consumer = (await AddProvider(host, "unrelated.executor", "task-executor", ["session-workflow"])) with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders, CoreAppPermissions.ReadSkills, CoreAppPermissions.TaskExecutors] };
        await apps.UpsertAppAsync(source); await apps.UpsertAppAsync(consumer);
        var native = await AddProvider(host, "thirdparty.native", "agent", []);
        var executorRef = new HostyTaskProviderRef(consumer.Id, PanelIdentity.Installation(consumer), "custom");
        transport.Provider = source; transport.Executor = consumer; transport.Services = host.Services; transport.ActionOperation = "execute";
        var task = Task(new(source.Id, PanelIdentity.Installation(source), "custom")) with { Assignee = new("app", Executor: executorRef) };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        using var client = host.CreateClient();
        var token = await Issue(host, [AccessTokenScopes.McpRead, AccessTokenScopes.McpTasksRead, AccessTokenScopes.McpTasksWrite, AccessTokenScopes.McpTasksExecute]);
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/tasks/v1/action", new CoreTaskAction(task.Ref, new(Guid.NewGuid().ToString(), 1, "ready")))).StatusCode);
        var dispatch = transport.Invocation!.TaskDispatch!; var executionId = Guid.NewGuid().ToString();
        var input = new HostyTaskExecutionInput(1, task.Ref, 1, new(task.Title, task.Markdown, [], new("none")), new(task.RootTaskRef, null, 1), []);
        task = task with { Status = "InProgress", Coordination = new(1, 1, executionId), Attempts = [new(executionId, executorRef, input, false, "now")] };
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        await host.Services.GetRequiredService<CoreProviderMediation>().DispatchTaskAsync(source, new(dispatch, executorRef, "accept", executionId, input), default);
        var agent = host.Services.GetRequiredService<CoreAgentExecution>(); var sessionId = Guid.NewGuid().ToString(); var runId = Guid.NewGuid().ToString();
        var request = new CoreAgentAuthorizeRequest(new(native.Id, PanelIdentity.Installation(native), "custom"), "runs.start", "PUT",
            $"/sessions/{sessionId}/runs/{runId}", new string('a', 64), SessionId: sessionId, RunId: runId, Authority: new("task", dispatch, executionId),
            Ceiling: JsonSerializer.SerializeToElement(new {
                workflow = new { executor = executorRef, sessionId = Guid.NewGuid().ToString(), tools = new[] { "task_result", "task_execution_get", "task_fail" },
                    policy = new { @default = "ask", tools = new { task_fail = new { mode = "disabled" } } } },
                mcp = new { targets = new[] { new { target = new { kind = "core" }, tools = new[] { "task_result" } } } }
            }, JsonSerializerOptions.Web));
        var grant = await agent.Authorize(consumer, "", request, default);
        var admitted = await agent.Admit(native, grant.AdmissionRef, default);
        Assert.Equal(dispatch.UserId, admitted.UserId); Assert.Equal(dispatch.PrincipalId, admitted.PrincipalId);
        Assert.Equal(consumer.Id, admitted.CallerAppId);
        // A task business command uses exact retained dispatch authority with no Core MCP grant.
        using var nativeClient = host.CreateClient();
        nativeClient.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(native.Id));
        var workflowRoute = $"/api/internal/apps/{native.Id}/agent/workflow";
        var command = new CoreAgentWorkflowRequest(grant.AdmissionRef, "task-result", JsonSerializer.SerializeToElement(new { requestId = Guid.NewGuid().ToString(), completed = true,
            result = new { markdown = "Verified task evidence", resources = Array.Empty<object>() } }), new(source.Id, PanelIdentity.Installation(source), "custom"));
        Assert.Equal(HttpStatusCode.OK, (await nativeClient.PostAsJsonAsync(workflowRoute, command)).StatusCode);
        using var otherProvider = host.CreateClient();
        otherProvider.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(consumer.Id));
        Assert.Equal(HttpStatusCode.Forbidden, (await otherProvider.PostAsJsonAsync($"/api/internal/apps/{consumer.Id}/agent/workflow", command)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await otherProvider.PostAsJsonAsync(workflowRoute, command)).StatusCode);
        Assert.Equal(dispatch.PrincipalId, transport.Invocation!.PrincipalId);
        Assert.Equal(native.Id, transport.Invocation.AgentExecution!.Provider.AppId);
        Assert.Equal(consumer.Id, transport.Invocation.CallerAppId);
        Assert.Equal("mcp_origin_unsupported", (await Assert.ThrowsAsync<CoreProviderException>(() => agent.McpToken(native, new(grant.AdmissionRef, new("core")), default))).Error.Code);
        var workflowCalls = transport.Operations.Count(o => o == "session.workflow");
        Assert.Equal(HttpStatusCode.BadRequest, (await nativeClient.PostAsJsonAsync(workflowRoute, command with { Action = "get-host-status" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await nativeClient.PostAsJsonAsync(workflowRoute, command with { Action = "task-fail" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await nativeClient.PostAsJsonAsync(workflowRoute, command with { Action = "task-plan" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await nativeClient.PostAsJsonAsync(workflowRoute, command with { Source = command.Source! with { Key = "other-source" } })).StatusCode);
        transport.Reply = JsonSerializer.SerializeToElement(task with { Owner = task.Owner with { UserId = "different-owner" } }, JsonSerializerOptions.Web);
        Assert.Equal(HttpStatusCode.Forbidden, (await nativeClient.PostAsJsonAsync(workflowRoute, command)).StatusCode);
        transport.Reply = JsonSerializer.SerializeToElement(task with { Attempts = [task.Attempts[0] with { ExecutionId = Guid.NewGuid().ToString() }] }, JsonSerializerOptions.Web);
        Assert.Equal(HttpStatusCode.Forbidden, (await nativeClient.PostAsJsonAsync(workflowRoute, command)).StatusCode);
        Assert.Equal(workflowCalls, transport.Operations.Count(o => o == "session.workflow"));
        transport.Reply = JsonSerializer.SerializeToElement(task, JsonSerializerOptions.Web);
        // The original direct task credential has tasks scopes, not a nonexistent skills scope.
        var pinned = await agent.Skills(native, new(grant.AdmissionRef, Guid.NewGuid().ToString(), [new(CoreAgentSkills.PlatformId)]), default);
        Assert.Single(pinned.Skills);
        await apps.UpsertAppAsync(consumer with { GrantedCorePermissions = [CoreAppPermissions.AgentProviders, CoreAppPermissions.TaskExecutors] });
        var missingSkills = await Assert.ThrowsAsync<AppIdentityException>(() => agent.Skills(native, new(grant.AdmissionRef, Guid.NewGuid().ToString(), [new(CoreAgentSkills.PlatformId)]), default));
        Assert.Contains("skill library", missingSkills.Message);
        await apps.UpsertAppAsync(consumer);
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.Authorize(consumer, "", request with { Authority = request.Authority! with { ExecutionId = Guid.NewGuid().ToString() } }, default));
        var cancelled = task with { CancelRequested = true, Attempts = [task.Attempts[0] with { CancelRequested = true }] };
        transport.Reply = JsonSerializer.SerializeToElement(cancelled, JsonSerializerOptions.Web);
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.Renew(native, grant.AdmissionRef, default));
        // Source/executor dispatch authority must remain usable for Stop after cancellation.
        var mediator = host.Services.GetRequiredService<CoreProviderMediation>();
        await mediator.TaskDispatchAuthorityAsync(consumer, dispatch, default);
        var taskCancel = new CoreTaskDispatchRequest(dispatch, executorRef, "cancel", executionId, RequestId: Guid.NewGuid().ToString());
        await mediator.DispatchTaskAsync(source, taskCancel, default);
        Assert.Equal("dispatch.cancel", transport.Invocation!.Operation);
        using var consumerClient = host.CreateClient();
        consumerClient.DefaultRequestHeaders.Authorization = new("Bearer", host.Services.GetRequiredService<AppServiceTokenService>().CreateToken(consumer.Id));
        var authorizeRoute = $"/api/internal/apps/{consumer.Id}/agent/authorize";
        var pendingRun = Guid.NewGuid().ToString(); // No native admission is needed to fence these exact retained start bytes.
        var cancelBytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { requestId = Guid.NewGuid().ToString(),
            fenceIfNotAdmitted = new { sessionId, startDigest = request.BodyHash } }));
        var stop = request with { Operation = "runs.cancel", Method = "PUT", Path = $"/runs/{pendingRun}/stop", RunId = pendingRun,
            BodyHash = CoreProviderMediation.Hash(cancelBytes), Ceiling = null };
        var output = stop with { Operation = "runs.outputs.read", Method = "GET", Path = $"/runs/{pendingRun}/outputs/{Guid.NewGuid():D}",
            SessionId = null, BodyHash = CoreProviderMediation.Hash([]) };
        var receipt = output with { Operation = "runs.outputs.ack", Method = "PUT", Path = output.Path + "/ack",
            BodyHash = CoreProviderMediation.Hash(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { sha256 = new string('a', 64) }))) };
        CoreAgentBinding? lastStop = null;
        foreach (var current in new[] { task with { Status = "Done" },
            task with { Attempts = [task.Attempts[0] with { Receipt = new(executionId, 2, "succeeded", true, "now", "now") }] },
            cancelled, cancelled with { Status = "Cancelled", Attempts = [cancelled.Attempts[0] with {
            Receipt = new(executionId, 2, "cancelled", true, "now", "now") }] } })
        {
            transport.Reply = JsonSerializer.SerializeToElement(current, JsonSerializerOptions.Web);
            foreach (var operation in new[] { stop, output, receipt,
                stop with { Operation = "runs.read", Method = "GET", Path = $"/runs/{pendingRun}", SessionId = null, BodyHash = CoreProviderMediation.Hash([]) },
                stop with { Operation = "runs.events", Method = "GET", Path = $"/runs/{pendingRun}/events", SessionId = null, BodyHash = CoreProviderMediation.Hash([]) },
                stop with { Operation = "runs.controls.read", Method = "GET", Path = $"/runs/{pendingRun}/controls/" + Guid.NewGuid(), SessionId = null, BodyHash = CoreProviderMediation.Hash([]) } })
            {
                using var authorized = await consumerClient.PostAsJsonAsync(authorizeRoute, operation);
                Assert.Equal(HttpStatusCode.OK, authorized.StatusCode);
                var binding = (await authorized.Content.ReadFromJsonAsync<JsonElement>()).Deserialize(CoreJson.TypeInfo<CoreAgentBinding>())!;
                var checkedActor = await agent.Introspect(native, new(binding.Token, operation.Operation, operation.Method, operation.Path, operation.BodyHash), default);
                Assert.Equal(dispatch.PrincipalId, checkedActor.PrincipalId); Assert.Equal(consumer.Id, checkedActor.CallerAppId);
                Assert.Equal(pendingRun, checkedActor.RunId);
                if (operation.Operation == "runs.cancel")
                {
                    lastStop = binding;
                    await Assert.ThrowsAsync<CoreProviderException>(() => agent.Admit(native, binding.AdmissionRef, default));
                    await Assert.ThrowsAsync<AppIdentityException>(() => agent.McpToken(native, new(binding.AdmissionRef, new("core")), default));
                    await Assert.ThrowsAsync<CoreProviderException>(() => agent.Skills(native, new(binding.AdmissionRef, Guid.NewGuid().ToString(), []), default));
                }
            }
            foreach (var denied in new[] { request,
                stop with { Operation = "runs.respond", Method = "POST", Path = $"/runs/{pendingRun}/responses" },
                stop with { Operation = "runs.control", Method = "POST", Path = $"/runs/{pendingRun}/controls" },
                stop with { Operation = "sessions.create", Method = "PUT", Path = "/sessions/" + sessionId, RunId = null } })
                Assert.Equal(HttpStatusCode.Forbidden, (await consumerClient.PostAsJsonAsync(authorizeRoute, denied)).StatusCode);
            await Assert.ThrowsAsync<AppIdentityException>(() => agent.Admit(native, grant.AdmissionRef, default));
        }
        // Stop is not a replacement grant: all actor, installation, latest-attempt and root fences remain live.
        foreach (var stale in new[] {
            task with { Owner = task.Owner with { UserId = "another-user" } },
            task with { Attempts = [task.Attempts[0] with { ExecutionId = Guid.NewGuid().ToString() }] },
            task with { Attempts = [task.Attempts[0] with { Invalidated = true }] },
            task with { Attempts = [task.Attempts[0] with { Executor = executorRef with { InstallationId = "replaced" } }] },
            task with { Coordination = task.Coordination! with { RootGeneration = 2 } } })
        {
            transport.Reply = JsonSerializer.SerializeToElement(stale, JsonSerializerOptions.Web);
            Assert.Equal(HttpStatusCode.Forbidden, (await consumerClient.PostAsJsonAsync(authorizeRoute, stop)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await consumerClient.PostAsJsonAsync(authorizeRoute, output)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await consumerClient.PostAsJsonAsync(authorizeRoute, receipt)).StatusCode);
            await Assert.ThrowsAsync<AppIdentityException>(() => agent.Introspect(native,
                new(lastStop!.Token, stop.Operation, stop.Method, stop.Path, stop.BodyHash), default));
        }
        transport.Reply = JsonSerializer.SerializeToElement(cancelled, JsonSerializerOptions.Web);
        await Assert.ThrowsAsync<AppIdentityException>(() => agent.Authorize(consumer with { InstalledAt = consumer.InstalledAt.AddSeconds(1) }, "", stop, default));
    }

    [Fact]
    public void StorageCleanupRequiresReviewedMatchingGroupAndOwnerInterface()
    {
        var group = new StorageGroupDeclaration("thumbnails", "Thumbnails", "cache", "Derived images.", ["cache/images"], CleanupInterface: "custom");
        var binding = new RuntimeAppInterfaceManifest { Key = "custom", Version = 1, Path = "/api/private/maintenance",
            Endpoint = "api", Capabilities = ["preview", "apply"] };
        RuntimeAppManifest Manifest(StorageGroupDeclaration declared, RuntimeAppInterfaceManifest owner)
            => new()
            {
                Provides = [AppStorageCleanupContract.Kind],
                StorageGroups = new(1, [declared]),
                Endpoints = [new() { Key = "api", Protocol = "http" }],
                Interfaces = new Dictionary<string, IReadOnlyList<RuntimeAppInterfaceManifest>> { [AppStorageCleanupContract.Kind] = [owner] },
            };

        var current = Manifest(group, binding);
        List<AppManifestValidationError> errors = [];
        AppStorageCleanupContract.ValidateManifest(current, errors);
        Assert.Empty(errors);
        foreach (var invalid in new[]
        {
            Manifest(group, binding with { Key = "unrelated" }),
            Manifest(group, binding with { Path = "//untrusted" }),
            Manifest(group, binding with { Version = 2 }),
            Manifest(group, binding with { Endpoint = "wrong" }),
            Manifest(group, binding with { Capabilities = ["preview"] }),
        })
        {
            errors.Clear();
            AppStorageCleanupContract.ValidateManifest(invalid, errors);
            Assert.Equal("app_manifest_storage_maintenance_invalid", Assert.Single(errors).Code);
            Assert.True(AppStorageCleanupContract.Changed(current, invalid));
        }
        Assert.Null(new StorageGroupLayout(1, [group]).ValidationError());
        Assert.NotNull(new StorageGroupLayout(1, [group with { Kind = "essential" }]).ValidationError());
        Assert.True(AppStorageCleanupContract.Changed(current, Manifest(group with { Paths = ["cache/other"] }, binding)));
        Assert.False(AppStorageCleanupContract.Changed(current, Manifest(group, binding)));
    }

    [Fact]
    public async Task StorageCleanupBindsCurrentOwnerModeAndInstallationAndReplaysTheExactRequest()
    {
        const string groupId = "compiled-views";
        const string ownerDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        using var client = host.CreateClient();
        var users = host.Services.GetRequiredService<UserDirectoryStore>();
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await users.UpdateAsync(state => state with { Sessions = [new("storage-session", "admin", now, now.AddHours(1), null, now)] });
        client.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=storage-session");
        const string appId = "acme.independent.derived-views";
        var route = $"/api/storage/apps/{appId}/cleanup/";
        var missing = new AppStorageCleanupPreviewInput("not-installed", groupId, "cache");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(route + "preview", missing)).StatusCode);
        client.DefaultRequestHeaders.Remove("Cookie");
        client.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=storage-session; {CoreSessionAuthorization.CsrfCookieName}=csrf");
        client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, "csrf");
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsJsonAsync(route + "preview", missing)).StatusCode);
        Assert.Equal(0, transport.Calls);

        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var provider = await AddProvider(host, appId, AppStorageCleanupContract.Kind, ["preview", "apply"]);
        provider = provider with
        {
            PermissionRevision = "first-review",
            StorageGroups = new(1, [
                new(groupId, "Compiled views", "cache", "Derived from durable sources.", ["cache/views"], CleanupInterface: "custom"),
                new("originals", "Originals", "essential", "Original inputs.", ["data/originals"]),
            ]),
        };
        await registry.UpsertAppAsync(provider);
        transport.Provider = provider;
        transport.Services = host.Services;
        transport.Reply = JsonSerializer.SerializeToElement(new { groupId, planDigest = ownerDigest, eligibleBytes = 100, eligibleFiles = 2 });
        var input = new AppStorageCleanupPreviewInput(PanelIdentity.Installation(provider), groupId, "cache");
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(route + "preview", input with { GroupId = "originals" })).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(route + "preview", missing)).StatusCode);
        if (!OperatingSystem.IsWindows())
        {
            var paths = host.Services.GetRequiredService<CoreDataPaths>();
            var outside = Directory.CreateDirectory(Path.Combine(paths.DataRoot, "outside-app")).FullName;
            var cache = Directory.CreateDirectory(Path.Combine(paths.AppsRoot, appId, "cache")).FullName;
            var linked = Path.Combine(cache, "views");
            Directory.CreateSymbolicLink(linked, outside);
            Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(route + "preview", input)).StatusCode);
            Directory.Delete(linked);
        }
        using var previewResponse = await client.PostAsJsonAsync(route + "preview", input);
        previewResponse.EnsureSuccessStatusCode();
        var preview = await previewResponse.Content.ReadFromJsonAsync<AppStorageCleanupPreview>();
        Assert.NotNull(preview);
        Assert.Equal(100, preview.EligibleBytes);
        Assert.Equal(2, preview.EligibleFiles);
        Assert.Equal("preview", transport.Invocation!.Operation);
        Assert.Equal("admin", transport.Invocation.UserId);
        Assert.Equal(groupId, transport.Invocation.ResourceIds[0]);
        Assert.Equal("cache", transport.Invocation.ResourceIds[1]);
        Assert.StartsWith(ownerDigest + ".", preview.PlanDigest);
        var requestId = Guid.NewGuid().ToString("D");
        var apply = new AppStorageCleanupApplyInput(input.InstallationId, groupId, input.Mode, preview.PlanDigest, requestId);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(route + "apply", apply with { Mode = "recoverable" })).StatusCode);
        Assert.Equal(1, transport.Calls);
        transport.Reply = JsonSerializer.SerializeToElement(new { groupId, requestId, removedBytes = 60, removedFiles = 1, skippedFiles = -1 });
        Assert.Equal(HttpStatusCode.BadGateway, (await client.PostAsJsonAsync(route + "apply", apply)).StatusCode);
        transport.Reply = JsonSerializer.SerializeToElement(new { groupId, requestId, removedBytes = 60, removedFiles = 1, skippedFiles = 1 });
        for (var attempt = 0; attempt < 2; attempt++)
        {
            using var applyResponse = await client.PostAsJsonAsync(route + "apply", apply);
            applyResponse.EnsureSuccessStatusCode();
            var result = await applyResponse.Content.ReadFromJsonAsync<AppStorageCleanupResult>();
            Assert.Equal(new AppStorageCleanupResult(groupId, requestId, 60, 1, 1), result);
            Assert.Equal(ownerDigest, transport.LastStoragePlanDigest);
        }
        Assert.All(transport.RequestIds, id => Assert.Equal(requestId, id));
        Assert.Equal(4, transport.Calls);

        const string batchRoute = "/api/storage/cleanup/";
        var scope = new StorageCleanupBatchPreviewInput("cache", appId, input.InstallationId);
        transport.Reply = JsonSerializer.SerializeToElement(new { groupId, planDigest = ownerDigest, eligibleBytes = 100, eligibleFiles = 2 });
        using var batchPreviewResponse = await client.PostAsJsonAsync(batchRoute + "preview", scope);
        batchPreviewResponse.EnsureSuccessStatusCode();
        var batchPreview = await batchPreviewResponse.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>();
        Assert.NotNull(batchPreview);
        Assert.Equal("protected", Assert.Single(batchPreview.Groups, group => group.GroupId == "originals").State);
        var selected = Assert.Single(batchPreview.Groups, group => group.State == "eligible");
        Assert.Equal(appId, selected.OwnerId);
        Assert.Equal(input.InstallationId, selected.InstallationId);
        Assert.Equal(groupId, selected.GroupId);
        var batchRequestId = Guid.NewGuid();
        var batch = new StorageCleanupBatchApplyInput(scope.Mode, batchRequestId,
            [new(selected.OwnerId, selected.InstallationId, selected.GroupId, selected.PlanDigest!)], appId, input.InstallationId);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(batchRoute + "apply", batch with { Mode = "recoverable" })).StatusCode);
        transport.StorageApplyFromRequest = true;
        for (var attempt = 0; attempt < 2; attempt++)
        {
            using var batchResponse = await client.PostAsJsonAsync(batchRoute + "apply", batch);
            batchResponse.EnsureSuccessStatusCode();
            var receipt = await batchResponse.Content.ReadFromJsonAsync<StorageCleanupBatchResult>();
            Assert.NotNull(receipt);
            Assert.Equal(batchRequestId, receipt.RequestId);
            Assert.Equal(new StorageCleanupBatchResultItem(appId, groupId, "completed", 60), Assert.Single(receipt.Results));
            Assert.Equal(6, transport.Calls);
            Assert.NotEqual(batchRequestId.ToString("D"), transport.RequestIds.Last());
        }

        await VerifyHostBatchContinuesAfterOwnerDenial(host, client, transport, appId, groupId);
        await registry.UpsertAppAsync(provider with { PermissionRevision = "second-review" });
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(route + "apply", apply)).StatusCode);
        await registry.UpsertAppAsync(provider with { RuntimeState = "stopped" });
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PostAsJsonAsync(route + "preview", input)).StatusCode);
        Assert.Equal(8, transport.Calls);
        await host.Services.GetRequiredService<StorageUsageService>().WaitForScanAsync();
    }

    [Fact]
    public async Task StorageCleanupHostPreviewRunsOneGroupPerInstallationAndOverlapsIndependentOwners()
    {
        const string digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var active = new System.Collections.Concurrent.ConcurrentDictionary<string, byte>();
        var firstPreviews = 0;
        var bothOwners = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var transport = new StoragePreviewTransport(async (request, ct) =>
        {
            Assert.Equal("/v1/preview", request.RequestUri!.AbsolutePath);
            var owner = request.RequestUri.Host;
            var input = (await request.Content!.ReadFromJsonAsync<AppStorageCleanupPreviewInput>(ct))!;
            if (!active.TryAdd(owner, 0))
            {
                bothOwners.TrySetResult();
                return new(HttpStatusCode.TooManyRequests) { Content = JsonContent.Create(new { code = "storage_busy", message = "Owner storage is locked." }) };
            }
            try
            {
                if (input.GroupId != "catalog" && Interlocked.Increment(ref firstPreviews) == 2)
                    bothOwners.TrySetResult();
                await bothOwners.Task.WaitAsync(TimeSpan.FromSeconds(10), ct);
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new
                    { groupId = input.GroupId, planDigest = digest, eligibleBytes = 10, eligibleFiles = 1 }) };
            }
            finally { active.TryRemove(owner, out _); }
        });
        await using var host = await Start(transport);
        using var client = host.CreateClient();
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(state =>
            state with { Sessions = [new("storage-preview", "admin", now, now.AddHours(1), null, now)] });
        client.DefaultRequestHeaders.Add("Cookie", $"{CoreSessionAuthorization.SessionCookieName}=storage-preview; {CoreSessionAuthorization.CsrfCookieName}=csrf");
        client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, "csrf");
        var registry = host.Services.GetRequiredService<AppRegistryStore>();
        var first = await AddProvider(host, "example.preview.first", AppStorageCleanupContract.Kind, ["preview", "apply"]);
        await registry.UpsertAppAsync(first with
        {
            Endpoints = [new("api", "http", "http://first.provider.invalid", true)],
            StorageGroups = new(1, [
                new("root", "Roots", "cache", "Regenerable roots.", ["cache/shared"], CleanupInterface: "custom"),
                new("catalog", "Catalog", "cache", "Regenerable subset.", [], CleanupInterface: "custom", WithinGroup: "root"),
            ]),
        });
        var peer = await AddProvider(host, "example.preview.peer", AppStorageCleanupContract.Kind, ["preview", "apply"]);
        await registry.UpsertAppAsync(peer with
        {
            Endpoints = [new("api", "http", "http://peer.provider.invalid", true)],
            StorageGroups = new(1, [
                new("peer", "Peer", "cache", "Regenerable files of another app.", ["cache/peer"], CleanupInterface: "custom"),
            ]),
        });

        using var response = await client.PostAsJsonAsync("/api/storage/cleanup/preview", new StorageCleanupBatchPreviewInput("cache"));
        response.EnsureSuccessStatusCode();
        var preview = (await response.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>())!;
        Assert.False(preview.Partial);
        var appGroups = preview.Groups.Where(group => group.OwnerId == first.Id || group.OwnerId == peer.Id).ToArray();
        Assert.Equal(3, appGroups.Length);
        Assert.All(appGroups, group =>
        {
            Assert.Equal("eligible", group.State);
            Assert.NotNull(group.PlanDigest);
        });
    }

    private static async Task VerifyHostBatchContinuesAfterOwnerDenial(CoreHttpHarness host, HttpClient client,
        ProviderTransport transport, string appId, string groupId)
    {
        var paths = host.Services.GetRequiredService<CoreDataPaths>();
        var id = Guid.NewGuid().ToString("N");
        var generation = Directory.CreateDirectory(Path.Combine(paths.CoreRoot, "builds", id)).FullName;
        File.WriteAllText(Path.Combine(generation, "runner"), "stale output");
        CoreLaunchFiles.Write(Path.Combine(generation, CoreBuildRetention.Marker),
            new CoreBuildGeneration(id, "runner", DateTimeOffset.UtcNow, -1, default),
            CoreLaunchJson.Default.CoreBuildGeneration);
        using var previewResponse = await client.PostAsJsonAsync("/api/storage/cleanup/preview", new StorageCleanupBatchPreviewInput("cache"));
        previewResponse.EnsureSuccessStatusCode();
        var preview = await previewResponse.Content.ReadFromJsonAsync<StorageCleanupBatchPreview>();
        Assert.NotNull(preview);
        var groups = preview.Groups.Where(g => g.State == "eligible" && (g.GroupId == "generations" || g.GroupId == groupId))
            .Select(g => new StorageCleanupBatchPick(g.OwnerId, g.InstallationId, g.GroupId, g.PlanDigest!)).ToArray();
        Assert.Equal(2, groups.Length);
        transport.StorageApplyFromRequest = false;
        transport.Status = HttpStatusCode.Forbidden;
        transport.Reply = JsonSerializer.SerializeToElement(new { error = new { code = "example-owner-restriction", message = "Owner-specific restriction." } });
        var request = new StorageCleanupBatchApplyInput("cache", Guid.NewGuid(), groups);
        for (var attempt = 0; attempt < 2; attempt++)
        {
            using var apply = await client.PostAsJsonAsync("/api/storage/cleanup/apply", request);
            apply.EnsureSuccessStatusCode();
            var result = await apply.Content.ReadFromJsonAsync<StorageCleanupBatchResult>();
            Assert.NotNull(result);
            Assert.Equal(new StorageCleanupBatchResultItem(appId, groupId, "failed", null, "storage_owner_denied"), result.Results[0]);
            Assert.Equal("hosty:core", result.Results[1].OwnerId);
            Assert.Equal("completed", result.Results[1].State);
            Assert.False(Directory.Exists(generation));
            Assert.Equal(8, transport.Calls);
        }
    }

    [Fact]
    public async Task StorageCleanupRequiresSeparateApplyAuthorityForDelegatedOperators()
    {
        using var transport = new ProviderTransport();
        await using var host = await Start(transport);
        const string route = "/api/storage/apps/org.independent.derived-views/cleanup/";
        using var caller = await AppManagementHttpTests.CreateAppClient(host, "net.vendor.reporting",
            [CoreAppPermissions.ReadCore, CoreAppPermissions.ReadStorage]);
        var preview = new AppStorageCleanupPreviewInput("not-installed", "compiled-views", "cache");
        var apply = new AppStorageCleanupApplyInput(preview.InstallationId, preview.GroupId, preview.Mode, "unissued", Guid.NewGuid().ToString("D"));

        Assert.Equal(HttpStatusCode.NotFound, (await caller.PostAsJsonAsync(route + "preview", preview)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await caller.PostAsJsonAsync(route + "apply", apply)).StatusCode);
        Assert.Equal(0, transport.Calls);
    }

    private static HostyTaskRecord Task(HostyTaskProviderRef provider)
    {
        var reference = new HostyTaskRef(provider.AppId, provider.InstallationId, provider.Key, Guid.NewGuid().ToString());
        return new(reference, "T-1", 1, 1, "Draft", "Private title", "Private body", null, new("none"), [], new("admin", null), new("admin", null),
            DateTimeOffset.UtcNow.ToString("O"), DateTimeOffset.UtcNow.ToString("O"), false, [], reference, null, [], 0, 1, 1, false, []);
    }
    private static async Task<CoreHttpHarness> Start(IHttpClientFactory transport)
    {
        var host = await CoreHttpHarness.StartAsync(configure: s => s.AddSingleton<IHttpClientFactory>(transport));
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        await host.Services.GetRequiredService<UserDirectoryStore>().WriteAsync(new(1, [new("admin", "admin@example.test", "Admin", "host.admin", false, now, now)], [], [], []));
        return host;
    }
    private static async Task<AppRecord> AddProvider(CoreHttpHarness host, string id, string kind, string[] capabilities)
    {
        var now = host.Services.GetRequiredService<IClock>().UtcNow;
        var app = new AppRecord(id, "Independent provider", null, "1.0.0", "runtime", false, "installed", null, null,
            "local", "installed", "running", null, null, [], new Dictionary<string, AppSettingValue>(), [], [], [], now, now)
        {
            ConfirmedRoles = [kind], Endpoints = [new("api", "http", "http://provider.invalid", true)],
            Interfaces = new Dictionary<string, IReadOnlyList<AppInterfaceContract>> { [kind] = [new("custom", "api", "/v1", kind == "agent" ? 2 : 1, capabilities)] },
        };
        await host.Services.GetRequiredService<AppRegistryStore>().UpsertAppAsync(app); return app;
    }
    private static async Task<string> Issue(CoreHttpHarness host, string[] scopes)
        => (await AccessTokenEndpoints.IssueAsync("admin", AccessTokenKinds.Manual, "External test", host.Services.GetRequiredService<UserDirectoryStore>(),
            host.Services.GetRequiredService<IClock>(), host.Services.GetRequiredService<AuthLifetimes>(), default, audience: AccessTokenScopes.CoreAudience, scopes: scopes)).Id;
    private static Task Scope(CoreHttpHarness host, string token, string[] scopes) => host.Services.GetRequiredService<UserDirectoryStore>().UpdateAsync(s => s with
        { Sessions = s.Sessions.Select(r => r.Id == token ? r with { Scopes = scopes } : r).ToArray() });
    private sealed class StoragePreviewTransport(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send)
        : HttpMessageHandler, IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(this, false);
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) => send(request, ct);
    }

    private sealed class ProviderTransport : HttpMessageHandler, IHttpClientFactory
    {
        internal IServiceProvider Services = null!;
        internal AppRecord Provider = null!;
        internal AppRecord? Executor;
        internal CoreProviderInvocation? Invocation;
        internal JsonElement Reply;
        internal HttpStatusCode Status = HttpStatusCode.OK;
        internal int Calls;
        internal string ActionOperation = "action";
        internal bool PublicOptions;
        internal JsonElement? LastAction;
        internal string? LastStoragePlanDigest;
        internal bool StorageApplyFromRequest;
        internal List<string> Operations = [];
        internal List<string> RequestIds = [];
        // Source services also construct typed clients; every actual request is still confined below.
        public HttpClient CreateClient(string name) => new(this, false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            Assert.Equal("provider.invalid", request.RequestUri!.Host);
            var route = request.RequestUri.PathAndQuery["/v1".Length..];
            var body = request.Content is null ? [] : await request.Content.ReadAsByteArrayAsync(ct);
            var operation = route == "/capabilities" ? "options" : route.StartsWith("/tasks?", StringComparison.Ordinal) ? "list"
                : route == "/tasks" ? "create" : route.EndsWith("/actions", StringComparison.Ordinal) ? ActionOperation : request.Method.Method == "PATCH" ? "edit" : "get";
            var storage = route is "/preview" or "/apply" && Provider.ConfirmedRoles?.Contains(AppStorageCleanupContract.Kind) == true;
            if (storage) operation = route[1..];
            var workflow = route.StartsWith("/sessions/", StringComparison.Ordinal) && route.EndsWith("/workflow", StringComparison.Ordinal);
            var child = workflow || route.StartsWith("/executions/", StringComparison.Ordinal) || route == "/options";
            if (child) operation = workflow ? "session.workflow" : route == "/options" ? PublicOptions ? "options" : "dispatch.options" : route.EndsWith("/cancel", StringComparison.Ordinal) ? "dispatch.cancel" : request.Method.Method == "PUT" ? "dispatch.accept" : "dispatch.get";
            Invocation = await Services.GetRequiredService<CoreProviderMediation>().IntrospectAsync(child ? Executor! : Provider,
                new(request.Headers.Authorization!.Parameter!, child ? "task-executor" : storage ? AppStorageCleanupContract.Kind : "tasks", "custom", operation, request.Method.Method, route, CoreProviderMediation.Hash(body)), ct);
            Operations.Add(operation);
            if (body.Length > 0)
            {
                using var doc = JsonDocument.Parse(body);
                if (storage && doc.RootElement.TryGetProperty("planDigest", out var digest)) LastStoragePlanDigest = digest.GetString();
                if (route.EndsWith("/actions", StringComparison.Ordinal)) LastAction = doc.RootElement.Clone();
                if (doc.RootElement.TryGetProperty("requestId", out var id)) { Assert.True(Guid.TryParseExact(id.GetString(), "D", out _)); RequestIds.Add(id.GetString()!); }
            }
            if (storage && operation == "apply" && StorageApplyFromRequest)
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new
                {
                    groupId = Invocation.ResourceIds[0], requestId = RequestIds.Last(), removedBytes = 60, removedFiles = 1, skippedFiles = 0,
                }) };
            if (workflow) return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { recorded = true }) };
            if (route == "/options") return new(HttpStatusCode.OK) { Content = JsonContent.Create(new HostyTaskExecutorOptions(1, 2, [new("opaque-default", 7, "Independent executor", "Opaque option", ["markdown"], new("available"))], "opaque-default")) };
            return new(Status) { Content = child
                ? JsonContent.Create(new HostyTaskExecutionReceipt(route.Split('/')[2], 1, "accepted", false, "now", "now"))
                : JsonContent.Create(Reply) };
        }
    }
}
