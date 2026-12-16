using System.Diagnostics;

namespace Haas.Hosty.Core;

internal readonly record struct ProcessRunResult(int ExitCode, string StandardOutput, string StandardError, bool TimedOut);

// One process-execution primitive shared by the docker CLI runner and the git runner. It closes the class
// of defects both call sites had independently:
//   1. Sequential stdout→stderr ReadToEndAsync deadlocks when a child fills the stderr pipe buffer
//      (~64 KiB) while stdout is still open. Both streams are drained concurrently here.
//   2. Cancellation previously abandoned the awaits but left the child — and a wedged docker daemon —
//      running. The whole process tree is now killed on cancellation/timeout.
//   3. An optional overall deadline bounds a genuinely stuck child.
//   4. The Process AND its stdout/stderr readers are always disposed. Process.Dispose() deliberately
//      leaves caller-referenced stdio readers open, so without explicit disposal each run parks two
//      pipe FDs on the finalizer queue — at the docker scrape cadence that exhausts the process FD
//      limit within the hour (observed live: catalog fetches then fail EMFILE, silently).
internal static class ProcessRunner
{
    public static async Task<ProcessRunResult> RunAsync(
        ProcessStartInfo startInfo,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default,
        int? outputLimit = null,
        string? standardInput = null)
    {
        startInfo.RedirectStandardOutput = true;
        startInfo.RedirectStandardError = true;
        // Own stdin even when there is no input: Windows requires an inheritable handle
        // when any standard stream is redirected. All callers remain non-interactive.
        startInfo.StandardInputEncoding = new System.Text.UTF8Encoding(false);
        startInfo.RedirectStandardInput = true;
        startInfo.UseShellExecute = false;

        using var process = new Process { StartInfo = startInfo };

        // Start exceptions (missing binary, etc.) propagate to the caller, which wraps them in its own
        // domain exception (DockerUnavailableException / AppLifecycleException).
        process.Start();

        using var deadlineCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        if (timeout is { } limit)
        {
            deadlineCts.CancelAfter(limit);
        }

        // Accessing StandardOutput/StandardError puts the streams in sync-read mode, which makes their
        // disposal the caller's job (see header point 4) — hold them so the finally below can do it.
        var stdoutReader = process.StandardOutput;
        var stderrReader = process.StandardError;
        var stdout = new OutputCapture(outputLimit);
        var stderr = new OutputCapture(outputLimit);
        var streams = Task.WhenAll(stdout.DrainAsync(stdoutReader, deadlineCts.Token),
            stderr.DrainAsync(stderrReader, deadlineCts.Token),
            WriteInputAsync(process.StandardInput, standardInput, deadlineCts.Token));
        try
        {
            await process.WaitForExitAsync(deadlineCts.Token);
            // A descendant can inherit the pipes and outlive its parent. Waiting for
            // EOF must consume the same deadline, even when the parent exited cleanly.
            await streams.WaitAsync(deadlineCts.Token);
            return new ProcessRunResult(process.ExitCode, stdout.Text, stderr.Text, TimedOut: false);
        }
        catch (OperationCanceledException) when (deadlineCts.IsCancellationRequested)
        {
            KillProcessTree(process);
            await Task.WhenAny(streams, Task.Delay(TimeSpan.FromMilliseconds(200)));
            cancellationToken.ThrowIfCancellationRequested();
            return new ProcessRunResult(-1, stdout.Text, stderr.Text, TimedOut: true);
        }
        finally
        {
            // A blocked OS read may only finish when its pipe is closed.
            stdoutReader.Dispose();
            stderrReader.Dispose();
            if (!streams.IsCompletedSuccessfully)
                _ = streams.ContinueWith(t => { _ = t.Exception; }, CancellationToken.None,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
    }

    private static async Task WriteInputAsync(StreamWriter writer, string? input, CancellationToken ct)
    {
        try
        {
            if (input is not null) await writer.BaseStream.WriteAsync(System.Text.Encoding.UTF8.GetBytes(input), ct);
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or OperationCanceledException)
        {
            // The child may exit early; its exit status is authoritative. The shared deadline
            // is observed by WaitForExitAsync, which also kills blocked writers' process trees.
        }
        finally
        {
            try { writer.Dispose(); }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException) { }
        }
    }

    // Keep one extra character as a truncation marker. A timeout can snapshot the
    // captured prefix even on platforms where an outstanding pipe read cannot cancel.
    private sealed class OutputCapture(int? limit)
    {
        private readonly System.Text.StringBuilder text = new();
        public string Text { get { lock (text) return text.ToString(); } }

        public async Task DrainAsync(StreamReader reader, CancellationToken ct)
        {
            var buffer = new char[4096];
            int read;
            while ((read = await reader.ReadAsync(buffer.AsMemory(), ct)) > 0)
            {
                lock (text)
                {
                    var take = limit is int max ? Math.Clamp((long)max + 1 - text.Length, 0, read) : read;
                    text.Append(buffer, 0, (int)take);
                }
            }
        }
    }

    private static void KillProcessTree(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
        {
            // Already exited or not killable — best-effort.
        }
    }
}
