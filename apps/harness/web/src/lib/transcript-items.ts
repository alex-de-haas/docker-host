import type { AssistantEvent } from "./assistant-api";
import { transcriptDecisionId } from "../../../src/agent-providers/decision-identity";
import { applyProviderHistoryContent } from "../../../src/agent-providers/history-content";
import { isListedToolUse } from "./tool-display";
import { commandOutcome, commandResultId, isCommandTool, type CommandOutcome } from "./transcript-activity";
import { canShowToolOutput, recordedToolOutput, type ToolOutput } from "./tool-output";
/** How an approval was resolved: the verdict, and the operator's reason when a deny carried one. */
export type ApprovalDecision = { decision: string; message: string | null };
export type TranscriptItem =
  | { kind: "event"; key: string; event: AssistantEvent }
  | { kind: "activity"; key: string; events: AssistantEvent[]; commandResults: Record<number, CommandOutcome>; toolResults: Record<number, ToolOutput>; approvals: Record<number, ApprovalDecision> };
const identity = commandResultId;
const turnBoundary = (event: AssistantEvent) => ["user_message", "subagent_assignment", "session_created", "result", "error"].includes(event.type)
  || event.type === "session_status" && ["idle", "cancelled", "failed", "abandoned"].includes(String(event.status));
type FailedObservation = { runId: string; generation: string; seq: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function failedObservation(event: AssistantEvent): FailedObservation | undefined {
  const value = event.providerObservation;
  if (event.type !== "session_status" || event.status !== "failed" || !value || typeof value !== "object" || Array.isArray(value)) return;
  const observation = value as Record<string, unknown>;
  if (observation.stopConfirmed === false && typeof observation.runId === "string" && uuid.test(observation.runId)
    && typeof observation.generation === "string" && uuid.test(observation.generation))
    return { runId: (event.providerSource as { transcriptRunId?: string } | undefined)?.transcriptRunId ?? observation.runId, generation: observation.generation, seq: event.seq };
}
function observedCalls(calls: Map<string, AssistantEvent[]>, observation?: FailedObservation): Map<string, AssistantEvent[]> {
  return observation ? new Map([...calls].filter(([, candidates]) => candidates.every(call => call.providerGeneration === observation.generation
    && typeof call.providerEventId === "string" && call.providerEventId.startsWith(`${observation.runId}:tool:`)))) : new Map();
}
function sameObservedCall(call: AssistantEvent, result: AssistantEvent, observation: FailedObservation, kind: "command" | "output"): boolean {
  const scope = String(call.providerEventId).slice(`${observation.runId}:tool:`.length);
  return result.providerGeneration === observation.generation && typeof result.providerEventId === "string"
    && result.providerEventId.startsWith(`${observation.runId}:${kind}:${scope}:`);
}
function qualifiedOutcome(call: AssistantEvent, result: AssistantEvent, kind: "command" | "output"): boolean {
  const id = call.providerEventId, generation = call.providerGeneration;
  if (typeof id !== "string" || typeof generation !== "string" || !uuid.test(generation)) return false;
  const runId = id.split(":", 1)[0];
  return runId.split("@").length <= 2 && runId.split("@").every(part => uuid.test(part)) && id.startsWith(runId + ":tool:") && sameObservedCall(call, result, { runId, generation, seq: call.seq }, kind);
}
/** Position corrections can temporarily display a receipt ahead of a call already in the journal. */
function reorderedResultCalls(events: readonly AssistantEvent[]): Map<AssistantEvent, AssistantEvent> {
  const following = new Map<string, AssistantEvent | null>();
  const matches = new Map<AssistantEvent, AssistantEvent>();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (turnBoundary(event)) following.clear();
    const id = identity(event);
    if (!id) continue;
    if (event.type === "tool_use") {
      following.set(id, following.has(id) ? null : event);
      continue;
    }
    if (event.type !== "command_result" && event.type !== "tool_result") continue;
    const call = following.get(id);
    if (!call || call.seq >= event.seq || event.type === "command_result" && !isCommandTool(call)) continue;
    if (qualifiedOutcome(call, event, event.type === "command_result" ? "command" : "output")) matches.set(event, call);
  }
  return matches;
}

function uniqueResultCall(prior: AssistantEvent[] | undefined, reordered: AssistantEvent | undefined) {
  if (!prior) return reordered;
  return prior.length === 1 ? prior[0] : undefined;
}

