import { setTimeout as delay } from "node:timers/promises";
import { AgentApiError, type AgentHistoryObservation, type AgentProviderRef } from "@hosty-sdk/app/agent";
import { providerIdentityParts, sameProviderRef } from "../../shared/provider-reference.js";

/** A provider history observation as delivered to one chat. A text-less completion carries its
 * assembled draft separately so the validated public event stays within its size limit. */
export type HistoryReceipt = AgentHistoryObservation & { replayed?: boolean; recoveryGeneration?: string; assembled?: string; assembledIncomplete?: true };
/** A handled position belongs to one provider session, epoch and archive generation. */
export type DeliveryCursor = { provider: AgentProviderRef; sessionId: string; epoch: string; generation: string; through: number };
export type DeliveryAck = { sessionId: string; epoch: string; through: number };

/** Reads consecutive positioned records of one provider session, pinned at a stream boundary. */
export type HistoryRangeReader = (through: string, sessionId: string, epoch: string, from: number, to: number) =>
  Promise<{ observations: AgentHistoryObservation[]; nextPosition: number | null }>;

/** One streaming message or tool output that has not been finalized yet. It is never written. */
export type DeliveryDraft = { key: string; fact: HistoryReceipt; text: string; firstPosition?: number; hasMessageStart?: boolean };

export interface ChatDeliveryHost {
  /** Write a finalized provider fact to the chat. Repeating a fact must not duplicate its records. */
  importFact(id: string, provider: AgentProviderRef, fact: HistoryReceipt): Promise<void>;
  /** Forward a streaming fragment to open browser streams; nothing is written. */
  fragment(id: string, provider: AgentProviderRef, draft: DeliveryDraft, offset: number, text: string): void;
  /** Record that the provider no longer retains a range of this chat's history. */
  unavailable(id: string, provider: AgentProviderRef, scope: { sessionId: string; epoch: string }, from: number, to: number): Promise<void>;
  /** The saved handled position of a provider session in this chat for this archive generation. */
  resumePosition(id: string, provider: AgentProviderRef, sessionId: string, epoch: string, generation: string): Promise<number>;
  /** Report whether the chat is currently blocked by a failing record. */
  blocked(id: string, failed: boolean): Promise<void>;
}

const MAX_QUEUED = 20_000;
const fragmentKinds = new Set(["message.delta", "tool.output"]);
const streamKey = (provider: AgentProviderRef, sessionId: string, epoch: string, generation: string) =>
  JSON.stringify([providerIdentityParts(provider), sessionId, epoch, generation]);

function draftKey(fact: HistoryReceipt): string | undefined {
  if (fact.item.kind !== "event") return;
  const { type, data, source } = fact.item.event;
  if (type === "message.started" || type === "message.delta" || type === "message.completed")
    return JSON.stringify([fact.runId, source.agentId, "message", String(data.messageId)]);
  if (type === "tool.output" || type === "tool.completed")
    return JSON.stringify([fact.runId, source.agentId, "tool", String(data.toolCallId)]);
}

const terminal = (fact: HistoryReceipt) => {
  const item = fact.item;
  if (item.kind === "snapshot") return item.snapshot.stopConfirmed;
  if (item.event.type === "result.available") return true;
  return item.event.type === "run.updated" && (item.event.data.snapshot as { stopConfirmed?: boolean } | undefined)?.stopConfirmed === true;
};

type Job = { kind: "fact"; provider: AgentProviderRef; fact: HistoryReceipt }
  | { kind: "catchUp"; provider: AgentProviderRef; sessionId: string; epoch: string; generation: string; head: number; through: string };
type Stream = Omit<DeliveryCursor, "through"> & {
  received: number; persisted: number; acknowledged: number; drafts: Map<string, DeliveryDraft>;
};

class RetryableDelivery extends Error {}

/** One chat's ordered delivery. Exactly one worker handles its records, in provider position order. */
class ChatLane {
  readonly jobs: Job[] = [];
  readonly streams = new Map<string, Stream>();
  private running?: Promise<void>;
  private failed = false;

  constructor(readonly id: string, private readonly feeds: ChatDelivery) {}

  push(job: Job) { this.jobs.push(job); this.wake(); }

  wake() {
    if (this.running) return;
    this.running = this.run().finally(() => { this.running = undefined; if (this.jobs.length && !this.feeds.closed) this.wake(); });
  }

  idle(): Promise<void> { return this.running ?? Promise.resolve(); }

