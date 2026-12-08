import { providerIdentityParts } from "../../shared/provider-reference.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AgentApiError, type AgentHistorySessionState, type AgentProviderRef } from "@hosty-sdk/app/agent";
import { durableMkdir } from "../persistence.js";
import type { CoreAgentBackend } from "./core.js";
import type { SessionStore } from "../sessions/store.js";
import { ChatDelivery, type DeliveryDraft, type HistoryReceipt } from "./chat-delivery.js";
import { followLiveHistory } from "./live-history.js";

export type { HistoryReceipt, DeliveryDraft } from "./chat-delivery.js";

export type HistoryContactIssue = "denied" | "invalid" | "unavailable";
const providerKey = (p: AgentProviderRef) => JSON.stringify(providerIdentityParts(p));
type InstallationFeed = { stop: AbortController; ready: Promise<boolean>; attempted: Promise<boolean>; done: Promise<void>; supported?: boolean; retry?: AbortController };

export type ProviderHistoryHost = {
  /** Write a finalized provider fact into its chat. */
  importItem(id: string, provider: AgentProviderRef, fact: HistoryReceipt): Promise<void>;
  /** Forward a streaming fragment to open browser streams of the chat. */
  fragment(id: string, provider: AgentProviderRef, draft: DeliveryDraft, offset: number, text: string): void;
  /** Note that the provider no longer retains part of this chat's history. */
  unavailable(id: string, provider: AgentProviderRef, scope: { sessionId: string; epoch: string }, from: number, to: number): Promise<void>;
  contact(id: string, issue: HistoryContactIssue | null): Promise<void>;
  unsupported(id: string): void;
  state?(id: string, provider: AgentProviderRef, state: AgentHistorySessionState): Promise<void>;
  observeStatus?(id: string, provider: AgentProviderRef, signal: AbortSignal): Promise<void>;
};

/** Installation authority imports observations only into previously bound, owner-matching chats. */
export class ProviderHistoryFeeds {
  private readonly bindings = new Map<string, Map<string, Map<string, string>>>();
  private readonly current = new Map<string, { key: string; sessionId: string }>();
  private readonly feeds = new Map<string, InstallationFeed>();
  private readonly shutdown = new AbortController();
  readonly delivery: ChatDelivery;
  private readonly incomplete = new Set<string>();
  private readonly transport = new Map<string, HistoryContactIssue | null>();
  private readonly blocked = new Set<string>();

  constructor(private readonly store: SessionStore, private readonly backend: CoreAgentBackend, private readonly host: ProviderHistoryHost) {
    this.delivery = new ChatDelivery({
      importFact: (id, provider, fact) => host.importItem(id, provider, fact),
      fragment: (id, provider, draft, offset, text) => host.fragment(id, provider, draft, offset, text),
      unavailable: (id, provider, scope, from, to) => host.unavailable(id, provider, scope, from, to),
      resumePosition: (id, provider, sessionId, epoch, generation) => store.providerResumePosition(id, provider, sessionId, epoch, generation),
      blocked: async (id, failed) => {
        if (failed) this.blocked.add(id); else this.blocked.delete(id);
        const binding = this.current.get(id);
        if (binding) await host.contact(id, failed ? "invalid" : this.transport.get(binding.key) ?? null);
      },
    });
  }

  incompleteBindings(ids: string[]): void {
    const repaired = [...this.incomplete].some(id => !ids.includes(id));
    this.incomplete.clear();
    for (const id of ids) this.incomplete.add(id);
    if (repaired) for (const feed of this.feeds.values()) feed.retry?.abort();
  }

  /** Streaming drafts of a chat that have not been finalized yet. */
  drafts(id: string): DeliveryDraft[] { return this.delivery.drafts(id); }

  bind(provider: AgentProviderRef, sessionId: string, chatId: string, owner: string, historical = false): void {
    const key = providerKey(provider);
    if (!historical) {
      const previous = this.current.get(chatId);
      if (previous && previous.key !== key) this.removeBindings(chatId, previous.key);
      this.current.set(chatId, { key, sessionId });
    }
    let sessions = this.bindings.get(key);
    if (!sessions) this.bindings.set(key, sessions = new Map());
    let chats = sessions.get(sessionId);
    if (!chats) sessions.set(sessionId, chats = new Map());
    // A newly bound chat needs no reconnect: its first positioned record reveals any earlier gap,
    // which its own queue reads from the open stream.
    chats.set(chatId, owner);
  }

