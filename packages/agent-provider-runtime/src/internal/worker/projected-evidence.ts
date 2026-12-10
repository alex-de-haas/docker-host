import { readHarnessEventSource, type HarnessEvent } from "../harness/adapter.js";
import type { WorkerEvent } from "./contracts.js";

/** Only complete, generated task-barrier tokens carry acknowledgement evidence. */
export function taskBarrierMarkers(output: string): string[] {
  return [...new Set(output.match(/hosty_task_barrier:[A-Za-z0-9-]{1,100}:[1-9][0-9]*(?![A-Za-z0-9_-])/g) ?? [])];
}

/** Private parking/recovery evidence. These frames must never be projected as new public events. */
export function projectedEvidence(frame: WorkerEvent): WorkerEvent | undefined {
  const event = frame.event;
  const source = readHarnessEventSource(event.source);
  const child = source !== undefined && source.agentId !== "root";
  let retained: HarnessEvent;
  switch (event.type) {
    case "native_effect":
      retained = { type: event.type, id: event.id, state: event.state };
      break;
    case "tool_use":
      retained = { type: event.type, toolName: event.toolName, toolUseId: event.toolUseId, input: null,
        ...(event.mcp ? { mcp: { server: event.mcp.server, tool: event.mcp.tool } } : {}) };
      break;
    case "tool_result":
      retained = { type: event.type, toolUseId: event.toolUseId, status: event.status,
        output: event.status === "completed" ? taskBarrierMarkers(event.output).join("\n") : "" };
      break;
    case "command_result":
      retained = { type: event.type, toolUseId: event.toolUseId, status: event.status };
      break;
    case "agent_status":
      if (!child) return;
      retained = { type: event.type, agentId: event.agentId, parentAgentId: event.parentAgentId,
        parentToolCallId: event.parentToolCallId, state: event.state, stopConfirmed: event.stopConfirmed };
      break;
    case "result":
      if (!child) return;
      retained = { type: event.type, status: event.status };
      break;
    case "error":
      if (!child) return;
      retained = { type: event.type, message: "" };
      break;
    case "notice":
      // Child recovery can also repeat the root's partial-coverage notice.
      if (!child && !event.incomplete?.includes("tools")) return;
      retained = { type: event.type, message: "", ...(event.incomplete?.includes("tools") ? { incomplete: ["tools"] } : {}) };
      break;
    default:
      if (!child) return;
      // Even if this child's only observation was text, a matching terminal is valid during drain.
      retained = { type: "notice", message: "" };
  }
  if (source) retained.source = source;
  return { runId: frame.runId, generation: frame.generation, sequence: frame.sequence, event: retained };
}
