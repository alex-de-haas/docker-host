// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Markdown } from "./markdown";
import { ReadableReply } from "./readable-reply";

let container: HTMLDivElement;
let root: Root;
const diagramSelector = 'iframe[title="Mermaid diagram"]';
const source = "flowchart LR\n  A[Agent] --> B[Chat]";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.documentElement.classList.remove("dark");
  vi.unstubAllGlobals();
});

function render(text: string, streaming = false) {
  return act(async () => root.render(<Markdown text={text} streaming={streaming} />));
}

function displayedCode(element: ParentNode = container) {
  return Array.from(element.querySelectorAll('[data-slot="code-block-line-content"]'),
    line => line.textContent).join("\n");
}

function fenced(code: string, language = "mermaid") {
  return "```" + language + "\n" + code + "\n```";
}

it("keeps the frame canvas and Mermaid theme in sync when the chat switches to dark mode", async () => {
  await render(fenced(source));
  const frame = container.querySelector<HTMLIFrameElement>(diagramSelector)!;
  const readTheme = () => {
    const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
    return [doc.querySelector('meta[name="color-scheme"]')?.getAttribute("content"), doc.body.dataset.theme];
  };
  expect(readTheme()).toEqual(["light", "default"]);
  await act(async () => { document.documentElement.classList.add("dark"); });
  expect(readTheme()).toEqual(["dark", "dark"]);
});

it("keeps incoming Mermaid source readable and displays the diagram when the response finishes", async () => {
  const partial = "flowchart LR\n  A -->";
  await render("```mermaid\n" + partial, true);
  expect(displayedCode()).toBe(partial);
  expect(container.querySelector('button[aria-label="Copy code"]')).toBeTruthy();
  expect(container.querySelector(diagramSelector)).toBeNull();

  await render(fenced(source));
  const frame = container.querySelector<HTMLIFrameElement>(diagramSelector)!;
  expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(displayedCode()).toBe(source);
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      data: { type: "mermaid-size", height: 128 }, source: frame.contentWindow,
    }));
  });
  expect(frame.style.height).toBe("128px");
  expect(displayedCode(container.querySelector("details")!)).toBe(source);
});

it("routes the Mermaid fence from an assistant reply and preserves its adjacent code and prose", async () => {
  const labelled = 'flowchart LR\n  A["<b class=diagram-label>Chat & docs</b>"]';
  const text = ["A **diagram**.", fenced(labelled), fenced("literal diagram definition", "text")].join("\n\n");
  await act(async () => root.render(<ReadableReply text={text} />));
  expect(container.querySelector("strong")?.textContent).toBe("diagram");
  const frames = container.querySelectorAll<HTMLIFrameElement>(diagramSelector);
  expect(frames).toHaveLength(1);
  const frameDocument = new DOMParser().parseFromString(frames[0].srcdoc, "text/html");
  expect(frameDocument.querySelector("#source")?.textContent).toBe(labelled);
  expect(frameDocument.querySelector("#diagram")).toBeTruthy();
  expect(frameDocument.querySelector('script[src="/mermaid-frame.js"]')).toBeTruthy();
  expect(frameDocument.querySelector(".diagram-label")).toBeNull();
  const literal = [...container.querySelectorAll('[data-slot="code-block"]')]
    .find(block => displayedCode(block) === "literal diagram definition");
  expect(literal?.querySelector('button[aria-label="Copy code"]')).toBeTruthy();
});

it("shows the copyable source for a failed diagram without disturbing another diagram in the same reply", async () => {
  const invalid = "unknown diagram format";
  await render([fenced(source), fenced(invalid)].join("\n\n"));
  const [first, second] = container.querySelectorAll<HTMLIFrameElement>(diagramSelector);
  expect(second).toBeTruthy();
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      data: { type: "mermaid-error" }, source: second.contentWindow,
    }));
  });
  expect(container.querySelectorAll(diagramSelector)).toHaveLength(1);
  expect(container.querySelector(diagramSelector)).toBe(first);
  const fallback = [...container.querySelectorAll('[data-slot="code-block"]')]
    .find(block => displayedCode(block) === invalid);
  expect(fallback?.closest("details")).toBeNull();
  expect(fallback?.querySelector('button[aria-label="Copy code"]')).toBeTruthy();
});
