using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using HostySdk.App;
using Microsoft.Data.Sqlite;

namespace Haas.Hosty.TelemetryBackend;

internal sealed record IngressCleanupCandidate(string Signal, string Name, IngressFileStamp Stamp, string Digest);
internal enum IngressCleanupState { Pending, Detaching, Detached, Removed, Skipped }
internal sealed record IngressCleanupItem(IngressCleanupCandidate Candidate, IngressCleanupState State);
internal sealed record IngressCleanupReceipt(IngressCleanupItem[] Items, IngressCleanupResult? Result = null);
internal sealed record IngressCleanupPreview(string GroupId, string PlanDigest, long EligibleBytes, int EligibleFiles);
internal sealed record IngressCleanupResult(string GroupId, string RequestId, long RemovedBytes, int RemovedFiles, int SkippedFiles);

[JsonSourceGenerationOptions(JsonSerializerDefaults.Web)]
[JsonSerializable(typeof(IngressCleanupCandidate[]))]
[JsonSerializable(typeof(IngressCleanupReceipt))]
[JsonSerializable(typeof(IngressCleanupPreview))]
[JsonSerializable(typeof(IngressCleanupResult))]
[JsonSerializable(typeof(string[]))]
internal sealed partial class IngressCleanupJson : JsonSerializerContext;

internal sealed class IngressCleanup(TelemetryBackendOptions options, SqliteTelemetryStore store)
{
    public const string GroupId = "consumed-ingress";
    private const int MaxCandidates = 16;
    private static readonly string[] Signals = ["logs", "traces"];
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    internal async Task<IngressCleanupPreview> PreviewAsync(string binding, Func<CancellationToken, Task> authorize, CancellationToken ct)
    {
        using var owned = Lock();
        await authorize(ct);
        var candidates = new List<IngressCleanupCandidate>();
        foreach (var signal in Signals)
        {
            var source = IngressSource.Resolve(options, signal);
            using var directory = source?.Open();
            if (source is null || directory is null) continue;
            foreach (var name in directory.ListNames(128))
            {
                if (candidates.Count >= MaxCandidates) break;
                ct.ThrowIfCancellationRequested();
                if (!Rotated(signal, name) || directory.Stamp(name) is not { } stamp ||
                    directory.Stamp(source.ActiveName)?.Identity == stamp.Identity ||
                    store.GetIngressAcknowledgment(signal, stamp.Identity) is not { } ack || ack.Length != stamp.Length ||
                    directory.Read(name, ct) is not { } file || file.Stamp != stamp ||
                    AcknowledgedIngress.Digest(file.Bytes) != ack.Digest) continue;
                candidates.Add(new(signal, name, stamp, ack.Digest));
            }
        }
        var data = candidates.ToArray();
        var serialized = JsonSerializer.Serialize(data, IngressCleanupJson.Default.IngressCleanupCandidateArray);
        var plan = AcknowledgedIngress.Digest(Encoding.UTF8.GetBytes(binding + ":" + Guid.NewGuid().ToString("N") + ":" + serialized));
        var storedPlan = store.IngressCleanupJournal(connection =>
        {
            Execute(connection, "DELETE FROM ingress_cleanup_plan WHERE created < $time;", ("$time", Now - 900));
            Execute(connection, "DELETE FROM ingress_cleanup_receipt WHERE completed < $time;", ("$time", Now - 604800));
            if (data.Length == 0)
            {
                using var repeated = connection.CreateCommand();
                repeated.CommandText = "SELECT id FROM ingress_cleanup_plan WHERE binding = $binding AND body = '[]' LIMIT 1;";
                repeated.Parameters.AddWithValue("$binding", binding);
                if (repeated.ExecuteScalar() is string existing) return existing;
            }
            if (Count(connection, "ingress_cleanup_plan") >= 128) throw Busy();
            Execute(connection, "INSERT INTO ingress_cleanup_plan VALUES ($id, $binding, $created, $body);",
                ("$id", plan), ("$binding", binding), ("$created", Now), ("$body", serialized));
            return plan;
        }, durable: true);
        return new(GroupId, storedPlan, data.Sum(candidate => candidate.Stamp.Length), data.Length);
    }

