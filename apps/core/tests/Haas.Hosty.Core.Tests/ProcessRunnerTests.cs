using System.Diagnostics;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

// POSIX-only fixtures return early on Windows. The inherited-pipe test runs on both platforms.
public sealed class ProcessRunnerTests
{
    [Fact]
    public async Task DeadlineAlsoAppliesAfterParentExitsWithInheritedPipes()
    {
        var info = Shell("printf ready; sleep 6 &");
        if (OperatingSystem.IsWindows())
        {
            info = new ProcessStartInfo("powershell.exe") { CreateNoWindow = true };
            info.ArgumentList.Add("-NoProfile");
            info.ArgumentList.Add("-Command");
            info.ArgumentList.Add("[Console]::WriteLine('ready'); [Console]::Out.Flush(); $p = New-Object System.Diagnostics.ProcessStartInfo; " +
                "$p.FileName='powershell.exe'; $p.Arguments='-NoProfile -Command Start-Sleep -Seconds 6'; " +
                "$p.UseShellExecute=$false; $p.CreateNoWindow=$true; $p.RedirectStandardInput=$true; " +
                "$child = [System.Diagnostics.Process]::Start($p); $child.StandardInput.Close(); [Console]::WriteLine('exiting')");
        }
        var sw = Stopwatch.StartNew();
        var result = await ProcessRunner.RunAsync(info, TimeSpan.FromSeconds(2), outputLimit: 1024);
        Assert.True(result.TimedOut);
        Assert.Contains("ready", result.StandardOutput);
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5), sw.Elapsed.ToString());
    }

    [Fact]
    public async Task FetchAcceptsRepositoryGrowthBeyond128MiB()
    {
        var coordinator = new SourceRepositoryFetchCoordinator(new SystemClock());
        var repository = Directory.CreateTempSubdirectory("hosty-fetch-");
        try
        {
            var head = await coordinator.FetchAsync(repository.FullName, "main", true, _ =>
            {
                // Simulate a large pack without downloading or allocating the contents.
                using var pack = File.Create(Path.Combine(repository.FullName, "large.pack"));
                pack.SetLength(129L * 1024 * 1024);
                return Task.FromResult("head");
            }, default);
            Assert.Equal("head", head);
            Assert.NotNull(coordinator.LastFetched(repository.FullName, "main"));
        }
        finally { repository.Delete(recursive: true); }
    }

    [Fact]
    public async Task FetchDeadline_DoesNotCacheALateSuccess()
    {
        var coordinator = new SourceRepositoryFetchCoordinator(new SystemClock(), TimeSpan.FromMilliseconds(50));
        var failure = await Assert.ThrowsAsync<AppLifecycleException>(() => coordinator.FetchAsync("sample", "main", true, async token =>
        {
            var late = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var registration = token.Register(() => late.SetResult("late-head"));
            return await late.Task;
        }, default));
        Assert.Equal("workspace_git_timeout", failure.Code);
        Assert.Null(coordinator.LastFetched("sample", "main"));
    }

    [Fact]
    public async Task FetchDeadline_BoundsUnresponsiveTransportAndSerializesRetry()
    {
        var coordinator = new SourceRepositoryFetchCoordinator(new SystemClock(), TimeSpan.FromMilliseconds(100));
        var pending = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        int calls = 0;
        Task<string> Start() => coordinator.FetchAsync("sample", "main", true, _ =>
        {
            calls++;
            return pending.Task;
        }, default);
        var first = Start();
        var second = Start();
        try
        {
            foreach (var request in new[] { first, second })
            {
                var error = await Assert.ThrowsAsync<AppLifecycleException>(() => request.WaitAsync(TimeSpan.FromSeconds(4)));
                Assert.Equal("workspace_git_timeout", error.Code);
            }
            await Assert.ThrowsAsync<AppLifecycleException>(Start);
            Assert.Equal(1, calls);
            Assert.Null(coordinator.LastFetched("sample", "main"));
        }
        finally { pending.SetResult("head"); }
        Assert.Equal("head", await Start());
        Assert.Equal(2, calls);
    }

    [Fact]
    public async Task RunAsync_OutputLimitStillDrainsBothPipes()
    {
        if (OperatingSystem.IsWindows()) return;
        var result = await ProcessRunner.RunAsync(
            Shell("i=0; while [ $i -lt 20000 ]; do printf abcdefghij; printf abcdefghij >&2; i=$((i+1)); done"),
            TimeSpan.FromSeconds(30), outputLimit: 512);
        Assert.False(result.TimedOut);
        Assert.Equal(0, result.ExitCode);
        Assert.Equal(513, result.StandardOutput.Length);
        Assert.Equal(513, result.StandardError.Length);
    }

    [Fact]
    public async Task RunAsync_LargeStderrWhileStdoutOpen_DoesNotDeadlock()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        // ~120 KiB of stderr — well past the ~64 KiB pipe buffer that deadlocks a sequential
        // stdout-then-stderr reader. A 30 s ceiling turns a regression into a fast failure, not a hang.
        var result = await ProcessRunner.RunAsync(
            Shell("printf ready; i=0; while [ $i -lt 6000 ]; do printf 'stderrstderrstderr\\n' 1>&2; i=$((i+1)); done"),
            TimeSpan.FromSeconds(30));

        Assert.False(result.TimedOut);
        Assert.Equal(0, result.ExitCode);
        Assert.Equal("ready", result.StandardOutput);
        Assert.True(result.StandardError.Length > 64 * 1024, $"expected >64 KiB stderr, got {result.StandardError.Length}");
    }

    [Fact]
    public async Task RunAsync_OwnsChildStdinRatherThanInheritingCores()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var startInfo = Shell("cat");

        var result = await ProcessRunner.RunAsync(startInfo, TimeSpan.FromSeconds(10));

        // Owning stdin is the whole point, so assert the redirect itself: an unredirected stdin hands the
        // child Core's own handle, which on Windows may be unusable (Core runs detached, and its inherit
        // flag was once cleared outright while STARTF_USESTDHANDLES demands an inheritable one). A child
        // holding a broken stdin dies the moment it re-spawns — docker exec'ing a cli-plugin failed with
        // "The request is not supported". This is the half that catches the redirect being dropped: the
        // EOF assertions below cannot, because a test host's own stdin is already at EOF, so `cat` would
        // exit cleanly even with an inherited handle.
        Assert.True(startInfo.RedirectStandardInput);
        Assert.False(result.TimedOut);
        Assert.Equal(0, result.ExitCode);
        Assert.Equal("", result.StandardOutput);
    }

    [Fact]
    public async Task RunAsync_DeadlineExceeded_KillsAndReportsTimeout()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var stopwatch = Stopwatch.StartNew();
        var result = await ProcessRunner.RunAsync(Shell("sleep 30"), TimeSpan.FromSeconds(1));
        stopwatch.Stop();

        Assert.True(result.TimedOut);
        Assert.True(stopwatch.Elapsed < TimeSpan.FromSeconds(15), $"expected a prompt kill, took {stopwatch.Elapsed}");
    }

    [Fact]
    public async Task RunAsync_ExternalCancellation_PropagatesAndKills()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));
        var stopwatch = Stopwatch.StartNew();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => ProcessRunner.RunAsync(Shell("sleep 30"), timeout: null, cts.Token));

        stopwatch.Stop();
        Assert.True(stopwatch.Elapsed < TimeSpan.FromSeconds(15), $"expected a prompt kill, took {stopwatch.Elapsed}");
    }

    [Fact]
    public async Task RunAsync_WritesUtf8InputWhileDrainingOutputAndClosesStdin()
    {
        if (OperatingSystem.IsWindows()) return;
        var input = string.Concat(Enumerable.Repeat("café вход\n", 20000));
        var result = await ProcessRunner.RunAsync(Shell("cat"), TimeSpan.FromSeconds(15), standardInput: input);
        Assert.Equal(0, result.ExitCode);
        Assert.Equal(input, result.StandardOutput);
    }

    [Fact]
    public async Task RunAsync_BlockedInputHonorsDeadlineAndEarlyExit()
    {
        if (OperatingSystem.IsWindows()) return;
        var input = new string('x', 4 * 1024 * 1024);
        var timedOut = await ProcessRunner.RunAsync(Shell("sleep 30"), TimeSpan.FromMilliseconds(300), standardInput: input);
        Assert.True(timedOut.TimedOut);
        var exited = await ProcessRunner.RunAsync(Shell("exit 7"), TimeSpan.FromSeconds(5), standardInput: input);
        Assert.False(exited.TimedOut);
        Assert.Equal(7, exited.ExitCode);
    }

    private static ProcessStartInfo Shell(string command)
    {
        var startInfo = new ProcessStartInfo("/bin/sh");
        startInfo.ArgumentList.Add("-c");
        startInfo.ArgumentList.Add(command);
        return startInfo;
    }
}
