using Microsoft.Data.Sqlite;

namespace Haas.Hosty.TelemetryBackend;

internal sealed record IngressProgress(string Identity, long Offset, string PrefixDigest, bool CompletePrefix);
internal sealed record IngressAcknowledgment(string Identity, long Length, string Digest);

internal sealed partial class SqliteTelemetryStore
{
    private void InitializeIngress() => Execute("""
        CREATE TABLE IF NOT EXISTS ingress_progress (
            signal TEXT PRIMARY KEY, identity TEXT NOT NULL, end_offset INTEGER NOT NULL,
            prefix_digest TEXT NOT NULL, complete_prefix INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS ingress_ack (
            signal TEXT NOT NULL, identity TEXT NOT NULL, length INTEGER NOT NULL, digest TEXT NOT NULL,
            seen INTEGER NOT NULL, PRIMARY KEY (signal, identity));
        CREATE TABLE IF NOT EXISTS ingress_cleanup_plan (
            id TEXT PRIMARY KEY, binding TEXT NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ingress_cleanup_receipt (
            id TEXT PRIMARY KEY, binding TEXT NOT NULL, completed INTEGER, body TEXT NOT NULL);
        """);

    internal IngressProgress? GetIngressProgress(string signal)
    {
        lock (gate) return GetIngressProgress(signal, transaction: null);
    }

    private IngressProgress? GetIngressProgress(string signal, SqliteTransaction? transaction)
    {
        using var cmd = connection.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = "SELECT identity, end_offset, prefix_digest, complete_prefix FROM ingress_progress WHERE signal = $signal;";
        AddParam(cmd, "$signal", signal);
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? new(reader.GetString(0), reader.GetInt64(1), reader.GetString(2), reader.GetBoolean(3)) : null;
    }

    internal IngressAcknowledgment? GetIngressAcknowledgment(string signal, string identity)
    {
        lock (gate)
        {
            using var cmd = connection.CreateCommand();
            cmd.CommandText = "SELECT length, digest FROM ingress_ack WHERE signal = $signal AND identity = $identity;";
            AddParam(cmd, "$signal", signal);
            AddParam(cmd, "$identity", identity);
            using var reader = cmd.ExecuteReader();
            return reader.Read() ? new(identity, reader.GetInt64(0), reader.GetString(1)) : null;
        }
    }

    internal bool CommitIngress(string signal, IngressProgress? previous, IngressProgress next,
        IngressAcknowledgment? ack, IReadOnlyList<ParsedOtlpLog> logs, IReadOnlyList<ParsedOtlpSpan> spans)
    {
        lock (gate)
        {
            // The collector's raw file remains the source until the authoritative rows and the
            // exact byte acknowledgment commit together with a durable WAL flush.
            Execute("PRAGMA synchronous=FULL;");
            try
            {
                using var tx = connection.BeginTransaction();
                if (GetIngressProgress(signal, tx) != previous) return false;
                RecordLogs(logs, tx);
                RecordSpans(spans, tx);
                using var cmd = connection.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    INSERT INTO ingress_progress VALUES($signal, $identity, $offset, $prefix, $complete)
                    ON CONFLICT(signal) DO UPDATE SET identity=excluded.identity, end_offset=excluded.end_offset,
                        prefix_digest=excluded.prefix_digest, complete_prefix=excluded.complete_prefix;
                    INSERT INTO ingest_state VALUES($signal, $offset)
                    ON CONFLICT(name) DO UPDATE SET offset=excluded.offset;
                    """;
                AddParam(cmd, "$signal", signal);
                AddParam(cmd, "$identity", next.Identity);
                AddParam(cmd, "$offset", next.Offset);
                AddParam(cmd, "$prefix", next.PrefixDigest);
                AddParam(cmd, "$complete", next.CompletePrefix ? 1 : 0);
                cmd.ExecuteNonQuery();
                if (ack is not null)
                {
                    using var insert = connection.CreateCommand();
                    insert.Transaction = tx;
                    insert.CommandText = """
                        INSERT INTO ingress_ack VALUES($signal, $identity, $length, $digest, $seen)
                        ON CONFLICT(signal, identity) DO UPDATE SET length=excluded.length, digest=excluded.digest, seen=excluded.seen;
                        DELETE FROM ingress_ack WHERE signal = $signal AND identity NOT IN
                            (SELECT identity FROM ingress_ack WHERE signal=$signal ORDER BY seen DESC, identity LIMIT 128);
                        """;
                    AddParam(insert, "$signal", signal);
                    AddParam(insert, "$identity", ack.Identity);
                    AddParam(insert, "$length", ack.Length);
                    AddParam(insert, "$digest", ack.Digest);
                    AddParam(insert, "$seen", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                    insert.ExecuteNonQuery();
                }
                tx.Commit();
                return true;
            }
            finally { Execute("PRAGMA synchronous=NORMAL;"); }
        }
    }

    // Owners share this gate with the ordinary store but never hold it during mediation or file I/O.
    internal T IngressCleanupJournal<T>(Func<SqliteConnection, T> action, bool durable = false)
    {
        lock (gate)
        {
            if (!durable) return action(connection);
            Execute("PRAGMA synchronous=FULL;");
            try { return action(connection); }
            finally { Execute("PRAGMA synchronous=NORMAL;"); }
        }
    }
}
