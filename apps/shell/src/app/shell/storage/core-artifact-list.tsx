"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { fetchCore } from "../core-transport.js";
import { isAuthRequiredRedirectError, readCoreError, redirectToCoreLoginIfAuthRequired } from "../core-api";
import { InlineError } from "../ui";
import { formatStorageBytes } from "./storage-data";

type Artifact = { kind: string; relativePath: string; state: "protected" | "candidate" | "unknown"; reason: string; logicalBytes: number | null };
type Evidence = { items: Artifact[]; partial: boolean; cliCoverage: string };

export function CoreArtifactList({ coreOrigin }: { coreOrigin: string }) {
  const [request, setRequest] = useState(0);
  const [data, setData] = useState<Evidence | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!request) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await fetchCore(`${coreOrigin}/api/storage/core-artifacts`, {
          signal: abort.signal, credentials: "include",
        });
        redirectToCoreLoginIfAuthRequired(response, coreOrigin);
        if (response.status === 404) throw new Error("This Core version does not report update files.");
        if (!response.ok) throw new Error(await readCoreError(response));
        const next: Evidence = await response.json();
        if (!abort.signal.aborted) setData(next);
      } catch (cause) {
        if (!abort.signal.aborted && !isAuthRequiredRedirectError(cause))
          setError(cause instanceof Error ? cause.message : "Could not inspect Core update files.");
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [coreOrigin, request]);

  return <section aria-label="Core update files" className="space-y-2">
    <Button variant="outline" size="sm" disabled={loading} onClick={() => {
      setLoading(true); setError(null); setRequest(previous => previous + 1);
    }}>{loading ? "Checking update files…" : "Inspect Core update files"}</Button>
    {error && <InlineError message={error} />}
    {data && <>
      {data.cliCoverage === "outside-managed-root" && <p className="text-xs text-muted-foreground">The CLI is installed outside this data root.</p>}
      {data.partial && <p className="text-xs text-muted-foreground">Some update files could not be inspected.</p>}
      {data.items.length === 0 && <p className="text-sm">No update files were identified in the inspected locations.</p>}
      <ul className="divide-y">{data.items.map(item => <li key={item.kind + ":" + item.relativePath} className="space-y-1 py-2">
        <div className="flex items-start justify-between gap-2 text-sm">
          <code className="break-all">{item.relativePath}</code>
          {item.logicalBytes != null && <span className="shrink-0 tabular-nums">{formatStorageBytes(item.logicalBytes)}</span>}
        </div>
        <p className="text-xs text-muted-foreground">{{ protected: "Protected", candidate: "Cleanup candidate", unknown: "Unverified" }[item.state] ?? item.state} · {item.reason.replaceAll("-", " ")}</p>
      </li>)}</ul>
    </>}
  </section>;
}
