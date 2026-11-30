using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Haas.Hosty.TelemetryBackend;

internal sealed record IngressSource(string Signal, string Root, string Directory, string ActiveName)
{
    internal static IngressSource? Resolve(TelemetryBackendOptions options, string signal)
    {
        if (options.ManagedIngressRoot is not { Length: > 0 } root || !Path.IsPathFullyQualified(root)) return null;
        var scope = signal == "logs" ? "otlp-logs" : "otlp-traces";
        var name = signal == "logs" ? "logs.jsonl" : "traces.jsonl";
        var configured = signal == "logs" ? options.LogsFilePath : options.TracesFilePath;
        try
        {
            root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
            return string.Equals(Path.Combine(root, scope, name), Path.GetFullPath(configured), StringComparison.Ordinal)
                ? new(signal, root, scope, name) : null;
        }
        catch (ArgumentException) { return null; }
    }

    internal ManagedIngressFile? Open() => ManagedIngressFile.OpenDirectory(Root, Directory);
}

internal sealed class AcknowledgedIngress(TelemetryBackendOptions options, SqliteTelemetryStore store)
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private readonly Dictionary<string, IngressFileStamp> unchanged = new(StringComparer.Ordinal);

    internal bool Tail(string signal, DateTimeOffset now, CancellationToken ct)
    {
        var source = IngressSource.Resolve(options, signal);
        if (source is null) return false;
        var previous = store.GetIngressProgress(signal);
        using var directory = source.Open();
        if (directory?.Stamp(source.ActiveName) is not { } stamp || stamp.Length > ManagedIngressFile.MaxBytes)
        {
            unchanged.Remove(signal);
            return previous is not null; // A qualified cursor must not fall back to an old scalar.
        }
        if (unchanged.GetValueOrDefault(signal) == stamp) return true;
        if (directory.Read(source.ActiveName, ct, allowAppend: true) is not { } file) return true;

        var offset = 0;
        var complete = true;
        if (previous is not null && previous.Identity == file.Stamp.Identity)
        {
            if (previous.Offset >= 0 && previous.Offset <= file.Bytes.Length
                && previous.PrefixDigest == Digest(file.Bytes.AsSpan(0, (int)previous.Offset)))
            {
                offset = (int)previous.Offset;
                complete = previous.CompletePrefix;
            }
            else complete = false;
        }
        else if (previous is null && store.GetTailOffset(signal) is > 0 and var oldOffset)
        {
            // A legacy byte offset has no physical identity and may have skipped data.
            // Keep its ordinary tail behavior while protecting the whole first observed file.
            offset = oldOffset <= file.Bytes.Length ? (int)oldOffset : 0;
            complete = false;
        }

        var end = Array.LastIndexOf(file.Bytes, (byte)'\n') + 1;
        if (end <= offset)
        {
            // Store the first incarnation even if the exporter has only flushed a partial
            // batch. A later rotation must never inherit its byte offset.
            if (previous?.Identity == file.Stamp.Identity || store.CommitIngress(signal, previous,
                    new(file.Stamp.Identity, offset, Digest(file.Bytes.AsSpan(0, offset)), complete), null, [], []))
                unchanged[signal] = file.Stamp;
            return true;
        }

        var logs = new List<ParsedOtlpLog>();
        var spans = new List<ParsedOtlpSpan>();
        var cursor = offset;
        while (cursor < end)
        {
            ct.ThrowIfCancellationRequested();
            var lineEnd = Array.IndexOf(file.Bytes, (byte)'\n', cursor);
            try
            {
                string line;
                try { line = StrictUtf8.GetString(file.Bytes, cursor, lineEnd - cursor); }
                catch (DecoderFallbackException)
                {
                    complete = false;
                    line = Encoding.UTF8.GetString(file.Bytes, cursor, lineEnd - cursor);
                }
                using var document = JsonDocument.Parse(line);
                var rows = CountRows(document.RootElement, signal);
                if (signal == "logs")
                {
                    var parsed = OtlpLogsJsonParser.Parse(line, now)
                        .Where(item => item.Record.TimestampUnixMs > 0 && !string.IsNullOrWhiteSpace(item.AppId)).ToArray();
                    logs.AddRange(parsed);
                    complete &= rows > 0 && rows == parsed.Length;
                }
                else
                {
                    var parsed = OtlpTracesJsonParser.Parse(line)
                        .Where(item => item.Span.StartUnixNano > 0 && !string.IsNullOrWhiteSpace(item.AppId)
                            && !string.IsNullOrWhiteSpace(item.Span.TraceId) && !string.IsNullOrWhiteSpace(item.Span.SpanId)).ToArray();
                    spans.AddRange(parsed);
                    complete &= rows > 0 && rows == parsed.Length;
                }
            }
            catch (Exception error) when (error is JsonException or InvalidOperationException)
            { complete = false; }
            cursor = lineEnd + 1;
        }
        var digest = Digest(file.Bytes.AsSpan(0, end));
        var progress = new IngressProgress(file.Stamp.Identity, end, digest, complete);
        var ack = complete && end == file.Bytes.Length ? new IngressAcknowledgment(progress.Identity, end, digest) : null;
        if (store.CommitIngress(signal, previous, progress, ack, logs, spans))
            unchanged[signal] = file.Stamp;
        return true;
    }

    internal static string Digest(ReadOnlySpan<byte> bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    private static int CountRows(JsonElement root, string signal)
    {
        var (resource, scope, rows) = signal == "logs" ? ("resourceLogs", "scopeLogs", "logRecords") : ("resourceSpans", "scopeSpans", "spans");
        if (!TryArray(root, resource, out var resources)) return -1;
        var count = 0;
        foreach (var item in resources.EnumerateArray())
        {
            if (!TryArray(item, scope, out var scopes)) return -1;
            foreach (var group in scopes.EnumerateArray())
            {
                if (!TryArray(group, rows, out var records)) return -1;
                foreach (var record in records.EnumerateArray())
                {
                    if (record.ValueKind != JsonValueKind.Object || count == 100_000 ||
                        signal == "traces" && (!Id(record, "traceId", 32) || !Id(record, "spanId", 16))) return -1;
                    count++;
                }
            }
        }
        return count;
    }

    private static bool TryArray(JsonElement value, string property, out JsonElement array)
    {
        array = default;
        if (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty(property, out array) || array.ValueKind != JsonValueKind.Array)
            return false;
        return value.EnumerateObject().Count(item => item.NameEquals(property)) == 1;
    }

    private static bool Id(JsonElement record, string name, int length)
        => record.TryGetProperty(name, out var field) && field.ValueKind == JsonValueKind.String &&
            field.GetString() is { } id && id.Length == length && id.All(char.IsAsciiHexDigit) && id.Any(ch => ch != '0') &&
            record.EnumerateObject().Count(item => item.NameEquals(name)) == 1;
}
