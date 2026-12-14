"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { useConfirmation } from "@/components/reui/confirmation";
import { toast } from "@/components/reui/operation-toast";
import { backupRestoreDescription } from "../backup-coverage";
import { isAuthRequiredRedirectError, readCoreError, redirectToCoreLoginIfAuthRequired } from "../core-api";
import { fetchCore } from "../core-transport.js";
import type { ShellActionsContextValue } from "../shell-context";
import { emptyDetailPanelState } from "../state";
import type {
  BackupsResponse, CoreApp, CoreBackup, CoreBackupCleanupApplyResponse, CoreBackupCleanupPlan, DetailPanelState,
} from "../types";

type Options = Pick<ShellActionsContextValue, "coreOrigin" | "refresh"> & {
  sendCsrfJson: (endpoint: string, body: unknown, method: string, cancellation: { untilDispatch: AbortSignal }) => Promise<Response>;
  userId: string | null;
  app: CoreApp | null;
  appEndpoint: (app: CoreApp, suffix: string) => string;
  confirm: ReturnType<typeof useConfirmation>["confirm"];
};

type Owner = { coreOrigin: string; userId: string | null; appId: string | null; installationId: string | null };
type Visit = {
  owner: Owner;
  url: string | null;
  signal: AbortSignal;
  listRead: number;
  preview: number;
  plan: CoreBackupCleanupPlan | null;
  pending: Set<string>;
};
type Panel = DetailPanelState & { busyAction: string | null };
type BackupResult = { backup?: CoreBackup | null; runtimeRecovery?: "waiting" | "restored" | "not_required" };

async function read<T>(visit: Visit, url: string) {
  const response = await fetchCore(url, { credentials: "include", signal: visit.signal });
  visit.signal.throwIfAborted();
  redirectToCoreLoginIfAuthRequired(response, visit.owner.coreOrigin);
  if (!response.ok) throw new Error(await readCoreError(response));
  return await response.json() as T;
}

function ownsPlan(app: CoreApp, plan: CoreBackupCleanupPlan) {
  return plan.appId === app.id && plan.candidates.every(candidate => candidate.appId === app.id);
}

