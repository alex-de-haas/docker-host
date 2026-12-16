import { createHash } from "node:crypto";
import type { McpCredential, ProviderAuthority } from "../../core.js";
import type { UpstreamTool } from "./upstream.js";

// Core supplies the digest of each reviewed app definition. Serialize sorted keys
// directly so JSON.stringify cannot reorder integer-like property names.
function canonical(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("The MCP definition contains an out-of-range number.");
    // Match Core's unquoted binary64 token independently of the source's JSON number spelling.
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value === 0 ? 0 : value);
    return "#" + bytes.toString("hex");
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key])).join(",") + "}";
  return JSON.stringify(value);
}

// Each registered run/target gets a separate instance, including on reconfiguration.
// Only Core binds a credential to an immutable catalog and validates it on every
// RPC. App URLs can move independently, even within the same installation.
export class McpAccess {
  private cached?: McpCredential;
  private refreshing?: Promise<McpCredential>;
  private catalog?: Promise<UpstreamTool[]>;
  private readonly closing = new AbortController();
  readonly managed: boolean;

  constructor(readonly admissionRef: string, readonly core: boolean,
    private readonly mint: () => Promise<McpCredential>, initial: McpCredential,
    private readonly authority: Pick<ProviderAuthority, "mcpAsk" | "mcpDispatch">) {
    this.managed = initial.toolRules !== undefined;
    this.remember(initial);
  }

  close() { this.closing.abort(); }

  async approve(credential: McpCredential, name: string, args: unknown, signal: AbortSignal) {
    const active = AbortSignal.any([signal, this.closing.signal]);
    active.throwIfAborted();
    try {
      const result = await this.authority.mcpAsk(credential.token, name, args, active);
      active.throwIfAborted();
      if (typeof result?.token !== "string" || !result.token || result.token === credential.token)
        throw new Error("Missing Core approval for this tool call.");
      return result.token;
    } catch (error) {
      this.invalidate(credential);
      throw error;
    }
  }

  dispatchApproved(token: string, name: string, args: unknown, signal: AbortSignal) {
    const active = AbortSignal.any([signal, this.closing.signal]);
    active.throwIfAborted();
    return this.authority.mcpDispatch(token, name, args, active);
  }

  private remember(value: McpCredential) {
    if (!value.url || !value.token || !(Date.parse(value.expiresAt) > Date.now()))
      throw new Error("Missing or expired MCP authority.");
    const rules = value.toolRules;
    if (this.managed || value.toolRevision !== undefined || rules !== undefined) {
      if (!this.managed || !Array.isArray(rules) || typeof value.toolRevision !== "string" || !value.toolRevision.trim() ||
          rules.some(rule => typeof rule?.name !== "string" || !rule.name.trim() || !["ask", "run"].includes(rule.mode)
            || typeof rule.digest !== "string" || !/^[0-9a-f]{64}$/.test(rule.digest)) || new Set(rules.map(rule => rule.name)).size !== rules.length)
        throw new Error("Missing or invalid Core tool rules.");
    }
    if (this.core && typeof value.catalogRevision === "string" && value.catalogRevision.length > 0) this.cached = value;
    return value;
  }

  invalidate(value: McpCredential) {
    if (this.cached === value) {
      this.cached = undefined;
      this.catalog = undefined;
    }
  }

  // An older tools/list can finish after a renewal has published a different
  // catalog. Keep the policy's definitions in sync with the cached catalog.
  canPublish(value: McpCredential) {
    return !this.core || (this.cached?.catalogRevision === value.catalogRevision &&
      (!this.cached || this.cached.toolRevision === value.toolRevision && this.cached.url === value.url));
  }

  async credential(fresh = false): Promise<McpCredential> {
    if (this.cached) {
      if (!fresh && Date.parse(this.cached.expiresAt) > Date.now() + 5_000) return this.cached;
      this.invalidate(this.cached);
    }
    if (this.refreshing) return this.refreshing;
    const request = this.mint().then(value => this.remember(value));
    if (!this.core) return request;
    this.refreshing = request;
    try { return await request; }
    finally { this.refreshing = undefined; }
  }

  async discover(value: McpCredential, load: (accept?: (tool: UpstreamTool) => boolean) => Promise<UpstreamTool[]>, explicitList = false) {
    const reviewed = () => {
      if (!value.toolRules) return load();
      const rules = new Map(value.toolRules.map(rule => [rule.name, rule.digest]));
      // Built-in definitions are checked by Core. Apps can replace tools
      // without changing their endpoint, so compare every live discovery.
      return load(tool => rules.has(tool.name) && (this.core ||
        rules.get(tool.name) === createHash("sha256").update(canonical(tool)).digest("hex")));
    };
    if (value !== this.cached) return reviewed();
    // Explicit tools/list still reaches Core, including after a revocation.
    if (!this.catalog || explicitList) this.catalog = reviewed();
    const pending = this.catalog;
    try { return await pending; }
    catch (error) {
      if (this.catalog === pending) this.invalidate(value);
      throw error;
    }
  }
}
