using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Server;

namespace Haas.Hosty.Core.Tests.Http;

// Core MCP over the real pipeline (docs/features/core-mcp/feature.md): initialize → tools/list →
// tools/call, plus the auth gate and the result bounds.
//
// The handshake alone would not prove much. Attribute-declared tools are discovered by reflection, so
// the failure mode worth catching is a server that initializes cleanly and then advertises nothing, or
// advertises a tool that throws when called — which is why every tool is invoked here, not just listed.
public sealed partial class McpHttpTests
{
    [Fact]
    public async Task ListsAndCallsTheReadOnlyTools()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var apps = harness.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(CreateApp("com.example.notes", runtimeState: "running"));
        await apps.UpsertAppAsync(CreateApp("hosty.shell", runtimeState: "stopped", system: true, lastError: "boom"));
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var tools = await CallAsync(client, admin, "tools/list", new { });
        var names = tools.GetProperty("tools").EnumerateArray()
            .Select(tool => tool.GetProperty("name").GetString() ?? "")
            .Order(StringComparer.Ordinal)
            .ToArray();
        Assert.Equal(
            [
                "abort_workspace_merge", "acquire_workspace_lease", "actions_get_logs", "actions_get_run", "actions_list_runs",
                "actions_rerun_failed", "agent_run_cancel", "agent_run_get", "agent_session_get",
                "agent_session_launch_options", "agent_session_list", "agent_session_profiles", "agent_session_providers", "app_create", "app_creation_capabilities", "app_creation_guide",
                "app_creation_status", "app_local_status", "apply_app_dev_mode", "apply_app_update", "apply_app_update_source", "apply_app_update_sources", "commit_workspace",
                "configure_workspace_runtime", "conversation_get", "conversation_list",
                "decision_acknowledge", "decision_continuation", "decision_create", "decision_get", "decision_invalidate",
                "decision_list", "decision_resolve", "decision_responses", "decision_withdraw", "delete_workspace", "environment_api",
                "environment_consent", "environment_consumer_reconcile", "environment_consumer_register", "environment_consumer_release", "environment_create",
                "environment_finish", "environment_list", "environment_restart", "environment_setup", "environment_start",
                "environment_status", "environment_stop", "get_app", "get_app_dev_mode", "get_app_development_guide",
                "get_app_execution_selection", "get_app_execution_targets", "get_app_update_source_operation", "get_core_development", "get_core_operation", "get_host_status",
                "get_workspace", "get_workspace_commit_review", "get_workspace_diff", "get_workspace_execution_selection", "get_workspace_participants",
                "history_attachment_get", "history_capabilities", "history_entry_get", "history_export_acknowledge", "history_export_changes",
                "history_export_create", "history_export_get", "history_export_revoke", "history_export_snapshot", "history_operation_get",
                "history_providers", "history_read", "history_search", "history_share_create", "history_share_list",
                "history_share_revoke", "list_app_source_migrations", "list_apps", "list_workspaces", "merge_workspace_target", "merge_workspace_upstream",
                "plan_app_dev_mode", "plan_app_update", "plan_app_update_source", "pr_commit", "pr_complete", "pr_configure",
                "pr_connections", "pr_corrective", "pr_link", "pr_list", "pr_merge",
                "pr_publish", "pr_push", "pr_ready", "pr_resolve_review", "pr_status",
                "prepare_workspace", "record_workspace_pull_requests", "refresh_workspace", "release_workspace_lease", "remote_connect",
                "remote_fetch", "remote_push_base", "remote_status", "rename_workspace", "repository_create",
                "repository_get", "repository_list", "restart_app",
                "restart_core", "search_audit", "select_app_execution_target", "select_workspace_execution", "start_app", "start_session",
                "stop_app", "tail_app_logs", "task_action", "task_adopt", "task_bind_workspace", "task_create", "task_delegate", "task_edit",
                "task_execution_get", "task_executor_options", "task_fail", "task_get", "task_list", "task_options", "task_plan",
                "task_prepare_executor", "task_providers", "task_request_input", "task_result", "task_wait", "workflow_complete",
                "workflow_pause", "workflow_resume", "workflow_status", "workspace_activation",
                "workspace_progress_complete", "workspace_progress_create", "workspace_progress_get", "workspace_progress_step", "workspace_progress_update",
            ],
            names);

        Assert.True(tools.GetProperty("tools").EnumerateArray().Single(t =>
            t.GetProperty("name").GetString() == "get_app_development_guide").GetProperty("annotations").GetProperty("readOnlyHint").GetBoolean());
        foreach (var topic in AppDevelopmentGuideReader.Read().Topics)
        {
            var guide = await CallToolAsync(client, admin, "get_app_development_guide", new { topic = topic.Id });
            Assert.Equal(AppDevelopmentGuideReader.Read(topic.Id).Text, guide.GetProperty("text").GetString());
        }
        var invalidGuide = await CallToolAsync(client, admin, "get_app_development_guide", new { topic = "../secret" });
        Assert.Equal(AppDevelopmentGuideReader.InvalidTopicCode, invalidGuide.GetProperty("code").GetString());

