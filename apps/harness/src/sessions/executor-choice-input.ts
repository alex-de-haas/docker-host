import type { ExecutorChoice } from "../../shared/executor-choice.js";
import { AppContextError } from "./app-context.js";

/** Rebuild the reviewed choice in a stable order for durable message receipts. */
export function executorChoiceInput(value: unknown): ExecutorChoice {
  const invalid = () => new AppContextError(400, "executor_choice_invalid", "Review the executor and the previous reply before sending.");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { connectionId, expectedBinding, profileId, profileRevision, model, reasoningEffort, replySeq, expectedRevision } = value as Record<string, unknown>;
  const setting = (part: unknown): part is string | null => part === null || typeof part === "string" && /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,255}$/.test(part);
  const revision = (part: unknown, min: number): part is number => typeof part === "number" && Number.isSafeInteger(part) && part >= min;
  if (typeof connectionId !== "string" || !connectionId || connectionId.length > 512
    || typeof expectedBinding !== "string" || !/^[a-f0-9]{64}$/.test(expectedBinding)
    || (profileId !== null && (typeof profileId !== "string" || !profileId || profileId.length > 128))
    || (profileId === null ? profileRevision != null : !revision(profileRevision, 1))
    || !setting(model) || !setting(reasoningEffort) || !revision(expectedRevision, 0) || !revision(replySeq, 1)) throw invalid();
  return { connectionId, expectedBinding, profileId, ...(typeof profileRevision === "number" ? { profileRevision } : {}),
    model, reasoningEffort, replySeq, expectedRevision };
}

/** The quotation travels in the user input only. Keep the operator's transcript row as typed. */
export function executorMessage(previousReply: string, instruction: string): string {
  return `Previous agent's final reply (quoted for context):\n\n${previousReply.split("\n").map(line => "> " + line).join("\n")}\n\nOperator's new message:\n\n${instruction}`;
}
