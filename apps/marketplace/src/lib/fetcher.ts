import { resolvesToPrivateHost } from "@/lib/private-host";

export type CatalogDocumentFetcher = {
  // `blockPrivateHosts` is set for untrusted catalog-entry URLs (feedsUrl/descriptionUrl): the host
  // is rejected when it resolves to a non-public address, and redirects are not followed.
  fetch(source: string, options?: { refresh?: boolean; blockPrivateHosts?: boolean }): Promise<string | null>;
};

const MAX_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MS = 60_000;

type CacheEntry = {
  document: string;
  bytes: number;
  expiry: number;
};

type Logger = (message: string) => void;

// All Marketplace inputs are remote documents. Fetches are bounded, cached briefly, and best-effort:
// CatalogService converts null into a user-visible diagnostic rather than an opaque server error.
export class HttpCatalogDocumentFetcher implements CatalogDocumentFetcher {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, { refresh: boolean; request: Promise<string | null> }>();
  private cacheBytes = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: Logger = message => console.warn(message),
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly maxEntries = 128,
    private readonly maxBytes = 16 * 1024 * 1024,
  ) {}

  async fetch(source: string, options: { refresh?: boolean; blockPrivateHosts?: boolean } = {}): Promise<string | null> {
    const url = normalizeHttpUrl(source);
    if (!url) {
      this.log(`Marketplace document source '${source}' is not an HTTP(S) URL.`);
      return null;
    }

    const blockPrivateHosts = options.blockPrivateHosts === true;
    const key = (blockPrivateHosts ? "entry:" : "catalog:") + url;
    const refresh = options.refresh === true;
    const active = this.pending.get(key);
    if (active && (!refresh || active.refresh)) return active.request;

    const now = this.now();
    for (const [id, entry] of this.cache) if (entry.expiry <= now) this.evict(id, entry);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      if (!refresh) {
        this.cache.set(key, cached);
        return cached.document;
      }
      this.cacheBytes -= cached.bytes;
    }

    const request = this.fetchRaw(url, blockPrivateHosts);
    this.pending.set(key, { refresh, request });
    try {
      const document = await request;
      // An explicit refresh supersedes a slower ordinary read, even if the refresh finished first.
      if (this.pending.get(key)?.request !== request || document === null) return document;
      const bytes = Buffer.byteLength(document) + Buffer.byteLength(key);
      if (bytes <= this.maxBytes) {
        this.cache.set(key, { document, bytes, expiry: this.now() + this.ttlMs });
        this.cacheBytes += bytes;
        for (const [id, entry] of this.cache) {
          if (this.cache.size <= this.maxEntries && this.cacheBytes <= this.maxBytes) break;
          this.evict(id, entry);
        }
      }
      return document;
    } finally {
      if (this.pending.get(key)?.request === request) this.pending.delete(key);
    }
  }

  private evict(key: string, entry: CacheEntry) {
    this.cache.delete(key);
    this.cacheBytes -= entry.bytes;
  }

  private async fetchRaw(source: string, blockPrivateHosts: boolean): Promise<string | null> {
    try {
      if (blockPrivateHosts && (await resolvesToPrivateHost(new URL(source).hostname))) {
        this.log(`Marketplace document fetch for '${source}' was blocked: host resolves to a non-public address.`);
        return null;
      }

      const response = await fetch(source, {
        headers: { Accept: "application/json, text/plain;q=0.9" },
        // Untrusted entry URLs must not be redirected to an internal host; a redirect becomes a
        // non-ok/opaque response and is treated as a fetch failure below.
        redirect: blockPrivateHosts ? "manual" : "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.log(`Marketplace document fetch for '${source}' returned HTTP ${response.status}.`);
        return null;
      }

      const declaredLength = Number(response.headers.get("content-length") ?? "0");
      if (declaredLength > MAX_BYTES) {
        this.log(`Marketplace document at '${source}' exceeds the ${MAX_BYTES}-byte cap.`);
        return null;
      }

      const text = await readCappedText(response);
      if (text === null) {
        this.log(`Marketplace document at '${source}' exceeds the ${MAX_BYTES}-byte cap.`);
      }

      return text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Marketplace document fetch for '${source}' failed: ${message}`);
      return null;
    }
  }
}

function normalizeHttpUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

async function readCappedText(response: Response): Promise<string | null> {
  if (response.body === null) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      return null;
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}
