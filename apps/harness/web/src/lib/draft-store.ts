"use client";

// Unsent text, kept per session in this browser.
//
// Harness seeds finalized handoff drafts on the server; subsequent composer edits stay local.
// Keep an explicit empty value so a cleared handoff draft does not reappear on reload. Reported 2026-08-18: text typed, panel closed to go copy an error message,
// text gone. Docking the panel removed the reason to close it; this removes the loss on reload, which
// docking does nothing about.
//
// Per session rather than one global draft: switching sessions and finding someone else's half-written
// sentence in the box would be its own kind of loss.

import { MENTION_DRAFT_PREFIX } from "./app-mentions";

const PREFIX = "hosty.assistant.draft.";
const DRAFT_FILE_SELECTION_PREFIX = "hosty.assistant.draft-file-selection.";

/** Long enough for any real message; short enough that local storage cannot be filled from the box. */
const MAX_DRAFT_CHARS = 32_000;
export function draftStorageText(text: string): string { return text.trim() ? text.slice(0, MAX_DRAFT_CHARS) : ""; }

/**
 * Reads, writes and clears are each guarded.
 *
 * Local storage throws in private modes and when a quota is reached, and a draft is a convenience:
 * losing one is the cost this feature exists to reduce, but *failing to open the assistant* because
 * a draft could not be stored would be a far worse trade.
 */
export function readDraft(sessionId: string, initial = ""): string {
  try {
    return window.localStorage.getItem(PREFIX + sessionId) ?? initial;
  } catch {
    return initial;
  }
}

export function writeDraft(sessionId: string, text: string): void {
  try {
    if (text.trim()) {
      window.localStorage.setItem(PREFIX + sessionId, draftStorageText(text));
    } else {
      // An emptied box is a decision too: leaving the old text behind would resurrect something the
      // operator deliberately cleared.
      window.localStorage.setItem(PREFIX + sessionId, "");
    }
  } catch {
    // Nothing to recover: the draft stays in the box for this page's lifetime, which is what the
    // operator can see anyway.
  }
}

export function clearDraft(sessionId: string): void {
  try {
    window.localStorage.removeItem(PREFIX + sessionId);
    window.localStorage.removeItem(MENTION_DRAFT_PREFIX + sessionId);
    window.localStorage.removeItem("hosty.assistant.attachments." + sessionId);
    window.localStorage.removeItem(DRAFT_FILE_SELECTION_PREFIX + sessionId);
    window.localStorage.removeItem("hosty.assistant.pending-send." + sessionId);
  } catch {
    // Ignored for the same reason.
  }
}

/**
 * Drops drafts belonging to sessions that no longer exist.
 *
 * Without this the store grows for the lifetime of the browser profile: every session ever opened
 * leaves a key behind, and the operator has no way to see or clear them.
 */
export function pruneDrafts(liveSessionIds: readonly string[]): void {
  try {
    const live = new Set(liveSessionIds);
    for (let index = window.localStorage.length - 1; index >= 0; index -= 1) {
      const key = window.localStorage.key(index);
      const prefix = [PREFIX, MENTION_DRAFT_PREFIX, "hosty.assistant.attachments.", "hosty.assistant.pending-send.", DRAFT_FILE_SELECTION_PREFIX]
        .find(candidate => key?.startsWith(candidate));
      if (key && prefix && !live.has(key.slice(prefix.length))) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignored: an unprunable store is untidy, never wrong.
  }
}

/** Stored upload references only; file bytes remain in the authorized session cache. */
export function readDraftAttachments(sessionId: string): { name: string; size: number }[] | null {
  try {
    const value = JSON.parse(localStorage.getItem("hosty.assistant.attachments." + sessionId) ?? "null");
    return Array.isArray(value) && value.every(a => typeof a.name === "string" && typeof a.size === "number") ? value : null;
  } catch { return null; }
}
export function writeDraftAttachments(sessionId: string, attachments: { name: string; size: number }[]): boolean {
  try { localStorage.setItem("hosty.assistant.attachments." + sessionId, JSON.stringify(attachments)); return true; }
  catch { return false; }
}

// File bytes remain with the original submission. Persist which of those files still belong to the editable draft.
export function readDraftFileSelection(sessionId: string, scope: string, draftId: string): string[] | null {
  try {
    const value = JSON.parse(localStorage.getItem(DRAFT_FILE_SELECTION_PREFIX + sessionId) ?? "null");
    return value?.scope === scope && value.draftId === draftId && Array.isArray(value.fileIds)
      && value.fileIds.every((id: unknown) => typeof id === "string") ? value.fileIds : null;
  } catch { return null; }
}

export function writeDraftFileSelection(sessionId: string, scope: string, draftId: string, fileIds: string[]): boolean {
  try { localStorage.setItem(DRAFT_FILE_SELECTION_PREFIX + sessionId, JSON.stringify({ scope, draftId, fileIds })); return true; }
  catch { return false; }
}

export function clearDraftFileSelection(sessionId: string, scope: string, draftId: string): void {
  try { if (readDraftFileSelection(sessionId, scope, draftId)) localStorage.removeItem(DRAFT_FILE_SELECTION_PREFIX + sessionId); }
  catch { /* An older selection cannot apply to a different submission. */ }
}