    internal async Task<IngressCleanupResult> ApplyAsync(string binding, string plan, string requestId,
        Func<CancellationToken, Task> authorize, CancellationToken ct)
    {
        if (!Hex(plan) || !Guid.TryParseExact(requestId, "D", out var request) || request == Guid.Empty || requestId != request.ToString("D"))
            throw Invalid("Provide a reviewed plan and stable request ID.");
        using var owned = Lock();
        await authorize(ct);
        var receiptBinding = AcknowledgedIngress.Digest(Encoding.UTF8.GetBytes(binding + ":" + plan));
        var receipt = Admit(binding, plan, requestId, receiptBinding);
        if (receipt.Result is not null) return receipt.Result;

        for (var index = 0; index < receipt.Items.Length; index++)
        {
            ct.ThrowIfCancellationRequested();
            var item = receipt.Items[index];
            var candidate = item.Candidate;
            if (item.State is IngressCleanupState.Removed or IngressCleanupState.Skipped) continue;
            var source = IngressSource.Resolve(options, candidate.Signal);
            using var directory = source?.Open();
            if (source is null || directory is null)
            {
                if (item.State != IngressCleanupState.Pending) throw Busy();
                SaveState(IngressCleanupState.Skipped);
                continue;
            }
            var temporary = ".hosty-ingress-" + request.ToString("N") + "-" + index.ToString(CultureInfo.InvariantCulture);
            if (item.State == IngressCleanupState.Pending)
            {
                if (directory.Exists(temporary) || VerifiedStamp(directory, source, candidate, candidate.Name, false, ct) is null)
                {
                    SaveState(IngressCleanupState.Skipped);
                    continue;
                }
                await authorize(ct);
                SaveState(IngressCleanupState.Detaching);
            }
            if (item.State == IngressCleanupState.Detaching)
            {
                if (!directory.Exists(temporary))
                {
                    if (VerifiedStamp(directory, source, candidate, candidate.Name, false, ct) is null)
                    {
                        SaveState(IngressCleanupState.Skipped);
                        continue;
                    }
                    await authorize(ct);
                    if (!directory.Detach(candidate.Name, temporary, candidate.Stamp))
                    {
                        if (!directory.Exists(temporary) && !directory.Exists(candidate.Name))
                        {
                            SaveState(IngressCleanupState.Skipped); // Collector rotated it independently.
                            continue;
                        }
                        throw Busy();
                    }
                }
                if (VerifiedStamp(directory, source, candidate, temporary, true, ct) is null) throw Busy();
                directory.Flush();
                SaveState(IngressCleanupState.Detached);
            }
            if (item.State == IngressCleanupState.Detached)
            {
                if (directory.Exists(temporary))
                {
                    if (VerifiedStamp(directory, source, candidate, temporary, true, ct) is not { } stamp)
                        throw Busy();
                    await authorize(ct);
                    if (!directory.Delete(temporary, stamp)) throw Busy();
                }
                directory.Flush();
                SaveState(IngressCleanupState.Removed);
            }

            void SaveState(IngressCleanupState state)
            {
                item = item with { State = state };
                receipt.Items[index] = item;
                SaveReceipt(requestId, receiptBinding, receipt, completed: false);
            }
        }

        var removed = receipt.Items.Where(item => item.State == IngressCleanupState.Removed).ToArray();
        var result = new IngressCleanupResult(GroupId, requestId,
            removed.Sum(item => item.Candidate.Stamp.Length), removed.Length, receipt.Items.Length - removed.Length);
        SaveReceipt(requestId, receiptBinding, new([], result), completed: true);
        return result;
    }

    private IngressFileStamp? VerifiedStamp(ManagedIngressFile directory, IngressSource source, IngressCleanupCandidate candidate,
        string name, bool detached, CancellationToken ct)
    {
        if (!Rotated(candidate.Signal, candidate.Name) || !Hex(candidate.Digest) ||
            directory.Stamp(source.ActiveName)?.Identity == candidate.Stamp.Identity) return null;
        if (!detached && (store.GetIngressAcknowledgment(candidate.Signal, candidate.Stamp.Identity) is not { } ack ||
            ack.Length != candidate.Stamp.Length || ack.Digest != candidate.Digest)) return null;
        if (directory.Read(name, ct) is not { } file) return null;
        var stamp = file.Stamp;
        return (detached
                ? stamp.Identity == candidate.Stamp.Identity && stamp.Length == candidate.Stamp.Length &&
                  stamp.Modified == candidate.Stamp.Modified && stamp.ModifiedNanos == candidate.Stamp.ModifiedNanos
                : stamp == candidate.Stamp) &&
            AcknowledgedIngress.Digest(file.Bytes) == candidate.Digest ? stamp : null;
    }

    private Microsoft.Win32.SafeHandles.SafeFileHandle Lock()
    {
        var root = IngressSource.Resolve(options, "logs")?.Root ?? IngressSource.Resolve(options, "traces")?.Root;
        return root is not null && ManagedIngressFile.LockRoot(root) is { } lease ? lease : throw Busy();
    }

