import { createHash } from "node:crypto";
import { MAX_TOKENIZE_BYTES, readOverflow, suffix, toolOverflow, type Tokenizer, type ToolOverflow } from "./tool-metrics.js";

export interface ToolResult {
  type: "tool_result";
  toolUseId: string;
  status: "completed" | "failed" | "cancelled" | "unknown";
  output: string;
  truncated?: true;
  original?: ToolOverflow;
  incomplete?: true;
  durationMs?: number;
}

export const MAX_TOOL_OUTPUT_CHARS = 32_768;
const MAX_RENDER_NODES = 65_536;
/** Optional provider execution time; malformed timing must not discard a valid outcome. */
export const toolDuration = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 604_800_000 ? value : undefined;
const safeId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
const statuses: readonly string[] = ["completed", "failed", "cancelled", "unknown"];
const fields = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Keep a clipped prefix valid when a Unicode code point straddles the character budget. */
function clippedText(text: string, limit: number): string {
  const prefix = text.slice(0, limit), last = prefix.charCodeAt(prefix.length - 1);
  return text.length > limit && last >= 0xD800 && last <= 0xDBFF ? prefix.slice(0, -1) : prefix;
}

/** These results are either hidden routing or contain private setup/answer material. */
export function shouldRetainToolOutput(toolName: string): boolean {
  return !["hosty:development: environment_setup", "mcp__hosty-workspaces__environment_setup"].includes(toolName);
}

/** Rebuild the display payload at each persistence/transport boundary; never copy its envelope. */
export function sanitizeToolResult(value: unknown, tokenizer?: Tokenizer): ToolResult | null {
  const source = fields(value);
  if (!source || source.type !== "tool_result" || !safeId(source.toolUseId)
    || typeof source.status !== "string" || !statuses.includes(source.status) || typeof source.output !== "string"
    || source.truncated !== undefined && source.truncated !== true) return null;
  const original = source.incomplete === true ? undefined
    : source.truncated === true && source.output.length >= MAX_TOOL_OUTPUT_CHARS - 1
      ? readOverflow(source.original, source.output)
      : !source.truncated && source.output.length > MAX_TOOL_OUTPUT_CHARS ? toolOverflow(source.output, tokenizer) : undefined;
  return { type: "tool_result", toolUseId: source.toolUseId, status: source.status as ToolResult["status"],
    output: clippedText(source.output, MAX_TOOL_OUTPUT_CHARS),
    ...(original ? { original } : {}),
    ...(source.incomplete === true ? { incomplete: true } : {}),
    ...(toolDuration(source.durationMs) !== undefined ? { durationMs: toolDuration(source.durationMs) } : {}),
    ...(source.truncated === true || source.output.length > MAX_TOOL_OUTPUT_CHARS ? { truncated: true } : {}) };
}

/** Only provider tool content belongs here, never an SDK response or transport configuration. */
export function toolResult(toolUseId: string, status: ToolResult["status"], content: unknown, durationMs?: unknown,
  options?: { tokenizer?: Tokenizer; incomplete?: boolean }): ToolResult {
  if (!safeId(toolUseId) || !statuses.includes(status)) throw new TypeError("Invalid tool result identity or status.");
  const rendered = typeof content === "string" ? { output: content } : renderContent(content);
  return sanitizeToolResult({ type: "tool_result", toolUseId, status, ...rendered, durationMs,
    incomplete: options?.incomplete || content === undefined || fields(content)?.truncated === true }, options?.tokenizer)!;
}

function binaryPlaceholder(value: unknown): string | null {
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "[Binary content omitted]";
  const item = fields(value);
  if (!item) return null;
  if (item.type === "image" || item.type === "image_url" || item.type === "input_image") return "[Image content omitted]";
  if (item.type === "audio" || item.type === "input_audio") return "[Audio content omitted]";
  if (item.type === "resource" && fields(item.resource)?.blob !== undefined) return "[Binary resource content omitted]";
  if (item.blob !== undefined && (item.mimeType !== undefined || item.uri !== undefined)) return "[Binary resource content omitted]";
  return null;
}