  unbind(chatId: string): void {
    this.incomplete.delete(chatId);
    this.blocked.delete(chatId);
    this.delivery.forget(chatId);
    this.current.delete(chatId);
    this.removeBindings(chatId);
  }

  private removeBindings(chatId: string, installation?: string): void {
    for (const [key, sessions] of this.bindings) {
      if (installation && key !== installation) continue;
      for (const [sessionId, chats] of sessions) if (chats.delete(chatId) && !chats.size) sessions.delete(sessionId);
      if (sessions.size) continue;
      this.bindings.delete(key);
      this.transport.delete(key);
      const feed = this.feeds.get(key);
      if (!feed) continue;
      feed.stop.abort();
      void feed.done.then(() => { if (this.feeds.get(key) === feed) this.feeds.delete(key); });
    }
  }

  start(provider: AgentProviderRef, probeUpgrade = false): Promise<boolean> {
    const key = providerKey(provider), existing = this.feeds.get(key);
    if (this.shutdown.signal.aborted || !this.bindings.has(key)) return Promise.resolve(false);
    if (existing && !existing.stop.signal.aborted && !(probeUpgrade && existing.supported === false))
      return existing.supported === false ? Promise.resolve(false) : existing.ready;
    let decide!: (supported: boolean) => void, acknowledge!: (handled: boolean) => void;
    const ready = new Promise<boolean>(resolve => { decide = resolve; });
    const attempted = new Promise<boolean>(resolve => { acknowledge = resolve; });
    const feed: InstallationFeed = { stop: new AbortController(), ready, attempted, done: Promise.resolve() };
    this.feeds.set(key, feed);
    const follow = () => this.follow(provider, supported => {
      feed.supported = supported; decide(supported); acknowledge(supported);
    }, () => acknowledge(true), feed);
    if (existing && existing.supported === false) existing.stop.abort();
    const run = async () => {
      const signal = AbortSignal.any([feed.stop.signal, this.shutdown.signal]);
      await Promise.all([follow(), this.monitorAttempts(provider, signal), this.deliverReceipts(provider, signal)]);
    };
    feed.done = (existing ? existing.done.then(run) : run()).finally(() => { decide(false); acknowledge(false); });
    return ready;
  }

  refresh(provider: AgentProviderRef): Promise<boolean> {
    const key = providerKey(provider), existing = this.feeds.get(key);
    if (existing && existing.supported !== false) existing.retry?.abort();
    const ready = this.start(provider, true);
    // The background owner can wait for definitive capability evidence across a temporary outage.
    // The HTTP caller receives an acknowledgement after its first probe.
    return this.feeds.get(key)?.attempted ?? ready;
  }

  /** Run status and acknowledgement continue independently of history SSE and every browser. */
  private async monitorAttempts(provider: AgentProviderRef, signal: AbortSignal) {
    const key = providerKey(provider);
    while (!signal.aborted) {
      const ids = [...this.current].filter(([, binding]) => binding.key === key).map(([id]) => id);
      const pendingStatus = ids[Symbol.iterator]();
      const observe = async () => {
        for (const id of pendingStatus) {
          if (signal.aborted) return;
          await this.host.observeStatus?.(id, provider, AbortSignal.any([signal, AbortSignal.timeout(12000)])).catch(() => {});
        }
      };
      await Promise.all(Array.from({ length: Math.min(ids.length, 4) }, observe));
      await delay(10000, undefined, { signal, ref: false }).catch(() => {});
    }
  }

  /** Persist each chat's delivered position before acknowledging it, so a restart resumes at or after it. */
  private async saveCursors(provider: AgentProviderRef, id: string, acknowledge: boolean, signal?: AbortSignal) {
    const key = providerKey(provider);
    const cursors = this.delivery.cursors(id, provider).filter(cursor => cursor.through > cursor.acknowledged);
    const unsaved = cursors.filter(cursor => cursor.through > cursor.persisted);
    if (unsaved.length) {
      await this.store.saveDeliveryCursors(id, unsaved.map(({ provider, sessionId, epoch, generation, through }) => ({ provider, sessionId, epoch, generation, through })));
      for (const cursor of unsaved) this.delivery.persisted(id, provider, cursor);
    }
    if (!acknowledge) return;
    for (const cursor of cursors) {
      const { sessionId, epoch, through } = cursor;
      if (!this.delivery.current(cursor) || !this.bindings.get(key)?.get(sessionId)?.has(id)) continue;
      await this.backend.acknowledgeHistory(provider, { sessionId, epoch, through }, AbortSignal.any([signal ?? this.shutdown.signal, AbortSignal.timeout(15000)]));
      this.delivery.acknowledged(id, provider, cursor);
    }
  }