export function useAppBackups({ app, coreOrigin, userId, appEndpoint, confirm, sendCsrfJson, refresh }: Options) {
  const appId = app?.id ?? null;
  const installationId = app?.installationId ?? null;
  const url = app ? appEndpoint(app, "/backups") : null;
  // Object identity distinguishes two visits to A separated by a visit to B.
  const owner = useMemo(() => ({ coreOrigin, userId, appId, installationId }), [coreOrigin, userId, appId, installationId]);
  const active = useRef<Visit | null>(null);
  const [panel, setPanel] = useState<(Panel & { owner: Owner }) | null>(null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = { owner, url, signal: controller.signal, listRead: 0, preview: 0, plan: null, pending: new Set() };
    return () => {
      active.current = null;
      controller.abort();
    };
  }, [owner, url]);

  const update = useCallback((visit: Visit, patch: Partial<Panel>) => {
    if (visit.signal.aborted) return;
    setPanel(previous => ({
      ...(previous?.owner === visit.owner ? previous : { ...emptyDetailPanelState(), busyAction: null, owner: visit.owner }),
      ...patch,
    }));
  }, []);

  const load = useCallback(async (visit: Visit) => {
    if (!visit.url || visit.signal.aborted) return;
    const request = ++visit.listRead;
    ++visit.preview;
    visit.plan = null;
    update(visit, { ...emptyDetailPanelState(), loading: true });
    try {
      const result = await read<BackupsResponse>(visit, visit.url);
      if (request === visit.listRead) update(visit, { loading: false, backups: result.backups });
    } catch (error) {
      if (request !== visit.listRead || isAuthRequiredRedirectError(error)) return;
      update(visit, { loading: false, error: error instanceof Error ? error.message : "Core backups are unavailable." });
    }
  }, [update]);

  useEffect(() => {
    const visit = active.current;
    if (visit?.owner === owner && visit.url) void load(visit);
  }, [owner, load]);

  const run = useCallback(async (target: CoreApp, key: string, operation: (visit: Visit) => Promise<void>) => {
    const visit = active.current;
    if (!visit || visit.owner !== owner || !owner.userId) return;
    // Manual creation can also be requested from outside the Backups tab.
    if (!owner.appId && key !== "backup") return;
    if (owner.appId && (owner.appId !== target.id || owner.installationId !== (target.installationId ?? null))) return;
    const action = `${target.id}:${key}`;
    if (visit.pending.has(action)) return;
    visit.pending.add(action);
    update(visit, { busyAction: action, error: null });
    try {
      await operation(visit);
    } catch (error) {
      if (visit.signal.aborted || isAuthRequiredRedirectError(error)) return;
      const message = error instanceof Error ? error.message : "Backup operation incomplete.";
      update(visit, { error: message });
      if (key === "backup") toast.error("Backup operation incomplete", { description: message, appId: target.id });
    } finally {
      visit.pending.delete(action);
      update(visit, { busyAction: [...visit.pending].at(-1) ?? null });
    }
  }, [owner, update]);

  const createManualBackup = useCallback((target: CoreApp) => run(target, "backup", async visit => {
    let result: BackupResult | null;
    try {
      const response = await sendCsrfJson(appEndpoint(target, "/backups"), { reason: "manual" }, "POST", { untilDispatch: visit.signal });
      result = await response.json() as BackupResult | null;
    } catch (error) {
      // A restart error may follow a committed archive. Read the actual state once, never retry the POST.
      if (visit.signal.aborted || isAuthRequiredRedirectError(error)) return;
      await refresh();
      await load(visit);
      throw error;
    }
    visit.signal.throwIfAborted();
    await refresh();
    await load(visit);
    visit.signal.throwIfAborted();
    if (!result?.backup?.backupId || result.backup.appId !== target.id) throw new Error("No backup was created.");
    if (result.runtimeRecovery === "waiting") {
      toast.warning("Backup created", { description: `${target.displayName} is waiting to resume.` });
    } else {
      toast.success("Backup created", { description: target.displayName });
    }
  }), [run, sendCsrfJson, appEndpoint, refresh, load]);

  function restoreBackup(target: CoreApp, backup: CoreBackup) {
    return run(target, `restore:${backup.backupId}`, async visit => {
      if (backup.appId !== target.id || !await confirm({ title: "Restore backup?", description: backupRestoreDescription(target, backup), action: "Restore backup", destructive: true })) return;
      await sendCsrfJson(appEndpoint(target, `/backups/${encodeURIComponent(backup.backupId)}/restore`), { createPreRestoreBackup: true }, "POST", { untilDispatch: visit.signal });
      visit.signal.throwIfAborted();
      await refresh();
      await load(visit);
      if (!visit.signal.aborted) toast.success("Backup restored", { description: backup.backupId });
    });
  }

  function deleteBackup(target: CoreApp, backup: CoreBackup) {
    return run(target, `delete-backup:${backup.backupId}`, async visit => {
      if (backup.appId !== target.id || !await confirm({ title: "Delete backup?", description: `${target.displayName} · ${backup.backupId}. This backup will be permanently deleted.`, action: "Delete backup", destructive: true })) return;
      const response = await sendCsrfJson(appEndpoint(target, `/backups/${encodeURIComponent(backup.backupId)}`), undefined, "DELETE", { untilDispatch: visit.signal });
      const result = await response.json() as { deleted?: boolean };
      await load(visit);
      if (result?.deleted !== true) throw new Error("Core did not confirm backup deletion. Check the backup list before retrying.");
      if (!visit.signal.aborted) toast.success("Backup deleted", { description: backup.backupId });
    });
  }

  function previewBackupCleanup(target: CoreApp) {
    return run(target, "backup-cleanup-plan", async visit => {
      const request = ++visit.preview;
      visit.plan = null;
      update(visit, { backupCleanupPlan: null });
      try {
        const plan = await read<CoreBackupCleanupPlan>(visit, appEndpoint(target, "/backups/cleanup/plan"));
        if (visit.signal.aborted || request !== visit.preview) return;
        if (!ownsPlan(target, plan)) throw new Error("This cleanup plan belongs to another application. Preview again.");
        visit.plan = plan;
        update(visit, { backupCleanupPlan: plan });
      } catch (error) {
        if (request === visit.preview) throw error;
      }
    });
  }

  function applyBackupCleanup(target: CoreApp, plan: CoreBackupCleanupPlan) {
    return run(target, "backup-cleanup", async visit => {
      const current = () => !visit.signal.aborted && visit.plan === plan && ownsPlan(target, plan);
      if (!current() || !await confirm({ title: "Delete backup cleanup candidates?", description: `${target.displayName}: permanently delete ${plan.candidates.length} backups from the reviewed cleanup plan.`, action: "Delete backups", destructive: true })) return;
      if (!current()) return;
      const response = await sendCsrfJson(appEndpoint(target, "/backups/cleanup"), { planDigest: plan.planDigest }, "POST", { untilDispatch: visit.signal });
      const result = await response.json() as CoreBackupCleanupApplyResponse;
      await load(visit);
      if (visit.signal.aborted) return;
      if (result.skipped.length) throw new Error(`${result.skipped.length} backup cleanup candidates were skipped; refresh and preview again.`);
      toast.success("Backup cleanup complete", { description: `${result.deleted.length} deleted` });
    });
  }

  return {
    detail: panel?.owner === owner ? panel : emptyDetailPanelState(),
    busyAction: panel?.owner === owner ? panel.busyAction : null,
    loadAppBackups: () => { if (active.current?.owner === owner) return load(active.current); },
    createManualBackup, restoreBackup, deleteBackup, previewBackupCleanup, applyBackupCleanup,
  };
}
