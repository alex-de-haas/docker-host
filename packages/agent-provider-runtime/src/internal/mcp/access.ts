import type { McpCredential } from "../../core.js";
import type { UpstreamTool } from "./upstream.js";

// Each registered run/target gets a separate instance, including on reconfiguration.
// Only Core binds a credential to an immutable catalog and validates it on every
// RPC. App URLs can move independently, even within the same installation.
export class McpAccess {
  private cached?: McpCredential;
  private refreshing?: Promise<McpCredential>;
  private catalog?: Promise<UpstreamTool[]>;

  constructor(readonly admissionRef: string, private readonly core: boolean,
    private readonly mint: () => Promise<McpCredential>, initial: McpCredential) {
    this.remember(initial);
  }

  private remember(value: McpCredential) {
    if (!value.url || !value.token || !(Date.parse(value.expiresAt) > Date.now()))
      throw new Error("Missing or expired MCP authority.");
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
      (!this.cached || this.cached.url === value.url));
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

  async discover(value: McpCredential, load: () => Promise<UpstreamTool[]>, explicitList = false) {
    if (value !== this.cached) return load();
    // Explicit tools/list still reaches Core, including after a revocation.
    if (!this.catalog || explicitList) this.catalog = load();
    const pending = this.catalog;
    try { return await pending; }
    catch (error) {
      if (this.catalog === pending) this.invalidate(value);
      throw error;
    }
  }
}