/** Pair an approval with the one listed call of its recorded turn that carries the same identity. */
function approvalCalls(events: readonly AssistantEvent[]) {
  const pairs = new Map<string, number>();
  let calls = new Map<string, AssistantEvent[]>(), requests = new Map<string, AssistantEvent[]>();
  const settle = () => {
    for (const [id, [request, ...others]] of requests) {
      const [call, ...more] = calls.get(id) ?? [];
      // Either side repeating its identity is ambiguous; such a card stays on its own.
      if (request && call && !others.length && !more.length && isListedToolUse(String(call.toolName ?? "tool"))) pairs.set(transcriptDecisionId(request), call.seq);
    }
    calls = new Map(); requests = new Map();
  };
  for (const event of events) {
    if (turnBoundary(event)) settle();
    const id = identity(event); if (!id) continue;
    const bucket = event.type === "tool_use" ? calls : event.type === "approval_request" ? requests : undefined;
    bucket?.set(id, [...(bucket.get(id) ?? []), event]);
  }
  settle();
  return pairs;
}
/** Join only a preceding, uniquely identified command from the same factual user turn. */
function commandResults(events: readonly AssistantEvent[], reordered: ReadonlyMap<AssistantEvent, AssistantEvent>) {
  const results: Record<number, CommandOutcome> = {}, matched = new Set<number>();
  let calls = new Map<string, AssistantEvent[]>();
  let observation: FailedObservation | undefined;
  const outcomes = new Map<number, string>();
  const matchedByCall = new Map<number, number[]>();
  for (const event of events) {
    if (turnBoundary(event)) { observation = failedObservation(event); calls = observedCalls(calls, observation); }
    const id = identity(event); if (!id) continue;
    if (isCommandTool(event)) {
      const prior = calls.get(id) ?? []; prior.push(event); calls.set(id, prior);
      // Repeated native IDs are ambiguous; do not relabel either call with another call's result.
      if (prior.length > 1) prior.forEach(call => { delete results[call.seq]; for (const seq of matchedByCall.get(call.seq) ?? []) matched.delete(seq); });
    } else if (event.type === "command_result") {
      const call = uniqueResultCall(calls.get(id), reordered.get(event));
      if (!call) continue;
      const outcome = commandOutcome(event), fingerprint = JSON.stringify(outcome);
      if (observation && call.seq < observation.seq && !sameObservedCall(call, event, observation, "command")) continue;
      const old = outcomes.get(call.seq);
      const settles = results[call.seq]?.status === "unknown" && !results[call.seq]?.conflict && outcome.status !== "unknown" && qualifiedOutcome(call, event, "command");
      results[call.seq] = !settles && (results[call.seq]?.conflict || old && old !== fingerprint) ? { status: "unknown", conflict: true } : outcome;
      outcomes.set(call.seq, settles ? fingerprint : old ?? fingerprint); matched.add(event.seq);
      matchedByCall.set(call.seq, [...(matchedByCall.get(call.seq) ?? []), event.seq]);
    }
  }
  return { results, matched };
}
/** Output is attached only to a unique preceding call within its recorded user turn. */
export function toolResults(events: readonly AssistantEvent[], reordered?: ReadonlyMap<AssistantEvent, AssistantEvent>) {
  const results: Record<number, ToolOutput> = {}, matched = new Set<number>();
  let calls = new Map<string, AssistantEvent[]>();
  let observation: FailedObservation | undefined;
  const outcomes = new Map<number, string>(), matchedByCall = new Map<number, number[]>();
  for (const event of events) {
    if (turnBoundary(event)) { observation = failedObservation(event); calls = observedCalls(calls, observation); }
    const id = identity(event); if (!id) continue;
    if (event.type === "tool_use") {
      const prior = calls.get(id) ?? []; prior.push(event); calls.set(id, prior);
      if (prior.length > 1) prior.forEach(call => { delete results[call.seq]; for (const seq of matchedByCall.get(call.seq) ?? []) matched.delete(seq); });
    } else if (event.type === "tool_result") {
      const call = uniqueResultCall(calls.get(id), reordered?.get(event)), output = recordedToolOutput(event);
      if (!call || !output) continue;
      if (observation && call.seq < observation.seq && !sameObservedCall(call, event, observation, "output")) continue;
      if (!canShowToolOutput(String(call.toolName ?? "tool"))) { matched.add(event.seq); continue; }
      const fingerprint = JSON.stringify(output), old = outcomes.get(call.seq);
      const settles = results[call.seq]?.status === "unknown" && !results[call.seq]?.conflict && output.status !== "unknown" && qualifiedOutcome(call, event, "output");
      results[call.seq] = !settles && (results[call.seq]?.conflict || old && old !== fingerprint) ? { status: "unknown", output: "", conflict: true } : output;
      outcomes.set(call.seq, settles ? fingerprint : old ?? fingerprint); matched.add(event.seq);
      matchedByCall.set(call.seq, [...(matchedByCall.get(call.seq) ?? []), event.seq]);
    }
  }
  return { results, matched };
}
/** Late evidence belongs before the terminal boundary in the turn that produced it. */
function originalTurnOrder(events: AssistantEvent[]): AssistantEvent[] {
  if (!events.some(event => event.providerHistoryEarlier === true)) return events;
  const runKey = (event: AssistantEvent) => {
    const source = event.providerSource as { runId?: string; transcriptRunId?: string; generation?: string; provider?: { appId?: string; installationId?: string; key?: string; implementationId?: string | null } } | undefined;
    return source?.runId && source.generation && source.provider?.installationId
      ? JSON.stringify([source.provider.appId, source.provider.installationId, source.provider.key, ...(source.provider.implementationId != null ? [source.provider.implementationId] : []), source.transcriptRunId ?? source.runId, source.generation]) : undefined;
  };
  const base = events.filter(event => event.providerHistoryEarlier !== true);
  const anchors = new Map<string, number>();
  for (const [index, event] of base.entries()) {
    const key = runKey(event);
    if (key) anchors.set(key, turnBoundary(event) ? index : index + 1);
  }
  const inserts = new Map<number, AssistantEvent[]>();
  for (const event of events) if (event.providerHistoryEarlier === true) {
    const key = runKey(event), position = key && anchors.has(key) ? anchors.get(key)! : base.length;
    const at = inserts.get(position) ?? [];
    at.push(event); inserts.set(position, at);
  }
  const result: AssistantEvent[] = [];
  for (const [index, event] of base.entries()) { result.push(...inserts.get(index) ?? [], event); }
  return [...result, ...inserts.get(base.length) ?? []];
}

