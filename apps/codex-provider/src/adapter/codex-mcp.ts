// Translating the gateway's MCP server map into what Codex actually accepts.
//
// The shape is not inferred from documentation — it was read back out of the binary by letting
// `codex mcp add --url … --bearer-token-env-var …` write its own config (0.147.0, 2026-08-19):
//
//   [mcp_servers.<name>]
//   url = "http://…"
//   bearer_token_env_var = "SOME_ENV_VAR"
//
// Passed as `-c` overrides rather than written to a file, so the operator's own ~/.codex/config.toml
// is never touched: these servers belong to one session of one gateway, not to the machine.
//

// The token travels in the environment because that is the only place Codex will read it from —
// there is no arbitrary-header option as the Claude side has. That is also the better shape here: a
// per-session proxy key stays out of any config file, and out of `codex mcp list`.

import { createHash } from "node:crypto";

/** The Claude-shaped entry the gateway already builds for every harness. */
type HttpServer = { hostyPolicy?: boolean; workspacePreparation?: boolean; timeout?: number; type?: unknown; url?: unknown; headers?: Record<string, unknown> };

export interface CodexMcpConfig {
  /** Run-bound Core namespace, including when its policy withholds prepare_workspace. */
  workspaceServer?: string;
  /** `-c key=value` pairs, in the order they must be passed. */
  args: string[];
  /** Bearer tokens, keyed by the env var each server's config names. */
  env: Record<string, string>;
}

/**
 * A deterministic, valid environment-variable name for one server.
 *
 * Derived from the server name rather than counted, so the same server keeps the same variable
 * across restarts — a counter would renumber servers when one is toggled off and make a stale
 * variable point at the wrong app.
 *
 * A digest is appended whenever sanitizing changed anything, for the same reason `serverName` does
 * it one level up: server names legally contain both `-` and `_`, so `a-b` and `a_b` would otherwise
 * share a variable and one app's token would silently become another's. That is the worst failure
 * available here, since the token is what scopes a call to one app.
 */
export function tokenEnvVar(serverName: string): string {
  const safe = serverName.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
  const suffix = safe === serverName.toUpperCase()
    ? ""
    : `_${createHash("sha256").update(serverName).digest("hex").slice(0, 6).toUpperCase()}`;
  return `HOSTY_MCP_BEARER_${safe}${suffix}`;
}

/**
 * Builds Codex's MCP configuration, skipping anything it cannot express.
 *
 * A server is skipped rather than half-configured: Codex reads only `url` and a bearer from the
 * environment, so an entry with no usable URL or no bearer would register a server that fails on
 * first call. Absent is honest; broken is not.
 */
export function toCodexMcpConfig(servers: Record<string, unknown> | undefined): CodexMcpConfig {
  const args: string[] = [];
  const env: Record<string, string> = {};
  let workspaceServer: string | undefined;
  if (!servers) {
    return { args, env };
  }

  for (const [name, raw] of Object.entries(servers)) {
    const server = raw as HttpServer | null;
    const url = typeof server?.url === "string" ? server.url : null;
    if (!url) {
      continue;
    }

    // The gateway's own entries always carry one; a hand-written provider might not, and an
    // unauthenticated call to the proxy is refused rather than anonymous.
    //
    // The scheme has to *be* Bearer, not merely be stripped if present. Codex sends the value it is
    // given as `Authorization: Bearer <value>`, so a `Basic …` header passed through would register
    // a server that fails on its first call — the half-configured state this function exists to
    // avoid. Anything else is not expressible here, so it is skipped.
    const authorization = readHeader(server?.headers, "authorization");
    const bearer = /^Bearer\s+/i.test(authorization ?? "")
      ? authorization!.replace(/^Bearer\s+/i, "").trim()
      : null;
    if (!bearer) {
      continue;
    }

    // A dotted server name would be read as a nested table by `-c`'s dotted path. The gateway's
    // `serverName` already replaces dots, so this is a guard against a future caller rather than a
    // live case — and skipping is right, because quoting is not something the override parser is
    // documented to accept.
    if (name.includes(".") || name.includes("=")) {
      continue;
    }

    const variable = tokenEnvVar(name);
    if (server?.workspacePreparation === true) workspaceServer = name;
    args.push("-c", `mcp_servers.${name}.url=${toToml(url)}`);
    args.push("-c", `mcp_servers.${name}.bearer_token_env_var=${toToml(variable)}`);
    if (server?.hostyPolicy === true) {
      // Only Hosty-authenticated proxies delegate approval to the shared broker.
      args.push("-c", `mcp_servers.${name}.default_tools_approval_mode="approve"`);
    }
    const timeout = server?.timeout ?? (server?.hostyPolicy === true ? 240_000 : undefined);
    if (typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout >= 1000 && timeout <= 240_000)
      args.push("-c", `mcp_servers.${name}.tool_timeout_sec=${Math.ceil(timeout / 1000)}`);
    env[variable] = bearer;
  }

  return { args, env, ...(workspaceServer && { workspaceServer }) };
}

/** Match the pinned Codex Apps callable namespace/name, then apply policy to the
 * native connector id and raw tool name used by Codex's per-app policy evaluator. */
export function workspaceConnectorPolicy(catalog: unknown): Record<string, unknown> {
  type Tool = { name: string; _meta?: { connector_name?: string; connector_display_name?: string; connector_id?: string } };
  type Catalog = { data: { name: string; tools: Record<string, Tool>; toolsError?: string | null; runtimeStatus?: string | null }[]; nextCursor?: string | null };
  const page = catalog as Catalog;
  if (!Array.isArray(page?.data) || page.nextCursor || page.data.some(server => server.name !== "codex_apps" || server.toolsError
    || !server.tools || server.runtimeStatus != null && server.runtimeStatus !== "connected"))
    throw new Error("Could not verify the Codex Apps workspace tools for this run.");
  const apps = new Map<string, Map<string, { enabled: false }>>();
  const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "_").replace(/^_+|_+$/g, "");
  for (const server of page.data) for (const tool of Object.values(server.tools)) {
    const meta = tool._meta, namespace = meta?.connector_name ?? meta?.connector_display_name;
    if (typeof namespace !== "string" || slug(namespace.trim()) !== "hosty") continue;
    const id = meta?.connector_id?.trim();
    const name = slug(tool.name), operation = "prepare_workspace";
    const prefixes = ["hosty", ...(id ? [slug(id)] : [])];
    if (name !== operation && !prefixes.some(prefix => name === prefix + operation || name === prefix + "_" + operation)) continue;
    if (!id) throw new Error("Could not identify the Codex Apps workspace tool for this run.");
    const tools = apps.get(id) ?? new Map<string, { enabled: false }>();
    tools.set(tool.name, { enabled: false });
    apps.set(id, tools);
  }
  // Nested tables preserve literal connector/tool names, including dots in native registrations.
  return apps.size ? { apps: Object.fromEntries([...apps].map(([id, tools]) => [id, { tools: Object.fromEntries(tools) }])) } : {};
}

function readHeader(headers: Record<string, unknown> | undefined, name: string): string | null {
  if (!headers) {
    return null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string") {
      return value;
    }
  }
  return null;
}

/** TOML basic strings and JSON strings agree for everything a URL or an identifier can contain. */
function toToml(value: string): string {
  return JSON.stringify(value);
}
