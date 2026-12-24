using System.Net;
using System.Text;
using System.Text.RegularExpressions;

namespace Haas.Hosty.Core;

internal sealed partial class GitHubPublicationProvider
{
    public Task<ActionsLog> JobLogAsync(UserProviderConnection connection, ActionsLogQuery input, CancellationToken ct) =>
        WithActionsTimeout<ActionsLog>(async token =>
        {
            if (input.Lines is < 1 or > 200)
                throw new PublicationException("lines_invalid", "Choose between 1 and 200 log lines.");
            if (input.JobId <= 0 || input.RunId <= 0 || input.Attempt <= 0) throw InvalidActionsId();
            var path = $"/repos/{RepositorySlug(input.Repository)}/actions/jobs/{input.JobId}";
            var job = await RepositoryRequest(connection, path, token);
            if (Number(job, "id") != input.JobId || Number(job, "run_id") != input.RunId ||
                Number(job, "run_attempt") != input.Attempt) throw InvalidActionsResponse();

            var location = await ActionsHeaders(connection, HttpMethod.Get, path + "/logs", null, token);
            if (location is not { IsAbsoluteUri: true, Scheme: "https", IsDefaultPort: true, UserInfo.Length: 0, Fragment.Length: 0 }
                || !(location.Host.EndsWith(".blob.core.windows.net", StringComparison.OrdinalIgnoreCase)
                    || location.Host.EndsWith(".actions.githubusercontent.com", StringComparison.OrdinalIgnoreCase)))
                throw new PublicationException("log_redirect_invalid", "GitHub did not supply a supported log download address.");

            // Make a fresh unsigned request. The provider client disables cookies and redirects.
            // Neither the signed URL nor the raw stream belongs in a result, audit or receipt.
            using var response = await http.GetAsync(location, HttpCompletionOption.ResponseHeadersRead, token);
            if (response.StatusCode != HttpStatusCode.OK)
                throw new PublicationException("log_unavailable", "The GitHub job log could not be downloaded.");
            const int maxBytes = 16 * 1024 * 1024;
            if (response.Content.Headers.ContentLength > maxBytes) throw LogTooLarge();
            await using var stream = await response.Content.ReadAsStreamAsync(token);
            using var buffer = new MemoryStream();
            var chunk = new byte[16384];
            int count;
            while ((count = await stream.ReadAsync(chunk, token)) > 0)
            {
                if (buffer.Length + count > maxBytes) throw LogTooLarge();
                buffer.Write(chunk, 0, count);
            }
            return ActionsRedaction.Tail(connection, input, Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length));
        }, ct);

    private static PublicationException LogTooLarge() =>
        new("log_limit", "This job log exceeds the 16 MiB download limit. Inspect it directly in GitHub.");
}

internal static partial class ActionsRedaction
{
    private const string Hidden = "[redacted]";

    [GeneratedRegex(@"\x1B\[[0-?]*[ -/]*[@-~]|[\p{Cc}\p{Cf}]")]
    private static partial Regex Controls();

    // Drop the entire line for assignments and authorization headers. Values may be
    // quoted, include spaces or contain several unrelated credential fields.
    [GeneratedRegex(@"(?i)(?:authorization|cookie|token|password|passwd|secret|signature|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|sig)[""']?\s*[:=]|\b(?:bearer|basic)\s+|::add-mask::|://[^\s/]+@|https?://\S+\?", RegexOptions.CultureInvariant)]
    private static partial Regex Sensitive();

    [GeneratedRegex(@"(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+")]
    private static partial Regex Tokens();

    internal static string Clean(UserProviderConnection connection, string line)
    {
        if (line.Length > 4096) return "[long line omitted]";
        var text = Controls().Replace(line, "");
        if (Sensitive().IsMatch(text)) return Hidden;
        if (!string.IsNullOrEmpty(connection.AccessToken))
            text = text.Replace(connection.AccessToken, Hidden, StringComparison.Ordinal);
        if (!string.IsNullOrEmpty(connection.RefreshToken))
            text = text.Replace(connection.RefreshToken, Hidden, StringComparison.Ordinal);
        return Tokens().Replace(text, Hidden);
    }

    internal static ActionsLog Tail(UserProviderConnection connection, ActionsLogQuery input, string text)
    {
        const int maxChars = 24 * 1024;
        var lines = new Queue<string>();
        var chars = 0;
        var truncated = false;
        var key = false;
        // EnumerateLines emits an extra empty item after a final line terminator.
        var source = text.AsSpan();
        if (source.EndsWith("\r\n", StringComparison.Ordinal)) source = source[..^2];
        else if (!source.IsEmpty && source[^1] is '\n' or '\r') source = source[..^1];
        if (text.Length == 0) return new(input.RunId, input.Attempt, input.JobId, [], false);
        foreach (var span in source.EnumerateLines())
        {
            if (span.Contains("-----BEGIN ", StringComparison.Ordinal)) key = true;
            var line = key ? Hidden : span.Length > 4096 ? "[long line omitted]" : span.ToString();
            if (span.Contains("-----END ", StringComparison.Ordinal)) key = false;
            lines.Enqueue(line);
            chars += line.Length;
            while (lines.Count > input.Lines || chars > maxChars)
            {
                chars -= lines.Dequeue().Length;
                truncated = true;
            }
        }
        return new(input.RunId, input.Attempt, input.JobId, lines.Select(line => Clean(connection, line)).ToArray(), truncated);
    }
}
