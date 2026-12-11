"use client";

import { useEffect, useRef, useState } from "react";
import { ChatCodeBlock } from "./chat-code-block";

function frameDocument(code: string, dark: boolean) {
  // Next emits the packaged runtime as a static asset. Only diagram frames download it.
  const runtime = new URL("mermaid/dist/mermaid.min.js", import.meta.url);
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const text = code.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  return `<!doctype html><html lang="en"><head>
    <meta charset="utf-8">
    <meta name="color-scheme" content="${dark ? "dark" : "light"}">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
    <style>body{margin:0;font:14px system-ui,sans-serif}#diagram{overflow-x:auto}#diagram svg{display:block;margin:auto}</style>
    </head><body data-theme="${dark ? "dark" : "default"}">
    <div id="source" hidden>${text}</div><main id="diagram"></main>
    <script nonce="${nonce}" src="${runtime.href}"></script>
    <script nonce="${nonce}" src="/mermaid-frame.js"></script>
    </body></html>`;
}

export function MermaidDiagram({ code }: { code: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    function receive(event: MessageEvent) {
      if (!element?.contentWindow || event.source !== element.contentWindow) return;
      if (event.data?.type === "mermaid-error") setFailed(true);
      if (event.data?.type === "mermaid-size" && Number.isFinite(event.data.height) && event.data.height > 0) {
        setHeight(Math.ceil(event.data.height));
      }
    }
    window.addEventListener("message", receive);
    let renderedDark: boolean | undefined;
    function updateTheme() {
      const dark = document.documentElement.classList.contains("dark");
      if (element && renderedDark !== dark) {
        renderedDark = dark;
        element.srcdoc = frameDocument(code, dark);
      }
    }
    updateTheme();
    const observer = new MutationObserver(updateTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => {
      window.removeEventListener("message", receive);
      observer.disconnect();
    };
  }, [code]);

  const source = <ChatCodeBlock code={code} language="mermaid" />;
  if (failed) return <div>{source}<p className="text-xs text-muted-foreground">Couldn’t render this Mermaid diagram.</p></div>;
  return <div className="my-2 min-w-0">
    <iframe ref={frame} title="Mermaid diagram" sandbox="allow-scripts" referrerPolicy="no-referrer"
      loading="lazy" className="block max-h-[65vh] w-full border-0" style={{ height: height || 1 }} />
    {height > 0 ? <details className="mt-1">
      <summary className="cursor-pointer text-xs text-muted-foreground">Mermaid source</summary>
      {source}
    </details> : source}
  </div>;
}
