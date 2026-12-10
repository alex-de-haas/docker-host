"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { DevelopmentWorkspace } from "./development-api";
import { workspaceOriginSessionId } from "./workspace-navigation";

const emptyPins: ReadonlySet<string> = new Set();
const serverSnapshot = () => emptyPins;
const changed = "hosty.harness.navigation-pin-changed";
type PinChange = { value: string | null; after?: string };
const unsavedChanges = new Map<string, PinChange>();

function pinStore(userId?: string | null) {
  const prefix = userId ? `hosty.harness.navigation-pins.v1.${encodeURIComponent(userId)}:` : null;
  let pins = emptyPins;

  function subscribe(notify: () => void) {
    if (!prefix) return () => {};
    const refresh = () => {
      const current = new Set<string>();
      try {
        for (const key of Object.keys(window.localStorage)) {
          if (key.startsWith(prefix)) current.add(key.slice(prefix.length));
        }
      } catch { /* The browser may restrict storage. */ }
      for (const [key, { value }] of unsavedChanges) {
        if (!key.startsWith(prefix)) continue;
        if (value) current.add(key.slice(prefix.length));
        else current.delete(key.slice(prefix.length));
      }
      pins = current;
      notify();
    };
    const storageChanged = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(prefix)) refresh();
    };
    window.addEventListener("storage", storageChanged);
    window.addEventListener(changed, refresh);
    refresh();
    return () => {
      window.removeEventListener("storage", storageChanged);
      window.removeEventListener(changed, refresh);
    };
  }

  function readPin(key: string) {
    const storageKey = prefix + key;
    const pending = unsavedChanges.get(storageKey);
    if (pending) return pending.value;
    try { return window.localStorage.getItem(storageKey); }
    catch { return null; }
  }

  function persist(key: string, value: string | null) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
      unsavedChanges.delete(key);
    } catch { /* Keep this change for the page and retry on the next action. */ }
  }

  function updatePins(changes: [key: string, value: string | null, after?: string][]) {
    if (!prefix) return;
    for (const [key, value, after] of changes) unsavedChanges.set(prefix + key, { value, after: after && prefix + after });
    const pending = [...unsavedChanges].filter(([key]) => key.startsWith(prefix));
    for (const [key, change] of pending) {
      if (!change.after) persist(key, change.value);
    }
    // Keep a saved source pin until its replacement (or a subsequent unpin) succeeds.
    for (const [key, change] of pending) {
      if (change.after && !unsavedChanges.has(change.after)) persist(key, change.value);
    }
    window.dispatchEvent(new Event(changed));
  }

  function togglePin(key: string, context?: string) {
    updatePins([[key, pins.has(key) ? null : context ?? "1"]]);
  }

  function transferPin(session: string, workspace: string) {
    const value = readPin(session);
    // An explicit chat shortcut created inside this workspace stays a chat shortcut.
    if (!value || value === workspace) return;
    updatePins([[workspace, "1"], [session, null, workspace]]);
  }

  return { subscribe, snapshot: () => pins, togglePin, transferPin };
}

export function useNavigationPins(userId?: string | null, workspaces?: readonly DevelopmentWorkspace[]) {
  const store = useMemo(() => pinStore(userId), [userId]);
  const pins = useSyncExternalStore(store.subscribe, store.snapshot, serverSnapshot);
  const origins = useMemo(() => {
    const map = new Map<string, string>();
    for (const workspace of workspaces ?? []) {
      const viewer = workspace.participation?.viewerUserId;
      if (viewer && viewer !== userId) continue;
      const sessionId = workspaceOriginSessionId(workspace);
      if (sessionId) map.set(`session:${sessionId}`, `workspace:${workspace.id}`);
    }
    return map;
  }, [workspaces, userId]);
  useEffect(() => {
    for (const [session, workspace] of origins) {
      if (pins.has(session)) store.transferPin(session, workspace);
    }
  }, [store, origins, pins]);
  return { pins, togglePin: (key: string, context = origins.get(key)) => store.togglePin(key, context) };
}
