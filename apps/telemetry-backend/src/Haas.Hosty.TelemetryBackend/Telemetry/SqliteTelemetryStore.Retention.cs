namespace Haas.Hosty.TelemetryBackend;

internal sealed record RetentionLimits(double MetricsDays, double LogsDays, double TracesDays, long MaxBytes)
{
    public bool IsValid => MetricsDays is >= 0.01 and <= 3650 && LogsDays is >= 0.01 and <= 3650 &&
        TracesDays is >= 0.01 and <= 3650 && MaxBytes is >= 1_048_576 and <= 1_099_511_627_776;
}

internal sealed record RetentionSettings(string Revision, string Source, RetentionLimits Limits, RetentionLimits HostDefaults);
internal sealed record RetentionDraft(string Revision, string Source, RetentionLimits? Limits);
internal sealed record RetentionReview(Guid Id, DateTimeOffset ExpiresAt, RetentionLimits Limits, long ActiveDatabaseBytes,
    long ExpiredMetrics, long ExpiredLogs, long ExpiredSpans);
internal sealed record RetentionConfirmation(Guid ReviewId);
internal sealed class RetentionConflictException : Exception;

internal sealed partial class SqliteTelemetryStore
{
    private sealed record PendingRetention(string Actor, RetentionDraft Draft, RetentionReview Review);
    private readonly Dictionary<Guid, PendingRetention> retentionReviews = new();
    internal const long PreviewCountLimit = 100_000;

    private void InitializeRetention() => Execute("""
        CREATE TABLE IF NOT EXISTS retention_settings (
            id INTEGER PRIMARY KEY CHECK (id=1), revision TEXT NOT NULL, actor TEXT NOT NULL,
            metrics_days REAL, logs_days REAL, traces_days REAL, max_bytes INTEGER
        );
        """);

    private RetentionLimits HostRetention => new(options.MetricsRetention.TotalDays, options.LogsRetention.TotalDays,
        options.TracesRetention.TotalDays, options.MaxDatabaseBytes);

    public RetentionSettings GetRetention()
    {
        lock (gate) return ReadRetention().Settings;
    }

    private (RetentionSettings Settings, string? Actor) ReadRetention()
    {
        var baseline = HostRetention;
        using var cmd = connection.CreateCommand();
        cmd.CommandText = "SELECT revision,actor,metrics_days,logs_days,traces_days,max_bytes FROM retention_settings WHERE id=1;";
        using var reader = cmd.ExecuteReader();
        if (!reader.Read()) return (new("initial", "host", baseline, baseline), null);
        var useHost = reader.IsDBNull(2);
        var limits = useHost ? baseline : new RetentionLimits(reader.GetDouble(2), reader.GetDouble(3), reader.GetDouble(4), reader.GetInt64(5));
        return (new(reader.GetString(0), useHost ? "host" : "custom", limits, baseline), reader.GetString(1));
    }

    private static (SignalTable Signal, long Cutoff)[] RetentionCutoffs(DateTimeOffset now, RetentionLimits limits)
    {
        long Cutoff(double days) => now.ToUnixTimeMilliseconds() - (long)TimeSpan.FromDays(days).TotalMilliseconds;
        return [(MetricPointsTable, Cutoff(limits.MetricsDays)), (LogRecordsTable, Cutoff(limits.LogsDays)),
            (SpansTable, (long)Math.Clamp((decimal)Cutoff(limits.TracesDays) * 1_000_000, long.MinValue, long.MaxValue))];
    }

    public RetentionReview PreviewRetention(string actor, RetentionDraft draft, DateTimeOffset now)
    {
        lock (gate)
        {
            var current = ReadRetention().Settings;
            if (draft.Revision != current.Revision) throw new RetentionConflictException();
            var limits = draft switch
            {
                { Source: "host", Limits: null } => current.HostDefaults,
                { Source: "custom", Limits.IsValid: true } => draft.Limits,
                _ => throw new ArgumentException("Choose host defaults or valid retention limits."),
            };
            foreach (var old in retentionReviews.Where(pair => pair.Value.Actor == actor || pair.Value.Review.ExpiresAt <= now)
                .Select(pair => pair.Key).ToArray()) retentionReviews.Remove(old);
            if (retentionReviews.Count >= 128) throw new RetentionConflictException();
            var counts = RetentionCutoffs(now, limits).Select(entry =>
            {
                using var cmd = connection.CreateCommand();
                cmd.CommandText = $"SELECT count(*) FROM (SELECT 1 FROM {entry.Signal.Table} WHERE {entry.Signal.OrderColumn} < $cutoff LIMIT {PreviewCountLimit + 1});";
                AddParam(cmd, "$cutoff", entry.Cutoff);
                return (long)cmd.ExecuteScalar()!;
            }).ToArray();
            var review = new RetentionReview(Guid.NewGuid(), now.AddMinutes(10), limits, DatabaseBytes(), counts[0], counts[1], counts[2]);
            retentionReviews.Add(review.Id, new(actor, draft, review));
            return review;
        }
    }

    public RetentionSettings ConfirmRetention(string actor, Guid reviewId, DateTimeOffset now)
    {
        lock (gate)
        {
            var before = ReadRetention();
            var revision = reviewId.ToString("N");
            if (before.Settings.Revision == revision && before.Actor == actor) return before.Settings;
            if (!retentionReviews.TryGetValue(reviewId, out var pending) || pending.Actor != actor ||
                pending.Review.ExpiresAt <= now || pending.Draft.Revision != before.Settings.Revision)
                throw new RetentionConflictException();
            var custom = pending.Draft.Limits;
            using var cmd = connection.CreateCommand();
            cmd.CommandText = """
                INSERT OR REPLACE INTO retention_settings (id,revision,actor,metrics_days,logs_days,traces_days,max_bytes)
                VALUES (1,$revision,$actor,$metrics,$logs,$traces,$bytes);
                """;
            AddParam(cmd, "$revision", revision);
            AddParam(cmd, "$actor", actor);
            AddParam(cmd, "$metrics", (object?)custom?.MetricsDays ?? DBNull.Value);
            AddParam(cmd, "$logs", (object?)custom?.LogsDays ?? DBNull.Value);
            AddParam(cmd, "$traces", (object?)custom?.TracesDays ?? DBNull.Value);
            AddParam(cmd, "$bytes", (object?)custom?.MaxBytes ?? DBNull.Value);
            cmd.ExecuteNonQuery();
            retentionReviews.Clear();
            return ReadRetention().Settings;
        }
    }
}