  private async run() {
    let failures = 0;
    while (this.jobs.length && !this.feeds.closed) {
      const job = this.jobs[0]!;
      try {
        if (job.kind === "fact") await this.fact(job.provider, job.fact);
        else await this.catchUp(job);
        this.jobs.shift(); this.feeds.released(1);
        failures = 0;
        if (this.failed) { this.failed = false; await this.feeds.host.blocked(this.id, false).catch(() => {}); }
      } catch (error) {
        if (this.feeds.closed) return;
        const transient = error instanceof RetryableDelivery;
        if (transient && !this.feeds.reader(job.provider)) {
          // The stream that would fill this range is gone. Its next ready boundary catches up to the
          // provider's durable head, which covers this record too.
          this.jobs.shift(); this.feeds.released(1);
          continue;
        }
        // A temporary read failure retries quietly; a record that cannot be written blocks this chat.
        if (!transient && !this.failed) { this.failed = true; await this.feeds.host.blocked(this.id, true).catch(() => {}); }
        // The record stays first in this chat's queue. Other chats continue independently.
        await delay(Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)), undefined, { ref: false });
      }
    }
  }

  /** A restored provider archive starts a new generation; positions of an earlier generation never apply to it. */
  private async stream(provider: AgentProviderRef, sessionId: string, epoch: string, generation: string): Promise<Stream> {
    const key = streamKey(provider, sessionId, epoch, generation);
    let stream = this.streams.get(key);
    if (!stream) {
      const resumed = await this.feeds.host.resumePosition(this.id, provider, sessionId, epoch, generation);
      stream = this.streams.get(key) ?? { provider, sessionId, epoch, generation, received: resumed, persisted: resumed, acknowledged: 0, drafts: new Map() };
      for (const [other, previous] of this.streams)
        if (previous.sessionId === sessionId && previous.epoch === epoch && previous.generation !== generation
          && streamKey(previous.provider, sessionId, epoch, generation) === key) this.streams.delete(other);
      this.streams.set(key, stream);
    }
    return stream;
  }

  private async catchUp(job: Extract<Job, { kind: "catchUp" }>) {
    const stream = await this.stream(job.provider, job.sessionId, job.epoch, job.generation);
    if (job.head > stream.received) await this.fill(stream, job.provider, stream.received + 1, job.head, job.through);
  }

  private async fact(provider: AgentProviderRef, fact: HistoryReceipt) {
    const position = fact.sessionPosition;
    if (position === undefined || !fact.epoch) {
      // A transient observation has no position and no retention obligation.
      await this.feeds.host.importFact(this.id, provider, fact);
      return;
    }
    const stream = await this.stream(provider, fact.sessionId, fact.epoch, fact.recoveryGeneration ?? "");
    if (position <= stream.received) return;
    // Newer records of this chat wait until the missing interval is written in order.
    if (position > stream.received + 1) {
      const filled = await this.fill(stream, provider, stream.received + 1, position - 1, fact.cursor);
      if (!filled) return;
    }
    if (position <= stream.received) return;
    await this.apply(stream, provider, fact);
  }

  /** A replacement archive supplies its own catch-up boundary. A live fact waiting on the old
   * range must also yield to that catch-up, since its gap can no longer be filled in order. */
  private async fill(stream: Stream, provider: AgentProviderRef, from: number, to: number, through: string): Promise<boolean> {
    if (!this.feeds.current(stream)) return false;
    const read = this.feeds.reader(provider);
    if (!read) throw new RetryableDelivery("No provider history stream is open.");
    let next = from;
    while (next <= to && !this.feeds.closed) {
      let page: Awaited<ReturnType<HistoryRangeReader>>;
      try { page = await read(through, stream.sessionId, stream.epoch, next, to); }
      catch (error) {
        if (!this.feeds.current(stream)) return false;
        if (error instanceof AgentApiError && error.status === 410 && error.code === "history_range_unavailable") {
          await this.feeds.host.unavailable(this.id, provider, { sessionId: stream.sessionId, epoch: stream.epoch }, next, to);
          for (const draft of stream.drafts.values()) draft.hasMessageStart = false;
          stream.received = Math.max(stream.received, to);
          return true;
        }
        if (error instanceof TypeError || error instanceof Error && error.name === "TimeoutError" || error instanceof AgentApiError && error.retryable)
          throw new RetryableDelivery(error.message, { cause: error });
        throw error;
      }
      for (const observation of page.observations) {
        if (!this.feeds.current(stream)) return false;
        if (observation.sessionId !== stream.sessionId || observation.epoch !== stream.epoch)
          throw new AgentApiError("history_owner_invalid", "Range history changed its destination.", 502);
        const position = observation.sessionPosition ?? 0;
        if (position <= stream.received) continue;
        if (position !== stream.received + 1) throw new AgentApiError("history_range_invalid", "Range history skipped a position.", 502);
        await this.apply(stream, provider, { ...observation, replayed: true, recoveryGeneration: stream.generation });
      }
      if (!this.feeds.current(stream)) return false;
      if (page.nextPosition === null) break;
      next = Math.max(page.nextPosition, stream.received + 1);
    }
    return !this.feeds.closed;
  }

  private async apply(stream: Stream, provider: AgentProviderRef, fact: HistoryReceipt) {
    const position = fact.sessionPosition!, key = draftKey(fact);
    if (fact.item.kind === "event" && fragmentKinds.has(fact.item.event.type) && key) {
      const event = fact.item.event, text = String(event.type === "message.delta" ? event.data.text ?? "" : event.data.output ?? "");
      let draft = stream.drafts.get(key);
      if (!draft) stream.drafts.set(key, draft = { key, fact, text: "", firstPosition: position });
      const offset = draft.text.length;
      draft.text += text;
      stream.received = position;
      if (this.feeds.current(stream)) this.feeds.host.fragment(this.id, provider, draft, offset, text);
      return;
    }
    if (fact.item.kind === "event" && key) {
      const event = fact.item.event, draft = stream.drafts.get(key);
      if (event.type === "message.started") {
        // An oversized final message restarts its text as ordered parts under the same message ID.
        if (!draft || typeof event.data.text === "string")
          stream.drafts.set(key, { key, fact, text: String(event.data.text ?? ""), firstPosition: draft?.firstPosition ?? position, hasMessageStart: true });
      } else if (event.type === "message.completed" || event.type === "tool.completed") {
        const field = event.type === "message.completed" ? "text" : "output";
        if (draft && event.data[field] === undefined)
          fact = { ...fact, assembled: draft.text, ...(field === "text" && !draft.hasMessageStart ? { assembledIncomplete: true } : {}) };
      }
    }
    await this.feeds.host.importFact(this.id, provider, fact);
    stream.received = position;
    if (fact.item.kind === "event" && key && (fact.item.event.type === "message.completed" || fact.item.event.type === "tool.completed"))
      stream.drafts.delete(key);
    if (terminal(fact)) for (const [draftKey, draft] of stream.drafts) if (draft.fact.runId === fact.runId) stream.drafts.delete(draftKey);
  }

  /** The durable delivery position never passes the first fragment of a message that is still streaming. */
  through(stream: Stream): number {
    let through = stream.received;
    for (const draft of stream.drafts.values())
      if (draft.firstPosition !== undefined) through = Math.min(through, draft.firstPosition - 1);
    return through;
  }
}

