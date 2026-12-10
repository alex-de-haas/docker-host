import { AGENT_CAPABILITIES, type AgentCapabilities, type AgentProviderRef, type AgentRunSnapshot } from "@hosty-sdk/app/agent";
import { sameProviderRef } from "../../shared/provider-reference.js";
import { transcriptRunId } from "../agent-providers/decision-identity.js";
import type { HistoryProjectionClock } from "../agent-providers/history-projection.js";
import type { ProviderTranscriptSource } from "../agent-providers/transcript-source.js";
import { childFinished, type ChildLaunch } from "../subagents/types.js";
import { isUserPrompt } from "./chat-transcript.js";
import { contextChangeBlocked } from "./context-change.js";
import type { SessionRecord, SessionStore, StoredEvent } from "./store.js";

type Readiness = { ready: false; reason: string } | { ready: true; reply: { seq: number; text: string; runId: string } };
const blocked = (reason: string) => ({ ready: false as const, reason });

/** A child may have finished its own assignment while one of its children is still working. */
export async function executorFamilyPending(store: Pick<SessionStore, "readSessionFamily">, id: string,
  childPending: (launch: ChildLaunch) => Promise<boolean>): Promise<boolean> {
  const pending = [id], seen = new Set<string>();
  while (pending.length) {
    const parent = pending.pop()!;
    if (seen.has(parent)) return true;
    seen.add(parent);
    const family = await store.readSessionFamily(parent);
    if (family.waits.some(wait => wait.state === "pending" || wait.state === "ready")) return true;
    for (const launch of family.launches) {
      if (!childFinished(launch.child) || launch.workspaceCheck === "pending") return true;
      if (launch.child.chatAvailable !== false) {
        if (await childPending(launch)) return true;
        pending.push(launch.child.id);
      }
    }
  }
  return false;
}

function nativeChildrenStopped(state: SessionRecord["providerExecution"], run: AgentRunSnapshot, events: StoredEvent[], capabilities?: AgentCapabilities): boolean {
  const children = run.agents?.filter(agent => agent.parentAgentId !== undefined);
  if (run.writerScopeClosed === true)
    return !children?.some(agent => agent.stopConfirmed === false || ["queued", "running", "waiting_for_input"].includes(agent.state));
  const confirmed = new Map<string, boolean>();
  for (const event of events) {
    const source = event.providerSource as ProviderTranscriptSource;
    if (event.type === "native_agent_status" && source.parentAgentId !== undefined)
      confirmed.set(source.agentId, event.stopConfirmed === true);
  }
  for (const agent of children ?? [])
    confirmed.set(agent.agentId, agent.stopConfirmed === true && !["queued", "running", "waiting_for_input"].includes(agent.state));
  if ([...confirmed.values()].includes(false)) return false;
  if (capabilities?.subagents?.observation === "full" && children) return true;
  if (confirmed.size || !capabilities) return false;
  const policy = capabilities.subagents;
  if (policy?.policy === "enforceable") {
    const configuration = state?.appliedConfiguration?.revision === run.configurationRevision ? state.appliedConfiguration.value
      : state?.session?.configurationRevision === run.configurationRevision ? state.session.configuration : undefined;
    if (configuration && (configuration.subagents?.enabled ?? policy.defaultEnabled) === false) return true;
  }
  return !capabilities.capabilities.includes(AGENT_CAPABILITIES.nativeSubagents) && (!policy || policy.policy === "unavailable");
}

function fromRun(event: StoredEvent, run: AgentRunSnapshot): boolean {
  const source = event.providerSource as ProviderTranscriptSource | undefined;
  return source?.runId === run.ref.id && source.generation === run.generation && sameProviderRef(source.provider, run.ref.provider);
}

function detailsPending(run: AgentRunSnapshot, clock?: HistoryProjectionClock) {
  return clock && (clock.runId !== run.ref.id || clock.generation !== run.generation || BigInt(clock.details) < BigInt(clock.lifecycle));
}

function controlsPending(run: AgentRunSnapshot) {
  return run.pending.length || run.effects.unresolvedCallIds.length || run.pendingContinuations?.some(item =>
    item.state === "pending" || item.state === "awaiting_authorization");
}

/** A completed Harness assignment only attests the child's root. Its native children can still be active. */
export async function childExecutorPending(launch: ChildLaunch, record: SessionRecord | null,
  store: Pick<SessionStore, "readHistoryRun" | "readEvents">,
  capabilitiesFor: (provider: AgentProviderRef) => Promise<AgentCapabilities | undefined>): Promise<boolean> {
  if (!record) return launch.dispatched;
  if (record.storageRecovery || record.sourceAdmission || record.subagentStartPending || record.messageQueue?.entries.length
    || ["running", "suggesting", "awaiting_approval", "awaiting_question"].includes(record.status)) return true;
  const state = record.providerExecution, current = state?.run;
  if (state?.runId && (!current || current.ref.id !== state.runId || current.sessionId !== state.sessionId
    || !sameProviderRef(current.ref.provider, state.selection.provider)) || Object.keys(state?.mutations ?? {}).length
    || Object.values(state?.continuations ?? {}).some(item => item.state === "pending" || item.state === "awaiting_authorization")) return true;
  const runs = current ? [{ snapshot: current, clock: state?.historyClock }] : [];
  if (launch.dispatched && current?.ref.id !== launch.runId) {
    const assigned = await store.readHistoryRun(record.id, launch.runId);
    if (!assigned) return true;
    runs.push({ snapshot: assigned.snapshot, clock: assigned.clock });
  }
  for (const { snapshot: run, clock } of runs) {
    if (run.phase !== "terminal" || !run.stopConfirmed || run.freshness !== "current" || detailsPending(run, clock) || controlsPending(run)) return true;
    const matchingState = state?.sessionId === run.sessionId && sameProviderRef(state.selection.provider, run.ref.provider) ? state : undefined;
    const events = run.writerScopeClosed ? [] : (await store.readEvents(record.id)).filter(event => fromRun(event, run));
    if (!nativeChildrenStopped(matchingState, run, events, run.writerScopeClosed ? undefined : await capabilitiesFor(run.ref.provider))) return true;
  }
  return false;
}

