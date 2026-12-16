import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRevalidationCache } from "@hosty-sdk/app/server";
import { GET, POST } from "./route";

const origin = "https://telemetry.test";
let role: string;
function request(body?: object, signedIn = true) {
  return new Request(origin + "/api/retention", {
    method: body ? "POST" : "GET", headers: {
      origin, "content-type": "application/json", ...(signedIn ? { cookie: "hosty_telemetry_identity=admin-token" } : {}),
    }, body: body && JSON.stringify(body),
  });
}
beforeEach(() => {
  role = "host.admin"; clearRevalidationCache();
  vi.stubEnv("HOSTY_APP_ID", "hosty.telemetry");
  vi.stubEnv("HOSTY_APP_SERVICE_TOKEN", "service-token");
  vi.stubEnv("HOSTY_CORE_ORIGIN", "https://core.test");
  vi.stubEnv("HOSTY_SERVICE_BACKEND_URL", "https://backend.test");
  vi.stubEnv("HOSTY_APP_IDENTITY_TOKEN", "sibling-token");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).startsWith("https://core.test/")
    ? Response.json({ active: true, appId: "hosty.telemetry", userId: "admin", hostRole: role })
    : Response.json({ ok: true })));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); clearRevalidationCache(); });

it("uses the authenticated actor and sibling identity for a reviewed confirmation", async () => {
  const res = await POST(request({ action: "apply", data: { reviewId: "review" }, actor: "forged" }));
  expect(res.status).toBe(200);
  const [url, init] = vi.mocked(fetch).mock.calls.at(-1)!;
  expect(url).toBe("https://backend.test/api/retention/apply");
  expect(new Headers(init?.headers).get("x-hosty-telemetry-actor")).toBe("admin");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sibling-token");
  expect(JSON.parse(String(init?.body))).toEqual({ reviewId: "review" });
});
it("denies a missing session, nonadministrator, foreign origin and oversized bodies", async () => {
  expect((await GET(request(undefined, false))).status).toBe(401);
  const action = { action: "preview", data: { limits: {} } };
  const foreign = request(action); foreign.headers.set("origin", "https://other.test");
  expect((await POST(foreign)).status).toBe(403);
  expect((await POST(request({ ...action, extra: "x".repeat(3000) }))).status).toBe(413);
  clearRevalidationCache(); role = "host.user";
  expect((await POST(request(action))).status).toBe(403);
  expect(vi.mocked(fetch).mock.calls.every(([url]) => !String(url).startsWith("https://backend.test"))).toBe(true);
});
