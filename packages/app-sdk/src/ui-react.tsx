"use client";
import { StandaloneChrome, StandaloneHeader, useStandalonePreferences } from "./ui-standalone-react";
import { currentLaunchMode } from "./launch-mode-browser";
import { bindFeedbackClient } from "./feedback-client";
export { HostyFeedbackLauncher, useHostyFeedback } from "./feedback-workspace";
import { FeedbackCapture } from "./feedback-react";
import { SdkChromeStyles, SdkIcon } from "./sdk-chrome";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { bindUiClient, ui, type UiClient } from "./ui";
import { createUiHost, type UiHost, type UiHostSnapshot } from "./ui-host";
import { EmbeddedUiClient } from "./ui-embedded";
import { UiHostContext, UiCompositionContext } from "./ui-context";
import { type HostyAppFrameProps } from "./ui-frame";
import { panelKey, type PanelTarget, type UiEnvironment, type UiPanel, type UiChromeOverrides, type UiRouterAdapter } from "./ui-types";
import { HostyNavigation, HostyToolLauncher, useHostyChrome } from "./ui-navigation-react";
export { HostyNavigation, HostyNavigationBoundary, useHostyChrome, useHostyNavigation } from "./ui-navigation-react";
import { captureChromeHints } from "./ui-composition";
import { DEFAULT_WORKSPACE, type UiWorkspaceRenderer } from "./ui-workspaces";
import { UiFrameLayer, UiFrameLayerContext, HostyPresentationLayer, presentationElement } from "./ui-frame-layer";
import { uiPath as normalizeUiPath } from "./ui-transport";
export { HostyAppFrame, type HostyAppFrameProps } from "./ui-frame";

export function useHostyUi(): UiClient { return ui; }
export function useHostyUiHost(): UiHost | null { return useContext(UiHostContext); }

/** Internal composition root, owned by HostyOverlay rather than mounted again by domain apps. */
export function HostyUiRoot({ children, uiPath, panelLayout = "auto", active = true, chrome, navigation }: {
  chrome?: UiChromeOverrides; navigation?: { renderer: "standard" | "custom"; router?: UiRouterAdapter };
  children: ReactNode; uiPath?: string; panelLayout?: "auto" | "slot" | "none"; active?: boolean;
}) {
  const [layer] = useState(() => new UiFrameLayer());
  const [host, setHost] = useState<UiHost | null>(null);
  const [environment, setEnvironment] = useState<UiEnvironment | null>(null);
  const mounted = useRef(false);
  const clientRef = useRef<UiHost | EmbeddedUiClient | null>(null);
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
    clientRef.current?.setActive(active);
  }, [active]);
  useEffect(() => {
    captureChromeHints();
    const address = new URL(window.location.href);
    for (const key of ["hosty_navigation", "hosty_tools", "hosty_tool_launcher"]) address.searchParams.delete(key);
    window.history.replaceState(window.history.state, "", address.pathname + address.search + address.hash);
    const path = normalizeUiPath(uiPath);
    const client = window.parent === window ? createUiHost({ uiPath: path, active: activeRef.current, chrome }) : new EmbeddedUiClient(path, chrome);
    client.setActive(activeRef.current); client.composition.attachRouter(navigation?.router);
    clientRef.current = client;
    const releaseFeedback = bindFeedbackClient(client.connectFeedback);
    const release = bindUiClient(client), stop = client.subscribe(event => { if (event.type === "environment") setEnvironment(event.value); });
    if (client instanceof EmbeddedUiClient) setHost(null); else setHost(client);
    return () => { stop(); releaseFeedback(); release(); client.dispose(); clientRef.current = null; };
  }, [uiPath]);
  useEffect(() => { clientRef.current?.composition.configure(chrome ?? {}); }, [chrome]);
  useEffect(() => { clientRef.current?.composition.attachRouter(navigation?.router); }, [navigation?.router]);
  const allowed = environment?.mode === "standalone" || environment?.connection === "connected" || environment?.connection === "unsupported";
  if (allowed) mounted.current = true;
  const content = <div className="hosty-app-layout">
    {navigation?.renderer !== "custom" && <HostyNavigation />}
    <div className="hosty-app-content" data-hosty-content tabIndex={-1}><HostyToolLauncher />{children}</div>
  </div>;
  return <UiHostContext.Provider value={host}><UiCompositionContext.Provider value={clientRef.current?.composition ?? null}><UiFrameLayerContext.Provider value={layer}>
    <style>{`.hosty-app-layout{display:flex;width:100%;height:100%;min-width:0;min-height:0}.hosty-app-content{flex:1;min-width:0;min-height:0;overflow:auto;outline:none}`}</style>
    <div hidden={!allowed} inert={!allowed} style={{ display: allowed ? "contents" : "none" }}>
      {mounted.current && (panelLayout === "auto" && host ? <StandaloneChrome navigation={navigation?.renderer !== "custom"}><HostyPanelWorkspace launcherLayout="topbar" standardNavigation={navigation?.renderer !== "custom"}>{content}</HostyPanelWorkspace></StandaloneChrome> : content)}
    </div>
    {!allowed && <div data-hosty-sdk role="status" className="hosty-panel-notice"><SdkChromeStyles />
      {environment?.connection === "blocked" ? <>
        <strong>{environment.code === "actor_mismatch" ? "Use the same Hosty account in this app and its host" : "Cannot verify this app’s host"}</strong>
        <p>Check your account and access in Hosty Core, then reconnect. Your existing discussion is unchanged.</p>
        <button type="button" onClick={() => window.location.reload()}>Reconnect</button>
      </> : "Connecting to the workspace…"}
    </div>}
    <FeedbackCapture active={active && !!allowed} uiPath={uiPath} client={clientRef.current} />
    {host && <HostyPresentationLayer layer={layer} host={host} active={!!allowed} />}
  </UiFrameLayerContext.Provider></UiCompositionContext.Provider></UiHostContext.Provider>;
}

