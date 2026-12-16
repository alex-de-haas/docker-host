import { createHash } from "node:crypto";
import { AgentApiError, type AgentPendingDecision, type AgentResponseInput } from "@hosty-sdk/app/agent";
import type { DecisionAnswers, DecisionContinue, DecisionContinuationState, DecisionContinuationReason } from "@hosty-sdk/app/decisions";
import type { ProviderAuthority } from "./core.js";
import type { ProviderController } from "./controller.js";
import type { ProviderStore, RunRecord, SessionRecord } from "./store.js";

export type DecisionDelivery = { decisionId: string; resolutionRevision: number; input: AgentResponseInput; commandId: string;
  submitted?: boolean; rejected?: string; done?: boolean; previousInputs?: AgentResponseInput[]; report?: DecisionContinue };
const uuid = (value: string) => { const h = createHash("sha256").update(value).digest("hex"); return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`; };
type Progress = { state: DecisionContinuationState; reason?: DecisionContinuationReason };
function progress(store: ProviderStore, session: SessionRecord, record: RunRecord, delivery: DecisionDelivery): Progress {
  if (delivery.rejected) return { state: record.decisionsFenced ? "cancelled" : "failed", reason: record.decisionsFenced ? "cancelled" : "stale_input" };
  const control = record.controls[delivery.input.requestId]?.receipt;
  if (session.retirement?.runId === (control?.continuation?.run.id ?? record.snapshot.ref.id)) return { state: "cancelled", reason: "cancelled" };
  if (!control || control.state === "accepted") return { state: "blocked", reason: "unknown_admission" };
  if (control.state === "unknown") return { state: "blocked", reason: "unknown_admission" };
  if (control.state === "rejected") return { state: "failed", reason: "provider_failed" };
  if (control.state === "superseded" || control.continuation?.state === "superseded") return { state: "cancelled", reason: "cancelled" };
  if (control.continuation?.state === "awaiting_authorization") return { state: "blocked", reason: "missing_authority" };
  const target = control.continuation ? store.continuationTarget(session, control.continuation.run.id) : record;
  if (!target) return { state: "blocked", reason: "unknown_admission" };
  if (target.snapshot.state === "queued" || target.snapshot.phase === "preparing") return { state: "admitted" };
  if (target.snapshot.state === "unknown") return { state: "blocked", reason: "unknown_stop" };
  if (target.snapshot.stopConfirmed) {
    if (target.snapshot.state === "succeeded") return { state: "completed" };
    if (target.snapshot.state === "cancelled") return { state: "cancelled", reason: "cancelled" };
    if (target.snapshot.state === "failed") return { state: "failed", reason: "provider_failed" };
  }
  return { state: "running" };
}
function transition(current: DecisionContinuationState, desired: Progress): Progress | null {
  if (["completed", "failed", "cancelled"].includes(current)) return null;
  if (current === desired.state && desired.state !== "blocked" || current === "running" && desired.state === "admitted") return null;
  if (desired.state === "completed" || desired.state === "running") {
    if (current === "received" || current === "blocked") return { state: "admitted" };
    if (current === "admitted") return { state: "running" };
  }
  return desired;
}
/** Reports durable local outcomes; retries repeat exact metadata bytes and never repeat SDK delivery. */
export async function syncDecisionDeliveries(store: ProviderStore, controller: ProviderController, authority: ProviderAuthority, runId: string): Promise<void> {
  // Retire provider-owned questions whose native continuation no longer exists. A
  // stopped next-turn question stays valid until cancellation or a definitive Core outcome.
  const retirement = await store.run(runId);
  for (const [publicId, coreId] of Object.entries(retirement.record.decisionLinks ?? {})) {
    if (retirement.record.retiredDecisionIds?.includes(coreId)) continue;
    const pending = retirement.record.snapshot.pending.find(value => value.id === publicId);
    if (!retirement.record.snapshot.stopConfirmed && pending || !retirement.record.decisionsFenced && pending?.delivery === "next_turn") continue;
    const client = authority.decisions(retirement.record.admissionRef), current = await client.get(coreId);
    if (current.state === "pending") await client.withdraw(coreId, { requestId: uuid(`${coreId}:${current.revision}:retire`), expectedRevision: current.revision,
      reason: "The original provider question no longer accepts a response." });
    else if (current.state === "answered" && current.resolution && !retirement.record.decisionDeliveries?.[coreId]) {
      await store.exclusive(async () => {
        const fresh = await store.run(runId), deliveries = fresh.record.decisionDeliveries ??= {};
        deliveries[coreId] ??= { decisionId: coreId, resolutionRevision: current.resolution!.revision, commandId: uuid(`${coreId}:${current.resolution!.revision}:continuation`),
          submitted: true, rejected: "stale_input", input: { requestId: uuid(`${coreId}:fenced-response`), expectedGeneration: fresh.record.snapshot.generation,
            expectedRevision: fresh.record.snapshot.revision, decisionId: publicId, decisionRevision: pending?.revision ?? "1", response: { kind: "question", answers: {} } } };
        await store.save(fresh.session);
      });
    }
    await store.exclusive(async () => { const fresh = await store.run(runId); (fresh.record.retiredDecisionIds ??= []).push(coreId); await store.save(fresh.session); });
  }
  const initial = await store.run(runId);
  for (const id of Object.keys(initial.record.decisionDeliveries ?? {})) {
    let { session, record } = await store.run(runId), delivery = record.decisionDeliveries![id]!;
    if (delivery.done) continue;
    const client = authority.decisions(record.admissionRef);
    if (!delivery.submitted && !delivery.rejected) {
      try {
        await controller.respond(runId, delivery.input, JSON.stringify(delivery.input), { ...session.owner, admissionRef: record.admissionRef, operation: "runs.respond", provider: store.provider });
        await store.exclusive(async () => { const fresh = await store.run(runId); fresh.record.decisionDeliveries![id]!.submitted = true; await store.save(fresh.session); });
      } catch (error) {
        if (!(error instanceof AgentApiError) || error.status >= 500) throw error;
        if (error.code === "stale_revision") {
          const fresh = await store.run(runId), pending = fresh.record.snapshot.pending.find(value => value.id === delivery.input.decisionId && value.revision === delivery.input.decisionRevision);
          // Only this definitive pre-admission CAS rejection permits a fresh request. An
          // accepted/uncertain delivery keeps its original UUID and bytes forever.
          if (!fresh.record.controls[delivery.input.requestId] && fresh.record.snapshot.generation === delivery.input.expectedGeneration && pending && (delivery.previousInputs?.length ?? 0) < 16) {
            await store.exclusive(async () => {
              const latest = await store.run(runId), current = latest.record.decisionDeliveries![id]!;
              (current.previousInputs ??= []).push(current.input);
              current.input = { ...current.input, requestId: uuid(`${current.commandId}:${latest.record.snapshot.revision}:cas`), expectedRevision: latest.record.snapshot.revision };
              await store.save(latest.session);
            });
            continue;
          }
        }
        await store.exclusive(async () => { const fresh = await store.run(runId); fresh.record.decisionDeliveries![id]!.rejected = error.code; await store.save(fresh.session); });
      }
    }
    await client.acknowledge(id, { requestId: uuid(`${id}:${delivery.resolutionRevision}:ack`), resolutionRevision: delivery.resolutionRevision });
    for (let step = 0; step < 4; step++) {
      ({ session, record } = await store.run(runId)); delivery = record.decisionDeliveries![id]!;
      if (delivery.done) break;
      let input = delivery.report;
      if (!input) {
        const current = await client.get(id), desired = progress(store, session, record, delivery), next = transition(current.continuation?.state ?? "received", desired);
        if (!next || current.continuation?.state === "blocked" && next.state === "blocked" && current.continuation.reason === next.reason) break;
        if (!current.continuation) break;
        input = { requestId: uuid(`${delivery.commandId}:${current.continuation.revision}:${next.state}:${next.reason ?? ""}`), commandId: delivery.commandId,
          expectedRevision: current.continuation.revision, state: next.state, ...(next.reason ? { reason: next.reason } : {}) };
        await store.exclusive(async () => { const fresh = await store.run(runId); fresh.record.decisionDeliveries![id]!.report = input; await store.save(fresh.session); });
      }
      const result = await client.continuation(id, input);
      await store.exclusive(async () => {
        const fresh = await store.run(runId), current = fresh.record.decisionDeliveries![id]!;
        delete current.report; current.done = ["completed", "failed", "cancelled"].includes(result.continuation?.state ?? ""); await store.save(fresh.session);
      });
    }
  }
}

/** Core stores a bounded summary; the public/provider decision retains its original detail. */
export function coreDecisionTitle(value: string | undefined, fallback: string): string {
  let title = "";
  for (const character of (value ?? "").replace(/\p{Cc}/gu, " ").trim()) {
    if (title.length + character.length > 160) break;
    title += character;
  }
  return title.trim() || fallback;
}
export function responseFromDecision(pending: AgentPendingDecision, answers: DecisionAnswers): AgentResponseInput["response"] {
  if (pending.kind === "approval") return { kind: "approval", decision: answers.approval?.optionIds?.includes("allow") ? "allow" : "deny", ...(answers.approval?.text ? { message: answers.approval.text } : {}) };
  return { kind: "question", answers: Object.fromEntries((pending.questions ?? []).flatMap(q => {
    const answer = answers[q.id]; if (!answer) return [];
    const ids = answer.optionIds ?? [], text = answer.text?.trim();
    const value = text ? [...ids.map(id => (() => { const option = q.options?.find(option => option.id === id); return option && q.options!.filter(other => other.label === option.label).length > 1 ? `${option.label} [${option.id}]` : option?.label ?? id; })()), text].join(", ")
      : ids.length === 1 ? ids[0]! : ids;
    return [[q.id, value]];
  })) };
}

/** The same durable exchange serves active attempts and questions awaiting a later turn. */
export async function maintainDecisions(store: ProviderStore, controller: ProviderController, authority: ProviderAuthority, record: RunRecord): Promise<void> {
  const id = record.snapshot.ref.id;
  try {
    if (record.snapshot.pending.length && !record.decisionsFenced) await readAnswers(store, authority, record);
  } finally {
    // A failed read must not strand already committed replies or withdrawals.
    await syncDecisionDeliveries(store, controller, authority, id);
  }
}

async function readAnswers(store: ProviderStore, authority: ProviderAuthority, record: RunRecord): Promise<void> {
  const client = authority.decisions(record.admissionRef), id = record.snapshot.ref.id;
  for (const pending of record.snapshot.pending) {
    let decisionId = record.decisionLinks?.[pending.id];
    if (!decisionId) {
      const created = await client.create({ requestId: uuid(`${id}:${pending.id}:decision`), input: { correlationKey: `${id}:${pending.id}`, title: coreDecisionTitle(pending.title, pending.kind === "approval" ? "Allow agent tool execution?" : "Agent needs your answer"),
        subject: { kind: "agent-run", id, revision: record.snapshot.generation }, waitReference: record.admissionRef,
        questions: pending.kind === "approval" ? [{ id: "approval", question: pending.toolName ?? "Allow this action?", options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }], allowText: true }]
          : (pending.questions ?? []).map(q => ({ id: q.id, question: q.text, header: q.header, options: q.options, allowText: q.allowText, multiple: q.multiple })) } });
      decisionId = created.id;
      await store.exclusive(async () => { const fresh = await store.run(id); (fresh.record.decisionLinks ??= {})[pending.id] = created.id; await store.save(fresh.session); });
    }
    if (record.decisionDeliveries?.[decisionId]) continue;
    const decision = await client.get(decisionId);
    if (decision.id !== decisionId) continue;
    const closed = decision.state === "withdrawn" || decision.state === "expired" || decision.state === "stale";
    if (!closed && (decision.state !== "answered" || !decision.resolution)) continue;
    await store.exclusive(async () => {
      const fresh = await store.run(id), run = fresh.record;
      const current = run.snapshot.pending.find(item => item.id === pending.id && item.revision === pending.revision);
      if (!current || run.decisionsFenced || run.snapshot.generation !== record.snapshot.generation ||
          run.decisionLinks?.[pending.id] !== decision.id || run.decisionDeliveries?.[decision.id]) return;
      if (closed) {
        // Only Core can settle an unanswered later-turn question. Never synthesize a native response.
        if (!run.snapshot.stopConfirmed || current.delivery !== "next_turn" ||
            Object.values(run.controls).some(control => control.decisionId === current.id && !["rejected", "superseded"].includes(control.receipt.state))) return;
        run.snapshot.pending = run.snapshot.pending.filter(item => item.id !== current.id);
        (run.retiredDecisionIds ??= []).push(decision.id);
        store.emit(run, "decision.resolved", { decisionId: current.id, decision: current, state: "superseded" }, current.source);
        if (run.snapshot.phase === "parked" && !run.snapshot.pending.length &&
            !run.snapshot.pendingContinuations?.some(item => item.state === "pending" || item.state === "awaiting_authorization")) {
          run.snapshot.state = "cancelled";
          run.snapshot.phase = "terminal";
        }
        store.lifecycle(run);
      } else {
        const { revision, answers } = decision.resolution!;
        const input: AgentResponseInput = { requestId: uuid(`${decision.id}:${revision}:deliver`), expectedGeneration: run.snapshot.generation,
          expectedRevision: run.snapshot.revision, decisionId: current.id, decisionRevision: current.revision, response: responseFromDecision(current, answers) };
        (run.decisionDeliveries ??= {})[decision.id] = { decisionId: decision.id, resolutionRevision: revision, input,
          commandId: uuid(`${decision.id}:${revision}:continuation`) };
      }
      await store.save(fresh.session);
    });
  }
}
