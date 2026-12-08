import { randomUUID } from "node:crypto";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessEvent,
  HarnessRun,
  HarnessStartOptions,
} from "./adapter.js";

// Deterministic in-process harness for tests and for running the gateway on machines without
// harness credentials (HOSTY_HARNESS_HARNESS=fake). Behavior: echoes every message; a message
// containing "write" simulates a native edit, "reviewtool" simulates an explicit MCP Ask rule, one containing
// "ask" pauses on a question, and one containing "apptool" calls an app MCP tool — which pauses or
// not depending on whether the operator trusted that app's read-only declarations. "coretool" is the
// same call aimed at Core's server, so a suite can tell Core's default grant from an app's opt-in.
export class FakeHarnessAdapter implements HarnessAdapter {
  readonly name = "fake";
  readonly capabilities: HarnessCapabilities = {
    questions: true,
    appMcp: true,
    liveReconfigure: true,
    autoAllow: true,
    denyReason: true,
  };

  /** The options of the most recent start, so a suite can assert what a session was actually given. */
  lastStart: HarnessStartOptions | null = null;

  async probe(): Promise<{ available: boolean; reason?: string }> {
    return { available: true };
  }

  start(options: HarnessStartOptions): HarnessRun {
    this.lastStart = options;
    return new FakeRun(options.onEvent, options.sessionId, options.isAutoAllowed);
  }
}

class FakeRun implements HarnessRun {
  private stopped = false;
  private readonly pending = new Map<string, { toolName: string }>();
  private readonly pendingQuestions = new Map<string, { question: string }>();

  constructor(
    private readonly onEvent: (event: HarnessEvent) => void,
    sessionId: string,
    private readonly isAutoAllowed?: (toolName: string) => boolean,
  ) {
    // Emitted asynchronously like a real harness init message.
    queueMicrotask(() => { if (!this.stopped) this.onEvent({ type: "harness_session", harnessSessionId: `fake-${sessionId}` }); });
  }

  send(text: string): void {
    queueMicrotask(() => {
      if (this.stopped) return;
      if (text.includes("ask")) {
        const questionId = randomUUID();
        const question = "Which one?";
        this.pendingQuestions.set(questionId, { question });
        this.onEvent({
          type: "question_request",
          questionId,
          questions: [
            {
              question,
              header: "Choice",
              multiSelect: false,
              options: [
                { label: "First", description: "The first option." },
                { label: "Second", description: "The second option." },
              ],
            },
          ],
        });
        return;
      }

      if (text.includes("apptool") || text.includes("coretool")) {
        // The name shape a client produces for an app tool, which is what the predicate is keyed on.
        const toolName = text.includes("coretool")
          ? "mcp__hosty-core__list_apps"
          : "mcp__com-example-notes__list_people";
        if (this.isAutoAllowed?.(toolName) === true) {
          this.onEvent({ type: "assistant_text", text: `called ${toolName}` });
          this.onEvent({ type: "result", status: "success" });
          return;
        }

        const approvalId = randomUUID();
        this.pending.set(approvalId, { toolName });
        this.onEvent({ type: "approval_request", approvalId, toolName, input: {} });
        return;
      }

      if (text.includes("reviewtool")) {
        const approvalId = randomUUID(), toolName = "mcp__fixture__edit";
        this.pending.set(approvalId, { toolName });
        this.onEvent({ type: "approval_request", approvalId, toolName, input: {} });
        return;
      }

      if (text.includes("write")) {
        this.onEvent({ type: "tool_use", toolName: "Write", input: { file_path: "/tmp/fake.txt", content: text } });
        this.onEvent({ type: "assistant_text", text: "written" });
        this.onEvent({ type: "result", status: "success" });
        return;
      }

      this.onEvent({ type: "assistant_text", text: `echo: ${text}` });
      this.onEvent({ type: "result", status: "success" });
    });
  }

  resolveApproval(approvalId: string, decision: "allow" | "deny", message?: string): boolean {
    const pending = this.pending.get(approvalId);
    if (!pending) {
      return false;
    }

    this.pending.delete(approvalId);
    queueMicrotask(() => {
      if (decision === "allow") {
        this.onEvent({ type: "tool_use", toolName: pending.toolName, input: {} });
        this.onEvent({ type: "assistant_text", text: "written" });
      } else {
        // The deny message echoed back, for the same reason the question answer is below: a test
        // can then assert what the harness was actually told, not only that the card closed.
        this.onEvent({ type: "assistant_text", text: message ? `skipped: ${message}` : "skipped" });
      }
      this.onEvent({ type: "result", status: "success" });
    });
    return true;
  }

  // Echoes the answer back into the transcript, so a test can assert that the harness *acted on*
  // what the operator chose rather than merely that the card closed — the distinction that hid two
  // near-miss bugs in the Codex adapter.
  resolveQuestion(questionId: string, answers: Record<string, string>): boolean {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) {
      return false;
    }

    this.pendingQuestions.delete(questionId);
    queueMicrotask(() => {
      this.onEvent({ type: "assistant_text", text: `answered: ${answers[pending.question] ?? ""}` });
      this.onEvent({ type: "result", status: "success" });
    });
    return true;
  }

  /** Records what it was handed, so a test can assert the servers the gateway actually built. */
  lastMcpServers: Record<string, unknown> | null = null;

  async setMcpServers(servers: Record<string, unknown>): Promise<boolean> {
    this.lastMcpServers = servers;
    return true;
  }

  async interrupt(): Promise<void> {}

  async stopAndWait(): Promise<void> { await this.stop(); }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pending.clear();
    this.pendingQuestions.clear();
  }
}