const empty: UiHostSnapshot = { bootstrap: null, catalog: [], tools: [], selected: null, expanded: false, width: 360, error: null };
const noop = () => () => {};

export type HostyPanelWorkspaceProps = {
  workspaceId?: string;
  /** Automatic standalone chrome; explicit host renderers retain the rail by default. */
  launcherLayout?: "rail" | "topbar";
  standardNavigation?: boolean;
  /** A host-owned tool window can keep dock geometry even in a narrow container. */
  layout?: "responsive" | "dock";
  /** Keep a visible dismiss control in drawers; hosts with a tool rail can omit it in docks. */
  minimizeControl?: "always" | "drawer";
  children: ReactNode; railMode?: "opened" | "catalog"; className?: string;
  initialWidth?: number; initialExpanded?: boolean; onWidthChange?: (width: number) => void; onExpandedChange?: (expanded: boolean) => void;
  onStartApp?: (appId: string) => void | Promise<void>;
  onAskAssistant?: HostyAppFrameProps["onAskAssistant"]; onAuthRequired?: HostyAppFrameProps["onAuthRequired"];
  outbound?: { target: PanelTarget; presentationId?: string; message: unknown; nonce: number } | null;
  renderIcon?: (panel: UiPanel) => ReactNode;
};

/** A single retained frame tree for dock and drawer; only CSS placement changes at the breakpoint. */
export function HostyPanelWorkspace({ children, workspaceId = DEFAULT_WORKSPACE, layout = "responsive", launcherLayout = "rail", standardNavigation = true, minimizeControl = "always", railMode = "opened", className = "", initialWidth, initialExpanded,
  onWidthChange, onExpandedChange, onStartApp, onAskAssistant, onAuthRequired, outbound, renderIcon }: HostyPanelWorkspaceProps) {
  const host = useHostyUiHost();
  const layer = useContext(UiFrameLayerContext), chrome = useHostyChrome();
  const viewport = useRef<HTMLDivElement>(null);
  const state = useSyncExternalStore(host?.subscribeSnapshot ?? noop, host?.getSnapshot ?? (() => empty), () => empty);
  const unsupported = state.error?.code.startsWith("unsupported") === true;
  const standalone = launcherLayout === "topbar";
  const settingsHref = standalone && state.bootstrap?.settingsHref && currentLaunchMode() === "standalone" ? state.bootstrap.settingsHref : null;
  const topbar = standalone && !unsupported && (!!settingsHref || chrome.navigation === "show" || chrome.tools.enabled && chrome.tools.launcher !== "hide");
  const preferences = useStandalonePreferences();
  const workspace = state.workspaces?.find(w => w.workspaceId === workspaceId);
  const workspaceTools = state.tools.filter(t => t.workspaceId === workspaceId);
  const root = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null), body = useRef<HTMLElement>(null), minimize = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null), panelOpener = useRef<HTMLElement | null>(null);
  const [size, setSize] = useState(1200), [chooser, setChooser] = useState(false), [error, setError] = useState<string | null>(null);
  const chooserRef = useRef<HTMLDialogElement>(null);
  const bodyId = useId();
  const expanded = !!workspace?.expanded && !!workspace.selectedId;
  const tool = workspaceTools.find(t => t.presentationId === workspace?.selectedId);
  const selectedKey = tool?.key ?? null;
  const selected = state.catalog.find(p => panelKey(p.panel) === selectedKey);
  const compact = layout === "responsive" && size < 900;
  const stacked = compact && expanded && selected?.feedbackComposer === true;
  const drawer = compact && !stacked;
  useEffect(() => {
    if (!host || !layer) return;
    const renderer: UiWorkspaceRenderer = {
      frameLayer: layer,
      async present(instance) { return layer.ensure(instance.presentationId) ? "accepted" : "unavailable"; },
      focus(id) { presentationElement(id)?.querySelector<HTMLIFrameElement>("iframe")?.focus(); },
      collapse() { if (chooserRef.current?.open) chooserRef.current.close(); setChooser(false); }, release(id) { layer.release(id); },
      async showToolPicker(signal) {
        const dialog = chooserRef.current;
        if (signal.aborted || !dialog?.isConnected) return "unavailable";
        window.dispatchEvent(new CustomEvent("hosty:ui:modal", { detail: `picker:${workspaceId}` }));
        if (!dialog.open) dialog.showModal(); setChooser(true); return "accepted";
      },
    };
    const release = host.registerWorkspace({ workspaceId, renderer });
    return () => {
      for (const tool of host.getSnapshot().tools.filter(t => t.workspaceId === workspaceId)) host.closePresentation(tool.presentationId);
      release();
    };
  }, [host, layer, workspaceId]);
  useLayoutEffect(() => {
    if (!layer || !viewport.current) return;
    return layer.register(workspaceId, { element: viewport.current, drawer, onAskAssistant, onAuthRequired, outbound });
  }, [layer, workspaceId, drawer, onAskAssistant, onAuthRequired, outbound]);
  useEffect(() => {
    const onModal = (event: Event) => {
      const kind = (event as CustomEvent).detail;
      if (kind !== `picker:${workspaceId}`) setChooser(false);
      if (kind === "navigation" || drawer && kind !== `tools:${workspaceId}` && kind !== `picker:${workspaceId}`)
        host?.collapseWorkspace(workspaceId);
    };
    window.addEventListener("hosty:ui:modal", onModal); return () => window.removeEventListener("hosty:ui:modal", onModal);
  }, [host, workspaceId, drawer]);

  const tabs = railMode === "catalog" ? state.catalog : [...new Set(workspaceTools.map(tool => tool.key))].map(key => state.catalog.find(p => panelKey(p.panel) === key)).filter((p): p is UiPanel => !!p);
  const width = Math.min(workspace?.width ?? 360, Math.max(280, size - 480 - 60));
  const optionsRef = useRef({ onWidthChange, onExpandedChange }); optionsRef.current = { onWidthChange, onExpandedChange };
  useEffect(() => {
    if (!host) return;
    if (initialWidth !== undefined) host.setWidth(initialWidth, workspaceId);
    if (initialExpanded !== undefined) host.setExpanded(initialExpanded, workspaceId);
  }, [host, workspaceId]);
  useEffect(() => {
    if (!host || railMode !== "catalog") return;
    let live = true, pending = false, completed = false;
    let attemptedCatalog: UiPanel[] | null = null;
    const restore = () => {
      const current = host.getSnapshot();
      const slot = current.workspaces?.find(w => w.workspaceId === workspaceId);
      if (!slot?.expanded) { completed = false; attemptedCatalog = null; return; }
      if (completed && !slot.selectedId) { completed = false; attemptedCatalog = null; }
      if (!live || pending || completed || slot.selectedId || current.catalog === attemptedCatalog) return;
      const first = current.catalog.find(panel => panel.available);
      if (!first) return;
      pending = true; attemptedCatalog = current.catalog;
      void host.selectPanel(first.panel, workspaceId).then(result => { completed = result.status === "opened"; })
        .finally(() => { pending = false; restore(); });
    };
    // A refusal consumes only this catalog generation. A refresh can retry, including one
    // received while resolution was pending, but a user collapse always prevents restoration.
    const stop = host.subscribeSnapshot(restore);
    restore();
    return () => { live = false; stop(); };
  }, [host, railMode, workspaceId]);
  const lastPrefs = useRef({ width: initialWidth ?? 360, expanded: initialExpanded ?? false });
  useEffect(() => {
    if (!host || state !== host.getSnapshot()) return;
    if (!workspace) return;
    if (workspace.width !== lastPrefs.current.width) optionsRef.current.onWidthChange?.(workspace.width);
    if (workspace.expanded !== lastPrefs.current.expanded) optionsRef.current.onExpandedChange?.(workspace.expanded);
    lastPrefs.current = { width: workspace.width, expanded: workspace.expanded };
  }, [host, state, workspace]);
  useLayoutEffect(() => {
    if (!root.current) return;
    const read = () => setSize(root.current!.getBoundingClientRect().width || window.innerWidth);
    read(); const observer = new ResizeObserver(read); observer.observe(root.current); return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!expanded) return;
    panelOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => { const previous = panelOpener.current; if (previous?.isConnected) previous.focus(); };
  }, [expanded]);
  useLayoutEffect(() => {
    if (!expanded || !drawer) return;
    window.dispatchEvent(new CustomEvent("hosty:ui:modal", { detail: `tools:${workspaceId}` }));
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    minimize.current?.focus();
    const dismiss = (event: Event) => { if ((event as CustomEvent).detail === workspaceId) host?.setExpanded(false, workspaceId); };
    window.addEventListener("hosty:ui:drawer-dismiss", dismiss);
    return () => { window.removeEventListener("hosty:ui:drawer-dismiss", dismiss); if (opener.current?.isConnected) opener.current.focus(); };
  }, [expanded, drawer, host, workspaceId]);
  useEffect(() => {
    if (expanded && tool?.readiness === "ready") presentationElement(workspace?.selectedId ?? "")?.querySelector<HTMLIFrameElement>("iframe")?.focus();
  }, [expanded, workspace?.selectedId, tool?.readiness]);
  useEffect(() => {
    const dialog = chooserRef.current; if (!dialog) return;
    if (chooser && !dialog.open) {
      window.dispatchEvent(new CustomEvent("hosty:ui:modal", { detail: `picker:${workspaceId}` }));
      dialog.showModal();
    } else if (!chooser && dialog.open) dialog.close();
    return () => { if (dialog.open) dialog.close(); };
  }, [chooser, workspaceId]);
  async function select(panel: UiPanel) {
    if (!host) return;
    if (expanded && selectedKey === panelKey(panel.panel)) { host.setExpanded(false, workspaceId); return; }
    const result = await host.selectPanel(panel.panel, workspaceId);
    if (result.status !== "opened") setError(panel.available ? "Could not open this tool. Try again." : `${panel.appName} is ${panel.state}.`);
    else { setError(null); setChooser(false); }
  }
  const resize = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = event.clientX, old = width, handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => host?.setWidth(Math.min(size - 540, old + start - next.clientX), workspaceId);
    const end = () => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", end); handle.removeEventListener("lostpointercapture", end); };
    handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", end); handle.addEventListener("lostpointercapture", end);
  };
  return <div ref={root} className={`hosty-panel-workspace ${topbar ? "hosty-panel-topbar" : ""} ${className}`} data-hosty-panel-layout={stacked ? "stacked" : drawer ? "drawer" : "dock"}
    style={{ "--hosty-panel-width": `${width}px`, ...(unsupported && !topbar ? { display: "contents" } : {}) } as CSSProperties}>
    <SdkChromeStyles /><style>{styles}</style>
    {topbar && <StandaloneHeader panels={state.catalog} selected={selectedKey} expanded={expanded} chooserOpen={chooser} canNavigate={standardNavigation} settingsHref={settingsHref}
      onSelect={panel => void select(panel)} onChoose={() => { setError(null); setChooser(true); void host?.refresh(); }}
      attention={panel => workspaceTools.some(t => t.key === panelKey(panel.panel) && t.attention > 0)} />}
    <div ref={content} className="hosty-panel-document" style={unsupported ? { display: "contents" } : undefined} inert={expanded && drawer}>{children}</div>
    {!standalone && <nav data-hosty-sdk className="hosty-panel-rail" aria-label="Tools" style={standalone || unsupported || !chrome.tools.enabled || chrome.tools.launcher === "hide" ? { display: "none" } : undefined} inert={expanded && drawer}>
      {tabs.map((panel, index) => <button key={panelKey(panel.panel)} type="button" title={`${panel.appName}: ${panel.label}`} aria-label={panel.label}
        aria-controls={bodyId} aria-expanded={expanded && selectedKey === panelKey(panel.panel)} onClick={() => void select(panel)}
        onKeyDown={event => { const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
          const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : delta ? (index + delta + tabs.length) % tabs.length : null;
          if (next !== null) { event.preventDefault(); (event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus(); }
        }}>{renderIcon?.(panel) ?? panel.label.slice(0, 2)}
        {workspaceTools.some(t => t.key === panelKey(panel.panel) && t.attention > 0) ? <span className="hosty-panel-attention" aria-label="Needs attention"><SdkIcon name="warning" /></span> : null}
      </button>)}
      <button hidden={unsupported} type="button" aria-label="Add tool" title="Add tool" onClick={() => { setError(null); setChooser(true); void host?.refresh(); }}><SdkIcon name="plus" /></button>
    </nav>}
    {expanded && drawer && <button type="button" className="hosty-panel-backdrop" aria-label="Return to document" onClick={() => host?.setExpanded(false, workspaceId)} />}
    <aside data-hosty-sdk ref={body} id={bodyId} className="hosty-panel-body" hidden={!expanded} inert={!expanded}
      role={drawer ? "dialog" : "complementary"} aria-modal={drawer && expanded ? true : undefined} aria-label={selected?.label ?? "Tool"}
      onKeyDown={event => {
        if (!drawer) return;
        if (event.key === "Escape") { event.preventDefault(); host?.setExpanded(false, workspaceId); }
        if (event.key === "Tab") {
          const focusable = Array.from(body.current?.querySelectorAll<HTMLElement>('button,a[href],select,[tabindex="0"]') ?? []).filter(e => !e.closest("[hidden]") && !e.classList.contains("hosty-panel-focus-guard") && !(e as HTMLButtonElement).disabled);
          const first = focusable[0], last = focusable.at(-1);
          const frame = presentationElement(workspace?.selectedId ?? "")?.querySelector<HTMLIFrameElement>("iframe");
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); (frame ?? last)?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); (frame ?? first)?.focus(); }
        }
      }}>
      {drawer && expanded && <span tabIndex={0} aria-hidden="true" className="hosty-panel-focus-guard"
        onFocus={() => presentationElement(workspace?.selectedId ?? "")?.querySelector<HTMLIFrameElement>("iframe")?.focus()} />}
      <div className="hosty-panel-resize" role="separator" aria-label="Tool panel width" aria-orientation="vertical" tabIndex={compact ? -1 : 0}
        aria-valuemin={280} aria-valuemax={Math.max(280, Math.min(800, size - 540))} aria-valuenow={width} onPointerDown={resize}
        onDoubleClick={() => host?.setWidth(360, workspaceId)}
        onKeyDown={event => {
          if (event.key === "Home") { event.preventDefault(); host?.setWidth(360, workspaceId); }
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); host?.setWidth(width + (event.key === "ArrowLeft" ? 16 : -16), workspaceId); }
        }} />
      <header><strong>{selected?.label ?? "Tool"}</strong>
        {tool?.resolved.standaloneHref && <a href={tool.resolved.standaloneHref} target="_blank" rel="noopener noreferrer" title="Open separately" aria-label="Open separately"><SdkIcon name="external" /></a>}
        {(compact || minimizeControl === "always") && <button ref={minimize} type="button" onClick={() => host?.setExpanded(false, workspaceId)} aria-label="Minimize panel" title="Minimize panel (keep tool open)">
          <SdkIcon name="minus" />
        </button>}
      </header>
      {tool?.resolved.state === "degraded" && <div className="hosty-panel-state" role="status">This app’s health check is failing. Its page may still work.</div>}
      {tool?.readiness === "unreported" && <div className="hosty-panel-state" role="status">This tool has not confirmed that it loaded. If the page is blank or refuses to connect, use <a href={tool.resolved.standaloneHref ?? undefined} target="_blank" rel="noopener noreferrer">Open separately</a>.</div>}
      {tool?.readiness === "auth-required" && <div className="hosty-panel-state" role="status">Check access in the tool below, then retry opening the discussion.</div>}
      {tool && workspaceTools.filter(t => t.key === tool.key).length > 1 && <label className="hosty-panel-state">Open views
        <select aria-label="Tool instance" value={tool.presentationId} onChange={event => host?.focusPresentation(event.target.value)}>
          {workspaceTools.filter(t => t.key === tool.key).map((item, index) => <option key={item.presentationId} value={item.presentationId}>{selected?.label ?? "Tool"} {index + 1}</option>)}
        </select>
      </label>}
      <div ref={viewport} className="hosty-panel-viewport" aria-owns={tool ? `hosty-presentation-${tool.presentationId}` : undefined} />
      {drawer && expanded && <span tabIndex={0} aria-hidden="true" className="hosty-panel-focus-guard" onFocus={() => minimize.current?.focus()} />}
    </aside>
    <dialog data-hosty-sdk ref={chooserRef} className={`hosty-tool-chooser ${standalone ? "hosty-tool-menu" : ""}`} onCancel={() => setChooser(false)} aria-label={standalone ? "Tools" : "Add tool"}
      onClick={event => { if (event.target !== event.currentTarget) return; const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) setChooser(false);
      }} onKeyDown={event => {
        if (!standalone || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
        event.preventDefault(); buttons[next]?.focus();
      }}>
      <header><strong>{standalone ? "Tools" : "Add tool"}</strong><button type="button" onClick={() => setChooser(false)} aria-label="Close tool chooser"><SdkIcon name="close" /></button></header>
      <p>{standalone ? "Pin tools to the top bar" : "Open a tool beside your document."}</p>
      {standalone && preferences.error && <p role="status">{preferences.error}</p>}
      {error && <p role="status">{error}</p>}
      {state.error && <p role="status">{state.error.message}</p>}
      {!state.bootstrap?.canHost && <p>This app needs optional panel access in Hosty Core to show tools here. You can still use the app.</p>}
      {state.bootstrap?.canHost && !state.catalog.length && <p>No tools are available for your account.</p>}
      <ul>{state.catalog.map(panel => <li key={panelKey(panel.panel)}>
        <button type="button" className="hosty-tool-option" onClick={() => void select(panel)}><strong>{panel.label}</strong><span>{panel.appName}{panel.available ? "" : ` · ${panel.state}`}</span></button>
        {standalone && <button type="button" className="hosty-tool-pin" disabled={!preferences.ready}
          aria-label={`Pin ${panel.appName} — ${panel.label} to top bar`} aria-pressed={preferences.pins.includes(panelKey(panel.panel))}
          title={preferences.pins.includes(panelKey(panel.panel)) ? "Unpin from top bar" : "Pin to top bar"}
          onClick={() => preferences.setPinned(panel, !preferences.pins.includes(panelKey(panel.panel)))}><SdkIcon name="pin" /></button>}
        {!panel.available && panel.canStart && onStartApp && <button type="button" onClick={() => void Promise.resolve(onStartApp(panel.panel.appId)).then(() => host?.refresh())}>Start app</button>}
      </li>)}</ul>
      <button type="button" onClick={() => void host?.refresh()}>Refresh tools</button>
    </dialog>
    {error && !chooser && <div data-hosty-sdk className="hosty-panel-error" role="status">{error} <button type="button" onClick={() => { setChooser(true); setError(null); }}>Choose tool</button></div>}
  </div>;
}

