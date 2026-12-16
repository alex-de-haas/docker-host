import type { AgentMcpTarget, AgentOperation, AgentSessionWorkflowRequest } from "@hosty-sdk/app/agent";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AgentApiError } from "@hosty-sdk/app/agent";
import { DecisionClient } from "@hosty-sdk/app/decisions";
import type { VerifiedOperation } from "./store.js";
import type { HistoryAuthority } from "./history.js";

export interface McpCredential {
  url: string;
  token: string;
  expiresAt: string;
  catalogRevision?: string;
  /** Both fields are absent for legacy target grants. An empty set grants nothing. */
  toolRevision?: string;
  toolRules?: Array<{ name: string; mode: "run" | "ask"; digest: string }>;
}

export interface ProviderAuthority {
  history(token: string, key: string): Promise<HistoryAuthority>;
  introspect(token: string, operation: AgentOperation, method: string, path: string, bodyHash: string): Promise<VerifiedOperation>;
  admit(admissionRef: string, generation?: string): Promise<unknown>;
  renew(admissionRef: string): Promise<unknown>;
  mcp(admissionRef: string, target: AgentMcpTarget, tools?: string[]): Promise<McpCredential>;
  mcpAsk(token: string, name: string, args: unknown, signal: AbortSignal): Promise<{ token: string }>;
  mcpDispatch(token: string, name: string, args: unknown, signal: AbortSignal): Promise<{ result: CallToolResult }>;
  workspace<T>(admissionRef: string, operation: string, input: unknown): Promise<T>;
  skills(admissionRef: string, requestId: string, configurationId: string, skills: Array<{ skillId: string; expectedDigest?: string }>): Promise<{ id: string; path: string; digest: string; skills: Array<{ skillId: string; digest: string }> }>;
  decisions(admissionRef: string): DecisionClient;
  workflow<T>(admissionRef: string, action: string, input: Record<string, unknown>, source?: AgentSessionWorkflowRequest["source"]): Promise<T>;
}

/** Each hop uses this provider's service identity and the original admitted actor retained by Core. */
export class CoreAuthority implements ProviderAuthority {
  constructor(readonly origin: string, readonly appId: string, private readonly serviceToken: string) {}
  private async request(route: string, body: unknown, timeoutMs = 10_000, signal?: AbortSignal): Promise<Response> {
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      return await fetch(`${this.origin.replace(/\/$/, "")}/api/internal/apps/${encodeURIComponent(this.appId)}/agent${route}`, {
        method: "POST", headers: { authorization: `Bearer ${this.serviceToken}`, "content-type": "application/json" },
        body: JSON.stringify(body), redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch { throw new AgentApiError("core_unavailable", "Core is unavailable. The operation has not been authorized.", 503, true); }
  }
  private async json<T>(route: string, body: unknown, timeoutMs = 10_000, signal?: AbortSignal): Promise<T> {
    const response = await this.request(route, body, timeoutMs, signal);
    const value = await response.json().catch(() => null) as { code?: string; message?: string; error?: { code?: string; message?: string } } | null;
    if (!response.ok) throw new AgentApiError(value?.error?.code ?? value?.code ?? "core_rejected", value?.error?.message ?? value?.message ?? "Core rejected this operation.", response.status, response.status >= 500);
    if (!value) throw new AgentApiError("core_response_invalid", "Core returned no authorized result.", 502);
    return value as T;
  }
  async introspect(token: string, operation: AgentOperation, method: string, path: string, bodyHash: string) {
    const result = await this.json<VerifiedOperation>("/introspect", { token, operation, method, path, bodyHash });
    // Core serializes absent nullable metadata as JSON null. It imposes no optional
    // configuration constraint until a caller supplies a concrete digest.
    for (const key of ["sessionId", "runId", "configurationDigest", "ceiling"] as const)
      if (result[key] === null) delete result[key];
    return result;
  }
  history(token: string, key: string) { return this.json<HistoryAuthority>("/history/introspect", { token, key }); }
  admit(admissionRef: string, generation?: string) { return this.json("/admit", { admissionRef, generation }); }
  renew(admissionRef: string) { return this.json("/renew", { admissionRef }); }
  mcp(admissionRef: string, target: AgentMcpTarget, tools?: string[]) {
    return this.json<McpCredential>("/mcp/token", { admissionRef, target, tools, toolPolicyVersion: 1 });
  }
  mcpAsk(token: string, name: string, args: unknown, signal: AbortSignal) {
    return this.json<{ token: string }>("/mcp/ask", { token, name, arguments: args }, 130_000, signal);
  }
  async mcpDispatch(token: string, name: string, args: unknown, signal: AbortSignal) {
    try {
      const reply = await this.json<{ result: CallToolResult }>("/mcp/dispatch", { token, name, arguments: args }, 130_000, signal);
      if (Array.isArray(reply.result?.content)) return reply;
    } catch (error) {
      if (error instanceof AgentApiError && error.status < 500) throw error;
    }
    // A lost response can follow a completed action. Never retry a ticket or
    // suggest that the tool was definitely not executed.
    throw new AgentApiError("mcp_outcome_unknown", "Check the tool's outcome before requesting another invocation.", 502);
  }
  workspace<T>(admissionRef: string, operation: string, input: unknown) { return this.json<T>("/workspace", { admissionRef, operation, input }); }
  async workflow<T>(admissionRef: string, action: string, input: Record<string, unknown>, source?: AgentSessionWorkflowRequest["source"]): Promise<T> {
    const timeout = action === "skill-discover" || action === "skill-install" ? 180_000 : 120_000;
    try {
      return await this.json<T>("/workflow", { admissionRef, action, input, ...(source ? { source } : {}) }, timeout);
    } catch (error) {
      if (error instanceof AgentApiError && (error.code === "core_unavailable" || error.code === "core_response_invalid")) {
        if (action === "skill-install") throw new AgentApiError("workflow_outcome_unknown",
          "Check skill_list for the selected Git source, commit and package paths before retrying. The installation may already have completed.", 503, true);
        if (action === "profile-edit" || action === "profile-create") throw new AgentApiError("workflow_outcome_unknown",
          "Read profile_list and check the stored configuration before retrying. The profile may already have been saved.", 503, true);
        if (action === "skill-discover") throw new AgentApiError("core_unavailable",
          "Skill discovery did not return a result. Discover the source again to obtain its current commit and paths.", 503, true);
      }
      throw error;
    }
  }
  skills(admissionRef: string, requestId: string, configurationId: string, skills: Array<{ skillId: string; expectedDigest?: string }>) {
    return this.json<{ id: string; path: string; digest: string; skills: Array<{ skillId: string; digest: string }> }>("/skills/snapshots", { admissionRef, requestId, configurationId, skills });
  }
  decisions(admissionRef: string): DecisionClient {
    return new DecisionClient((route, method, body, signal) => fetch(`${this.origin.replace(/\/$/, "")}/api/internal/apps/${encodeURIComponent(this.appId)}/decisions/v1${route}`, {
      method, headers: { authorization: `Bearer ${this.serviceToken}`, "content-type": "application/json", "X-Hosty-Agent-Execution": admissionRef },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error", signal: signal ?? AbortSignal.timeout(10_000),
    }));
  }
}
