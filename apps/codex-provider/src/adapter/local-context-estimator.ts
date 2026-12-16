import { Tiktoken } from "js-tiktoken/lite";
import ranks from "js-tiktoken/ranks/o200k_base";

// Bounded chunks also bound BPE's worst-case work on long unbroken strings. Chunk boundaries
// are another approximation; never advertise these counts as model-exact tokenization.
export const MAX_ESTIMATE_BYTES = 128 * 1024;
let encoder: Tiktoken | undefined;
/** Count the whole value in one pass. Skip pathological runs rather than
 * changing token boundaries by splitting it into chunks. */
export function tokenizeToolText(text: string): number | undefined {
  if (text.length > MAX_ESTIMATE_BYTES || Buffer.byteLength(text) > MAX_ESTIMATE_BYTES) return undefined;
  // BPE merges are quadratic per regex piece, not per whitespace-delimited
  // word. Compact JSON can have thousands of short pieces and no spaces.
  let work = 0;
  for (const [piece] of text.matchAll(new RegExp(ranks.pat_str, "ug"))) {
    const bytes = Buffer.byteLength(piece);
    work += bytes * bytes;
    if (bytes > 1024 || work > 4 * 1024 * 1024) return undefined;
  }
  encoder ??= new Tiktoken(ranks);
  return encoder.encode(text, [], []).length;
}

export function estimateLocalTokens(text: string): number | undefined {
  if (text.length > MAX_ESTIMATE_BYTES || new TextEncoder().encode(text).length > MAX_ESTIMATE_BYTES) return undefined;
  encoder ??= new Tiktoken(ranks);
  let tokens = 0;
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 1024, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    tokens += encoder.encode(text.slice(start, end), [], []).length;
    start = end;
  }
  return tokens;
}
