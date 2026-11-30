namespace HostySdk.App;

public sealed partial class HostyProviderClient
{
    /// <summary>Resolve the target language for playback using the selected implementation's capabilities.</summary>
    /// <param name="requested">An explicit target language tag or null.</param>
    /// <param name="preferences">Preferences of the acting user, when available.</param>
    /// <param name="capabilities">Capabilities of the selected speech provider and implementation.</param>
    /// <returns>The normalized target tag, or null to read the original.</returns>
    /// <exception cref="HostyProviderException">An explicitly requested language is invalid or unsupported.</exception>
    public static string? ResolveSpeechTargetLanguage(string? requested, HostySpeechLanguagePreferences? preferences,
        HostyTextToSpeechCapabilities capabilities)
    {
        var preferred = preferences?.AutoTranslateReadAloud == true ? preferences.PreferredLanguage : null;
        var language = LanguageTag.Normalize(requested ?? preferred);
        if (language is null)
        {
            if (requested is not null) throw InvalidSpeechTargetLanguage();
            return null;
        }

        var withoutRegion = LanguageTag.WithoutRegion(language);
        if (capabilities.SupportsTranslation == true && (capabilities.TargetLanguages is null ||
            Array.Exists(capabilities.TargetLanguages, target =>
                LanguageTag.Normalize(target) is { } advertised && (advertised == language || advertised == withoutRegion))))
            return language;

        if (requested is not null)
            throw new HostyProviderException("speech_target_language_unsupported",
                "The selected speech provider does not support this target language.", 400);
        return null;
    }

    private static HostyProviderException InvalidSpeechTargetLanguage() =>
        new("speech_target_language_invalid", "Provide a valid target language tag.", 400);
}
