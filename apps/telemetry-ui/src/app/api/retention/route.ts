import { NextResponse } from "next/server";
import { backendErrorResponse, backendRequest } from "@/lib/backend";
import { authorizeTelemetryRequest, telemetryAuthorizationError } from "@/lib/route-auth";

function sameOriginJson(request: Request) {
  try {
    const destination = new URL(request.url);
    const origin = new URL(request.headers.get("origin") ?? "");
    const effective = new URL(`${origin.protocol}//${request.headers.get("host") ?? destination.host}`);
    return request.headers.get("content-type")?.split(";")[0].trim() === "application/json" &&
      ["https:", "http:"].includes(origin.protocol) && request.headers.get("origin") === origin.origin &&
      origin.origin === effective.origin && (origin.protocol === destination.protocol || request.headers.get("sec-fetch-site") === "same-origin");
  } catch { return false; }
}

async function retention(request: Request) {
  const access = await authorizeTelemetryRequest(request.headers);
  if (!access.ok) return telemetryAuthorizationError(access);
  if (!access.identity.userId) return NextResponse.json({ message: "Administrator identity required." }, { status: 403 });
  const headers: Record<string, string> = { "X-Hosty-Telemetry-Actor": access.identity.userId };
  let path = "/api/retention";
  let body: string | undefined;
  if (request.method === "POST") {
    if (!sameOriginJson(request)) return NextResponse.json({ message: "Open retention settings on the Telemetry origin." }, { status: 403 });
    const reader = request.body?.getReader();
    if (!reader) return NextResponse.json({ message: "Retention request missing." }, { status: 400 });
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2048) {
        await reader.cancel();
        return NextResponse.json({ message: "Retention request too large." }, { status: 413 });
      }
      chunks.push(value);
    }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { input = null; }
    if (!input || (input.action !== "preview" && input.action !== "apply") || !input.data || typeof input.data !== "object")
      return NextResponse.json({ message: "Invalid retention request." }, { status: 400 });
    path += "/" + input.action;
    body = JSON.stringify(input.data);
    headers["Content-Type"] = "application/json";
  }
  try {
    const result = await backendRequest(path, { method: request.method, headers, body });
    return new NextResponse(result.body, {
      status: result.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (err) { return backendErrorResponse(err); }
}

export const GET = retention;
export const POST = retention;
