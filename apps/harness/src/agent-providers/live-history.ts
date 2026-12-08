import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { AgentApiError, type AgentHistorySessionState, type AgentProviderRef } from "@hosty-sdk/app/agent";
import { agentReplayCursor } from "@hosty-sdk/app/agent/server";
import { durableWriteFile } from "../persistence.js";
import type { CoreAgentBackend } from "./core.js";
import type { ChatDelivery, HistoryRangeReader } from "./chat-delivery.js";

type Ancestry = { generation: string; cursor?: string };
export type LiveHistoryBindings = {
  match(sessionId: string, userId: string): string | undefined;
  ready(): Promise<void>;
  state(id: string, state: AgentHistorySessionState): Promise<void>;
  invalid(id: string, sessionId: string): Promise<void>;
};

/** The ancestry cursor only verifies the provider's archive on reconnect, so an older saved value is safe. */
const ANCESTRY_SAVE_INTERVAL_MS = 5_000;

async function readAncestry(file: string): Promise<Ancestry> {
  try {
    const saved = JSON.parse(await readFile(file, "utf8"));
    if (saved && typeof saved.generation === "string" && agentReplayCursor(saved.cursor)) return saved;
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof AgentApiError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { generation: randomUUID() };
}

/** A slow state page can retry from the same fixed boundary while SSE continues delivering. */
const retryable = (error: unknown) => error instanceof TypeError || error instanceof Error && error.name === "TimeoutError"
  || error instanceof AgentApiError && error.status >= 500 && error.retryable;

async function readPage<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let failures = 0; ; failures++) {
    signal.throwIfAborted();
    try { return await read(); }
    catch (error) {
      signal.throwIfAborted();
      if (!retryable(error)) throw error;
      await delay(Math.min(30000, 250 * 2 ** Math.min(failures, 7)), undefined, { signal, ref: false });
    }
  }
}

/**
 * Follow one provider installation's live history. Observations are handed to their chat's queue
 * immediately, so one chat never holds back another. At the ready boundary every bound chat catches
 * up to its provider session's durable head in order.
 */
export async function followLiveHistory(backend: CoreAgentBackend, provider: AgentProviderRef, ancestryFile: string,
  signal: AbortSignal, delivery: ChatDelivery, bindings: LiveHistoryBindings,
  grant?: Awaited<ReturnType<CoreAgentBackend["historyOptions"]>>): Promise<void> {
  const lifetime = new AbortController(), combined = AbortSignal.any([signal, lifetime.signal]);
  const connection = await backend.liveHistory(provider, combined, grant);
  const read: HistoryRangeReader = (through, sessionId, epoch, from, to) => connection.range(through, sessionId, epoch, from, to);
  let ancestry = await readAncestry(ancestryFile), ready = false, savedAt = 0;
  let saving: Promise<void> | undefined, states: Promise<void> | undefined, statesFailure: unknown;
  const handshake = setTimeout(() => lifetime.abort(new DOMException("Provider live handshake timed out.", "TimeoutError")), 15000);
  const saveAncestry = () => {
    if (saving || Date.now() - savedAt < ANCESTRY_SAVE_INTERVAL_MS) return;
    savedAt = Date.now();
    saving = durableWriteFile(ancestryFile, JSON.stringify(ancestry)).catch(() => {}).finally(() => { saving = undefined; });
  };
  const readStates = async (through: string) => {
    let afterSession: string | undefined;
    do {
      const page = await readPage(() => connection.states(through, afterSession), combined);
      for (const state of page.sessions) {
        combined.throwIfAborted();
        const id = bindings.match(state.sessionId, state.userId);
        if (!id) continue;
        try { await bindings.state(id, state); }
        catch { combined.throwIfAborted(); await bindings.invalid(id, state.sessionId); }
        delivery.catchUp(id, provider, state.sessionId, state.epoch, state.head, through);
      }
      afterSession = page.nextSession ?? undefined;
    } while (afterSession);
  };
  const onReady = async (through: string) => {
    ready = true;
    clearTimeout(handshake);
    ancestry = { ...ancestry, cursor: through };
    await durableWriteFile(ancestryFile, JSON.stringify(ancestry));
    savedAt = Date.now();
    delivery.attach(provider, read, ancestry.generation);
    await bindings.ready();
    states = readStates(through).catch(error => { statesFailure = error; lifetime.abort(error); });
  };
  try {
    for await (const observation of connection.observe(ancestry.cursor, onReady, combined)) {
      combined.throwIfAborted();
      if (observation.sessionPosition !== undefined && observation.epoch) { ancestry.cursor = observation.cursor; saveAncestry(); }
      const id = bindings.match(observation.sessionId, observation.userId);
      if (!id) continue;
      await delivery.receive(id, provider, { ...observation, recoveryGeneration: ancestry.generation }, combined);
    }
    throw new AgentApiError("stream_closed", "The provider closed its live history stream.", 503, true);
  } catch (error) {
    if (!ready && ancestry.cursor && error instanceof AgentApiError && error.status === 410 && error.code === "history_cursor_invalid") {
      // A restored archive may reuse session ordinals. Its earlier positions cannot be trusted.
      await durableWriteFile(ancestryFile, JSON.stringify({ generation: randomUUID() }));
    }
    throw statesFailure ?? error;
  } finally {
    clearTimeout(handshake);
    lifetime.abort();
    delivery.detach(provider, read);
    await states;
    await saving;
  }
}
