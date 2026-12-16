// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { SkillLibrary } from "./skill-library";
import { ActionToastProvider } from "./action-feedback";
import { call } from "@/lib/api";
vi.mock("@/lib/api", () => ({ call: vi.fn() }));
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.mocked(call).mockImplementation(async path => Response.json(path === "/source-connections" ? { connections: [] } : path === "/skills" ? {
    skills: ["hosty-app-skill", "hosty-platform"].map((name, i) => ({ id: String(i), name, description: "Packaged guidance", sourceKind: "core", coreVersion: "1.2.3", fileCount: 2, bytes: 1000 }))
  } : { content: btoa("Packaged Core reference"), files: ["SKILL.md", "references/introduction.md"] }));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.resetAllMocks(); vi.unstubAllGlobals(); });
const render = () => act(async () => root.render(<ActionToastProvider><SkillLibrary /></ActionToastProvider>));
const button = (label: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll("button")].find(node => node.textContent === label)!;
const gitSkills = ["one", "two", "three"].map(id => ({
  id, name: id, description: "", sourceKind: "git", commit: "a", fileCount: 1, bytes: 42,
}));
const result = (id: string, availableCommit: string | null, removed = false, error?: string) =>
  ({ id, currentCommit: "a", availableCommit, removed, error });

it("shows both built-in packages with their Core version and readable files without Git management actions", async () => {
  await render();
  const rows = [...container.querySelectorAll("article")];
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.textContent).toContain("Core · 1.2.3");
    expect([...row.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Read"]);
  }
  await act(async () => (rows[1]!.querySelector("button") as HTMLButtonElement).click());
  expect(container.textContent).toContain("Packaged Core reference");
  expect(call).toHaveBeenCalledWith("/skills/1/content?path=SKILL.md", { method: "GET" });
});

it("shows immediate progress on a batch update and reports the confirmed changed, removed and unchanged counts", async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  vi.mocked(call).mockImplementation(async path => {
    if (path === "/skills/update") return pending;
    return Response.json(path === "/skills" ? { skills: gitSkills } : { connections: [] });
  });
  await render();
  const update = button("Update all Git skills");
  await act(async () => { update.click(); update.click(); });
  expect(update.disabled).toBe(true);
  expect(update.getAttribute("aria-busy")).toBe("true");
  expect(update.textContent).toContain("Updating");
  expect(button("Check updates").getAttribute("aria-busy")).not.toBe("true");
  expect(vi.mocked(call).mock.calls.filter(([path]) => path === "/skills/update")).toHaveLength(1);
  await act(async () => finish(Response.json({ skills: [result("one", "b"), result("two", "b", true), result("three", "a")] })));
  expect(button("Update all Git skills").disabled).toBe(false);
  const message = "Updated 1 skill. Removed 1 skill. 1 skill already up to date.";
  expect(document.body.textContent).toContain(message);
  expect(container.querySelector("section")!.textContent).not.toContain(message);
});

it("indicates the individual skill being updated and distinguishes a confirmed change from a failed catalog reload", async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  let loads = 0;
  vi.mocked(call).mockImplementation(async path => {
    if (path === "/skills/update") return pending;
    if (path === "/skills" && ++loads > 1) throw new Error("Offline");
    return Response.json(path === "/skills" ? { skills: gitSkills } : { connections: [] });
  });
  await render();
  const rows = container.querySelectorAll("article");
  const update = button("Update", rows[1]);
  await act(async () => update.click());
  expect(update.getAttribute("aria-busy")).toBe("true");
  expect(button("Update", rows[0]).getAttribute("aria-busy")).not.toBe("true");
  expect(call).toHaveBeenCalledWith("/skills/update", { method: "POST", body: JSON.stringify({ skillIds: ["two"] }) });
  await act(async () => finish(Response.json({ skills: [result("two", "b")] })));
  expect(document.body.textContent).toContain("two · Updated 1 skill.");
  expect(document.body.textContent).toContain("Could not reload the library.");
  expect(button("Refresh").disabled).toBe(false);
});

it("preserves per-skill check errors and reports partial results without applying updates", async () => {
  vi.mocked(call).mockImplementation(async path => {
    if (path === "/skills/check-updates") return Response.json({ skills: [
      result("one", "b"), result("two", null, false, "Source unavailable"), result("three", "a"),
    ] });
    return Response.json(path === "/skills" ? { skills: gitSkills } : { connections: [] });
  });
  await render();
  await act(async () => button("Check updates").click());
  expect(document.body.textContent).toContain("1 update available. 1 skill already up to date. Could not check 1 skill.");
  expect(container.querySelectorAll("article")[1]!.textContent).toContain("Source unavailable");
  expect(vi.mocked(call).mock.calls.some(([path]) => path === "/skills/update")).toBe(false);
});
