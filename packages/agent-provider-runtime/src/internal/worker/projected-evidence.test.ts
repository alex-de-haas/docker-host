import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "../harness/adapter.js";
import type { WorkerEvent } from "./contracts.js";
import { projectedEvidence, taskBarrierMarkers } from "./projected-evidence.js";

const source = { agentId: "child", parentAgentId: "root", parentToolCallId: "spawn-1" };
const envelope = { runId: "run", generation: "generation", sequence: 14 };
const evidence = (event: HarnessEvent): WorkerEvent | undefined => projectedEvidence({ ...envelope, event });

describe("post-projection native evidence", () => {
  it("keeps effect and tool identities, status and source without inputs or transcripts", () => {
    const events: HarnessEvent[] = [
      { type: "native_effect", id: "call", state: "started", source },
      { type: "tool_use", toolUseId: "call", toolName: "Command", input: { script: "private input" }, cwd: "/private/path", source },
      { type: "tool_result", toolUseId: "call", status: "completed", output: "private output", truncated: true, source },
      { type: "command_result", toolUseId: "call", status: "completed", summary: "15 passed", durationMs: 200, source },
    ];
    expect(events.map(e => evidence(e)?.event)).toEqual([
      { type: "native_effect", id: "call", state: "started", source },
      { type: "tool_use", toolUseId: "call", toolName: "Command", input: null, source },
      { type: "tool_result", toolUseId: "call", status: "completed", output: "", source },
      { type: "command_result", toolUseId: "call", status: "completed", source },
    ]);
  });

  it("keeps only complete barrier tokens from successful acknowledgements", () => {
    const output = 'private text {"marker":"hosty_task_barrier:ab-2:12"} hosty_task_barrier:ab-2:12 ' +
      'hosty_task_barrier:ab:2 hosty_task_barrier:ab:22invalid';
    const retained = evidence({ type: "tool_result", toolUseId: "id", status: "completed", output });
    expect(retained).toEqual({ ...envelope, event: {
      type: "tool_result", toolUseId: "id", status: "completed", output: "hosty_task_barrier:ab-2:12\nhosty_task_barrier:ab:2",
    } });
    expect(taskBarrierMarkers(output)).not.toContain("hosty_task_barrier:ab-2:1");
    expect(evidence({ type: "tool_result", toolUseId: "id", status: "unknown", output })?.event)
      .toEqual({ type: "tool_result", toolUseId: "id", status: "unknown", output: "" });
  });

  it("preserves child lineage and its terminal outcome without retaining child output", () => {
    expect(evidence({ type: "assistant_text", text: "private" })).toBeUndefined();
    expect(evidence({ type: "assistant_text", text: "private", source })).toEqual({ ...envelope, event: { type: "notice", message: "", source } });
    expect(evidence({ ...source, type: "agent_status", state: "running", prompt: "private", response: "private", source })?.event)
      .toEqual({ type: "agent_status", ...source, state: "running", source });
    expect(evidence({ type: "result", status: "success", costUsd: 10, source })?.event).toEqual({ type: "result", status: "success", source });
    expect(evidence({ type: "error", message: "private", source })?.event).toEqual({ type: "error", message: "", source });
    expect(evidence({ type: "notice", message: "private" })).toBeUndefined();
    expect(evidence({ type: "notice", message: "private", incomplete: ["tools"] })?.event)
      .toEqual({ type: "notice", message: "", incomplete: ["tools"] });
  });
});
