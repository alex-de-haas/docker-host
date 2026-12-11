import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const requireFromWeb = createRequire(new URL("../web/package.json", import.meta.url));
const mermaid = new Script(readFileSync(requireFromWeb.resolve("mermaid/dist/mermaid.min.js"), "utf8"));
const frame = new Script(readFileSync(new URL("../web/public/mermaid-frame.js", import.meta.url), "utf8"));
let dom;
let diagram;
let postMessage;

beforeEach(() => {
  dom = new JSDOM('<body data-theme="default"><div hidden id="source"></div><main id="diagram"></main></body>', {
    runScripts: "outside-only", pretendToBeVisual: true,
  });
  const { window } = dom;
  diagram = window.document.getElementById("diagram");
  // jsdom supplies the DOM but has no layout engine. Mermaid and the frame measure the SVG.
  window.SVGElement.prototype.getBBox = () => ({ x: 0, y: 0, width: 72, height: 20 });
  window.SVGElement.prototype.getComputedTextLength = () => 48;
  window.ResizeObserver = class { observe() {} };
  diagram.getBoundingClientRect = () => ({ height: 80 });
  postMessage = vi.fn();
  window.postMessage = postMessage;
  mermaid.runInContext(dom.getInternalVMContext());
});

afterEach(() => dom.window.close());

async function render(source) {
  dom.window.document.getElementById("source").textContent = source;
  await frame.runInContext(dom.getInternalVMContext());
}

it("renders a flowchart with the packaged Mermaid runtime and reports its size", async () => {
  await render("flowchart LR\n  A[Agent] --> B[Chat]");
  const svg = diagram.querySelector("svg");
  expect(svg?.textContent).toContain("Agent");
  expect(svg?.textContent).toContain("Chat");
  expect(postMessage).toHaveBeenCalledWith({ type: "mermaid-size", height: 80 }, "*");
});

it("signals a parse failure to the chat when the diagram source is invalid", async () => {
  await render("unknown diagram format");
  expect(diagram.querySelector("svg")).toBeNull();
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "mermaid-error" }, "*");
});