  private async deliverReceipts(provider: AgentProviderRef, signal: AbortSignal) {
    const key = providerKey(provider);
    while (!signal.aborted) {
      const bound = new Set([...this.bindings.get(key)?.values() ?? []].flatMap(chats => [...chats.keys()]));
      for (const id of bound) {
        if (signal.aborted) return;
        try { await this.saveCursors(provider, id, true, signal); }
        catch { /* The provider keeps unacknowledged history; the next pass repeats the acknowledgement. */ }
      }
      await delay(10000, undefined, { signal, ref: false }).catch(() => {});
    }
  }

  private async report(key: string, issue: HistoryContactIssue | null): Promise<void> {
    this.transport.set(key, issue);
    for (const [id, binding] of this.current) {
      if (binding.key !== key) continue;
      if (!issue && this.blocked.has(id)) continue;
      await this.host.contact(id, issue).catch(() => {});
    }
  }

  private match(key: string, sessionId: string, userId: string): string | undefined {
    const chats = this.bindings.get(key)?.get(sessionId);
    const matching = [...chats ?? []].filter(([, owner]) => owner === userId);
    if (matching.length > 1) for (const [id] of matching) this.incomplete.add(id);
    return matching.length === 1 ? matching[0]![0] : undefined;
  }

  private async follow(provider: AgentProviderRef, decide: (supported: boolean) => void, unavailable: () => void, feed: InstallationFeed): Promise<void> {
    const signal = AbortSignal.any([this.shutdown.signal, feed.stop.signal]), key = providerKey(provider);
    const directory = path.join(this.store.dataDir, "provider-history");
    const filename = path.join(directory, createHash("sha256").update(key).digest("hex") + ".json");
    let failures = 0, knownSupported = false;
    while (!signal.aborted) {
      const retry = feed.retry = new AbortController();
      const attempt = AbortSignal.any([signal, retry.signal]);
      const started = Date.now();
      let stage = "subscribe", failed = false;
      try {
        await durableMkdir(directory);
        const grant = await this.backend.historyOptions(provider, attempt);
        await followLiveHistory(this.backend, provider, filename + ".live", attempt, this.delivery, {
          match: (session, owner) => this.match(key, session, owner),
          invalid: async (id, sessionId) => {
            const binding = this.current.get(id);
            if (binding?.key === key && binding.sessionId === sessionId) await this.host.contact(id, "invalid").catch(() => {});
          },
          ready: async () => { knownSupported = true; feed.supported = true; decide(true); failures = 0; stage = "import"; await this.report(key, null); },
          state: (id, state) => this.host.state?.(id, provider, state) ?? Promise.resolve(),
        }, grant);
      } catch (error) {
        if (signal.aborted) break;
        if (retry.signal.aborted) continue;
        failed = true;
        if (error instanceof AgentApiError && (error.code === "history_unsupported" || error.code === "history_live_unsupported")) {
          const wasFollowing = feed.supported === true;
          this.transport.delete(key);
          decide(false);
          if (wasFollowing) {
            for (const [id, binding] of this.current) if (binding.key === key) this.host.unsupported(id);
          }
          return;
        }
        const issue = error instanceof AgentApiError && [401, 403].includes(error.status) ? "denied"
          : stage === "import" || error instanceof AgentApiError && /invalid|budget/.test(error.code) ? "invalid" : "unavailable";
        // Keep a new binding waiting for a definitive capability result. A temporary failure
        // followed by an explicit unsupported response must still start its per-run observer.
        if (knownSupported) decide(true);
        else unavailable();
        if (failures === 0) console.warn("[provider-history]", { stage, reason: issue, durationMs: Date.now() - started, retry: "scheduled" });
        await this.report(key, issue).catch(() => {});
      }
      failures = failed ? failures + 1 : 0;
      await delay(Math.min(30000, 250 * 2 ** Math.min(failures, 7)), undefined, { signal: attempt, ref: false }).catch(() => {});
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    // Wake a stream paused on the delivery backlog first; otherwise its feed could never finish.
    this.delivery.stop();
    await Promise.all([...this.feeds.values()].map(feed => feed.done));
    await this.delivery.close();
    // Keep the delivered positions so the next start resumes after them.
    for (const { id, cursor } of this.delivery.unsaved())
      await this.store.saveDeliveryCursors(id, [cursor]).catch(() => {});
  }
}