/** Check the saved turn before requesting provider capabilities or reading its transcript. */
export function executorCandidate(record: SessionRecord, historyBusy = false) {
  const existing = contextChangeBlocked(record, true);
  if (existing) return blocked(existing);
  if (record.messageQueue?.entries.length) return blocked("Finish or remove all queued messages before changing executor.");
  if (record.parentSessionId) return blocked("A delegated chat keeps its assigned executor.");
  if (record.subagents?.some(child => !childFinished(child))) return blocked("Wait for this chat’s child agents to finish.");
  if (record.storageRecovery || record.workspaceActivation?.state === "queued" || record.workflowCompletion?.state === "queued"
    || record.appCreations?.some(operation => operation.state === "pending") || record.mcpPendingApprovals?.length)
    return blocked("Finish the pending conversation operation before changing executor.");

  const state = record.providerExecution, run = state?.run;
  if (record.status !== "idle" || !state || !run || run.ref.id !== state.runId || state.sessionId !== run.sessionId
    || !sameProviderRef(run.ref.provider, state.selection.provider) || !sameProviderRef(run.ref.provider, record.selection?.provider)
    || run.phase !== "terminal" || run.state !== "succeeded" || !run.stopConfirmed || run.freshness !== "current")
    return blocked("Wait for the provider to confirm a successful end to this turn.");
  if (controlsPending(run))
    return blocked("Resolve the pending provider calls, decisions or continuations before changing executor.");

  if (historyBusy || record.providerHistoryContact?.runId === run.ref.id || detailsPending(run, state.historyClock))
    return blocked("Wait for Harness to finish receiving this turn’s history.");
  return { ready: true as const, state, run };
}

/** Call under the conversation lane with readEvents() so original positioned text replaces bounded previews. */
export function executorReadiness(record: SessionRecord, events: StoredEvent[], candidate: Extract<ReturnType<typeof executorCandidate>, { ready: true }>, capabilities?: AgentCapabilities): Readiness {
  const { state, run } = candidate;
  const displayId = transcriptRunId(run.ref.id, state.contextId);
  const attributed = events.filter(event => {
    const source = event.providerSource as ProviderTranscriptSource | undefined;
    return source && (source.transcriptRunId ?? source.runId) === displayId && fromRun(event, run);
  });
  if (!nativeChildrenStopped(state, run, attributed, capabilities))
    return blocked("Wait for the provider to confirm its native child agents have stopped.");
  if (!attributed.some(event => event.providerEventId === displayId + ":terminal" && event.type === "result" && event.status === "success"))
    return blocked("Wait for Harness to save the terminal result in this chat.");

  const final = run.result;
  if (final?.status !== "succeeded") return blocked("Wait for the provider’s final reply.");
  const message = run.messages?.findLast(item => item.role === "assistant" && item.source?.parentAgentId === undefined
    && (final.messageId ? item.id === final.messageId : final.text && item.text === final.text));
  if (!final.messageId && !message && run.messages?.some(item => item.role === "assistant" && item.source?.parentAgentId === undefined))
    return blocked("The provider has not identified which message is the final reply.");
  if (message && message.state !== "complete") return blocked("Wait for the complete final reply.");
  const messageId = final.messageId ?? message?.id ?? "retained-result";
  const reply = attributed.findLast(event => {
    const source = event.providerSource as ProviderTranscriptSource;
    return event.type === "assistant_text" && source.parentAgentId === undefined && !event.incomplete
      && event.providerEventId === displayId + ":message:" + source.agentId + ":" + messageId;
  });
  if (!reply || typeof reply.text !== "string" || !reply.text.trim() || events.some(event => event.seq > reply.seq && isUserPrompt(event)))
    return blocked("The last turn needs a saved, visible final reply.");
  // Result text can concatenate all of a turn's messages. Only the matching final message is transferable.
  const fullEvent = reply.providerMessageComplete === true;
  const snapshotText = message?.text ?? (!final.messageId ? final.text : undefined);
  if (!fullEvent && (run.coverage?.messages === "truncated" || snapshotText !== reply.text))
    return blocked("Wait for the complete text of the final reply to reach Harness.");
  return { ready: true, reply: { text: reply.text, seq: reply.seq, runId: run.ref.id } };
}
