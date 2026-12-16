export const CODEX_METHODS = {
  initialize: "initialize",
  initialized: "initialized",
  threadStart: "thread/start",
  threadResume: "thread/resume",
  turnStart: "turn/start",
  turnInterrupt: "turn/interrupt",
} as const;

// Verified against the pinned 0.162.1 generated ToolRequestUserInputParams/Response schema.
// Questions carry stable IDs; responses use { answers: { [id]: { answers: string[] } } }.
// Default-mode availability uses features.default_mode_request_user_input, not Plan mode.
export const REQUEST_USER_INPUT_METHOD = "item/tool/requestUserInput";

/** Server→client requests that block until answered. Anything here becomes a Hosty approval card. */
export const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  // Legacy aliases still emitted by older Codex builds.
  "execCommandApproval",
  "applyPatchApproval",
]);

// A request to widen the configured native scope is declined, even if a peer
// sends it despite approvalPolicy=never. The legacy methods use a different wire shape.
export function declineNativeApproval(method: string) {
  if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
  if (method === "execCommandApproval" || method === "applyPatchApproval")
    return { decision: { denied: { rejection: "Native permission escalation is disabled." } } };
  return { decision: "decline" };
}

export type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
};
