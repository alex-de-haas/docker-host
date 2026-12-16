namespace Haas.Hosty.Cli.Commands;

using System.Text.Json;
using System.Text.Json.Serialization;
using Haas.Hosty.Cli.Configuration;
using Spectre.Console;

internal sealed partial class AppsCommand(CommandContext context)
{
    [JsonSourceGenerationOptions(
        PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        NumberHandling = JsonNumberHandling.AllowReadingFromString)]
    [JsonSerializable(typeof(AppUpdateSourcePlanRequest))]
[JsonSerializable(typeof(AppUpdateSourceApplyRequest))]
[JsonSerializable(typeof(AppUpdateSourceBatchItem))]
[JsonSerializable(typeof(AppUpdateSourceBatchRequest))]
    [JsonSerializable(typeof(AppDevelopmentGuideResponse))]
    [JsonSerializable(typeof(AppDevRequest))]
    [JsonSerializable(typeof(AppExecutionTargetRequest))]
    [JsonSerializable(typeof(JsonElement))]
    [JsonSerializable(typeof(AppsResponse))]
    [JsonSerializable(typeof(AppHealthSummary))]
    [JsonSerializable(typeof(AppServiceHealthSummary))]
    [JsonSerializable(typeof(AppInstallRequest))]
    [JsonSerializable(typeof(AppInstallPlanRequest))]
    [JsonSerializable(typeof(AppInstallPlan))]
    [JsonSerializable(typeof(AppAutostartRequest))]
    [JsonSerializable(typeof(AppUpdatePlanRequest))]
    [JsonSerializable(typeof(AppUpdateApplyRequest))]
    [JsonSerializable(typeof(AppRemoveRequest))]
    [JsonSerializable(typeof(AppRuntimeSwitchPlanRequest))]
    [JsonSerializable(typeof(AppRuntimeSwitchApplyRequest))]
    [JsonSerializable(typeof(AppManualBackupRequest))]
    [JsonSerializable(typeof(AppMountsRequest))]
    [JsonSerializable(typeof(AppRestoreBackupRequest))]
    [JsonSerializable(typeof(AppLifecycleResponse))]
    [JsonSerializable(typeof(AppUpdatePlan))]
    [JsonSerializable(typeof(AppRuntimeSwitchPlan))]
    [JsonSerializable(typeof(AppBackupsResponse))]
    [JsonSerializable(typeof(AppBackupResponse))]
    [JsonSerializable(typeof(AppBackupDeleteResponse))]
    [JsonSerializable(typeof(AppBackupCleanupPlan))]
    [JsonSerializable(typeof(AppBackupCleanupApplyRequest))]
    [JsonSerializable(typeof(AppBackupCleanupApplyResponse))]
    [JsonSerializable(typeof(AppLogsResponse))]
    [JsonSerializable(typeof(AppRuntimeHealthResponse))]
    [JsonSerializable(typeof(AppSourceResolveRequest))]
    [JsonSerializable(typeof(AppSourceOverrideRequest))]
    [JsonSerializable(typeof(AppSourceResponse))]
    [JsonSerializable(typeof(AppIdentityIssueRequest))]
    [JsonSerializable(typeof(AppIdentityIssueResponse))]
    [JsonSerializable(typeof(AppOpenLinkRequest))]
    [JsonSerializable(typeof(AppOpenLinkResponse))]
    internal partial class AppsJsonContext : JsonSerializerContext;

    public async Task<int> ExecuteAsync(string[] args)
    {
        if (args.Length == 0 || args is ["--help"] or ["-h"] or ["help"])
        {
            context.Console.WriteLine(Usage);
            return 0;
        }

        return args[0] switch
        {
            "guide" => await GuideAsync(args[1..]),
            "update-source" => await UpdateSourceAsync(args[1..]),
            "execution-targets" => await ExecutionTargetAsync(args[1..], "list"),
            "select-target" => await ExecutionTargetAsync(args[1..], "select"),
            "execution-selection" => await ExecutionTargetAsync(args[1..], "status"),
            "list" => await ListAsync(args[1..]),
            "install" => await InstallAsync(args[1..]),
            "autostart" => await AutostartAsync(args[1..]),
            "start" => await LifecycleActionAsync("start", args[1..]),
            "stop" => await LifecycleActionAsync("stop", args[1..]),
            "restart" => await LifecycleActionAsync("restart", args[1..]),
            "update-plan" => await UpdatePlanAsync(args[1..]),
            "update" => await UpdateAsync(args[1..]),
            "switch-runtime-plan" => await SwitchRuntimePlanAsync(args[1..]),
            "dev-status" => await DevModeAsync(args[1..], "status"),
            "dev-plan" => await DevModeAsync(args[1..], "plan"),
            "dev-apply" => await DevModeAsync(args[1..], "apply"),
            "switch-runtime" => await SwitchRuntimeAsync(args[1..]),
            "remove" => await RemoveAsync(args[1..]),
            "backup" => await BackupAsync(args[1..]),
            "backups" => await BackupsAsync(args[1..]),
            "mounts" => await MountsAsync(args[1..]),
            "restore" => await RestoreAsync(args[1..]),
            "logs" => await LogsAsync(args[1..]),
            "health" => await HealthAsync(args[1..]),
            "source" => await SourceAsync(args[1..]),
            "source-resolve" => await SourceResolveAsync(args[1..]),
            "source-override" => await SourceOverrideAsync(args[1..]),
            "source-clear-override" => await SourceClearOverrideAsync(args[1..]),
            "identity" => await IdentityAsync(args[1..]),
            "open" => await OpenAsync(args[1..]),
            _ => throw new CommandUsageException($"Unknown apps command '{args[0]}'.", Usage),
        };
    }

    internal sealed record GuideTopic(string Id, string Title);
    internal sealed record AppDevelopmentGuideResponse(string Revision, string Text, string CoreVersion,
        string ManifestSchema, string Topic, IReadOnlyList<GuideTopic> Topics);