const styles = `
.hosty-panel-topbar{display:grid!important;grid-template-columns:minmax(0,1fr) auto;grid-template-rows:44px minmax(0,1fr)}
.hosty-standalone-header{grid-column:1/-1;grid-row:1;display:flex;align-items:center;gap:16px;padding:0 10px;background:var(--hs-bg);border-bottom:1px solid var(--hs-border);min-width:0}
.hosty-standalone-identity{display:flex;align-items:center;gap:8px;min-width:0;flex:1}.hosty-standalone-identity strong{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hosty-standalone-identity>img{width:22px;height:22px;object-fit:contain;flex:none}
.hosty-standalone-header :is(button,.hosty-standalone-settings){position:relative;display:inline-flex;align-items:center;justify-content:center;gap:6px;box-sizing:border-box;border:0;border-radius:6px;min-height:30px;padding:5px 8px;color:inherit;background:transparent;font:500 13px/20px var(--hs-font);cursor:pointer;white-space:nowrap;flex:none;text-decoration:none}
.hosty-standalone-header :is(button,.hosty-standalone-settings):hover,.hosty-standalone-header button[aria-expanded=true]{background:var(--hs-brand-soft)}.hosty-standalone-header button:disabled{opacity:.5;cursor:not-allowed}
.hosty-standalone-tools,.hosty-pinned-tools{display:flex;align-items:center;gap:4px;min-width:0}.hosty-standalone-tools{max-width:70%}.hosty-pinned-tools{overflow:auto;padding:3px;scrollbar-width:thin}.hosty-pinned-tools button>span:not(.hosty-panel-attention){max-width:150px;overflow:hidden;text-overflow:ellipsis}
.hosty-panel-topbar>.hosty-panel-document{grid-column:1;grid-row:2}.hosty-panel-topbar>.hosty-panel-body{grid-column:2;grid-row:2;width:var(--hosty-panel-width)}
.hosty-panel-workspace.hosty-panel-topbar[data-hosty-panel-layout=drawer]>.hosty-panel-body{top:44px}.hosty-panel-topbar>.hosty-panel-backdrop{top:44px}
.hosty-panel-workspace.hosty-panel-topbar[data-hosty-panel-layout=stacked]{grid-template-rows:44px minmax(0,45fr) minmax(0,55fr)}
.hosty-panel-workspace.hosty-panel-topbar[data-hosty-panel-layout=stacked]>.hosty-panel-document{grid-column:1/-1;grid-row:2;height:auto}
.hosty-panel-workspace.hosty-panel-topbar[data-hosty-panel-layout=stacked]>.hosty-panel-body{grid-column:1/-1;grid-row:3;height:auto;width:auto}
.hosty-tool-chooser.hosty-tool-menu{position:fixed;inset:48px 8px auto auto;margin:0;width:min(360px,calc(100vw - 16px));max-height:calc(100dvh - 64px);padding:12px;border-radius:12px}.hosty-tool-chooser.hosty-tool-menu::backdrop{background:transparent}
.hosty-tool-menu li>.hosty-tool-pin{flex:0 0 36px;display:grid;place-items:center;padding:8px}.hosty-tool-menu li>.hosty-tool-pin[aria-pressed=true]{background:var(--hs-brand-soft);color:var(--hs-brand-edge)}.hosty-tool-menu .hosty-tool-option{min-width:0}.hosty-tool-menu .hosty-tool-option :is(strong,span){display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media(max-width:600px){.hosty-standalone-header{gap:6px}.hosty-pinned-tools button>span:not(.hosty-panel-attention),.hosty-standalone-settings>span{display:none}.hosty-standalone-tools{max-width:55%}.hosty-standalone-identity strong{font-size:13px}}

.hosty-panel-viewport{flex:1;min-height:0;min-width:0}
.hosty-app-layout{display:flex;width:100%;height:100%;min-width:0;min-height:0}.hosty-app-content{flex:1;min-width:0;min-height:0;overflow:auto}
.hosty-panel-workspace{display:flex;position:relative;min-width:0;min-height:0;width:100%;height:100dvh;overflow:hidden}
:is(.hosty-panel-rail,.hosty-panel-body,.hosty-tool-chooser,.hosty-panel-error){--hp-bg:var(--hosty-panel-background,var(--hs-bg));--hp-fg:var(--hosty-panel-foreground,var(--hs-fg));--hp-muted:var(--hosty-panel-muted,var(--hs-muted));--hp-border:var(--hosty-panel-border,var(--hs-border));background:var(--hp-bg);color:var(--hp-fg)}
.hosty-panel-document{flex:1;min-width:0;min-height:0;overflow:auto}
.hosty-panel-rail{order:3;flex:0 0 48px;display:flex;flex-direction:column;align-items:center;gap:8px;padding:10px 0;border-left:1px solid var(--hp-border);overflow:auto}
.hosty-panel-rail button,.hosty-panel-body header button,.hosty-panel-body header a,.hosty-tool-chooser header button{position:relative;display:grid;place-items:center;flex-shrink:0;border:1px solid transparent;border-radius:8px;width:32px;height:32px;padding:0;background:transparent;color:inherit;font:500 13px var(--hs-font);cursor:pointer;text-decoration:none;transition:background-color 120ms ease-out,color 120ms ease-out}
.hosty-panel-rail button:hover,.hosty-panel-body header :is(button,a):hover,.hosty-tool-chooser header button:hover{background:var(--hs-brand-soft);color:var(--hs-fg)}
.hosty-panel-rail button[aria-expanded=true]{background:var(--hs-brand);color:var(--hs-brand-fg)}
.hosty-panel-attention{position:absolute;top:-2px;right:-2px;display:block;background:var(--hp-bg);border-radius:50%;color:var(--hs-warning)}.hosty-panel-attention>.hosty-sdk-icon{width:12px;height:12px}
.hosty-panel-body{order:2;display:flex;flex:0 0 var(--hosty-panel-width);flex-direction:column;position:relative;min-width:0;min-height:0;margin-left:12px;border-left:1px solid var(--hp-border)}
.hosty-panel-body[hidden],.hosty-panel-frame[hidden]{display:none}
.hosty-panel-body header,.hosty-tool-chooser header{display:flex;align-items:center;gap:6px;min-height:44px;padding:0 10px;border-bottom:1px solid var(--hp-border);font:500 14px/20px var(--hs-font)}.hosty-panel-body header strong,.hosty-tool-chooser header strong{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hosty-panel-focus-guard{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.hosty-panel-frame{position:relative;flex:1;min-height:0;overflow:hidden}.hosty-panel-frame iframe{display:block}
.hosty-panel-resize{position:absolute;left:-12px;top:0;bottom:0;width:12px;cursor:col-resize;touch-action:none}.hosty-panel-resize:hover{background:var(--hs-brand-soft)}
.hosty-panel-state{padding:8px 12px;font:400 13px/20px var(--hs-font);border-bottom:1px solid var(--hp-border);color:var(--hp-muted)}.hosty-panel-state a{color:var(--hs-info);text-decoration:underline;text-underline-offset:3px}.hosty-panel-state select{display:block;max-width:100%;margin-top:6px;padding:6px 10px;border:1px solid var(--hp-border);border-radius:8px;background:var(--hp-bg);color:var(--hp-fg)}
.hosty-panel-workspace[data-hosty-panel-layout=drawer] .hosty-panel-body{position:absolute;inset:0 0 0 auto;width:min(440px,100%);z-index:102;margin:0;box-shadow:-8px 0 30px #0F1B2D29}.hosty-panel-workspace[data-hosty-panel-layout=drawer] .hosty-panel-resize{display:none}
.hosty-panel-workspace[data-hosty-panel-layout=stacked]{flex-wrap:wrap}
.hosty-panel-workspace[data-hosty-panel-layout=stacked]>.hosty-panel-document{flex:1 1 calc(100% - 48px);height:45%}
.hosty-panel-workspace[data-hosty-panel-layout=stacked]>.hosty-panel-rail{order:1;height:45%}
.hosty-panel-workspace[data-hosty-panel-layout=stacked]>.hosty-panel-body{flex:1 1 100%;height:55%;margin:0;border-left:0;border-top:1px solid var(--hp-border)}
.hosty-panel-workspace[data-hosty-panel-layout=stacked] .hosty-panel-resize{display:none}
.hosty-panel-backdrop{position:absolute;inset:0;border:0;background:#0F1B2D57;z-index:101;cursor:pointer}.hosty-panel-backdrop:focus-visible{outline:2px solid #A3E635;outline-offset:-2px}
.hosty-tool-chooser{width:min(440px,calc(100vw - 32px));max-height:calc(100dvh - 32px);margin:auto;border:1px solid var(--hp-border);border-radius:14px;padding:20px;background:var(--hp-bg);color:var(--hp-fg);overflow:auto;box-shadow:0 14px 34px -8px #0F1B2D3D}.hosty-tool-chooser::backdrop{background:#0F1B2D57}.hosty-tool-chooser header{border:0;padding:0;min-height:32px}.hosty-tool-chooser>p{margin:12px 0;color:var(--hp-muted);font-size:13px}.hosty-tool-chooser ul{list-style:none;padding:0;margin:16px 0;display:grid;gap:8px}.hosty-tool-chooser li{display:flex;gap:8px}.hosty-tool-chooser li>button,.hosty-tool-chooser>button,.hosty-panel-error>button{font:500 14px/20px var(--hs-font);border:1px solid var(--hp-border);background:var(--hs-card);color:inherit;border-radius:8px;padding:8px 12px;cursor:pointer}.hosty-tool-chooser li>button{flex:1;text-align:left;padding:12px}.hosty-tool-chooser li>button:hover,.hosty-tool-chooser>button:hover,.hosty-panel-error>button:hover{background:var(--hs-brand-soft)}.hosty-tool-chooser li span{display:block;color:var(--hp-muted);font:400 13px/20px var(--hs-font)}.hosty-panel-error{position:absolute;bottom:16px;right:60px;max-width:calc(100% - 76px);z-index:4;border:1px solid var(--hp-border);border-radius:10px;padding:12px;font:400 13px/20px var(--hs-font);box-shadow:0 4px 14px -4px #0F1B2D29}.hosty-panel-error>button{margin:8px 0 0 8px}
`;