interface HistoryPosition { sessionId: string; epoch: string; archiveGeneration?: string; position: number }

/** Arrival sequence remains the browser resume cursor. Only the presentation order changes. */
/** Materialize positioned fragments in provider order until a complete item replaces them. */
function partialHistory(rows: AssistantEvent[]): AssistantEvent[] {
  const finals = new Set<string>();
  const outputs = new Set<string>();
  for (const row of rows) {
    if (row.type === "assistant_text" && typeof row.providerEventId === "string") finals.add(row.providerEventId.replace(/:interrupted$/, ""));
    if (row.type === "tool_result") outputs.add(String(row.toolUseId));
  }
  const partials = new Map<string, AssistantEvent>();
  const lengths = new Map<string, number>();
  const result: AssistantEvent[] = [];
  for (const row of rows) {
    if (row.type !== "provider_fragment") { result.push(row); continue; }
    const key = String(row.target);
    if (finals.has(key) || row.toolUseId && outputs.has(String(row.toolUseId))) continue;
    let item = partials.get(key);
    if (!item) {
      item = { ...row, providerEventId: key, type: row.toolUseId ? "tool_result" : "assistant_text",
        ...(row.toolUseId ? { status: "unknown", output: "" } : { text: "", incomplete: true }) };
      partials.set(key, item);
      result.push(item);
    }
    // A live fragment carries its offset in the draft. A reconnect snapshot restates the whole draft
    // from offset 0, and a repeated fragment adds only the part that is not shown yet.
    let piece = String(row.text ?? ""), known = lengths.get(key) ?? 0;
    const restart = row.messageBoundary === "start" || typeof row.offset === "number" && row.offset === 0 && piece.length >= known;
    if (restart) known = 0;
    else if (typeof row.offset === "number" && row.offset < known) piece = piece.slice(known - row.offset);
    lengths.set(key, known + piece.length);
    if (row.toolUseId) item.output = ((restart ? "" : String(item.output)) + piece).slice(0, 32768);
    else item.text = (restart ? "" : String(item.text)) + piece;
  }
  return result;
}

