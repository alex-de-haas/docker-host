"use client";

import { useEffect, useState } from "react";
import { appFetch } from "@hosty-sdk/app/browser-auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readApiError } from "@/lib/api-client";

type Limits = { metricsDays: number; logsDays: number; tracesDays: number; maxBytes: number };
type Settings = { revision: string; source: "host" | "custom"; limits: Limits; hostDefaults: Limits };
type Review = { id: string; limits: Limits; expiredMetrics: number; expiredLogs: number; expiredSpans: number; activeDatabaseBytes: number };
const fields = [["metricsDays", "Metric samples", "days"], ["logsDays", "Log records", "days"], ["tracesDays", "Trace spans", "days"], ["maxBytes", "Database size limit", "MiB"]] as const;
const MiB = 1024 * 1024;

async function request<T>(action?: string, data?: object, signal?: AbortSignal): Promise<T> {
  const response = await appFetch("/api/retention", action ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, data }), signal,
  } : { signal });
  if (!response.ok) throw new Error(await readApiError(response));
  return response.json() as Promise<T>;
}

export default function RetentionPage() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [source, setSource] = useState<Settings["source"]>("host");
  const [limits, setLimits] = useState<Limits | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  function show(saved: Settings) {
    setSettings(saved); setLimits(saved.limits); setSource(saved.source); setReview(null);
  }
  useEffect(() => {
    const controller = new AbortController();
    request<Settings>(undefined, undefined, controller.signal).then(saved => {
      if (!controller.signal.aborted) { show(saved); setError(""); }
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [reload]);

  async function submit() {
    if (!settings || !limits || busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      if (review) {
        show(await request<Settings>("apply", { reviewId: review.id }));
        setMessage("Retention policy saved. The next scheduled prune uses these limits.");
      } else {
        setReview(await request<Review>("preview", { revision: settings.revision, source, limits: source === "custom" ? limits : null }));
      }
    } catch (err) { setError(err instanceof Error ? err.message : "Retention request failed."); }
    finally { setBusy(false); }
  }
  const displayed = source === "host" ? settings?.hostDefaults : limits;
  const count = (value: number) => value > 100000 ? "more than 100,000" : value.toLocaleString();
  return <section className="max-w-2xl space-y-5">
    <h1 className="text-2xl font-semibold">Telemetry retention</h1>
    {error && <p role="alert">{error} <Button size="sm" variant="link" onClick={() => setReload(reload + 1)}>Reload settings</Button></p>}
    {message && <p role="status">{message}</p>}
    {!settings && !error && <p role="status">Loading retention settings…</p>}
    {settings && displayed && <form className="space-y-5" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <fieldset className="space-y-3" disabled={busy || !!review}>
        <legend className="mb-2 font-medium">History limits</legend>
        <label className="flex items-center gap-2"><input type="checkbox" checked={source === "host"}
          onChange={event => { setSource(event.target.checked ? "host" : "custom"); setMessage(""); }} />Use host defaults</label>
        {fields.map(([key, label, unit]) => <label key={key} className="grid grid-cols-[1fr_8rem_3rem] items-center gap-2">
          {label}<Input type="number" required min={key === "maxBytes" ? 1 : 0.01} max={key === "maxBytes" ? 1048576 : 3650} step="any"
            disabled={source === "host"} value={Number.isFinite(displayed[key]) ? displayed[key] / (key === "maxBytes" ? MiB : 1) : ""}
            onChange={event => { setLimits({ ...displayed, [key]: event.target.valueAsNumber * (key === "maxBytes" ? MiB : 1) }); setMessage(""); }} />
          <span className="text-sm text-muted-foreground">{unit}</span></label>)}
      </fieldset>
      {review && <div className="space-y-2 rounded-lg border p-4" role="status">
        <h2 className="font-medium">Review history retention</h2>
        <p>At preview time, {count(review.expiredMetrics)} metric samples, {count(review.expiredLogs)} log records and {count(review.expiredSpans)} trace spans exceed these age limits.</p>
        <p>The database uses {(review.activeDatabaseBytes / MiB).toLocaleString(undefined, { maximumFractionDigits: 2 })} MiB of active pages. The size limit can also remove newer records from the largest signals.</p>
        <p>Pruning permanently removes history and runs regularly. The record counts can change as data arrives.</p>
      </div>}
      <div className="flex gap-2">
        <Button type="submit" variant={review ? "destructive" : "default"} disabled={busy}>{review ? "Confirm retention policy" : "Preview retention"}</Button>
        {review && <Button type="button" variant="outline" disabled={busy} onClick={() => setReview(null)}>Cancel</Button>}
      </div>
    </form>}
  </section>;
}
