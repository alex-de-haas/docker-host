import { createHash } from "node:crypto";
import type { AgentToolBlock, AgentToolMetrics } from "@hosty-sdk/app/agent";

export type Tokenizer = (text: string) => number | undefined;
const HEAD = 6144, TAIL = 2048;
export const TOOL_PREVIEW_BYTES = HEAD + TAIL;
// This also bounds tokenizer work inside a journal projection. Larger values need
// only a digest, a byte count and two small UTF-8 slices.
export const MAX_TOKENIZE_BYTES = 128 * 1024;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function prefix(text: string, limit: number): string {
  const bytes = Buffer.from(text.slice(0, limit));
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, limit), { stream: true });
}
export function suffix(text: string): string {
  const bytes = Buffer.from(text.slice(-TAIL));
  let start = Math.max(0, bytes.length - TAIL);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}

function tokenize(text: string, bytes: number, tokenizer?: Tokenizer): number | undefined {
  if (!tokenizer || bytes > MAX_TOKENIZE_BYTES) return;
  try {
    const n = tokenizer(text);
    if (n !== undefined && Number.isSafeInteger(n) && n >= 0 && n <= bytes) return n;
  } catch { /* Optional diagnostics must never stop an execution. */ }
}
// The native worker retains its own longer prefix for model use and task
// barriers. Carry just the missing end and original measurements across it.
export type ToolOverflow = { bytes: number; sha256: string; tail: string; tokens?: number };
export function toolOverflow(text: string, tokenizer?: Tokenizer): ToolOverflow {
  const bytes = Buffer.byteLength(text), tokens = tokenize(text, bytes, tokenizer);
  return { bytes, sha256: hash(text), tail: suffix(text), ...(tokens !== undefined ? { tokens } : {}) };
}
export function readOverflow(value: unknown, output: string): ToolOverflow | undefined {
  if (!value || typeof value !== "object") return;
  const { bytes, sha256, tail, tokens } = value as ToolOverflow;
  if (!Number.isSafeInteger(bytes) || bytes <= Buffer.byteLength(output)
    || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)
    || typeof tail !== "string" || /[\ud800-\udfff]/u.test(tail) || Buffer.byteLength(tail) < TAIL - 3 || Buffer.byteLength(tail) > TAIL) return;
  const validTokens = tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0 && tokens <= bytes;
  return { bytes, sha256, tail, ...(validTokens ? { tokens } : {}) };
}

function measure(text: string, tokenizer?: Tokenizer, original?: ToolOverflow) {
  const bytes = original?.bytes ?? Buffer.byteLength(text);
  const tokens = original ? original.tokens : tokenize(text, bytes, tokenizer);
  const metrics: AgentToolMetrics = { bytes, sha256: original?.sha256 ?? hash(text),
    tokens: tokens ?? Math.ceil(bytes / 4), tokenSource: tokens === undefined ? "estimated" : "tokenizer" };
  if (bytes <= TOOL_PREVIEW_BYTES) return { metrics, preview: text };
  const head = prefix(text, HEAD);
  metrics.headBytes = Buffer.byteLength(head);
  return { metrics, preview: head + (original?.tail ?? suffix(text)) };
}

export function toolInput(input: unknown, tokenizer?: Tokenizer): Pick<AgentToolBlock, "input" | "inputMetrics" | "inputPreview"> {
  const json = JSON.stringify(input);
  if (json === undefined || json === '{"truncated":true}') return { input };
  const { metrics, preview } = measure(json, tokenizer);
  return metrics.headBytes === undefined ? { input, inputMetrics: metrics }
    : { input: { truncated: true }, inputPreview: preview, inputMetrics: metrics };
}

export function toolOutput(event: { output: string; truncated?: true; original?: ToolOverflow; incomplete?: true }, tokenizer?: Tokenizer) {
  if (event.incomplete || event.truncated && !event.original) {
    // Older workers retained only a leading fragment. Its length and hash cannot
    // describe the original output, and its end isn't the end of the answer.
    return { output: prefix(event.output, TOOL_PREVIEW_BYTES), truncated: true, outputMetrics: undefined };
  }
  const { metrics, preview } = measure(event.output, tokenizer, event.original);
  return { output: preview, truncated: metrics.headBytes !== undefined, outputMetrics: metrics };
}
