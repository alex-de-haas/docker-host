"use client";

import { useEffect, useState } from "react";
import { HostyLoader } from "../../../../../../shared/web/hosty-states";
import { fetchCore } from "../core-transport";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { readCoreError, redirectToCoreLoginIfAuthRequired } from "../core-api";

type Profile = {
  id: string;
  email?: string;
  displayName?: string | null;
  preferredLanguage?: string | null;
  autoTranslateReadAloud?: boolean;
};
type Send = (url: string, body?: unknown, method?: string) => Promise<Response>;

const suggestedLanguages = [
  ["ar", "Arabic"],
  ["zh-Hans", "Chinese (Simplified)"],
  ["zh-Hant", "Chinese (Traditional)"],
  ["nl", "Dutch"],
  ["en", "English"],
  ["fr", "French"],
  ["de", "German"],
  ["hi", "Hindi"],
  ["it", "Italian"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["pl", "Polish"],
  ["pt", "Portuguese"],
  ["ru", "Russian"],
  ["es", "Spanish"],
  ["tr", "Turkish"],
  ["uk", "Ukrainian"],
];

function profileFields(profile?: Profile) {
  return {
    displayName: profile?.displayName ?? "",
    preferredLanguage: profile?.preferredLanguage ?? "",
    autoTranslateReadAloud: profile?.autoTranslateReadAloud ?? false,
  };
}

export function UserProfilePage({ coreOrigin, sendCsrfJson, onSaved }: { coreOrigin: string; sendCsrfJson: Send; onSaved: () => Promise<void> }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [fields, setFields] = useState(profileFields);
  const supportsLanguage = typeof profile?.autoTranslateReadAloud === "boolean";
  const sendName = !supportsLanguage || fields.displayName !== (profile?.displayName ?? "");
  const languageChanged = supportsLanguage && fields.preferredLanguage !== (profile?.preferredLanguage ?? "");
  const autoTranslateChanged = supportsLanguage && fields.autoTranslateReadAloud !== profile?.autoTranslateReadAloud;
  const canSave = (sendName || languageChanged || autoTranslateChanged) && (!sendName || !!fields.displayName.trim());
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const endpoint = `${coreOrigin}/api/profile`;
  useEffect(() => {
    const controller = new AbortController();
    void fetchCore(endpoint, { cache: "no-store", signal: controller.signal }).then(async response => {
      redirectToCoreLoginIfAuthRequired(response, coreOrigin);
      if (!response.ok) throw new Error(await readCoreError(response));
      return await response.json() as Profile;
    }).then(value => { if (!controller.signal.aborted) { setProfile(value); setFields(profileFields(value)); } })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => controller.abort();
  }, [endpoint, coreOrigin]);
  async function save() {
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await sendCsrfJson(endpoint, {
        ...(sendName && { displayName: fields.displayName }),
        ...(languageChanged && { preferredLanguage: fields.preferredLanguage.trim() || null }),
        ...(autoTranslateChanged && { autoTranslateReadAloud: fields.autoTranslateReadAloud }),
      }, "PUT");
      const updated = await response.json() as Profile;
      setProfile(updated); setFields(profileFields(updated)); setNotice("Profile saved."); await onSaved();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  return <section className="flex max-w-2xl flex-col gap-6" aria-label="Your profile">
    <h2 className="text-lg font-medium">Your profile</h2>
    {error && <p role="alert" className="text-sm text-destructive-foreground">{error}</p>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {!profile && !error && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><HostyLoader className="size-5" label={null} />Loading profile…</p>}
    {profile && <form className="flex flex-col gap-3 rounded-lg border p-4" onSubmit={event => { event.preventDefault(); void save(); }}>
      <p className="text-sm text-muted-foreground">{profile.email}</p>
      <FieldGroup className="gap-4">
        <Field>
          <FieldLabel htmlFor="profile-name">Display name</FieldLabel>
          <Input
            id="profile-name"
            value={fields.displayName}
            onChange={event => setFields({ ...fields, displayName: event.target.value })}
            maxLength={100}
            disabled={busy}
            required={sendName}
          />
        </Field>
        {supportsLanguage && <>
          <Field>
            <FieldLabel htmlFor="profile-language">Preferred language</FieldLabel>
            <Input
              id="profile-language"
              list="profile-language-options"
              value={fields.preferredLanguage}
              onChange={event => setFields({ ...fields, preferredLanguage: event.target.value })}
              aria-describedby="profile-language-description"
              placeholder="Not set"
              autoCapitalize="off"
              autoComplete="off"
              maxLength={63}
              spellCheck={false}
              disabled={busy}
            />
            <datalist id="profile-language-options">
              {suggestedLanguages.map(([tag, name]) => <option key={tag} value={tag} label={name} />)}
            </datalist>
            <FieldDescription id="profile-language-description">Choose a language or enter a tag such as nl-NL. Leave blank to clear it.</FieldDescription>
          </Field>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="profile-auto-translate">Automatically translate when reading aloud</FieldLabel>
              <FieldDescription id="profile-auto-translate-description">
                Uses your preferred language when the selected speech provider supports it.
              </FieldDescription>
            </FieldContent>
            <Switch
              id="profile-auto-translate"
              aria-describedby="profile-auto-translate-description"
              checked={fields.autoTranslateReadAloud}
              disabled={busy}
              onCheckedChange={checked => setFields({ ...fields, autoTranslateReadAloud: checked })}
            />
          </Field>
        </>}
      </FieldGroup>
      <Button type="submit" disabled={busy || !canSave}>Save profile</Button>
    </form>}
  </section>;
}
