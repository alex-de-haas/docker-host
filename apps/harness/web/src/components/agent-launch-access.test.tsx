// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { call } from "@/lib/api";
import { AgentLaunchAccess } from "./agent-launch-access";

vi.mock("@/lib/api", () => ({ call: vi.fn() }));

it("shows a profile's connection and saves independent checkbox changes", async () => {
  const bindingRevision = "a".repeat(64);
  const binding = { connectionId: "account", bindingRevision };
  const initial = {
    connections: [{ id: "account", name: "Fixture account", bindingRevision, checked: false }],
    profiles: [
      { id: "review", name: "Reviewer", revision: 3, connectionName: "Fixture account", binding, checked: false },
      { id: "unbound", name: "Unbound", revision: 1, checked: false },
    ],
  };
  vi.mocked(call).mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(Response.json({
    ...initial, profiles: [{ ...initial.profiles[0], checked: true }, initial.profiles[1]],
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<AgentLaunchAccess />));
    const [direct, profile, unbound] = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'));
    expect(profile?.closest("label")?.textContent).toContain("Fixture account");
    expect(unbound?.disabled).toBe(true);
    await act(async () => profile?.click());
    expect(vi.mocked(call).mock.lastCall).toEqual(["/agent-launch-access", {
      method: "PUT",
      body: JSON.stringify({ kind: "profiles", id: "review", enabled: true, bindingRevision, profileRevision: 3 }),
    }]);
    expect(profile?.getAttribute("aria-checked")).toBe("true");
    expect(direct?.getAttribute("aria-checked")).toBe("false");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
