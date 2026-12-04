import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const styles = readFileSync("../core/src/Haas.Hosty.Core/Browser/account.css", "utf8");
const source = readFileSync("../core/src/Haas.Hosty.Core/Browser/account.js", "utf8");
let request: ReturnType<typeof vi.fn>;
const profile = { email: "alice@example.test", displayName: '<img src=x onerror="alert(1)">', connections: [], providers: {} };
beforeEach(() => {
  document.body.innerHTML = '<h1>Your account</h1><p id="error" hidden></p><p id="notice" hidden></p><div id="content"></div>';
  const style = document.createElement("style"); style.textContent = styles; document.body.append(style);
  history.replaceState(null, "", "/account/tokens");
  request = vi.fn(async (path: string) => Response.json(path === "/api/auth/csrf" ? { token: "csrf" } : profile));
  vi.stubGlobal("fetch", request);
});
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });
const start = () => { new Function(source)(); };
it("renders only token creation without credential or client listings", async () => {
  request.mockImplementation(async path => Response.json(path === "/api/auth/session" ? { user: { role: "host.user" } } : { apps: [] }));
  start(); await vi.waitFor(() => expect(document.querySelector("form")).not.toBeNull());
  expect(document.body.textContent).toContain("Create an access token");
  expect(request.mock.calls.map(call => call[0])).toEqual(["/api/auth/session", "/api/apps"]);
  expect(document.body.textContent).not.toContain("Registered OAuth clients");
});

const requestPath = "/api/auth/oauth/requests/review";
const callback = "https://client.example.test/callback";
const permission = (scope: string) => document.querySelector<HTMLInputElement>(`input[value="${scope}"]`);
const allow = () => Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Allow selected access")!.click();

async function openConsent(scopes: string[], audience = "hosty:core") {
  history.replaceState(null, "", "/oauth/consent?request=review");
  const navigate = vi.fn();
  request.mockImplementation(async path => {
    if (path === requestPath) {
      return Response.json({ id: "review", audience, scopes, clientName: "Example client", actingUser: "Alice", audienceDisplayName: "Hosty", expiresInSeconds: 30 });
    }
    if (path === requestPath + "/decide") return Response.json({ redirectTo: callback });
    return Response.json({ token: "csrf" });
  });
  new Function("location", source)({
    href: window.location.href,
    pathname: window.location.pathname,
    assign: navigate,
  });
  await vi.waitFor(() => expect(permission("mcp:read")).not.toBeNull());
  return navigate;
}

async function expectApproval(navigate: ReturnType<typeof vi.fn>, scopes: string[]) {
  allow();
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(callback));
  const submission = request.mock.calls.find(([path]) => path === requestPath + "/decide");
  expect(JSON.parse(submission?.[1].body)).toEqual({ decision: "approve", scopes });
}

it("offers Core Full access as an explicit opt-in and defaults to read only", async () => {
  const navigate = await openConsent(["mcp:read", "mcp:lifecycle", "mcp:full"]);
  const full = permission("mcp:full")!;
  expect(Array.from(document.querySelectorAll<HTMLInputElement>('fieldset input')).map(input => input.value))
    .toEqual(["mcp:read", "mcp:full", "mcp:lifecycle"]);
  expect(full.labels?.[0].textContent).toBe("Full access");
  expect(document.getElementById(full.getAttribute("aria-describedby")!)?.textContent)
    .toContain("all current and future Core MCP permissions");
  expect(full.checked).toBe(false);
  expect(permission("mcp:read")?.checked).toBe(true);
  expect(permission("mcp:read")?.disabled).toBe(true);
  await expectApproval(navigate, ["mcp:read"]);
});

it("submits only read and Full access when selected after a narrower permission", async () => {
  const navigate = await openConsent(["mcp:read", "mcp:full", "mcp:lifecycle"]);
  const narrow = permission("mcp:lifecycle")!;
  narrow.click();
  expect(narrow.checked).toBe(true);
  permission("mcp:full")!.click();
  expect(narrow.checked).toBe(false);
  expect(narrow.disabled).toBe(true);
  await expectApproval(navigate, ["mcp:read", "mcp:full"]);
});

it("allows a fresh narrower selection after deselecting Full access", async () => {
  const navigate = await openConsent(["mcp:read", "mcp:full", "mcp:lifecycle", "mcp:update"]);
  const full = permission("mcp:full")!;
  const lifecycle = permission("mcp:lifecycle")!;
  const update = permission("mcp:update")!;
  lifecycle.click();
  full.click();
  full.click();
  expect(full.checked).toBe(false);
  expect(lifecycle.checked).toBe(false);
  expect(lifecycle.disabled).toBe(false);
  expect(update.disabled).toBe(false);
  update.click();
  await expectApproval(navigate, ["mcp:read", "mcp:update"]);
});

it.each([
  ["hosty:core", ["mcp:read"]],
  ["example.app", ["mcp:read", "mcp:full"]],
] as const)("never adds Full access to an ineligible request for %s", async (audience, scopes) => {
  const navigate = await openConsent([...scopes], audience);
  expect(permission("mcp:full")).toBeNull();
  await expectApproval(navigate, ["mcp:read"]);
});
