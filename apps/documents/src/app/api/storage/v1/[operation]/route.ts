import { ProviderClient } from "@hosty-sdk/app/providers/server";
import { ProviderError } from "@hosty-sdk/app/providers";
import { getCache } from "@/lib/service";
import { cleanDocuments, type CleanupInput } from "@/lib/storage-cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function bodyBytes(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new ProviderError("invalid_input", "A JSON payload is required.", 400);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 16_384) {
        await reader.cancel();
        throw new ProviderError("budget_exceeded", "Storage requests are limited to 16 KiB.", 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export async function POST(request: Request, { params }: { params: Promise<{ operation: string }> }) {
  const headers = { "cache-control": "no-store" };
  try {
    const { operation } = await params;
    if (operation !== "preview" && operation !== "apply" && operation !== "policy-preview" && operation !== "policy-apply")
      throw new ProviderError("not_found", "Unknown storage operation.", 404);
    const token = request.headers.get("authorization")?.match(/^Bearer (hosty_provider\.2\.[^\s]+)$/)?.[1];
    if (!token || request.headers.has("cookie") || new URL(request.url).search)
      throw new ProviderError("token_invalid", "An exact Core storage credential is required.", 401);
    const client = new ProviderClient();
    const body = await bodyBytes(request);
    const authorize = async () => {
      const actor = await client.validateMediated(token, "storage-maintenance", {
        operation, method: "POST", path: "/" + operation, body,
      }, "default", request.signal);
      if (actor.hostRole !== "host.admin" || actor.resourceIds[0] !== "parsed-documents"
        || operation === "policy-apply" && (!actor.principalId.startsWith("storage-policy:") || actor.resourceIds[1] !== "cache"))
        throw new ProviderError("permission_denied", "An administrator must select the parsed document group.", 403);
      return actor;
    };
    const actor = await authorize();
    let input: CleanupInput;
    try { input = JSON.parse(body.toString("utf8")); }
    catch { throw new ProviderError("invalid_input", "Use a JSON object.", 400); }
    if (!input || input.installationId !== process.env.HOSTY_APP_INSTALLATION_ID || !input.installationId)
      throw new ProviderError("installation_changed", "Refresh the installed application.", 409);
    const root = process.env.HOSTY_APP_DATA_DIR;
    if (!root) throw new ProviderError("storage_unavailable", "The private receipt directory is unavailable.", 503);
    return Response.json(await cleanDocuments(getCache(), root, operation, input, actor, authorize), { headers });
  } catch (cause) {
    const error = cause instanceof ProviderError ? cause : new ProviderError("storage_unavailable", "The cache operation could not finish. Retry the same request.", 503);
    return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status, headers });
  }
}