    private IngressCleanupReceipt Admit(string binding, string plan, string request, string receiptBinding) =>
        store.IngressCleanupJournal(connection =>
        {
            using var tx = connection.BeginTransaction();
            var previous = ReadRow(connection, tx, "SELECT binding, body FROM ingress_cleanup_receipt WHERE id=$id;", request);
            if (previous is { } exact)
            {
                if (exact.Binding != receiptBinding) throw Stale();
                return JsonSerializer.Deserialize(exact.Body, IngressCleanupJson.Default.IngressCleanupReceipt) ?? throw Busy();
            }
            var reviewed = ReadRow(connection, tx, "SELECT binding, body FROM ingress_cleanup_plan WHERE id=$id AND created >= $minimum;",
                plan, Now - 900);
            if (reviewed is not { } expected || expected.Binding != binding) throw Stale();
            var items = JsonSerializer.Deserialize(expected.Body, IngressCleanupJson.Default.IngressCleanupCandidateArray) ?? [];
            if (items.Length > MaxCandidates) throw Busy();
            var receipt = new IngressCleanupReceipt(items.Select(item => new IngressCleanupItem(item, IngressCleanupState.Pending)).ToArray());
            using var admit = connection.CreateCommand();
            admit.Transaction = tx;
            admit.CommandText = """
                INSERT INTO ingress_cleanup_receipt (id,binding,completed,body) SELECT $request,$binding,NULL,$body
                WHERE (SELECT COUNT(*) FROM ingress_cleanup_receipt) < 1024;
                """;
            admit.Parameters.AddWithValue("$request", request);
            admit.Parameters.AddWithValue("$binding", receiptBinding);
            admit.Parameters.AddWithValue("$body", JsonSerializer.Serialize(receipt, IngressCleanupJson.Default.IngressCleanupReceipt));
            if (admit.ExecuteNonQuery() != 1) throw Busy();
            using var discard = connection.CreateCommand();
            discard.Transaction = tx;
            discard.CommandText = "DELETE FROM ingress_cleanup_plan WHERE id=$id;";
            discard.Parameters.AddWithValue("$id", plan);
            discard.ExecuteNonQuery();
            tx.Commit();
            return receipt;
        }, durable: true);

    private void SaveReceipt(string request, string binding, IngressCleanupReceipt receipt, bool completed)
    {
        store.IngressCleanupJournal(connection =>
        {
            if (Execute(connection, "UPDATE ingress_cleanup_receipt SET completed=$completed, body=$body WHERE id=$id AND binding=$binding;",
                ("$completed", completed ? Now : DBNull.Value),
                ("$body", JsonSerializer.Serialize(receipt, IngressCleanupJson.Default.IngressCleanupReceipt)),
                ("$id", request), ("$binding", binding)) != 1) throw Busy();
            return 0;
        }, durable: true);
    }

    private static long Count(SqliteConnection connection, string table)
    {
        using var statement = connection.CreateCommand();
        statement.CommandText = "SELECT COUNT(*) FROM " + table;
        return (long)(statement.ExecuteScalar() ?? 0L);
    }

    private static (string Binding, string Body)? ReadRow(SqliteConnection connection, SqliteTransaction tx, string sql,
        string id, long? minimum = null)
    {
        using var statement = connection.CreateCommand();
        statement.Transaction = tx;
        statement.CommandText = sql;
        statement.Parameters.AddWithValue("$id", id);
        if (minimum is not null) statement.Parameters.AddWithValue("$minimum", minimum.Value);
        using var result = statement.ExecuteReader();
        return result.Read() ? (result.GetString(0), result.GetString(1)) : null;
    }

    private static int Execute(SqliteConnection connection, string sql, params (string Key, object Value)[] parameters)
    {
        using var statement = connection.CreateCommand();
        statement.CommandText = sql;
        foreach (var (key, value) in parameters) statement.Parameters.AddWithValue(key, value);
        return statement.ExecuteNonQuery();
    }

    internal static bool Hex(string value) => value.Length == 64 && value.All(ch => ch is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static bool Rotated(string signal, string name)
    {
        if (signal is not ("logs" or "traces") || !name.StartsWith(signal + "-", StringComparison.Ordinal)) return false;
        const int timestampLength = 23;
        var rotation = name.AsSpan(signal.Length + 1);
        // The configured Collector 0.155.0 file exporter uses Timberjack's size-triggered
        // rotation names. Older file exporters omitted the reason.
        if (rotation.Length <= timestampLength || rotation[timestampLength..] is not ("-size.jsonl" or ".jsonl")) return false;
        return DateTime.TryParseExact(rotation[..timestampLength], "yyyy-MM-dd'T'HH-mm-ss.fff",
            CultureInfo.InvariantCulture, DateTimeStyles.None, out _);
    }

    internal static HostyProviderException Invalid(string message) => new("invalid_input", message, 400);
    private static HostyProviderException Stale() => new("storage_preview_changed", "Review the current ingress cleanup candidates again.", 409);
    internal static HostyProviderException Busy() => new("storage_owner_busy", "Telemetry cannot verify or finish ingress cleanup right now.", 503);
}
