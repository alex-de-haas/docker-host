import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { providerDecisionCardId } from "./decision-identity.js";
import { publicProviderFixture } from "./test-fixture.js";

it("reports which saved answer lost its reserved continuation after per-run observation switched to the winner", async () => {
  const f = await publicProviderFixture();
  try {
    const chat = await f.manager.createSession({ createdBy: f.owner });
    await f.manager.postMessage(chat.id, "Choose settings", f.credential, [], { clientRequestId: randomUUID(), actorUserId: f.owner });
    const { runId } = f.starts[0]!;
    await vi.waitFor(() => expect(f.requests.some(request => request.path.includes(`/runs/${runId}/events`))).toBe(true));
    const ids = ["branch", "format"];
    f.update(runId, { pending: ids.map(id => ({ id, revision: "1", kind: "question", delivery: "next_turn",
      questions: [{ id, text: id, allowText: true }] })) });
    for (const id of ids) {
      const card = providerDecisionCardId(runId, id);
      await expect(f.manager.resolveQuestion(chat.id, card, { [id]: "my choice" })).resolves.toBe(true);
    }
    expect(f.starts).toHaveLength(1);
    const reservations = f.snapshot(runId).pendingContinuations!;
    f.complete(runId);
    await vi.waitFor(async () => {
      expect(f.starts).toHaveLength(2);
      const winner = f.starts[1]!.runId;
      expect(reservations.map(entry => entry.run.id)).toContain(winner);
      const other = reservations.find(entry => entry.run.id !== winner)!;
      const otherQuestion = f.controls.find(control => control.input.requestId === other.requestId)!.input.decisionId as string;
      expect((await f.store.readProviderExecution(chat.id))!.continuations?.[JSON.stringify([runId, other.requestId])]?.state).toBe("superseded");
      const events = await f.store.readEvents(chat.id);
      expect(events.filter(event => event.type === "question_answered")).toHaveLength(2);
      expect(events.filter(event => event.type === "question_cancelled")).toMatchObject([
        { questionId: providerDecisionCardId(runId, otherQuestion), continuationState: "superseded" },
      ]);
    }, { timeout: 5000 });
    expect(f.controls).toHaveLength(2);
    f.complete(f.starts[1]!.runId);
    await vi.waitFor(async () => expect((await f.store.readProviderExecution(chat.id))!.run?.stopConfirmed).toBe(true));
  } finally { await f.close(); }
}, 15000);
