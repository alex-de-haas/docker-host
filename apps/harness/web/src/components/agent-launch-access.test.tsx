// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { call } from "@/lib/api";
import { AgentLaunchAccess } from "./agent-launch-access";
import { ActionToastProvider } from "./action-feedback";

vi.mock("@/lib/api", () => ({ call: vi.fn() }));

it("shows a profile's connection and saves independent checkbox changes", async () => {
  const bindingRevision = "a".repeat(64);
  const binding = { connectionId: "account", bindingRevision };
  const initial = {
    connections: [
      { id: "account", name: "Fixture account", providerName: "Fixture provider", bindingRevision, checked: false },
      { id: "retained", name: "Retained account", checked: false, retained: true },
      { id: "unavailable", name: "Unavailable account", checked: false },
    ],
    profiles: [
      { id: "review", name: "Reviewer", revision: 3, connectionName: "Fixture account", providerName: "Fixture provider", binding, checked: false },
      { id: "unbound", name: "Unbound", revision: 1, checked: false },
      { id: "retained-profile", name: "Retained profile", revision: 1, checked: false, retained: true },
    ],
  };
  const loading = Promise.withResolvers<Response>();
  const saving = Promise.withResolvers<Response>();
  vi.mocked(call).mockReturnValueOnce(loading.promise).mockReturnValueOnce(saving.promise);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => root.render(<ActionToastProvider><AgentLaunchAccess /></ActionToastProvider>));
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading agent launch access\u2026");
    await act(async () => loading.resolve(Response.json(initial)));
    expect(Array.from(container.querySelectorAll("label"), label => label.textContent)).toEqual([
      "Fixture account \u00b7 Fixture provider",
      "Retained account \u00b7 Inactive grant. Uncheck to revoke.",
      "Unavailable account \u00b7 Unavailable",
      "ReviewerFixture account \u00b7 Fixture provider",
      "UnboundSet an explicit, available connection on this profile.",
      "Retained profileSet an explicit, available connection on this profile. \u00b7 Inactive grant. Uncheck to revoke.",
    ]);
    const [direct, , , profile, unbound] = container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
    expect(unbound?.disabled).toBe(true);
    await act(async () => profile?.click());
    expect(profile?.getAttribute("aria-busy")).toBe("true");
    expect(direct?.getAttribute("aria-busy")).toBe("false");
    await act(async () => saving.resolve(Response.json({
      ...initial, profiles: [{ ...initial.profiles[0], checked: true }, ...initial.profiles.slice(1)],
    })));
    expect(vi.mocked(call).mock.lastCall).toEqual(["/agent-launch-access", {
      method: "PUT",
      body: JSON.stringify({ kind: "profiles", id: "review", enabled: true, bindingRevision, profileRevision: 3 }),
    }]);
    expect(profile?.getAttribute("aria-checked")).toBe("true");
    expect(direct?.getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector('[data-slot="action-toast"]')?.textContent).toContain("Launch access granted for Reviewer.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reports an inactive grant when a saved connection becomes unavailable", async () => {
  const entry = { id: "agent", name: "Fixture agent", bindingRevision: "a".repeat(64), checked: false };
  vi.mocked(call)
    .mockResolvedValueOnce(Response.json({ connections: [entry], profiles: [] }))
    .mockResolvedValueOnce(Response.json({ connections: [{ ...entry, bindingRevision: undefined, retained: true }], profiles: [] }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ActionToastProvider><AgentLaunchAccess /></ActionToastProvider>));
    const checkbox = container.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
    await act(async () => checkbox.click());
    const toast = container.querySelector('[data-slot="action-toast"]');
    expect(toast?.textContent).toBe("The grant for Fixture agent is saved but currently inactive.");
    expect(toast?.getAttribute("data-variant")).toBe("error");
    expect(container.querySelector("label")?.textContent).toContain("Inactive grant");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