export function orderedHistory(events: AssistantEvent[]): AssistantEvent[] {
  const positions = new Map<string, HistoryPosition>();
  const rows = originalTurnOrder(applyProviderHistoryContent(events).filter(event => {
    if (event.type !== "provider_history_order") return true;
    positions.set(String(event.target), event.providerHistoryPosition as HistoryPosition);
    return false;
  }));
  const byRun = new Map<string, Array<{ slot: number; event: AssistantEvent; position: number }>>();
  for (const [slot, event] of rows.entries()) {
    const pos = positions.get(String(event.providerEventId)) ?? event.providerHistoryPosition as HistoryPosition | undefined;
    if (!pos) continue;
    const source = event.providerSource as { runId?: string } | undefined;
    const key = JSON.stringify([pos.sessionId, pos.epoch, pos.archiveGeneration, source?.runId]);
    let entries = byRun.get(key);
    if (!entries) byRun.set(key, entries = []);
    entries.push({ slot, event: { ...event, providerHistoryPosition: pos }, position: pos.position });
  }
  for (const entries of byRun.values()) {
    const sorted = [...entries].sort((a, b) => a.position - b.position || a.slot - b.slot);
    entries.forEach((entry, i) => { rows[entry.slot] = sorted[i].event; });
  }
  return partialHistory(rows);
}

export function transcriptItems(events: AssistantEvent[], claimed: ReadonlySet<string>, decided: ReadonlyMap<string, ApprovalDecision> = new Map(), ordered = false): TranscriptItem[] {
  if (!ordered) events = orderedHistory(events);
  const items: TranscriptItem[] = [];
  const reordered = reorderedResultCalls(events);
  const joined = commandResults(events, reordered), outputs = toolResults(events, reordered), paired = approvalCalls(events);
  const folded = new Map<number, ApprovalDecision>(), foldedIds = new Set<string>();
  for (const [approvalId, seq] of paired) {
    const decision = decided.get(approvalId);
    if (decision) { folded.set(seq, decision); foldedIds.add(approvalId); }
  }
  let activity: Extract<TranscriptItem, { kind: "activity" }> | undefined;
  let earliestCallSeq = 0;
  for (const event of events) {
    if (event.type === "command_result" && joined.matched.has(event.seq) || event.type === "tool_result" && outputs.matched.has(event.seq)) continue;
    if (["approval_request", "approval_decision"].includes(event.type) && foldedIds.has(transcriptDecisionId(event))) continue;
    if (event.type === "tool_use") {
      if (!isListedToolUse(String(event.toolName ?? "tool"))) continue;
      if (!activity) {
        earliestCallSeq = event.seq;
        activity = { kind: "activity", key: `activity-${earliestCallSeq}`, events: [], commandResults: {}, toolResults: {}, approvals: {} };
        items.push(activity);
      } else if (event.seq < earliestCallSeq) {
        // Keep the disclosure mounted when the provider revises the order of its first calls.
        earliestCallSeq = event.seq;
        activity.key = `activity-${earliestCallSeq}`;
      }
      activity.events.push(event);
      if (joined.results[event.seq]) activity.commandResults[event.seq] = joined.results[event.seq];
      if (outputs.results[event.seq]) activity.toolResults[event.seq] = outputs.results[event.seq];
      const approval = folded.get(event.seq);
      if (approval) activity.approvals[event.seq] = approval;
      continue;
    }
    const visible = event.type === "model_selection_changed" ? !!event.executor && !!event.message
      : event.type === "attachment_added" ? !claimed.has(String(event.name ?? ""))
      : ["provider_history_gap", "native_agent_group", "session_subagent_group", "subagent_assignment", "user_message", "assistant_text", "prompt_suggestion_created", "app_context_changed", "approval_request", "question_request", "notice", "error", "command_result", "tool_result"].includes(event.type);
    // Historical pages also contain metadata that the live stream handles outside the transcript.
    if (visible || turnBoundary(event) || ["approval_decision", "question_answered", "question_cancelled"].includes(event.type)) activity = undefined;
    if (visible) items.push({ kind: "event", key: `event-${event.seq}`, event });
  }
  return items;
}
