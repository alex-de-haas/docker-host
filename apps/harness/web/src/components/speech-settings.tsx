"use client";
import { useEffect, useRef, useState } from "react";
import { call } from "@/lib/api";
import { useActionToast } from "./action-feedback";
import { HostyLoader } from "../../../../../shared/web/hosty-states";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { sameSpeechChoice, speechKinds, type SpeechChoice, type SpeechKind, type SpeechSettings } from "../../../shared/speech-selection";

const identity = (p: SpeechChoice) => JSON.stringify([p.appId, p.installationId, p.key, p.implementationId ?? null]);
const labels = { "speech-to-text": "Dictation", "text-to-speech": "Read aloud" };

export function SpeechSettingsPanel() {
  const [settings, setSettings] = useState<SpeechSettings | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState<SpeechKind | null>(null);
  const toast = useActionToast();
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const op = new AbortController(); lifetime.current = op;
    void call("/speech/settings", { signal: op.signal }).then(r => r.json()).then(value => {
      if (!op.signal.aborted) setSettings(value);
    }).catch(error => { if (!op.signal.aborted) setLoadError(error.message); });
    return () => op.abort();
  }, []);
  async function save(kind: SpeechKind, value: string) {
    const signal = lifetime.current?.signal;
    if (!settings || saving || !signal || signal.aborted) return;
    const choice = settings.roles[kind].providers.find(p => identity(p) === value) ?? null;
    setSaving(kind);
    let failure = "";
    try {
      await call("/speech/settings", { method: "PUT", signal, body: JSON.stringify({ account: settings.account, revision: settings.revision, kind, choice }) });
    } catch (error) {
      failure = `Could not save ${labels[kind]}. ${error instanceof Error ? error.message : String(error)}`;
    }
    if (signal.aborted) return;
    const outcome = failure || labels[kind] + " saved.";
    try {
      const response = await call("/speech/settings", { signal });
      const updated = await response.json() as SpeechSettings;
      if (!signal.aborted) {
        setSettings(updated);
        toast(outcome, failure ? "error" : "success");
      }
    } catch (error) {
      if (!signal.aborted) {
        setSettings(null);
        setLoadError(error instanceof Error ? error.message : "Could not reload speech settings.");
        toast(outcome + " Speech settings could not be reloaded.", "error");
      }
    } finally {
      if (!signal.aborted) setSaving(null);
    }
  }
  return <section aria-label="Speech" className="max-w-xl space-y-4">
    <h2 className="text-lg font-semibold">Speech</h2>
    {speechKinds.map(kind => {
      const role = settings?.roles[kind];
      if (!role) return null;
      const missing = role.selected && !role.providers.some(p => sameSpeechChoice(p, role.selected!));
      return <div key={kind} className="space-y-1"><label id={kind} className="text-sm font-medium">{labels[kind]}</label>
        <Select value={role.selected ? identity(role.selected) : "none"} onValueChange={v => void save(kind, v)} disabled={saving !== null || !role.granted}>
          <SelectTrigger aria-labelledby={kind} aria-busy={saving === kind}><SelectValue />{saving === kind && <HostyLoader label="Saving" className="size-4" />}</SelectTrigger><SelectContent>
            <SelectItem value="none">Off</SelectItem>
            {missing && role.selected && <SelectItem value={identity(role.selected)} disabled>{role.selected.displayName} (unavailable)</SelectItem>}
            {role.providers.map(p => <SelectItem key={identity(p)} value={identity(p)} disabled={!p.available}>{p.displayName}{p.available ? "" : " (unavailable)"}</SelectItem>)}
          </SelectContent></Select>
        {!role.granted && <p className="text-sm text-muted-foreground">Enable the {kind} permission for Harness in Hosty.</p>}
        {role.granted && !role.providers.length && <p className="text-sm text-muted-foreground">No providers are available.</p>}
      </div>;
    })}
    {!settings && !loadError && <p role="status">Loading speech settings…</p>}
    {loadError && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
  </section>;
}
