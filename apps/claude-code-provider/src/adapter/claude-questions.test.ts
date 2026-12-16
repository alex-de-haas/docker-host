import { describe, expect, it, vi } from "vitest";
import type { HarnessEvent } from "@hosty/agent-provider-runtime/harness/adapter";

// The Claude adapter's question mechanism, tested against a stand-in for the Agent SDK.
//
// The gateway suite exercises the plumbing through the fake harness, which proves the route, the
// event log and the 409 — but not the one thing that actually makes questions work: that the answer
// goes back as `updatedInput.answers` on an *allow*, so the tool runs and returns the answers to the
// model. Get that wrong and every visible symptom is identical to a working feature: the card
// renders, the operator picks, the card closes. Only the model's next turn differs, and by then the
// bug looks like the model being obtuse.
//
// The SDK is mocked rather than run: driving the real one needs credentials and a network turn, so
// it belongs in the live check. What is pinned here is the shape this adapter constructs.

const queryMock = vi.fn();

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: unknown) => queryMock(args),
}));

/** Starts a run and hands back the canUseTool the adapter registered with the SDK. */
async function startRun(resumeHarnessSessionId?: string): Promise<{
  canUseTool: (tool: string, input: Record<string, unknown>) => Promise<unknown>;
  events: HarnessEvent[];
  run: import("@hosty/agent-provider-runtime/harness/adapter").HarnessRun;
}> {
  const events: HarnessEvent[] = [];
  let captured: ((tool: string, input: Record<string, unknown>) => Promise<unknown>) | null = null;

  queryMock.mockImplementation((args: { options: { canUseTool: typeof captured } }) => {
    captured = args.options.canUseTool;
    // A query object that never yields: the run stays open, which is what a paused turn looks like.
    return Object.assign(
      { async *[Symbol.asyncIterator]() {} },
      { interrupt: async () => undefined, close: () => undefined },
    );
  });

  const { ClaudeHarnessAdapter } = await import("./claude.js");
  const run = new ClaudeHarnessAdapter().start({
    sessionId: "s1",
    resumeHarnessSessionId,
    cwd: "/tmp",
    onEvent: (event) => events.push(event),
  });

  // The adapter imports the SDK asynchronously inside its run loop.
  for (let attempt = 0; attempt < 50 && !captured; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!captured) {
    throw new Error("the adapter never registered canUseTool");
  }

  return { canUseTool: captured, events, run };
}

const QUESTION_INPUT = {
  questions: [
    {
      question: "Which media server?",
      header: "Server",
      multiSelect: false,
      options: [
        { label: "Jellyfin", description: "The installed one." },
        { label: "Plex", description: "Not installed." },
      ],
    },
  ],
};

describe("claude adapter questions", () => {
  it("returns the answer as updatedInput.answers on an allow", async () => {
    const { canUseTool, events, run } = await startRun();

    const pending = canUseTool("AskUserQuestion", { ...QUESTION_INPUT });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const asked = events.find((event) => event.type === "question_request");
    expect(asked).toBeDefined();
    if (asked?.type !== "question_request") {
      throw new Error("unreachable");
    }
    expect(asked.questions[0]?.options.map((option) => option.label)).toEqual(["Jellyfin", "Plex"]);

    expect(run.resolveQuestion(asked.questionId, { "Which media server?": "Jellyfin" })).toBe(true);

    // The exact contract: an allow (not a deny carrying the answer in its message, which the model
    // would be free to read as a refusal), and the original input preserved with answers merged in
    // under the SDK's own keying — question text to chosen label.
    await expect(pending).resolves.toEqual({
      behavior: "allow",
      updatedInput: {
        ...QUESTION_INPUT,
        answers: { "Which media server?": "Jellyfin" },
      },
    });
  });

  it("reports an unknown question id rather than resolving something else", async () => {
    const { canUseTool, run } = await startRun();
    void canUseTool("AskUserQuestion", { ...QUESTION_INPUT });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(run.resolveQuestion("not-a-question", { "Which media server?": "Plex" })).toBe(false);
  });

  it("accepts free-text-only questions using their stable ID", async () => {
    const { canUseTool, events, run } = await startRun();
    const input = { questions: [{ question: "Anything?", header: "X", multiSelect: false, options: [] }] };
    const pending = canUseTool("AskUserQuestion", input);
    const asked = events.find(e => e.type === "question_request");
    if (asked?.type !== "question_request") throw new Error("Expected question");
    expect(run.resolveQuestion(asked.questionId, { q1: "Free text" })).toBe(true);
    await expect(pending).resolves.toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Anything?": "Free text" } } });
  });

  it("preserves distinct answers when question wording is repeated", async () => {
    const { canUseTool, events, run } = await startRun();
    const question = QUESTION_INPUT.questions[0]!;
    const pending = canUseTool("AskUserQuestion", { questions: [question, question] });
    const asked = events.find(e => e.type === "question_request");
    if (asked?.type !== "question_request") throw new Error("Expected question");
    expect(run.resolveQuestion(asked.questionId, { [question.question]: "Ambiguous" })).toBe(false);
    expect(run.resolveQuestion(asked.questionId, { q1: "Jellyfin", q2: "Plex" })).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: "allow", updatedInput: {
      questions: [{ question: "Which media server? [q1]" }, { question: "Which media server? [q2]" }],
      answers: { "Which media server? [q1]": "Jellyfin", "Which media server? [q2]": "Plex" },
    } });
  });

  it("keeps all answers when a literal question already uses a generated suffix", async () => {
    const { canUseTool, events, run } = await startRun();
    const questions = ["Server?", "Server?", "Server? [q1]"].map(question => ({ ...QUESTION_INPUT.questions[0]!, question }));
    const pending = canUseTool("AskUserQuestion", { questions });
    const asked = events.find(e => e.type === "question_request");
    if (asked?.type !== "question_request") throw new Error("Expected question");
    expect(run.resolveQuestion(asked.questionId, { q1: "Alpha", q2: "Beta", q3: "Gamma" })).toBe(true);
    const { updatedInput } = await pending as { updatedInput: { questions: typeof questions; answers: Record<string, string> } };
    expect(updatedInput.questions[2]!.question).toBe("Server? [q1]");
    expect(updatedInput.questions.map(q => updatedInput.answers[q.question])).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("rejects secret or malformed questions without a pending card", async () => {
    const { canUseTool, events } = await startRun();
    await expect(canUseTool("AskUserQuestion", { questions: [{ ...QUESTION_INPUT.questions[0], isSecret: true }] })).resolves.toMatchObject({ behavior: "deny" });
    await expect(canUseTool("AskUserQuestion", { questions: [{ question: "" }] })).resolves.toMatchObject({ behavior: "deny" });
    expect(events.some(e => e.type === "question_request")).toBe(false);
  });

  it.each([undefined, "native-thread"])("runs writes without a native approval on start or resume (%s)", async thread => {
    const { canUseTool, events, run } = await startRun(thread);
    expect(queryMock.mock.calls.at(-1)?.[0].options).toMatchObject({
      permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, resume: thread,
    });
    await expect(canUseTool("Bash", { command: "fixture" })).resolves.toMatchObject({ behavior: "allow" });
    await expect(canUseTool("Write", { file_path: "/tmp/x", content: "y" })).resolves.toMatchObject({ behavior: "allow" });
    expect(events.some(event => event.type === "approval_request" || event.type === "question_request")).toBe(false);
    await run.stop();
  });
});