/**
 * Ordered, per-chat delivery of one Harness instance's provider history. Each chat has its own queue,
 * so a slow or failing chat delays only itself. Streaming fragments stay in memory until their record
 * is finalized; only finalized records are written.
 */
export class ChatDelivery {
  closed = false;
  private readonly lanes = new Map<string, ChatLane>();
  private readonly readers = new Map<string, HistoryRangeReader>();
  private readonly generations = new Map<string, string>();
  private queued = 0;
  private drained?: { promise: Promise<void>; resolve: () => void };

  constructor(readonly host: ChatDeliveryHost) {}

  private lane(id: string): ChatLane {
    let lane = this.lanes.get(id);
    if (!lane) this.lanes.set(id, lane = new ChatLane(id, this));
    return lane;
  }

  /** The current live stream's range reader and archive generation for this provider installation. */
  attach(provider: AgentProviderRef, read: HistoryRangeReader, generation: string): void {
    const key = JSON.stringify(providerIdentityParts(provider));
    this.readers.set(key, read); this.generations.set(key, generation);
  }
  detach(provider: AgentProviderRef, read: HistoryRangeReader): void {
    const key = JSON.stringify(providerIdentityParts(provider));
    if (this.readers.get(key) === read) this.readers.delete(key);
  }
  reader(provider: AgentProviderRef): HistoryRangeReader | undefined { return this.readers.get(JSON.stringify(providerIdentityParts(provider))); }
  generation(provider: AgentProviderRef): string | undefined { return this.generations.get(JSON.stringify(providerIdentityParts(provider))); }
  current(cursor: Pick<DeliveryCursor, "provider" | "generation">): boolean {
    return cursor.generation === (this.generation(cursor.provider) ?? "");
  }

