import { describe, expect, it } from "vitest";
import { resolveSpeechTargetLanguage } from "./providers";

describe("speech target language", () => {
  const provider = { supportsTranslation: true, targetLanguages: ["en", "nl-NL", "zh-Hant"] };
  const preferences = { preferredLanguage: "en-gb", autoTranslateReadAloud: true };

  it("uses an explicit target with or without automatic translation", () => {
    expect(resolveSpeechTargetLanguage("NL-nl", preferences, provider)).toBe("nl-NL");
    expect(resolveSpeechTargetLanguage("zh-hant-tw", { ...preferences, autoTranslateReadAloud: false }, provider)).toBe("zh-Hant-TW");
  });

  it("retains the regional tag when the provider advertises its generic language", () => {
    expect(resolveSpeechTargetLanguage(undefined, preferences, provider)).toBe("en-GB");
  });

  it("reads the original if the profile cannot supply a supported automatic target", () => {
    expect(resolveSpeechTargetLanguage(undefined, undefined, provider)).toBeUndefined();
    expect(resolveSpeechTargetLanguage(undefined, { ...preferences, autoTranslateReadAloud: false }, provider)).toBeUndefined();
    expect(resolveSpeechTargetLanguage(undefined, preferences, {})).toBeUndefined();
    expect(resolveSpeechTargetLanguage(undefined, { ...preferences, preferredLanguage: null }, provider)).toBeUndefined();
    expect(resolveSpeechTargetLanguage(undefined, { ...preferences, preferredLanguage: "nl-BE" }, provider)).toBeUndefined();
  });

  it("reports an unsupported explicit target without falling back to the profile", () => {
    expect(() => resolveSpeechTargetLanguage("nl-BE", preferences, provider))
      .toThrow(expect.objectContaining({ code: "speech_target_language_unsupported", status: 400 }));
    expect(() => resolveSpeechTargetLanguage("nl-NL", preferences, {}))
      .toThrow(expect.objectContaining({ code: "speech_target_language_unsupported", status: 400 }));
  });

  it("accepts a fully normalized tag when the provider advertises unrestricted translation", () => {
    expect(resolveSpeechTargetLanguage(" SR-cyrl-rs-REVISED-x-Demo ", undefined, { supportsTranslation: true }))
      .toBe("sr-Cyrl-RS-revised-x-demo");
  });

  it("trims Unicode whitespace from an explicit target", () => {
    expect(resolveSpeechTargetLanguage("\u0085NL-nl\u0085", undefined, provider)).toBe("nl-NL");
  });

  it.each(["", "en_US", "en--US", "en-a", "de-1996-1996", "en-a-aa-a-bb", "x-private", "\uFEFFnl-NL", "nl-NL\uFEFF"])("rejects an invalid explicit target (%s)", target => {
    expect(() => resolveSpeechTargetLanguage(target, preferences, { supportsTranslation: true }))
      .toThrow(expect.objectContaining({ code: "speech_target_language_invalid", status: 400 }));
  });
});