function renderContent(content: unknown): Pick<ToolResult, "output" | "truncated" | "original"> {
  let output = "", truncated = false, remainingNodes = MAX_RENDER_NODES;
  const seen = new Set<object>();
  // Keep the entire value only while it might fit the tokenizer budget.
  // Beyond that point hash rendered chunks and retain the two ends only.
  let hash: ReturnType<typeof createHash> | undefined, bytes = 0, pending = "", tail = "";
  const flush = () => {
    if (!pending) return;
    hash!.update(pending);
    bytes += Buffer.byteLength(pending);
    tail = (tail + pending.slice(-2048)).slice(-2048);
    pending = "";
  };
  const write = (text: string) => {
    if (truncated) return;
    if (!hash) {
      if (output.length + text.length <= MAX_TOKENIZE_BYTES) { output += text; return; }
      hash = createHash("sha256");
      pending = output;
      output = clippedText(output + text.slice(0, MAX_TOOL_OUTPUT_CHARS + 1), MAX_TOOL_OUTPUT_CHARS);
      flush();
    }
    if (text.length > 8192) flush();
    pending += text;
    if (pending.length >= 8192) flush();
  };
  const quoted = (text: string) => {
    if (text.length <= 8192) { write(JSON.stringify(text)); return; }
    write('"');
    for (let start = 0; start < text.length;) {
      const chunk = clippedText(text.slice(start, start + 8193), 8192);
      write(JSON.stringify(chunk).slice(1, -1));
      start += chunk.length;
    }
    write('"');
  };
  const json = (value: unknown, depth: number): void => {
    if (truncated) return;
    if (--remainingNodes < 0) { truncated = true; return; }
    const omitted = binaryPlaceholder(value);
    if (omitted) { quoted(omitted); return; }
    if (value === null) { write("null"); return; }
    if (typeof value === "string") { quoted(value); return; }
    if (typeof value === "number" || typeof value === "boolean") { write(JSON.stringify(value)); return; }
    if (typeof value !== "object") { quoted(value === undefined ? "[No value]" : String(value)); return; }
    if (seen.has(value)) { quoted("[Circular reference]"); return; }
    if (depth >= 20) { quoted("[Maximum nesting depth reached]"); return; }
    seen.add(value);
    const array = Array.isArray(value), entries = array ? value.entries() : Object.entries(value).filter(([key]) => key !== "_meta");
    write(array ? "[" : "{");
    let count = 0;
    for (const [key, item] of entries) {
      if (truncated) break;
      write(`${count++ ? "," : ""}\n${"  ".repeat(depth + 1)}`);
      if (!array) { quoted(String(key)); write(": "); }
      json(item, depth + 1);
    }
    if (count) write(`\n${"  ".repeat(depth)}`);
    write(array ? "]" : "}");
    seen.delete(value);
  };
  const block = (value: unknown): void => {
    if (truncated) return;
    const omitted = binaryPlaceholder(value), item = fields(value);
    if (omitted) write(omitted);
    else if (typeof value === "string") write(value);
    else if (item?.type === "text" && typeof item.text === "string") write(item.text);
    else if (item?.type === "resource" && typeof fields(item.resource)?.text === "string") write(String(fields(item.resource)!.text));
    else if (value !== undefined) json(value, 0);
  };
  if (Array.isArray(content) && content.every(item => typeof item === "string" || typeof fields(item)?.type === "string")) {
    for (let index = 0; index < content.length && !truncated; index++) {
      if (--remainingNodes < 0) { truncated = true; break; }
      if (index) write("\n");
      block(content[index]);
    }
  } else block(content);
  if (hash && !truncated) {
    flush();
    return { output, truncated: true, original: { bytes, sha256: hash.digest("hex"), tail: suffix(tail) } };
  }
  return { output, ...(truncated ? { truncated: true } : {}) };
}