  /** Queue one live observation. Reading the stream pauses only when the whole instance is far behind;
   * the pause ends when the backlog drains, delivery stops or the caller's stream is aborted. */
  async receive(id: string, provider: AgentProviderRef, fact: HistoryReceipt, signal?: AbortSignal): Promise<void> {
    if (fact.recoveryGeneration === undefined && fact.sessionPosition !== undefined)
      fact = { ...fact, recoveryGeneration: this.generation(provider) ?? "" };
    while (this.queued >= MAX_QUEUED && !this.closed) {
      signal?.throwIfAborted();
      this.drained ??= (() => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; })();
      const drained = this.drained.promise;
      if (!signal) await drained;
      else await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void drained.then(() => { signal.removeEventListener("abort", abort); resolve(); });
      });
    }
    if (this.closed) return;
    this.queued++;
    this.lane(id).push({ kind: "fact", provider, fact });
  }

  /** After a stream becomes ready, write everything up to the provider's durable head in order. */
  catchUp(id: string, provider: AgentProviderRef, sessionId: string, epoch: string, head: number, through: string): void {
    if (!head) return;
    this.queued++;
    this.lane(id).push({ kind: "catchUp", provider, sessionId, epoch, generation: this.generation(provider) ?? "", head, through });
  }

  released(count: number) {
    this.queued -= count;
    if (this.queued < MAX_QUEUED / 2 && this.drained) { this.drained.resolve(); this.drained = undefined; }
  }

  drafts(id: string): DeliveryDraft[] {
    return [...this.lanes.get(id)?.streams.values() ?? []].filter(stream => this.current(stream)).flatMap(stream => [...stream.drafts.values()]);
  }

  /** Synchronous check for a caller already holding the conversation's mutation lane. */
  busyFor(id: string, provider: AgentProviderRef, sessionId: string): boolean {
    const lane = this.lanes.get(id);
    if (!lane) return false;
    return lane.jobs.some(job => sameProviderRef(job.provider, provider)
      && (job.kind === "catchUp" ? job.sessionId : job.fact.sessionId) === sessionId)
      || [...lane.streams.values()].some(stream => stream.sessionId === sessionId && sameProviderRef(stream.provider, provider)
        && this.current(stream) && stream.drafts.size > 0);
  }

  /** Positions that can be persisted and acknowledged for this chat's provider sessions. */
  cursors(id: string, provider: AgentProviderRef): (DeliveryCursor & { persisted: number; acknowledged: number })[] {
    const lane = this.lanes.get(id), key = JSON.stringify(providerIdentityParts(provider));
    if (!lane) return [];
    return [...lane.streams.values()].filter(stream => this.current(stream) && JSON.stringify(providerIdentityParts(stream.provider)) === key)
      .map(stream => ({ provider: stream.provider, sessionId: stream.sessionId, epoch: stream.epoch, generation: stream.generation,
        through: lane.through(stream), persisted: stream.persisted, acknowledged: stream.acknowledged }));
  }
  /** Delivered positions that are not yet saved, across all chats. */
  unsaved(): { id: string; cursor: DeliveryCursor }[] {
    return [...this.lanes.values()].flatMap(lane => [...lane.streams.values()].filter(stream => lane.through(stream) > stream.persisted)
      .map(stream => ({ id: lane.id, cursor: { provider: stream.provider, sessionId: stream.sessionId, epoch: stream.epoch, generation: stream.generation, through: lane.through(stream) } })));
  }
  persisted(id: string, provider: AgentProviderRef, cursor: DeliveryCursor) { this.update(id, provider, cursor, "persisted"); }
  acknowledged(id: string, provider: AgentProviderRef, cursor: DeliveryCursor) { this.update(id, provider, cursor, "acknowledged"); }
  private update(id: string, provider: AgentProviderRef, cursor: DeliveryCursor, field: "persisted" | "acknowledged") {
    const stream = this.lanes.get(id)?.streams.get(streamKey(provider, cursor.sessionId, cursor.epoch, cursor.generation));
    if (stream) stream[field] = Math.max(stream[field], cursor.through);
  }

  forget(id: string): void {
    const lane = this.lanes.get(id);
    if (!lane) return;
    this.lanes.delete(id);
    this.released(lane.jobs.length); lane.jobs.length = 0;
  }

  async idle(id?: string): Promise<void> {
    for (;;) {
      const lanes = id ? [this.lanes.get(id)].filter(lane => !!lane) : [...this.lanes.values()];
      const busy = lanes.filter(lane => lane.jobs.length);
      if (!busy.length) return;
      await Promise.all(busy.map(lane => lane.idle()));
      if (this.closed) return;
    }
  }

  /** Stop accepting work and wake any stream paused on the backlog, before its feed is awaited. */
  stop(): void {
    this.closed = true;
    this.drained?.resolve();
  }

  async close(): Promise<void> {
    this.stop();
    await Promise.all([...this.lanes.values()].map(lane => lane.idle()));
  }
}
