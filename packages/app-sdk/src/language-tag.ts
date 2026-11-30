// Keep the language-tag grammar and casing aligned with the .NET SDK's LanguageTag.cs.
const languageTag = /^([a-z]{2,3}(?:-[a-z]{3}){0,3}|[a-z]{4,8})(-[a-z]{4})?(-(?:[a-z]{2}|[0-9]{3}))?((?:-(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*)((?:-[0-9a-wy-z](?:-[a-z0-9]{2,8})+)*)(-x(?:-[a-z0-9]{1,8})+)?$/;

export function normalizeLanguageTag(value: unknown): { tag: string; withoutRegion: string } | undefined {
  if (typeof value !== "string") return undefined;
  // Match .NET's Unicode whitespace trimming, which retains a BOM for validation to reject.
  const tag = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  if (tag.length > 63 || !/^[A-Za-z0-9-]+$/.test(tag)) return undefined;
  const match = languageTag.exec(tag.toLowerCase());
  if (!match) return undefined;

  const [, language = "", script = "", region = "", variants = "", extensions = "", privateUse = ""] = match;
  const variantTags = variants.split("-").slice(1);
  const extensionKeys = extensions.split("-").filter(part => part.length === 1);
  if (new Set(variantTags).size !== variantTags.length || new Set(extensionKeys).size !== extensionKeys.length)
    return undefined;

  const prefix = script ? language + "-" + script[1]!.toUpperCase() + script.slice(2) : language;
  const suffix = variants + extensions + privateUse;
  return { tag: prefix + region.toUpperCase() + suffix, withoutRegion: prefix + suffix };
}