        var listed = await CallToolAsync(client, admin, "list_apps", new { });
        var summaries = listed.GetProperty("apps").EnumerateArray().ToArray();
        Assert.Equal(2, summaries.Length);
        var notes = summaries.Single(app => app.GetProperty("id").GetString() == "com.example.notes");
        Assert.Equal("running", notes.GetProperty("runtimeState").GetString());
        Assert.False(notes.GetProperty("system").GetBoolean());

        var detail = await CallToolAsync(client, admin, "get_app", new { appId = "hosty.shell" });
        Assert.Equal("hosty.shell", detail.GetProperty("id").GetString());
        Assert.True(detail.GetProperty("system").GetBoolean());
        Assert.Equal("boom", detail.GetProperty("lastError").GetString());

        var status = await CallToolAsync(client, admin, "get_host_status", new { });
        Assert.Equal(2, status.GetProperty("apps").GetInt32());
        Assert.Equal(1, status.GetProperty("running").GetInt32());
        Assert.Equal(1, status.GetProperty("notRunning").GetInt32());
        Assert.Equal(1, status.GetProperty("withErrors").GetInt32());
        Assert.False(string.IsNullOrWhiteSpace(status.GetProperty("coreVersion").GetString()));
    }

    [Fact]
    public async Task CatalogMetadataIsCompleteOnAnEmptyCoreAndRetainsSensitiveReadScopes()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);
        var result = await CallAsync(client, admin, "tools/list", new { });
        var tools = result.GetProperty("tools").EnumerateArray().ToArray();
        Assert.Equal(CoreMcpCatalog.Tools.Keys.Order(StringComparer.Ordinal),
            tools.Select(tool => tool.GetProperty("name").GetString()!).Order(StringComparer.Ordinal));

        foreach (var tool in tools)
        {
            var name = tool.GetProperty("name").GetString()!;
            var metadata = tool.GetProperty("_meta").GetProperty(CoreMcpCatalog.MetadataKey);
            Assert.Equal(1, metadata.GetProperty("schemaVersion").GetInt32());
            Assert.Equal("hosty:core", metadata.GetProperty("owner").GetString());
            Assert.Equal(name, metadata.GetProperty("operationId").GetString());
            Assert.False(string.IsNullOrWhiteSpace(metadata.GetProperty("feature").GetProperty("id").GetString()));
            Assert.False(string.IsNullOrWhiteSpace(metadata.GetProperty("feature").GetProperty("title").GetString()));
        }
        var publicationSchema = tools.Single(tool => tool.GetProperty("name").GetString() == "pr_configure").GetProperty("inputSchema").GetRawText();
        Assert.Contains("policyAmendment", publicationSchema);
        Assert.Contains("previousPolicy", publicationSchema);
        Assert.Contains("reason", publicationSchema);
        foreach (var name in new[] { "actions_list_runs", "actions_get_run", "actions_get_logs", "actions_rerun_failed" })
        {
            var tool = tools.Single(tool => tool.GetProperty("name").GetString() == name);
            var metadata = tool.GetProperty("_meta").GetProperty(CoreMcpCatalog.MetadataKey);
            Assert.Equal("github-actions", metadata.GetProperty("feature").GetProperty("id").GetString());
            var access = name == "actions_rerun_failed" ? "write" : "read";
            var actionsAuthority = metadata.GetProperty("authority");
            Assert.Equal("core.actions." + access, actionsAuthority.GetProperty("appPermission").GetString());
            Assert.Equal(["mcp:read", "mcp:workspaces", "mcp:actions-" + access],
                actionsAuthority.GetProperty("directScopes").EnumerateArray().Select(scope => scope.GetString()));
        }
        var create = tools.Single(tool => tool.GetProperty("name").GetString() == "repository_create");
        Assert.False(create.GetProperty("annotations").GetProperty("readOnlyHint").GetBoolean());
        Assert.True(create.GetProperty("annotations").GetProperty("idempotentHint").GetBoolean());
        var repositoryFields = create.GetProperty("inputSchema").GetProperty("properties").GetProperty("input").GetProperty("properties");
        Assert.Equal("public", repositoryFields.GetProperty("visibility").GetProperty("default").GetString());
        Assert.Equal(["public", "private"], repositoryFields.GetProperty("visibility").GetProperty("enum").EnumerateArray().Select(e => e.GetString()));
        Assert.False(repositoryFields.TryGetProperty("license", out _));
        foreach (var name in new[] { "workflow_complete", "workflow_resume", "workflow_pause" })
        {
            var schema = tools.Single(tool => tool.GetProperty("name").GetString() == name).GetProperty("inputSchema").GetRawText();
            Assert.Equal(name == "workflow_pause", schema.Contains("\"confirm\"", StringComparison.Ordinal));
        }
        var workspace = tools.Single(tool => tool.GetProperty("name").GetString() == "get_workspace");
        Assert.True(workspace.GetProperty("annotations").GetProperty("readOnlyHint").GetBoolean());
        var authority = workspace.GetProperty("_meta").GetProperty(CoreMcpCatalog.MetadataKey).GetProperty("authority");
        Assert.False(authority.GetProperty("directOnly").GetBoolean());
        Assert.Equal(CoreAppPermissions.Sources, authority.GetProperty("appPermission").GetString());
        Assert.Contains(authority.GetProperty("directScopes").EnumerateArray(), scope => scope.GetString() == "mcp:workspaces");

        // Metadata remains identical between requests and is not a per-user grant or provider registry.
        var repeated = await CallAsync(client, admin, "tools/list", new { });
        Assert.Equal(result.GetRawText(), repeated.GetRawText());
    }

    [Theory]
    [InlineData("get_workspace")]
    [InlineData("get_workspace_participants")]
    [InlineData("workspace_progress_get")]
    public async Task MissingRequiredWorkspaceArgumentsNameTheArgumentAndKeepTheSchemaRequired(string name)
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var catalog = await CallAsync(client, admin, "tools/list", new { });
        var schema = catalog.GetProperty("tools").EnumerateArray().Single(tool =>
            tool.GetProperty("name").GetString() == name).GetProperty("inputSchema");
        Assert.Contains(schema.GetProperty("required").EnumerateArray(), argument => argument.GetString() == "workspaceId");

        foreach (var parameters in new object[] { new { name }, new { name, arguments = new { } } })
        {
            var error = ReadToolError(await CallAsync(client, admin, "tools/call", parameters));
            Assert.Equal("mcp_argument_required", error.GetProperty("code").GetString());
            Assert.Equal("Required argument 'workspaceId' is missing.", error.GetProperty("message").GetString());
        }

        foreach (var json in new[] { "null", "25", "true", "[]", "{\"private\":\"input-canary\"}" })
        {
            var arguments = JsonSerializer.Deserialize<JsonElement>($$"""{"workspaceId":{{json}}}""");
            var error = ReadToolError(await CallAsync(client, admin, "tools/call", new { name, arguments }));
            Assert.Equal("mcp_argument_invalid", error.GetProperty("code").GetString());
            Assert.Equal("Argument 'workspaceId' must have JSON type string.", error.GetProperty("message").GetString());
            Assert.DoesNotContain("input-canary", error.GetRawText());
        }
    }

    [Fact]
    public async Task InvalidOptionalArgumentTypesAreAnsweredWhileDefaultsAndNullableArgumentsStillWork()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var defaultGuide = await CallToolAsync(client, admin, "get_app_development_guide", new { });
        var nullableGuide = await CallToolAsync(client, admin, "get_app_development_guide", new { topic = (string?)null });
        Assert.Equal(defaultGuide.GetRawText(), nullableGuide.GetRawText());
        var defaultAudit = await CallToolAsync(client, admin, "search_audit", new { });
        Assert.Equal(50, defaultAudit.GetProperty("window").GetProperty("limit").GetInt32());

        foreach (var limit in new object[] { "input-canary", 1.5 })
        {
            var error = ReadToolError(await CallAsync(client, admin, "tools/call",
                new { name = "search_audit", arguments = new { limit } }));
            Assert.Equal("mcp_argument_invalid", error.GetProperty("code").GetString());
            Assert.Equal("Argument 'limit' must have JSON type integer.", error.GetProperty("message").GetString());
            Assert.DoesNotContain("input-canary", error.GetRawText());
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ArgumentValidationDoesNotExecuteInvalidCallsOrExposeUnexpectedToolExceptions(bool argumentException)
    {
        var calls = 0;
        await using var harness = await CoreHttpHarness.StartAsync(configure: services =>
        {
            // Use a reviewed catalog name, with a body that would reveal the exception if the
            // diagnostic fix simply enabled exception detail or exposed all ArgumentExceptions.
            services.PostConfigure<McpServerOptions>(options =>
            {
                var tools = options.ToolCollection!;
                tools.Remove(tools["get_app"]);
                tools.Add(McpServerTool.Create((Func<string, string>)(appId =>
                {
                    Interlocked.Increment(ref calls);
                    if (argumentException) throw new ArgumentException("private-failure-canary");
                    throw new InvalidOperationException("private-failure-canary");
                }), new() { Name = "get_app" }));
            });
        });
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var invalid = ReadToolError(await CallAsync(client, admin, "tools/call",
            new { name = "get_app", arguments = new { appId = new { value = "input-canary" } } }));
        Assert.Equal("mcp_argument_invalid", invalid.GetProperty("code").GetString());
        Assert.Equal(0, calls);

        var result = await CallAsync(client, admin, "tools/call",
            new { name = "get_app", arguments = new { appId = "input-canary" } });
        Assert.True(result.GetProperty("isError").GetBoolean());
        Assert.Equal("An error occurred invoking 'get_app'.", result.GetProperty("content")[0].GetProperty("text").GetString());
        Assert.DoesNotContain("private-failure-canary", result.GetRawText());
        Assert.DoesNotContain("input-canary", result.GetRawText());
        Assert.Equal(1, calls);
    }

    private static JsonElement ReadToolError(JsonElement result)
    {
        Assert.True(result.GetProperty("isError").GetBoolean());
        return JsonDocument.Parse(result.GetProperty("content")[0].GetProperty("text").GetString()!).RootElement.Clone();
    }

    [Fact]
    public async Task AnUnmappedRegisteredReadToolCannotExecuteEvenForAnAdministrator()
    {
        var calls = new UnmappedToolCalls();
        await using var harness = await CoreHttpHarness.StartAsync(configure: services =>
        {
            services.AddSingleton(calls);
            services.AddMcpServer().WithTools<UnmappedTools>();
        });
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var result = await CallAsync(client, admin, "tools/call", new { name = "unmapped_read", arguments = new { } });
        Assert.True(result.GetProperty("isError").GetBoolean());
        Assert.Contains("mcp_tool_unmapped", result.GetProperty("content")[0].GetProperty("text").GetString());
        Assert.Equal(0, calls.Count);
    }

    public sealed class UnmappedToolCalls { public int Count { get; set; } }

    [ModelContextProtocol.Server.McpServerToolType]
    public sealed class UnmappedTools(UnmappedToolCalls calls)
    {
        [ModelContextProtocol.Server.McpServerTool(Name = "unmapped_read", ReadOnly = true)]
        [System.ComponentModel.Description("Read a test-only value without a reviewed Core catalog entry.")]
        public string Read() { calls.Count++; return "must-not-execute"; }
    }

    [Fact]
    public async Task SearchesTheAuditAndSaysWhatWindowProducedTheAnswer()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var audit = harness.Services.GetRequiredService<AuditStore>();
        var clock = harness.Services.GetRequiredService<IClock>();
        await audit.AppendAsync(Entry("app.lifecycle.stop", "com.example.notes", "succeeded", clock.UtcNow));
        await audit.AppendAsync(Entry("app.lifecycle.start", "com.example.other", "refused", clock.UtcNow));
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var all = await CallToolAsync(client, admin, "search_audit", new { });
        Assert.Equal(2, all.GetProperty("entries").GetArrayLength());
        Assert.False(all.GetProperty("window").GetProperty("rangeClamped").GetBoolean());
        Assert.Equal(0, all.GetProperty("window").GetProperty("skippedInvalidRecords").GetInt32());
        Assert.False(all.TryGetProperty("warning", out _));

        // The pair: a filter that matches beside the same filter that does not. Either alone is
        // satisfied by a search that ignores its arguments entirely.
        var mine = await CallToolAsync(client, admin, "search_audit", new { resourceId = "com.example.notes" });
        Assert.Equal(1, mine.GetProperty("entries").GetArrayLength());
        Assert.Equal("app.lifecycle.stop", mine.GetProperty("entries")[0].GetProperty("action").GetString());
        // Who authorized it is the question an audit exists to answer.
        Assert.Equal("user_admin", mine.GetProperty("entries")[0].GetProperty("actorUserId").GetString());

        var none = await CallToolAsync(client, admin, "search_audit", new { resourceId = "com.example.absent" });
        Assert.Equal(0, none.GetProperty("entries").GetArrayLength());

        // A refusal is findable: a surface recording only successes would hide the case an operator
        // actually investigates.
        var refused = await CallToolAsync(client, admin, "search_audit", new { outcome = "refused" });
        Assert.Equal(1, refused.GetProperty("entries").GetArrayLength());
        Assert.Equal("com.example.other", refused.GetProperty("entries")[0].GetProperty("resourceId").GetString());
    }

    [Theory]
    [InlineData("com.example.absent")]
    [InlineData("com.example.single", "app.lifecycle.start")]
    [InlineData("com.example.pair", "app.lifecycle.stop", "app.lifecycle.update")]
    public async Task AuditSearchReturnsReadableMatchesAndFlagsSkippedRecords(string resourceId, params string[] expectedActions)
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var audit = harness.Services.GetRequiredService<AuditStore>();
        var paths = harness.Services.GetRequiredService<CoreDataPaths>();
        var at = harness.Services.GetRequiredService<IClock>().UtcNow;
        await audit.AppendAsync(Entry("app.lifecycle.update", "com.example.pair", "accepted", at));
        await File.AppendAllTextAsync(paths.AuditLogPath, "private-audit-canary\nnull\n");
        await audit.AppendAsync(Entry("app.lifecycle.start", "com.example.single", "succeeded", at));
        await audit.AppendAsync(Entry("app.lifecycle.stop", "com.example.pair", "succeeded", at));
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var result = await CallToolAsync(client, admin, "search_audit",
            new { resourceId, actionPrefix = "app.lifecycle", limit = 3 });

        Assert.Equal(expectedActions, result.GetProperty("entries").EnumerateArray()
            .Select(entry => entry.GetProperty("action").GetString()));
        var window = result.GetProperty("window");
        Assert.Equal(expectedActions.Length, window.GetProperty("returned").GetInt32());
        Assert.Equal(2, window.GetProperty("skippedInvalidRecords").GetInt32());
        Assert.True(window.GetProperty("truncated").GetBoolean());
        var warning = result.GetProperty("warning");
        Assert.Equal("audit_record_invalid", warning.GetProperty("code").GetString());
        Assert.True(Guid.TryParseExact(warning.GetProperty("diagnosticId").GetString(), "N", out _));
        Assert.DoesNotContain("private-audit-canary", result.GetRawText());
        Assert.DoesNotContain(paths.AuditLogPath, result.GetRawText());
    }

    [Fact]
    public async Task AuditSearchReportsUnreadableStorageWithoutDisclosingItsPath()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        var paths = harness.Services.GetRequiredService<CoreDataPaths>();
        Directory.CreateDirectory(paths.AuditLogPath);

        var error = ReadToolError(await CallAsync(client, admin, "tools/call",
            new { name = "search_audit", arguments = new { limit = 1, resourceId = "test-filter" } }));
        Assert.Equal("audit_read_failed", error.GetProperty("code").GetString());
        Assert.True(Guid.TryParseExact(error.GetProperty("diagnosticId").GetString(), "N", out _));
        Assert.DoesNotContain(paths.AuditLogPath, error.GetRawText());
    }

    [Fact]
    public async Task ReportsItsClampsRatherThanApplyingThemSilently()
    {
        // An over-large ask answered quietly looks identical to a host where that much simply did not
        // happen. Keeping those apart is the whole job of the window.
        await using var harness = await CoreHttpHarness.StartAsync();
        var audit = harness.Services.GetRequiredService<AuditStore>();
        var clock = harness.Services.GetRequiredService<IClock>();
        await audit.AppendAsync(Entry("app.lifecycle.stop", "com.example.notes", "succeeded", clock.UtcNow));
        await audit.AppendAsync(Entry("app.lifecycle.stop", "com.example.notes", "succeeded", clock.UtcNow));
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var clamped = await CallToolAsync(client, admin, "search_audit", new { rangeSeconds = 3_000_000_000L, limit = 9_999 });
        Assert.True(clamped.GetProperty("window").GetProperty("rangeClamped").GetBoolean());
        Assert.True(clamped.GetProperty("window").GetProperty("limitClamped").GetBoolean());

        // Both directions: a full page says so, an unfilled one does not. A flag that is always true
        // says nothing.
        var full = await CallToolAsync(client, admin, "search_audit", new { limit = 1 });
        Assert.True(full.GetProperty("window").GetProperty("truncated").GetBoolean());
        var partial = await CallToolAsync(client, admin, "search_audit", new { limit = 50 });
        Assert.False(partial.GetProperty("window").GetProperty("truncated").GetBoolean());
    }

    private static AuditRecord Entry(string action, string resourceId, string outcome, DateTimeOffset at)
        => new(
            Id: $"audit_{Guid.NewGuid():N}",
            Action: action,
            ResourceType: "app",
            ResourceId: resourceId,
            Outcome: outcome,
            ActorUserId: "user_admin",
            CreatedAt: at,
            Details: new Dictionary<string, string>(StringComparer.Ordinal));

    [Fact]
    public async Task EveryToolDeclaresWhatItIsOnTheWire()
    {
        // A client cannot know a tool's nature from the design — it reads `annotations`. A read tool
        // without `readOnlyHint: true` is uncallable by a gated unattended client (observed
        // 2026-08-20 with `codex exec`: every call came back "user cancelled"), and a mutation tool
        // *with* it would sail through every filter built on the hint — the connector's, the
        // facade's — as though it were safe. Both directions of the lie are asserted, on the wire,
        // because an attribute that stopped mapping to the payload would leave every other test green.
        //
        // Hosty already holds *apps* to this bar — `hosty mcp` refuses to export a tool that does not
        // declare itself — so Core failing to declare is Core exempting itself from its own contract.
        await using var harness = await CoreHttpHarness.StartAsync();
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        // plan_app_update is here too: it changes nothing, but it reaches the app's source and reports
        // what is available, which is not the "safe to call unattended" promise readOnlyHint makes.
        string[] mutations = ["decision_acknowledge", "decision_continuation", "decision_create", "decision_invalidate", "decision_resolve", "decision_withdraw", "workflow_complete", "workflow_pause", "workflow_resume", "app_create", "pr_resolve_review", "pr_commit", "pr_configure", "pr_push", "pr_publish", "pr_link", "pr_ready", "pr_merge", "pr_complete", "pr_corrective", "remote_connect", "remote_fetch", "remote_push_base", "get_workspace_commit_review", "merge_workspace_upstream", "history_export_create", "history_export_acknowledge", "history_export_revoke", "history_share_create", "history_share_revoke", "task_create", "task_edit", "task_action", "agent_run_cancel", "start_session", "environment_consumer_reconcile", "environment_consumer_register", "environment_consumer_release", "environment_api", "environment_create", "environment_finish", "environment_restart", "environment_setup", "environment_start", "environment_stop", "workspace_activation", "apply_app_dev_mode", "start_app", "stop_app", "restart_app", "restart_core", "plan_app_update", "apply_app_update", "plan_app_update_source", "apply_app_update_source", "apply_app_update_sources",
            "actions_rerun_failed", "repository_create", "prepare_workspace", "refresh_workspace", "commit_workspace", "merge_workspace_target", "abort_workspace_merge",
            "acquire_workspace_lease", "release_workspace_lease", "record_workspace_pull_requests", "rename_workspace", "delete_workspace",
            "workspace_progress_create", "workspace_progress_update", "workspace_progress_step", "workspace_progress_complete",
            "select_app_execution_target", "select_workspace_execution", "configure_workspace_runtime",
            "task_adopt", "task_bind_workspace", "task_delegate", "task_fail", "task_plan", "task_prepare_executor", "task_request_input", "task_result", "task_wait"];
        var tools = await CallAsync(client, admin, "tools/list", new { });
        foreach (var tool in tools.GetProperty("tools").EnumerateArray())
        {
            var name = tool.GetProperty("name").GetString()!;
            Assert.True(
                tool.TryGetProperty("annotations", out var annotations),
                $"{name} declares no annotations, so a client must assume it may mutate.");

            var readOnly = annotations.TryGetProperty("readOnlyHint", out var hint) && hint.GetBoolean();
            if (mutations.Contains(name))
            {
                Assert.False(readOnly, $"{name} mutates but claims readOnlyHint: true.");
            }
            else
            {
                Assert.True(readOnly, $"{name} does not declare readOnlyHint: true.");
            }
        }

        // Stopping interrupts an app's users; a filter keyed on destructiveHint must see that.
        var stop = tools.GetProperty("tools").EnumerateArray()
            .Single(tool => tool.GetProperty("name").GetString() == "stop_app");
        Assert.True(stop.GetProperty("annotations").GetProperty("destructiveHint").GetBoolean());

        // Applying an update stops and replaces the app, so it is destructive for the same reason —
        // while planning one is not, and a filter must be able to tell the halves of this pair apart.
        var apply = tools.GetProperty("tools").EnumerateArray()
            .Single(tool => tool.GetProperty("name").GetString() == "apply_app_update");
        Assert.True(apply.GetProperty("annotations").GetProperty("destructiveHint").GetBoolean());
        var plan = tools.GetProperty("tools").EnumerateArray()
            .Single(tool => tool.GetProperty("name").GetString() == "plan_app_update");
        Assert.False(plan.GetProperty("annotations").GetProperty("destructiveHint").GetBoolean());
    }

    [Fact]
    public async Task AnUnknownAppIdIsAnAnsweredError_NotAProtocolFailure()
    {
        // A model recovers from a tool result that explains itself; it cannot recover from a transport
        // error. get_app on a bogus id must come back as a normal result carrying guidance.
        await using var harness = await CoreHttpHarness.StartAsync();
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        var result = await CallToolAsync(client, admin, "get_app", new { appId = "com.example.ghost" });

        Assert.Contains("com.example.ghost", result.GetProperty("error").GetString());
        Assert.Contains("list_apps", result.GetProperty("error").GetString());
    }

    [Fact]
    public async Task BoundsTheLogTailRatherThanTrustingTheCaller()
    {
        // An agent asking for 100000 lines would blow its own context and Core's response budget. The
        // clamp is asserted through the echoed line budget, which is what the tool reports back.
        await using var harness = await CoreHttpHarness.StartAsync();
        var apps = harness.Services.GetRequiredService<AppRegistryStore>();
        await apps.UpsertAppAsync(CreateApp("com.example.notes"));
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        await InitializeAsync(client, admin);

        // The budget is echoed in the result whether or not the read itself succeeds, which is what
        // makes the clamp observable here: the seeded app has no runtime behind it, so the read fails
        // and the payload carries the reason alongside the budget it used.
        var huge = await CallToolAsync(client, admin, "tail_app_logs", new { appId = "com.example.notes", lines = 100_000 });
        Assert.Equal(500, huge.GetProperty("lines").GetInt32());
        Assert.Equal("com.example.notes", huge.GetProperty("appId").GetString());

        var negative = await CallToolAsync(client, admin, "tail_app_logs", new { appId = "com.example.notes", lines = -5 });
        Assert.Equal(1, negative.GetProperty("lines").GetInt32());

        var normal = await CallToolAsync(client, admin, "tail_app_logs", new { appId = "com.example.notes", lines = 20 });
        Assert.Equal(20, normal.GetProperty("lines").GetInt32());
    }

    [Fact]
    public async Task RejectsAnonymousAndNonAdminCallers()
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var member = await SeedSessionAsync(harness, "host.member", "user_2");
        using var client = harness.CreateClient();

        // A cold MCP client needs an OAuth challenge before it has any credential.
        using var anonymous = await PostAsync(client, credential: null, Envelope(1, "initialize", InitializeParams));
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        Assert.Contains("resource_metadata=", anonymous.Headers.WwwAuthenticate.ToString());
        Assert.Contains("/.well-known/oauth-protected-resource/api/mcp", anonymous.Headers.WwwAuthenticate.ToString());
        Assert.Contains("session_missing", await anonymous.Content.ReadAsStringAsync());

        // A bearer is CSRF-exempt, so this reaches the session check and gets the clean 401.
        using var badBearer = await PostAsync(client, "not-a-session", Envelope(1, "initialize", InitializeParams));
        Assert.Equal(HttpStatusCode.Unauthorized, badBearer.StatusCode);

        // A real, valid session that is simply not an admin: denied before the protocol handler runs,
        // so a non-admin never learns which apps exist.
        using var nonAdmin = await PostAsync(client, member, Envelope(1, "initialize", InitializeParams));
        Assert.Equal(HttpStatusCode.Forbidden, nonAdmin.StatusCode);

        using var deniedAudit = await PostAsync(client, member, Envelope(2, "tools/call",
            """{"name":"search_audit","arguments":{"limit":1}}"""));
        Assert.Equal(HttpStatusCode.Forbidden, deniedAudit.StatusCode);
        Assert.Contains("admin_required", await deniedAudit.Content.ReadAsStringAsync());
    }

    [Theory]
    [InlineData(null, HttpStatusCode.Forbidden)]
    [InlineData("wrong-csrf", HttpStatusCode.Forbidden)]
    [InlineData("test-csrf", HttpStatusCode.OK)]
    public async Task BrowserSessionStillRequiresMatchingCsrf(string? csrfHeader, HttpStatusCode expected)
    {
        await using var harness = await CoreHttpHarness.StartAsync();
        var admin = await SeedSessionAsync(harness, "host.admin");
        using var client = harness.CreateClient();
        client.DefaultRequestHeaders.Add("Cookie", $"hosty_session={admin}; hosty_csrf=test-csrf");
        if (csrfHeader is not null)
            client.DefaultRequestHeaders.Add(CoreSessionAuthorization.CsrfHeaderName, csrfHeader);

        using var response = await PostAsync(client, credential: null, Envelope(1, "initialize", InitializeParams));

        Assert.Equal(expected, response.StatusCode);
        Assert.Empty(response.Headers.WwwAuthenticate);
        if (expected == HttpStatusCode.Forbidden)
            Assert.Contains("csrf_invalid", await response.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task IsVisibleToTheEndpointAuthorizationSweep()
    {
        // The A4 guardrail enumerates the live endpoint table and probes every /api route anonymously.
        // It can only cover MCP if MapMcp registers routable endpoints under the group prefix — if the
        // SDK ever mapped them some other way, the sweep would silently stop covering this route while
        // still passing. Asserted here so that regression is loud.
        await using var harness = await CoreHttpHarness.StartAsync();
        var patterns = harness.Services.GetRequiredService<EndpointDataSource>().Endpoints
            .OfType<RouteEndpoint>()
            .Select(endpoint => endpoint.RoutePattern.RawText ?? "")
            .Where(pattern => pattern.StartsWith("/api/mcp", StringComparison.Ordinal))
            .ToArray();

        Assert.NotEmpty(patterns);
    }

    private const string InitializeParams =
        """{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"hosty-tests","version":"1.0.0"}}""";

    // Runs the MCP handshake through real requests rather than reaching into the server, so the
    // transport is proven and not just the tool methods.
    //
    // The endpoint is stateless (the SDK's default since the 2026-07-28 revision removed
    // Mcp-Session-Id): every POST is self-contained, no session is negotiated, and there is no
    // long-lived stream. That suits read-only tools — nothing here needs a server-to-client request —
    // and it means the SSE lifetime concerns Core's event stream had do not arise.
    private static async Task InitializeAsync(HttpClient client, string credential)
    {
        using var response = await PostAsync(client, credential, Envelope(1, "initialize", InitializeParams));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.False(response.Headers.Contains("Mcp-Session-Id"), "Expected a stateless endpoint.");

        var result = ReadJsonRpcResult(await response.Content.ReadAsStringAsync());
        Assert.False(string.IsNullOrWhiteSpace(result.GetProperty("protocolVersion").GetString()));
        Assert.True(result.GetProperty("capabilities").TryGetProperty("tools", out _), "Server did not advertise tools.");
    }

    private static async Task<JsonElement> CallAsync(
        HttpClient client,
        string credential,
        string method,
        object parameters)
    {
        var payload = Envelope(2, method, JsonSerializer.Serialize(parameters));
        using var response = await PostAsync(client, credential, payload);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return ReadJsonRpcResult(await response.Content.ReadAsStringAsync());
    }

    // Calls a tool and parses the JSON payload out of its text content. The tools serialize their
    // result through Core's source-generated context, so this asserts the shape an agent actually sees.
    private static async Task<JsonElement> CallToolAsync(
        HttpClient client,
        string credential,
        string name,
        object arguments)
    {
        var result = await CallAsync(client, credential, "tools/call", new { name, arguments });
        Assert.False(
            result.TryGetProperty("isError", out var isError) && isError.GetBoolean(),
            $"Tool '{name}' reported an error: {result}");
        var text = result.GetProperty("content").EnumerateArray().First().GetProperty("text").GetString()!;
        return JsonDocument.Parse(text).RootElement.Clone();
    }

    private static string Envelope(int id, string method, string parameters)
        => $$"""{"jsonrpc":"2.0","id":{{id}},"method":"{{method}}","params":{{parameters}}}""";

    private static async Task<HttpResponseMessage> PostAsync(
        HttpClient client,
        string? credential,
        string body)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/mcp");
        // Streamable HTTP lets the server answer with either a JSON body or an SSE stream, and it
        // refuses a client that has not said it accepts both.
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        if (credential is not null)
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        }

        request.Content = new StringContent(body, Encoding.UTF8, "application/json");
        return await client.SendAsync(request);
    }

    // Accepts either transport shape: a bare JSON-RPC object, or an SSE frame carrying one.
    private static JsonElement ReadJsonRpcResult(string body)
    {
        var json = body.TrimStart().StartsWith('{')
            ? body
            : body.Split('\n')
                .Select(line => line.Trim())
                .First(line => line.StartsWith("data:", StringComparison.Ordinal))["data:".Length..];

        var envelope = JsonDocument.Parse(json).RootElement;
        Assert.False(
            envelope.TryGetProperty("error", out var error),
            $"JSON-RPC error: {error}");
        return envelope.GetProperty("result").Clone();
    }

    private static async Task<string> SeedSessionAsync(CoreHttpHarness harness, string role, string userId = "user_1")
    {
        var users = harness.Services.GetRequiredService<UserDirectoryStore>();
        var now = harness.Services.GetRequiredService<IClock>().UtcNow;
        var user = new HostUserRecord(userId, $"{userId}@example.test", userId, role, false, now, now);
        var session = new AuthSessionRecord($"session_{userId}", userId, now, now.AddHours(1), null, now);
        await users.WriteAsync(new UserDirectoryState(1, [user], [], [], [session]));
        return session.Id;
    }

    private static AppRecord CreateApp(
        string id,
        string runtimeState = "stopped",
        bool system = false,
        string? lastError = null)
        => new(
            Id: id,
            DisplayName: "App",
            Description: "An app",
            Version: "1.0.0",
            Kind: "runtime",
            System: system,
            Source: "installed",
            ManifestPath: $"apps/{id}/manifest.json",
            ManifestUrl: null,
            SelectedRuntime: "docker",
            OperationStatus: "installed",
            RuntimeState: runtimeState,
            LastOperation: null,
            LastError: lastError,
            Capabilities: ["open"],
            Settings: new Dictionary<string, AppSettingValue>(),
            StorageMappings: [],
            Dependencies: [],
            Endpoints: [],
            InstalledAt: DateTimeOffset.UtcNow,
            UpdatedAt: DateTimeOffset.UtcNow);
}