    private async Task<int> GuideAsync(string[] args)
    {
        string? topic = null;
        var format = "text";
        for (var index = 0; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--topic": topic = RequireOptionValue(args, ref index, "--topic"); break;
                case "--format": format = RequireOptionValue(args, ref index, "--format"); break;
                default: throw new CommandUsageException($"Unknown apps guide argument '{args[index]}'.", Usage);
            }
        }
        if (format is not "text" and not "json")
            throw new CommandUsageException("apps guide --format must be text or json.", Usage);
        using var core = await OpenCoreAsync();
        var result = await core.GetAsync<AppDevelopmentGuideResponse>("apps/development-guide" +
            (topic is null ? "" : "?topic=" + Uri.EscapeDataString(topic)));
        if (result is null)
        {
            context.Error.WriteLine("Hosty Core returned an empty development guide.");
            return 1;
        }
        var output = context.Console.Profile.Out.Writer;
        if (format == "json") output.WriteLine(CliJson.Serialize(result));
        else
        {
            output.WriteLine($"Core {result.CoreVersion} | Guide {result.Revision} | Manifest {result.ManifestSchema} | Topic {result.Topic}");
            output.WriteLine(result.Text);
            output.WriteLine("Topics: " + string.Join(", ", result.Topics.Select(t => t.Id + " (" + t.Title + ")")));
        }
        return 0;
    }

    private async Task<int> ListAsync(string[] args)
    {
        if (args.Length > 0)
        {
            throw new CommandUsageException("apps list does not accept arguments.", Usage);
        }

        using var core = await OpenCoreAsync();
        var response = await core.GetAsync<AppsResponse>("apps");
        RenderApps(response?.Apps ?? []);
        return 0;
    }

    private async Task<int> InstallAsync(string[] args)
    {
        var options = ParseInstallOptions(args);
        using var core = await OpenCoreAsync();
        // Plan first, then apply the plan by id: Core installs exactly the manifest bytes the plan
        // fetched, so a source that changes between the two requests cannot swap what gets installed.
        // Same two-step contract the update flow already uses.
        var plan = await core.PostAsync<AppInstallPlan>("apps/install/plan", new AppInstallPlanRequest(
            ManifestPath: options.ManifestPath,
            SelectedRuntime: options.SelectedRuntime,
            System: options.System,
            Autostart: options.Autostart));
        if (plan?.PlanId is null)
        {
            context.Error.MarkupLine("[red]Hosty Core returned no install plan.[/]");
            return 1;
        }

        var response = await core.PostAsync<AppLifecycleResponse>("apps/install", new AppInstallRequest(
            ManifestPath: options.ManifestPath,
            SelectedRuntime: options.SelectedRuntime,
            System: options.System,
            Autostart: options.Autostart,
            PlanId: plan.PlanId));
        RenderLifecycle(response);
        return 0;
    }

    private async Task<int> AutostartAsync(string[] args)
    {
        var options = ParseAutostartOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppLifecycleResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/autostart",
            new AppAutostartRequest(options.Autostart));
        RenderLifecycle(response);
        return 0;
    }

    private async Task<int> LifecycleActionAsync(string action, string[] args)
    {
        var appId = RequireSingleAppId(args, $"apps {action}");
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppLifecycleResponse>($"apps/{Uri.EscapeDataString(appId)}/{action}");
        RenderLifecycle(response);
        return 0;
    }

    private async Task<int> UpdatePlanAsync(string[] args)
    {
        var options = ParseUpdateOptions(args, requirePlanDigest: false);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppUpdatePlan>($"apps/{Uri.EscapeDataString(options.AppId)}/update/plan", new AppUpdatePlanRequest(
            ManifestPath: options.ManifestPath,
            SelectedRuntime: options.SelectedRuntime));
        if (response is null)
        {
            context.Error.MarkupLine("[red]Hosty Core returned no update plan.[/]");
            return 1;
        }

        RenderUpdatePlan(response);
        return response.Error is null ? 0 : 1;
    }

    private async Task<int> UpdateAsync(string[] args)
    {
        var options = ParseUpdateOptions(args, requirePlanDigest: true);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppLifecycleResponse>($"apps/{Uri.EscapeDataString(options.AppId)}/update", new AppUpdateApplyRequest(
            PlanDigest: options.PlanDigest!,
            ManifestPath: options.ManifestPath,
            SelectedRuntime: options.SelectedRuntime));
        RenderLifecycle(response);
        return 0;
    }

    internal sealed record AppDevRequest(string RequestId, string Action, string? TargetRuntime = null,
        string? WorktreeId = null, string? PlanDigest = null, bool AcceptDataChanges = false);

    private async Task<int> DevModeAsync(string[] args, string kind)
    {
        if (args.Length == 0) throw new CommandUsageException("Supply an app id.", Usage);
        string? requestId = null, action = null, runtime = null, tree = null, digest = null;
        var acceptData = false;
        for (var i = 1; i < args.Length; i++)
            switch (args[i])
            {
                case "--request-id": requestId = RequireOptionValue(args, ref i, "--request-id"); break;
                case "--action": action = RequireOptionValue(args, ref i, "--action"); break;
                case "--runtime": runtime = RequireOptionValue(args, ref i, "--runtime"); break;
                case "--worktree": tree = RequireOptionValue(args, ref i, "--worktree"); break;
                case "--plan-digest": digest = RequireOptionValue(args, ref i, "--plan-digest"); break;
                case "--accept-data-changes": acceptData = true; break;
                default: throw new CommandUsageException($"Unknown dev-mode argument '{args[i]}'.", Usage);
            }
        if (kind != "status" && (!Guid.TryParseExact(requestId, "D", out _) || action is not ("enter" or "return" or "restart") || kind == "apply" && string.IsNullOrEmpty(digest)))
            throw new CommandUsageException("Supply --action and a stable UUID --request-id; apply also needs the reviewed --plan-digest. Preserve all arguments after uncertainty.", Usage);
        using var core = await OpenCoreAsync();
        var route = $"apps/{Uri.EscapeDataString(args[0])}/dev-mode";
        var result = kind == "status" ? await core.GetAsync<JsonElement>(route) :
            await core.PostAsync<JsonElement>(route + "/" + kind, new AppDevRequest(requestId!, action!, runtime, tree, digest, acceptData));
        context.Console.Profile.Out.Writer.WriteLine(result.GetRawText());
        return 0;
    }

    private async Task<int> SwitchRuntimePlanAsync(string[] args)
    {
        var options = ParseSwitchRuntimeOptions(args, requirePlanDigest: false);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppRuntimeSwitchPlan>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/switch-runtime/plan",
            new AppRuntimeSwitchPlanRequest(options.TargetRuntime));
        RenderRuntimeSwitchPlan(response);
        return 0;
    }

    private async Task<int> SwitchRuntimeAsync(string[] args)
    {
        var options = ParseSwitchRuntimeOptions(args, requirePlanDigest: true);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppLifecycleResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/switch-runtime",
            new AppRuntimeSwitchApplyRequest(options.TargetRuntime, options.PlanDigest!));
        RenderLifecycle(response);
        return 0;
    }

    private async Task<int> RemoveAsync(string[] args)
    {
        var options = ParseRemoveOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppLifecycleResponse>($"apps/{Uri.EscapeDataString(options.AppId)}/remove", new AppRemoveRequest(
            DeleteRuntimeState: options.DeleteRuntimeState,
            DeleteData: options.DeleteData,
            DeleteBackups: options.DeleteBackups,
            DeleteSource: options.DeleteSource,
            IgnoreRuntimeErrors: options.IgnoreRuntimeErrors));
        RenderLifecycle(response);
        return 0;
    }

    private async Task<int> BackupAsync(string[] args)
    {
        if (args is ["delete", ..])
        {
            return await DeleteBackupAsync(args[1..]);
        }

        var options = ParseBackupOptions(args);
        using var core = await OpenCoreAsync();

        // Core briefly stops a running app while copying its data so the snapshot is consistent,
        // then restarts it. Warn first so the short downtime is not a surprise. This pre-flight
        // probe is best-effort: a slow/unavailable app list must never block the backup itself,
        // so any failure (incl. the shorter probe timeout) is swallowed and the warning skipped.
        try
        {
            var apps = await core.GetAsync<AppsResponse>("apps");
            var app = (apps?.Apps ?? []).FirstOrDefault(candidate => string.Equals(candidate.Id, options.AppId, StringComparison.Ordinal));
            if (app is not null && string.Equals(app.RuntimeState, "running", StringComparison.Ordinal))
            {
                context.Console.MarkupLine("[yellow]Note:[/] the app will be briefly stopped while its data is backed up, then restarted.");
            }
        }
        catch (Exception ex) when (ex is CoreControlException or HttpRequestException or IOException or TaskCanceledException or System.Text.Json.JsonException)
        {
            // Ignore: the warning is optional and must not prevent the backup.
        }

        var response = await core.PostAsync<AppBackupResponse>($"apps/{Uri.EscapeDataString(options.AppId)}/backups", new AppManualBackupRequest(options.Reason));
        RenderBackup(response?.Backup);
        return 0;
    }

    private async Task<int> BackupsAsync(string[] args)
    {
        if (args is ["prune-plan", ..])
        {
            return await BackupCleanupPlanAsync(args[1..]);
        }

        if (args is ["prune", ..])
        {
            return await BackupCleanupAsync(args[1..]);
        }

        var appId = RequireSingleAppId(args, "apps backups");
        using var core = await OpenCoreAsync();
        var response = await core.GetAsync<AppBackupsResponse>($"apps/{Uri.EscapeDataString(appId)}/backups");
        RenderBackups(response?.Backups ?? []);
        return 0;
    }

    private async Task<int> MountsAsync(string[] args)
    {
        if (args is ["set", ..])
        {
            return await MountsSetAsync(args[1..]);
        }

        if (args is ["clear", ..])
        {
            return await MountsClearAsync(args[1..]);
        }

        var appId = RequireSingleAppId(args, "apps mounts");
        using var core = await OpenCoreAsync();
        var response = await core.GetAsync<AppsResponse>("apps");
        var app = (response?.Apps ?? []).FirstOrDefault(candidate => string.Equals(candidate.Id, appId, StringComparison.Ordinal));
        if (app is null)
        {
            context.Error.MarkupLine($"[yellow]App not found:[/] {Markup.Escape(appId)}");
            return 1;
        }

        RenderMounts(app);
        return 0;
    }

    private async Task<int> MountsSetAsync(string[] args)
    {
        var options = ParseMountsSetOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppLifecycleResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/mounts",
            new AppMountsRequest(options.Bindings));
        RenderMountsResult(response);
        return 0;
    }

    private async Task<int> MountsClearAsync(string[] args)
    {
        var appId = RequireSingleAppId(args, "apps mounts clear");
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppLifecycleResponse>(
            $"apps/{Uri.EscapeDataString(appId)}/mounts",
            new AppMountsRequest([]));
        RenderMountsResult(response);
        return 0;
    }

    private async Task<int> RestoreAsync(string[] args)
    {
        var options = ParseRestoreOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppBackupResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/backups/{Uri.EscapeDataString(options.BackupId)}/restore",
            new AppRestoreBackupRequest(options.CreatePreRestoreBackup));
        RenderBackup(response?.Backup);
        return 0;
    }

    private async Task<int> DeleteBackupAsync(string[] args)
    {
        var options = ParseDeleteBackupOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.DeleteAsync<AppBackupDeleteResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/backups/{Uri.EscapeDataString(options.BackupId)}");
        if (response?.Deleted == true)
        {
            context.Console.MarkupLine($"[green]Deleted backup:[/] {Markup.Escape(options.BackupId)}");
            return 0;
        }

        context.Error.MarkupLine($"[yellow]Backup not found:[/] {Markup.Escape(options.BackupId)}");
        return 1;
    }

    private async Task<int> BackupCleanupPlanAsync(string[] args)
    {
        var options = ParseBackupCleanupPlanOptions(args, "backups prune-plan");
        using var core = await OpenCoreAsync();
        var response = await core.GetAsync<AppBackupCleanupPlan>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/backups/cleanup/plan");
        RenderBackupCleanupPlan(response, options.Format);
        return 0;
    }

    private async Task<int> BackupCleanupAsync(string[] args)
    {
        var options = ParseBackupCleanupOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppBackupCleanupApplyResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/backups/cleanup",
            new AppBackupCleanupApplyRequest(options.PlanDigest));
        RenderBackupCleanupResult(response, options.Format);
        return 0;
    }

    private async Task<int> LogsAsync(string[] args)
    {
        var options = ParseLogsOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.GetAsync<AppLogsResponse>($"apps/{Uri.EscapeDataString(options.AppId)}/logs?tail={options.Tail}");
        context.Console.WriteLine(response?.Text ?? "");
        return 0;
    }

    private async Task<int> HealthAsync(string[] args)
    {
        var options = ParseSourceOptions(args, "health");
        using var core = await OpenCoreAsync();
        var response = await core.GetAsync<AppRuntimeHealthResponse>($"apps/{Uri.EscapeDataString(options.AppId)}/health");
        RenderHealth(response, options.Format);
        return 0;
    }

    private async Task<int> SourceAsync(string[] args)
    {
        var options = ParseSourceOptions(args, "source");
        using var core = await OpenCoreAsync();
        var response = await core.GetAsync<AppSourceResponse>($"apps/{Uri.EscapeDataString(options.AppId)}/source");
        RenderSource(response, options.Format);
        return 0;
    }

    private async Task<int> SourceResolveAsync(string[] args)
    {
        var options = ParseSourceResolveOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppSourceResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/source/resolve",
            new AppSourceResolveRequest(options.Branch, options.Tag, options.Commit, options.Fetch));
        RenderSource(response, options.Format);
        return 0;
    }

    private async Task<int> SourceOverrideAsync(string[] args)
    {
        var options = ParseSourceOverrideOptions(args, context.Environment);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppSourceResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/source/override",
            new AppSourceOverrideRequest(options.Path, options.Commit));
        RenderSource(response, options.Format);
        return 0;
    }

    private async Task<int> SourceClearOverrideAsync(string[] args)
    {
        var options = ParseSourceOptions(args, "source-clear-override");
        using var core = await OpenCoreAsync();
        var response = await core.DeleteAsync<AppSourceResponse>($"apps/{Uri.EscapeDataString(options.AppId)}/source/override");
        RenderSource(response, options.Format);
        return 0;
    }

    private async Task<int> IdentityAsync(string[] args)
    {
        var options = ParseIdentityOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppIdentityIssueResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/identity",
            new AppIdentityIssueRequest(options.User));
        if (response is null)
        {
            context.Error.MarkupLine("[red]Hosty Core returned an empty identity response.[/]");
            return 1;
        }

        RenderIdentity(response, options.Format);
        return 0;
    }

    private async Task<int> OpenAsync(string[] args)
    {
        var options = ParseOpenOptions(args);
        using var core = await OpenCoreAsync();
        var response = await core.PostAsync<AppOpenLinkResponse>(
            $"apps/{Uri.EscapeDataString(options.AppId)}/open-link",
            new AppOpenLinkRequest(options.Mode, options.RedirectUri));
        if (response is null)
        {
            context.Error.MarkupLine("[red]Hosty Core returned an empty open-link response.[/]");
            return 1;
        }

        // Links and JSON are machine-readable output; terminal layout must not wrap them.
        context.Console.Profile.Out.Writer.WriteLine(
            options.Format == "json" ? CliJson.Serialize(response) : response.Url);

        return 0;
    }

    private async Task<CoreControlClient> OpenCoreAsync()
    {
        var core = await CoreControlClient.TryCreateAsync(context);
        if (core is null)
        {
            throw new CoreNotRunningException();
        }

        return core;
    }

    private void RenderApps(IReadOnlyList<AppSummary> apps)
    {
        if (apps.Count == 0)
        {
            context.Console.MarkupLine("[grey]No apps installed.[/]");
            return;
        }

        var table = ConsoleUi.CreateTable("App", "Version", "Runtime", "Autostart", "State", "Status");
        foreach (var app in apps)
        {
            table.AddRow(
                Markup.Escape(app.Id),
                Markup.Escape(app.Version),
                Markup.Escape(app.SelectedRuntime ?? ""),
                ConsoleUi.Enabled(app.Autostart),
                ConsoleUi.StateWithHealth(app.RuntimeState, app.Health?.Status),
                ConsoleUi.State(app.OperationStatus));
        }

        context.Console.Write(table);
    }

    private void RenderLifecycle(AppLifecycleResponse? response)
    {
        if (response?.App is null)
        {
            context.Console.MarkupLine($"[green]{Markup.Escape(response?.Status ?? "ok")}[/]");
            return;
        }

        context.Console.MarkupLine($"[green]{Markup.Escape(response.Status)}:[/] {Markup.Escape(response.App.Id)}");
        context.Console.MarkupLine($"[grey]Runtime:[/] {Markup.Escape(response.App.SelectedRuntime ?? "none")} / {Markup.Escape(response.App.RuntimeState)}");
        context.Console.MarkupLine($"[grey]Autostart:[/] {(response.App.Autostart ? "enabled" : "disabled")}");
        if (!string.IsNullOrWhiteSpace(response.App.LastError))
            context.Console.MarkupLine($"[yellow]{Markup.Escape(response.App.LastError)}[/]");
        if (response.Backup is not null)
        {
            context.Console.MarkupLine($"[grey]Backup:[/] {Markup.Escape(response.Backup.BackupId)}");
        }
    }

    private void RenderUpdatePlan(AppUpdatePlan? plan)
    {
        if (plan is null)
        {
            context.Console.MarkupLine("[yellow]No update plan returned.[/]");
            return;
        }

        if (plan.Error is not null)
        {
            context.Error.MarkupLine($"[red]Update unavailable ({Markup.Escape(plan.ErrorCode ?? "update_not_ready")}):[/] {Markup.Escape(plan.Error)}");
            return;
        }
        var table = ConsoleUi.CreateDetail()
            .Field("App", Markup.Escape(plan.AppId))
            .Field("Version", Markup.Escape($"{plan.CurrentVersion} -> {plan.TargetVersion}"))
            .Field("Runtime", Markup.Escape($"{plan.CurrentRuntime ?? "none"} -> {plan.TargetRuntime}"))
            .Field("Pre-update backup", plan.WillCreatePreUpdateBackup ? Markup.Escape(BackupCoverageLabel(plan.BackupCoverage)) : ConsoleUi.Enabled(false))
            .Field("Manifest digest", Markup.Escape(plan.ManifestDigest))
            .Field("Plan digest", Markup.Escape(plan.PlanDigest));
        foreach (var move in plan.StorageMigration ?? [])
        {
            var size = move.LogicalBytes is null ? "" : $", {move.LogicalBytes:N0} bytes";
            var staging = move.TemporaryBytes is null ? "" : $", {move.TemporaryBytes:N0} temporary bytes";
            table.Field("Storage migration", Markup.Escape($"{move.From} -> {move.To} ({move.State}{size}{staging}) {move.Reason}".TrimEnd()));
        }
        if (BackupCoverageLabel(plan.BackupCoverage) != BackupCoverageLabel(plan.TargetBackupCoverage))
            table.Field("Backup coverage after update", Markup.Escape(BackupCoverageLabel(plan.TargetBackupCoverage)));
        context.Console.Write(table);
        if (plan.SourceConfigured == false)
        {
            context.Console.MarkupLine(
                "[yellow]Source not configured: Core compared the app with its own installed copy, so it " +
                "cannot detect newer versions. Re-run with --manifest <url-or-path>; applying an update " +
                "from a URL records it for later checks. A source runtime can also use " +
                "`apps source-override <app-id> --path <folder>`.[/]");
        }
    }

    private void RenderRuntimeSwitchPlan(AppRuntimeSwitchPlan? plan)
    {
        if (plan is null)
        {
            context.Console.MarkupLine("[yellow]No runtime switch plan returned.[/]");
            return;
        }

        var table = ConsoleUi.CreateDetail()
            .Field("App", Markup.Escape(plan.AppId))
            .Field("Runtime", Markup.Escape($"{plan.CurrentRuntime ?? "none"} -> {plan.TargetRuntime}"))
            .Field("Runtime type", Markup.Escape(plan.TargetRuntimeType))
            .Field("Automatic backup", plan.AutomaticBackup ? Markup.Escape(BackupCoverageLabel(plan.BackupCoverage)) : ConsoleUi.Enabled(false));
        if (plan.Changes.Count > 0)
        {
            table.Field("Changes", Markup.Escape(string.Join(Environment.NewLine, plan.Changes)));
        }

        table.Field("Plan digest", Markup.Escape(plan.PlanDigest));
        context.Console.Write(table);
    }

    private static string BackupCoverageLabel(BackupCoverage? coverage)
        => coverage?.Mode == "groups" ? string.Join(", ", new[] { "Unclassified primary data" }.Concat((coverage.Groups ?? []).Where(g => g.Backup == "include").Select(g => g.Id)))
            : coverage is { Mode: "settings-only" } ? $"Settings only ({string.Join(", ", coverage.Files)})" : "Primary data";

    private void RenderBackup(AppBackupRecord? backup)
    {
        if (backup is null)
        {
            context.Console.MarkupLine("[yellow]No app data directory exists; backup was not created or restored.[/]");
            return;
        }

        context.Console.MarkupLine($"[green]Backup:[/] {Markup.Escape(backup.BackupId)}");
        context.Console.MarkupLine($"[grey]Reason:[/] {Markup.Escape(backup.Reason)}");
        context.Console.MarkupLine($"[grey]Archive:[/] {Markup.Escape(backup.ArchivePath)}");
        context.Console.MarkupLine($"[grey]Coverage:[/] {Markup.Escape(BackupCoverageLabel(backup.Coverage))}");
    }

    private void RenderBackups(IReadOnlyList<AppBackupRecord> backups)
    {
        if (backups.Count == 0)
        {
            context.Console.MarkupLine("[grey]No backups found.[/]");
            return;
        }

        var table = ConsoleUi.CreateTable("Backup", "Reason", "Coverage", "Created", "Size", "Retention");
        foreach (var backup in backups)
        {
            table.AddRow(
                Markup.Escape(backup.BackupId),
                Markup.Escape(backup.Reason),
                Markup.Escape(BackupCoverageLabel(backup.Coverage)),
                Markup.Escape(backup.CreatedAt.ToString("u")),
                ConsoleUi.Bytes(backup.ArchiveSize),
                Markup.Escape(backup.Retention?.Reason ?? ""));
        }

        context.Console.Write(table);
    }

    private void RenderMountsResult(AppLifecycleResponse? response)
    {
        if (response?.App is null)
        {
            context.Console.MarkupLine($"[green]{Markup.Escape(response?.Status ?? "ok")}[/]");
            return;
        }

        context.Console.MarkupLine($"[green]{Markup.Escape(response.Status)}:[/] {Markup.Escape(response.App.Id)}");
        RenderMounts(response.App);
    }

    private void RenderMounts(AppSummary app)
    {
        var mounts = app.Mounts ?? [];
        if (mounts.Count == 0)
        {
            context.Console.MarkupLine("[grey]This app declares no external mounts.[/]");
            return;
        }

        foreach (var slot in mounts)
        {
            var flags = new List<string> { slot.Mode };
            if (slot.Multiple)
            {
                flags.Add("multiple");
            }

            if (slot.Required)
            {
                flags.Add("required");
            }

            if (!string.IsNullOrWhiteSpace(slot.Service))
            {
                flags.Add($"service={slot.Service}");
            }

            context.Console.MarkupLine($"[grey]Slot:[/] {Markup.Escape(slot.Key)} [grey]({Markup.Escape(string.Join(", ", flags))})[/]");
            if (slot.Bindings.Count == 0)
            {
                context.Console.MarkupLine("  [grey]no host paths configured[/]");
                continue;
            }

            var table = ConsoleUi.CreateTable("Label", "Source", "Host path", "Container path");
            foreach (var binding in slot.Bindings)
            {
                var source = string.Equals(binding.Source, "global", StringComparison.Ordinal)
                    ? $"global:{binding.GlobalMountName}"
                    : "local";
                table.AddRow(
                    Markup.Escape(binding.Label),
                    Markup.Escape(source),
                    Markup.Escape(binding.HostPath),
                    Markup.Escape(binding.ContainerPath));
            }

            context.Console.Write(table);
        }
    }

    private void RenderBackupCleanupPlan(AppBackupCleanupPlan? plan, string format)
    {
        if (format == "json")
        {
            context.Console.WriteLine(CliJson.Serialize(plan));
            return;
        }

        if (format != "table")
        {
            throw new CommandUsageException("apps backups prune-plan --format must be table or json.", Usage);
        }

        if (plan is null)
        {
            context.Console.MarkupLine("[yellow]No backup cleanup plan returned.[/]");
            return;
        }

        context.Console.MarkupLine($"[grey]Plan digest:[/] {Markup.Escape(plan.PlanDigest)}");
        RenderBackupCleanupCandidates(plan.Candidates, "Candidates");
    }

    private void RenderBackupCleanupResult(AppBackupCleanupApplyResponse? response, string format)
    {
        if (format == "json")
        {
            context.Console.WriteLine(CliJson.Serialize(response));
            return;
        }

        if (format != "table")
        {
            throw new CommandUsageException("apps backups prune --format must be table or json.", Usage);
        }

        if (response is null)
        {
            context.Console.MarkupLine("[yellow]No backup cleanup response returned.[/]");
            return;
        }

        context.Console.MarkupLine($"[green]Deleted:[/] {response.Deleted.Count}");
        RenderBackupCleanupCandidates(response.Deleted, "Deleted");
        if (response.Skipped.Count > 0)
        {
            context.Console.MarkupLine($"[yellow]Skipped:[/] {response.Skipped.Count}");
            RenderBackupCleanupCandidates(response.Skipped, "Skipped");
        }
    }

    private void RenderBackupCleanupCandidates(IReadOnlyList<AppBackupCleanupCandidate> candidates, string title)
    {
        var table = ConsoleUi.CreateTable(title, "Reason", "Cleanup", "Path");
        foreach (var candidate in candidates)
        {
            table.AddRow(
                Markup.Escape(candidate.BackupId),
                Markup.Escape(candidate.Reason),
                Markup.Escape(candidate.CleanupReason),
                Markup.Escape(candidate.ArchivePath ?? candidate.MetadataPath ?? ""));
        }

        context.Console.Write(table);
    }

    private void RenderSource(AppSourceResponse? response, string format)
    {
        if (format == "json")
        {
            context.Console.WriteLine(CliJson.Serialize(response ?? new AppSourceResponse("", null)));
            return;
        }

        if (format != "table")
        {
            throw new CommandUsageException("apps source --format must be table or json.", Usage);
        }

        if (response?.Source is null)
        {
            context.Console.MarkupLine($"[yellow]No source state for {Markup.Escape(response?.AppId ?? "app")}.[/]");
            return;
        }

        var source = response.Source;
        var table = ConsoleUi.CreateDetail()
            .Field("App", Markup.Escape(response.AppId))
            .Field("Type", Markup.Escape(source.Type ?? ""))
            .Field("Repository", Markup.Escape(source.Repository ?? ""))
            .Field("Resolved ref", Markup.Escape(source.ResolvedRef ?? ""))
            .Field("Commit", Markup.Escape(source.Commit ?? ""))
            .Field("Managed checkout", Markup.Escape(source.ManagedCheckoutPath ?? ""))
            .Field("Local override", Markup.Escape(source.LocalOverridePath ?? ""))
            .Field("Override commit", Markup.Escape(source.OverrideCommit ?? ""))
            .Field("Updated", Markup.Escape(source.UpdatedAt?.ToString("u") ?? ""));
        context.Console.Write(table);
    }

    private void RenderHealth(AppRuntimeHealthResponse? response, string format)
    {
        if (format == "json")
        {
            context.Console.WriteLine(CliJson.Serialize(response ?? new AppRuntimeHealthResponse("", "", "", "unknown", [])));
            return;
        }

        if (format != "table")
        {
            throw new CommandUsageException("apps health --format must be table or json.", Usage);
        }

        if (response is null)
        {
            context.Console.MarkupLine("[yellow]No runtime health returned.[/]");
            return;
        }

        context.Console.MarkupLine($"{ConsoleUi.State(response.Status)}: {Markup.Escape(response.AppId)}");
        context.Console.MarkupLine($"[grey]Runtime:[/] {Markup.Escape(response.Runtime)} / {Markup.Escape(response.RuntimeType)}");
        var table = ConsoleUi.CreateTable("Service", "Execution", "Artifact", "Status", "Health", "PID", "Exit", "Log", "Working directory");
        foreach (var service in response.Services)
        {
            table.AddRow(
                Markup.Escape(service.Service),
                Markup.Escape(service.RuntimeType ?? ""),
                Markup.Escape(service.Artifact ?? ""),
                ConsoleUi.State(service.Status),
                ConsoleUi.State(service.Health ?? ""),
                Markup.Escape(service.ProcessId?.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? ""),
                Markup.Escape(service.ExitCode?.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? ""),
                Markup.Escape(service.LogPath ?? ""),
                Markup.Escape(service.WorkingDirectory ?? ""));
        }

        context.Console.Write(table);
    }

    private void RenderIdentity(AppIdentityIssueResponse response, string format)
    {
        switch (format)
        {
            case "token":
                context.Console.WriteLine(response.Token.AccessToken);
                break;
            case "header":
                context.Console.WriteLine($"Authorization: {response.Token.TokenType} {response.Token.AccessToken}");
                break;
            case "env":
                context.Console.WriteLine($"HOSTY_APP_ID={response.AppId}");
                context.Console.WriteLine($"HOSTY_USER_ID={response.UserId}");
                context.Console.WriteLine($"HOSTY_APP_IDENTITY_TOKEN={response.Token.AccessToken}");
                break;
            case "json":
                context.Console.WriteLine(CliJson.Serialize(response));
                break;
            default:
                throw new CommandUsageException("--format must be token, header, env, or json.", Usage);
        }
    }

    private static InstallOptions ParseInstallOptions(string[] args)
    {
        string? manifestPath = null;
        string? selectedRuntime = null;
        var system = false;
        bool? autostart = null;

        for (var index = 0; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--manifest":
                    manifestPath = RequireOptionValue(args, ref index, "--manifest");
                    break;
                case "--runtime":
                    selectedRuntime = RequireOptionValue(args, ref index, "--runtime");
                    break;
                case "--system":
                    system = true;
                    break;
                case "--autostart":
                    autostart = true;
                    break;
                case "--no-autostart":
                    autostart = false;
                    break;
                default:
                    if (manifestPath is null)
                    {
                        manifestPath = args[index];
                    }
                    else
                    {
                        throw new CommandUsageException($"Unknown apps install argument '{args[index]}'.", Usage);
                    }

                    break;
            }
        }

        if (string.IsNullOrWhiteSpace(manifestPath))
        {
            throw new CommandUsageException("apps install requires an HTTP(S) manifest URL, manifest file path, or app directory.", Usage);
        }

        return new InstallOptions(NormalizeManifestReference(manifestPath), selectedRuntime, system, autostart);
    }

    private static AutostartOptions ParseAutostartOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps autostart requires an app id.", Usage);
        }

        var appId = args[0];
        bool? autostart = null;
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--enabled":
                case "--on":
                case "--autostart":
                    autostart = true;
                    break;
                case "--disabled":
                case "--off":
                case "--no-autostart":
                    autostart = false;
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps autostart argument '{args[index]}'.", Usage);
            }
        }

        if (autostart is null)
        {
            throw new CommandUsageException("apps autostart requires --enabled or --disabled.", Usage);
        }

        return new AutostartOptions(appId, autostart.Value);
    }

    private static UpdateOptions ParseUpdateOptions(string[] args, bool requirePlanDigest)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps update requires an app id.", Usage);
        }

        var appId = args[0];
        string? manifestPath = null;
        string? selectedRuntime = null;
        string? planDigest = null;

        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--manifest":
                    manifestPath = NormalizeManifestReference(RequireOptionValue(args, ref index, "--manifest"));
                    break;
                case "--runtime":
                    selectedRuntime = RequireOptionValue(args, ref index, "--runtime");
                    break;
                case "--plan-digest":
                    planDigest = RequireOptionValue(args, ref index, "--plan-digest");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps update argument '{args[index]}'.", Usage);
            }
        }

        if (requirePlanDigest && string.IsNullOrWhiteSpace(planDigest))
        {
            throw new CommandUsageException("apps update requires --plan-digest. Run `hosty apps update-plan <app-id>` first.", Usage);
        }

        return new UpdateOptions(appId, manifestPath, selectedRuntime, planDigest);
    }

    private static RemoveOptions ParseRemoveOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps remove requires an app id.", Usage);
        }

        var appId = args[0];
        var deleteRuntimeState = true;
        var deleteData = false;
        var deleteBackups = false;
        var deleteSource = false;
        var ignoreRuntimeErrors = false;
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--keep-state":
                    deleteRuntimeState = false;
                    break;
                case "--delete-data":
                    deleteData = true;
                    break;
                case "--delete-backups":
                    deleteBackups = true;
                    break;
                case "--delete-source":
                    deleteSource = true;
                    break;
                case "--ignore-runtime-errors":
                    ignoreRuntimeErrors = true;
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps remove argument '{args[index]}'.", Usage);
            }
        }

        return new RemoveOptions(appId, deleteRuntimeState, deleteData, deleteBackups, deleteSource, ignoreRuntimeErrors);
    }

    private static SwitchRuntimeOptions ParseSwitchRuntimeOptions(string[] args, bool requirePlanDigest)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps switch-runtime requires an app id.", Usage);
        }

        var appId = args[0];
        string? targetRuntime = null;
        string? planDigest = null;
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--runtime":
                    targetRuntime = RequireOptionValue(args, ref index, "--runtime");
                    break;
                case "--plan-digest":
                    planDigest = RequireOptionValue(args, ref index, "--plan-digest");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps switch-runtime argument '{args[index]}'.", Usage);
            }
        }

        if (string.IsNullOrWhiteSpace(targetRuntime))
        {
            throw new CommandUsageException("apps switch-runtime requires --runtime <key>.", Usage);
        }

        if (requirePlanDigest && string.IsNullOrWhiteSpace(planDigest))
        {
            throw new CommandUsageException("apps switch-runtime requires --plan-digest. Run switch-runtime-plan first.", Usage);
        }

        return new SwitchRuntimeOptions(appId, targetRuntime, planDigest);
    }

    private static BackupOptions ParseBackupOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps backup requires an app id.", Usage);
        }

        var appId = args[0];
        string? reason = null;
        for (var index = 1; index < args.Length; index++)
        {
            if (args[index] == "--reason")
            {
                reason = RequireOptionValue(args, ref index, "--reason");
            }
            else
            {
                throw new CommandUsageException($"Unknown apps backup argument '{args[index]}'.", Usage);
            }
        }

        return new BackupOptions(appId, reason);
    }

    private static RestoreOptions ParseRestoreOptions(string[] args)
    {
        if (args.Length < 2)
        {
            throw new CommandUsageException("apps restore requires an app id and backup id.", Usage);
        }

        var createPreRestoreBackup = false;
        for (var index = 2; index < args.Length; index++)
        {
            if (args[index] == "--pre-restore-backup")
            {
                createPreRestoreBackup = true;
            }
            else
            {
                throw new CommandUsageException($"Unknown apps restore argument '{args[index]}'.", Usage);
            }
        }

        return new RestoreOptions(args[0], args[1], createPreRestoreBackup);
    }

    private static DeleteBackupOptions ParseDeleteBackupOptions(string[] args)
    {
        if (args.Length < 2)
        {
            throw new CommandUsageException("apps backup delete requires an app id and backup id.", Usage);
        }

        var confirmed = false;
        for (var index = 2; index < args.Length; index++)
        {
            if (args[index] == "--yes")
            {
                confirmed = true;
            }
            else
            {
                throw new CommandUsageException($"Unknown apps backup delete argument '{args[index]}'.", Usage);
            }
        }

        if (!confirmed)
        {
            throw new CommandUsageException("apps backup delete requires --yes to confirm deletion.", Usage);
        }

        return new DeleteBackupOptions(args[0], args[1]);
    }

    private static MountsSetOptions ParseMountsSetOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps mounts set requires an app id.", Usage);
        }

        var appId = args[0];
        var bindings = new List<AppMountBindingInput>();
        for (var index = 1; index < args.Length; index++)
        {
            if (args[index] == "--mount")
            {
                var spec = RequireOptionValue(args, ref index, "--mount");
                var parts = spec.Split('=', 3);
                if (parts.Length != 3 || parts.Any(string.IsNullOrWhiteSpace))
                {
                    throw new CommandUsageException("apps mounts set --mount must be <key>=<label>=<host-path>.", Usage);
                }

                bindings.Add(new AppMountBindingInput(parts[0], parts[1], parts[2]));
            }
            else if (args[index] == "--ref")
            {
                var spec = RequireOptionValue(args, ref index, "--ref");
                var parts = spec.Split('=', 2);
                if (parts.Length != 2 || parts.Any(string.IsNullOrWhiteSpace))
                {
                    throw new CommandUsageException("apps mounts set --ref must be <key>=<global-mount-name>.", Usage);
                }

                bindings.Add(new AppMountBindingInput(parts[0], GlobalMountName: parts[1]));
            }
            else
            {
                throw new CommandUsageException($"Unknown apps mounts set argument '{args[index]}'.", Usage);
            }
        }

        if (bindings.Count == 0)
        {
            throw new CommandUsageException("apps mounts set requires at least one --mount <key>=<label>=<host-path> or --ref <key>=<global-mount-name>.", Usage);
        }

        return new MountsSetOptions(appId, bindings);
    }

    private static BackupCleanupPlanOptions ParseBackupCleanupPlanOptions(string[] args, string commandName)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException($"apps {commandName} requires an app id.", Usage);
        }

        var appId = args[0];
        var format = "table";
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--format":
                    format = RequireOptionValue(args, ref index, "--format");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps {commandName} argument '{args[index]}'.", Usage);
            }
        }

        ValidateBackupFormat(format, commandName);
        return new BackupCleanupPlanOptions(appId, format);
    }

    private static BackupCleanupOptions ParseBackupCleanupOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps backups prune requires an app id.", Usage);
        }

        var appId = args[0];
        string? planDigest = null;
        var confirmed = false;
        var format = "table";
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--plan-digest":
                    planDigest = RequireOptionValue(args, ref index, "--plan-digest");
                    break;
                case "--yes":
                    confirmed = true;
                    break;
                case "--format":
                    format = RequireOptionValue(args, ref index, "--format");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps backups prune argument '{args[index]}'.", Usage);
            }
        }

        if (string.IsNullOrWhiteSpace(planDigest))
        {
            throw new CommandUsageException("apps backups prune requires --plan-digest. Run `hosty apps backups prune-plan <app-id>` first.", Usage);
        }

        if (!confirmed)
        {
            throw new CommandUsageException("apps backups prune requires --yes to confirm deletion.", Usage);
        }

        ValidateBackupFormat(format, "backups prune");
        return new BackupCleanupOptions(appId, planDigest, format);
    }

    private static LogsOptions ParseLogsOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps logs requires an app id.", Usage);
        }

        var tail = 200;
        for (var index = 1; index < args.Length; index++)
        {
            if (args[index] == "--tail")
            {
                if (!int.TryParse(RequireOptionValue(args, ref index, "--tail"), out tail) || tail < 1)
                {
                    throw new CommandUsageException("--tail must be a positive integer.", Usage);
                }
            }
            else
            {
                throw new CommandUsageException($"Unknown apps logs argument '{args[index]}'.", Usage);
            }
        }

        return new LogsOptions(args[0], tail);
    }

    private static SourceOptions ParseSourceOptions(string[] args, string commandName)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException($"apps {commandName} requires an app id.", Usage);
        }

        var appId = args[0];
        var format = "table";
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--format":
                    format = RequireOptionValue(args, ref index, "--format");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps {commandName} argument '{args[index]}'.", Usage);
            }
        }

        ValidateSourceFormat(format);
        return new SourceOptions(appId, format);
    }

    private static SourceResolveOptions ParseSourceResolveOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps source-resolve requires an app id.", Usage);
        }

        var appId = args[0];
        string? branch = null;
        string? tag = null;
        string? commit = null;
        var fetch = false;
        var format = "table";
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--branch":
                    branch = RequireOptionValue(args, ref index, "--branch");
                    break;
                case "--tag":
                    tag = RequireOptionValue(args, ref index, "--tag");
                    break;
                case "--commit":
                    commit = RequireOptionValue(args, ref index, "--commit");
                    break;
                case "--fetch":
                    fetch = true;
                    break;
                case "--format":
                    format = RequireOptionValue(args, ref index, "--format");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps source-resolve argument '{args[index]}'.", Usage);
            }
        }

        var refCount = new[] { branch, tag, commit }.Count(value => !string.IsNullOrWhiteSpace(value));
        if (refCount > 1)
        {
            throw new CommandUsageException("apps source-resolve accepts only one of --branch, --tag, or --commit.", Usage);
        }

        ValidateSourceFormat(format);
        return new SourceResolveOptions(appId, branch, tag, commit, fetch, format);
    }

    private static SourceOverrideOptions ParseSourceOverrideOptions(string[] args, HostyEnvironment environment)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps source-override requires an app id.", Usage);
        }

        var appId = args[0];
        string? overridePath = null;
        string? commit = null;
        var format = "table";
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--path":
                    overridePath = RequireOptionValue(args, ref index, "--path");
                    break;
                case "--commit":
                    commit = RequireOptionValue(args, ref index, "--commit");
                    break;
                case "--format":
                    format = RequireOptionValue(args, ref index, "--format");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps source-override argument '{args[index]}'.", Usage);
            }
        }

        if (string.IsNullOrWhiteSpace(overridePath))
        {
            throw new CommandUsageException("apps source-override requires --path <worktree>.", Usage);
        }

        ValidateSourceFormat(format);
        return new SourceOverrideOptions(appId, environment.ResolvePath(overridePath), commit, format);
    }

    private static void ValidateSourceFormat(string format)
    {
        if (format is not "table" and not "json")
        {
            throw new CommandUsageException("apps source --format must be table or json.", Usage);
        }
    }

    private static void ValidateBackupFormat(string format, string commandName)
    {
        if (format is not "table" and not "json")
        {
            throw new CommandUsageException($"apps {commandName} --format must be table or json.", Usage);
        }
    }

    private static IdentityOptions ParseIdentityOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps identity requires an app id.", Usage);
        }

        var appId = args[0];
        string? user = null;
        var format = "token";
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--user":
                    user = RequireOptionValue(args, ref index, "--user");
                    break;
                case "--format":
                    format = RequireOptionValue(args, ref index, "--format");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps identity argument '{args[index]}'.", Usage);
            }
        }

        if (string.IsNullOrWhiteSpace(user))
        {
            throw new CommandUsageException("apps identity requires --user <email-or-id>.", Usage);
        }

        return new IdentityOptions(appId, user, format);
    }

    private static OpenOptions ParseOpenOptions(string[] args)
    {
        if (args.Length == 0)
        {
            throw new CommandUsageException("apps open requires an app id.", Usage);
        }

        var appId = args[0];
        var mode = "standalone";
        string? redirectUri = null;
        var format = "url";
        for (var index = 1; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--user":
                    throw new CommandUsageException("apps open no longer accepts --user. Remove it and sign in with the browser's account. Use apps identity --user only for diagnostic endpoint probes.", Usage);
                case "--mode":
                    mode = RequireOptionValue(args, ref index, "--mode");
                    break;
                case "--redirect-uri":
                    redirectUri = RequireOptionValue(args, ref index, "--redirect-uri");
                    break;
                case "--format":
                    format = RequireOptionValue(args, ref index, "--format");
                    break;
                default:
                    throw new CommandUsageException($"Unknown apps open argument '{args[index]}'.", Usage);
            }
        }

        if (format is not "url" and not "json")
        {
            throw new CommandUsageException("apps open --format must be url or json.", Usage);
        }

        return new OpenOptions(appId, mode, redirectUri, format);
    }

    private static string RequireSingleAppId(string[] args, string command)
    {
        if (args.Length != 1)
        {
            throw new CommandUsageException($"{command} requires exactly one app id.", Usage);
        }

        return args[0];
    }

    private static string RequireOptionValue(string[] args, ref int index, string option)
    {
        if (index + 1 >= args.Length)
        {
            throw new CommandUsageException($"{option} requires a value.", Usage);
        }

        index++;
        return args[index];
    }

    private static string NormalizeManifestReference(string value)
    {
        var manifestReference = value.Trim();
        if (Uri.TryCreate(manifestReference, UriKind.Absolute, out var uri) &&
            (string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)))
        {
            return uri.AbsoluteUri;
        }

        return Path.GetFullPath(manifestReference);
    }

    internal sealed record InstallOptions(string ManifestPath, string? SelectedRuntime, bool System, bool? Autostart);

    internal sealed record AutostartOptions(string AppId, bool Autostart);

    internal sealed record UpdateOptions(string AppId, string? ManifestPath, string? SelectedRuntime, string? PlanDigest);

    internal sealed record RemoveOptions(string AppId, bool DeleteRuntimeState, bool DeleteData, bool DeleteBackups, bool DeleteSource, bool IgnoreRuntimeErrors);

    internal sealed record SwitchRuntimeOptions(string AppId, string TargetRuntime, string? PlanDigest);

    internal sealed record BackupOptions(string AppId, string? Reason);

    internal sealed record RestoreOptions(string AppId, string BackupId, bool CreatePreRestoreBackup);

    internal sealed record DeleteBackupOptions(string AppId, string BackupId);

    internal sealed record BackupCleanupPlanOptions(string AppId, string Format);

    internal sealed record BackupCleanupOptions(string AppId, string PlanDigest, string Format);

    internal sealed record LogsOptions(string AppId, int Tail);

    internal sealed record SourceOptions(string AppId, string Format);

    internal sealed record SourceResolveOptions(string AppId, string? Branch, string? Tag, string? Commit, bool Fetch, string Format);

    internal sealed record SourceOverrideOptions(string AppId, string Path, string? Commit, string Format);

    internal sealed record IdentityOptions(string AppId, string User, string Format);

    internal sealed record OpenOptions(string AppId, string Mode, string? RedirectUri, string Format);

    internal sealed record AppsResponse(IReadOnlyList<AppSummary> Apps);

    internal sealed record AppSummary(
        string Id,
        string DisplayName,
        string? Description,
        string Version,
        string Kind,
        bool System,
        string Source,
        string? SelectedRuntime,
        bool Autostart,
        string OperationStatus,
        string RuntimeState,
        string? LastOperation,
        string? LastError,
        IReadOnlyList<string> Capabilities,
        IReadOnlyList<AppMountSummary>? Mounts = null,
        AppHealthSummary? Health = null);

    internal sealed record AppMountSummary(
        string Key,
        string Mode,
        bool Multiple,
        bool Required,
        string? Service,
        IReadOnlyList<AppMountBindingSummary> Bindings);

    internal sealed record AppMountBindingSummary(string Label, string HostPath, string ContainerPath, string? Source = null, string? GlobalMountName = null);

    internal sealed record AppMountsRequest(IReadOnlyList<AppMountBindingInput> Mounts);

    // A local binding sends Label + HostPath; a global binding sends GlobalMountName (the label and
    // host path come from the shared-mounts library entry).
    internal sealed record AppMountBindingInput(string Key, string? Label = null, string? HostPath = null, string? GlobalMountName = null);

    internal sealed record MountsSetOptions(string AppId, IReadOnlyList<AppMountBindingInput> Bindings);

    internal sealed record AppInstallRequest(string ManifestPath, string? SelectedRuntime, bool System, bool? Autostart, string? PlanId = null);

    internal sealed record AppInstallPlanRequest(string ManifestPath, string? SelectedRuntime, bool System, bool? Autostart);

    // Wire subset of Core's install plan: the CLI needs only the id it must echo back on apply.
    // Extra JSON members Core sends are ignored on deserialization.
    internal sealed record AppInstallPlan(string? PlanId);

    internal sealed record AppAutostartRequest(bool Autostart);

    internal sealed record AppUpdatePlanRequest(string? ManifestPath, string? SelectedRuntime);

    internal sealed record AppUpdateApplyRequest(string PlanDigest, string? ManifestPath, string? SelectedRuntime);

    internal sealed record AppRemoveRequest(bool DeleteRuntimeState, bool DeleteData, bool DeleteBackups, bool DeleteSource, bool IgnoreRuntimeErrors);

    internal sealed record AppRuntimeSwitchPlanRequest(string TargetRuntime);

    internal sealed record AppRuntimeSwitchApplyRequest(string TargetRuntime, string PlanDigest);

    internal sealed record AppManualBackupRequest(string? Reason);

    internal sealed record AppRestoreBackupRequest(bool CreatePreRestoreBackup);

    internal sealed record AppLifecycleResponse(AppSummary? App, AppBackupRecord? Backup, string Status);

    internal sealed record AppUpdatePlan(
        string AppId,
        string CurrentVersion,
        string TargetVersion,
        string? CurrentRuntime,
        string TargetRuntime,
        string ManifestPath,
        string ManifestDigest,
        string PlanDigest,
        bool WillCreatePreUpdateBackup,
        IReadOnlyList<string> Changes,
        // Nullable so a response from an older Core that omits the property deserializes to null
        // (treated as "configured"/no warning) rather than false. STJ does not apply the C# default
        // value of a constructor parameter for a missing JSON property.
        bool? SourceConfigured = null, string? Error = null, string? ErrorCode = null, string? Readiness = null,
        BackupCoverage? BackupCoverage = null, BackupCoverage? TargetBackupCoverage = null, StorageMove[]? StorageMigration = null);

    internal sealed record StorageMove(string From, string To, string State, long? LogicalBytes, long? TemporaryBytes, string? Reason);

    internal sealed record AppRuntimeSwitchPlan(
        string AppId,
        string? CurrentRuntime,
        string TargetRuntime,
        string TargetRuntimeType,
        string PlanDigest,
        bool AutomaticBackup,
        IReadOnlyList<string> Changes,
        BackupCoverage? BackupCoverage = null);

    internal sealed record AppBackupsResponse(IReadOnlyList<AppBackupRecord> Backups);

    internal sealed record AppBackupResponse(AppBackupRecord? Backup);

    internal sealed record AppBackupDeleteResponse(bool Deleted);

    internal sealed record AppBackupRecord(
        string AppId,
        string BackupId,
        string Reason,
        DateTimeOffset CreatedAt,
        string DataPath,
        string ArchivePath,
        string ArchiveSha256,
        long ArchiveSize,
        int FileCount,
        AppBackupRetentionStatus? Retention = null,
        BackupCoverage? Coverage = null);

    internal sealed record BackupGroup(string Id, string Backup);
    internal sealed record BackupCoverage(int Version, string Mode, string[] Files, BackupGroup[]? Groups = null);

    internal sealed record AppBackupRetentionStatus(
        bool Eligible,
        string Reason,
        bool WouldDeleteInCurrentPlan);

    internal sealed record AppBackupCleanupPlan(
        string? AppId,
        string PlanDigest,
        DateTimeOffset CreatedAt,
        AppBackupRetentionPolicy Policy,
        IReadOnlyList<AppBackupCleanupCandidate> Candidates);

    internal sealed record AppBackupRetentionPolicy(
        IReadOnlyDictionary<string, AppBackupRetentionRule> Rules,
        bool DeleteOnlyKnownBackup);

    internal sealed record AppBackupRetentionRule(
        int? KeepLast,
        int? MaxAgeDays);

    internal sealed record AppBackupCleanupCandidate(
        string AppId,
        string BackupId,
        string Reason,
        string CleanupReason,
        DateTimeOffset CreatedAt,
        string? ArchivePath,
        string? MetadataPath,
        string? ArchiveSha256,
        long? ArchiveSize,
        bool Automatic);

    internal sealed record AppBackupCleanupApplyRequest(string PlanDigest);

    internal sealed record AppBackupCleanupApplyResponse(
        string PlanDigest,
        IReadOnlyList<AppBackupCleanupCandidate> Deleted,
        IReadOnlyList<AppBackupCleanupCandidate> Skipped);

    internal sealed record AppLogsResponse(string AppId, string Text);

    internal sealed record AppRuntimeHealthResponse(
        string AppId,
        string Runtime,
        string RuntimeType,
        string Status,
        IReadOnlyList<AppRuntimeServiceHealth> Services);

    internal sealed record AppRuntimeServiceHealth(
        string Service,
        string Status,
        int? ProcessId,
        int? ExitCode,
        string? LogPath,
        string? WorkingDirectory,
        string? Message,
        // The probe result Core folded in (app-readiness): `healthy` / `unhealthy` / `starting`, or
        // null when nothing probes the service. Distinct from Status, which is liveness alone.
        string? Health = null,
        string? RuntimeType = null,
        string? Artifact = null);

    internal sealed record AppSourceResolveRequest(string? Branch, string? Tag, string? Commit, bool Fetch);

    internal sealed record AppSourceOverrideRequest(string Path, string? Commit);

    internal sealed record AppSourceResponse(string AppId, AppSourceState? Source);

    internal sealed record AppSourceState(
        string? Type,
        string? Repository,
        string? ResolvedRef,
        string? Commit,
        string? ManagedCheckoutPath,
        string? LocalOverridePath,
        DateTimeOffset? UpdatedAt,
        // The override folder's own commit, separate from the reviewed pin above. Additive: an older
        // Core omits it.
        string? OverrideCommit = null);

    internal sealed record AppIdentityIssueRequest(string User);

    internal sealed record AppIdentityIssueResponse(string AppId, string UserId, AppIdentityTokenResult Token);

    internal sealed record AppIdentityTokenResult(string AccessToken, string TokenType, DateTimeOffset ExpiresAt, int ExpiresInSeconds);

    internal sealed record AppOpenLinkRequest(string? Mode, string? RedirectUri);

    internal sealed record AppOpenLinkResponse(string AppId, string Mode, string Url);

    private const string Usage = """
        hosty apps

        Usage:
          hosty apps <command> [options]

        Commands:
          list
          install <http(s)-manifest-url|manifest-path|app-directory> [--runtime <key>] [--system] [--autostart|--no-autostart]
          autostart <app-id> --enabled|--disabled
          start <app-id>
          stop <app-id>
          restart <app-id>
          update-plan <app-id> [--manifest <http(s)-manifest-url|manifest-path|app-directory>] [--runtime <key>]
          update <app-id> --plan-digest <digest> [--manifest <http(s)-manifest-url|manifest-path|app-directory>] [--runtime <key>]
          dev-status <app-id>
          dev-plan <app-id> --action <enter|restart|return> --request-id <uuid> [--runtime <key>] [--worktree <id>] [--accept-data-changes]
          dev-apply <app-id> --action <enter|restart|return> --request-id <uuid> --plan-digest <digest> [--runtime <key>] [--worktree <id>] [--accept-data-changes]
          execution-targets <app-id>
          select-target <app-id> --request-id <uuid> [--package [--runtime <release-key>]|--workspace <id> [--worktree <id>] [--runtime <recipe>]]
          execution-selection <app-id> --request-id <uuid>
          switch-runtime-plan <app-id> --runtime <key>
          switch-runtime <app-id> --runtime <key> --plan-digest <digest>
          remove <app-id> [--delete-data] [--delete-backups] [--delete-source] [--keep-state] [--ignore-runtime-errors]
          backup <app-id> [--reason <reason>]
          backup delete <app-id> <backup-id> --yes
          backups <app-id>
          backups prune-plan <app-id> [--format table|json]
          backups prune <app-id> --plan-digest <digest> --yes [--format table|json]
          mounts <app-id>
          mounts set <app-id> [--mount <key>=<label>=<host-path>] [--ref <key>=<global-mount-name>] ...
          mounts clear <app-id>
          restore <app-id> <backup-id> [--pre-restore-backup]
          logs <app-id> [--tail <count>]
          health <app-id> [--format table|json]
          source <app-id> [--format table|json]
          source-resolve <app-id> [--branch <name>|--tag <tag>|--commit <sha>] [--fetch] [--format table|json]
          source-override <app-id> --path <worktree> [--commit <sha>] [--format table|json]
          source-clear-override <app-id> [--format table|json]
          guide [--topic <id>] [--format text|json]
          identity <app-id> --user <email-or-id> [--format token|header|env|json]
          open <app-id> [--mode shell|standalone] [--redirect-uri <uri>] [--format url|json]

        Description:
          Calls Hosty Core lifecycle APIs for runtime app management.
        """;
}
