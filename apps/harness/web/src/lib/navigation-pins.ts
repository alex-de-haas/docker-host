"use client";

import { useMemo, useSyncExternalStore } from "react";

const emptyPins: ReadonlySet<string> = new Set();
const serverSnapshot = () => emptyPins;
const changed = "hosty.harness.navigation-pin-changed";
const unsavedChanges = new Map<string, boolean>();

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
      for (const [key, pinned] of unsavedChanges) {
        if (!key.startsWith(prefix)) continue;
        if (pinned) current.add(key.slice(prefix.length));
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

  function togglePin(key: string) {
    if (!prefix) return;
    const storageKey = prefix + key;
    const pinned = !pins.has(key);
    try {
      // Independent entries allow two tabs to pin different rows concurrently.
      if (pinned) window.localStorage.setItem(storageKey, "1");
      else window.localStorage.removeItem(storageKey);
      unsavedChanges.delete(storageKey);
    } catch {
      unsavedChanges.set(storageKey, pinned);
    }
    window.dispatchEvent(new Event(changed));
  }

  return { subscribe, snapshot: () => pins, togglePin };
}

export function useNavigationPins(userId?: string | null) {
  const store = useMemo(() => pinStore(userId), [userId]);
  const pins = useSyncExternalStore(store.subscribe, store.snapshot, serverSnapshot);
  return { pins, togglePin: store.togglePin };
}
