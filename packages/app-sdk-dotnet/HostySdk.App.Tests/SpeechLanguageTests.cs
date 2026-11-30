using Xunit;

namespace HostySdk.App.Tests;

public sealed class SpeechLanguageTests
{
    private static readonly HostyTextToSpeechCapabilities Legacy = new(1, ["audio/pcm"], 4000, "Test", true);
    private static readonly HostyTextToSpeechCapabilities Translating = Legacy with
    {
        SupportsTranslation = true,
        TargetLanguages = ["en", "nl-NL", "zh-Hant"]
    };
    private static readonly HostySpeechLanguagePreferences Automatic = new("en-gb", true);

    [Fact]
    public void ResolvesAnExplicitTargetBeforeTheUserPreference()
    {
        Assert.Equal("nl-NL", HostyProviderClient.ResolveSpeechTargetLanguage("NL-nl", Automatic, Translating));
        Assert.Equal("zh-Hant-TW", HostyProviderClient.ResolveSpeechTargetLanguage("zh-hant-tw",
            Automatic with { AutoTranslateReadAloud = false }, Translating));
    }

    [Fact]
    public void RetainsTheRequestedRegionWhenTheProviderAdvertisesItsGenericLanguage()
    {
        Assert.Equal("en-GB", HostyProviderClient.ResolveSpeechTargetLanguage(null, Automatic, Translating));
    }

    [Fact]
    public void ReadsTheOriginalWithoutASupportedAutomaticTarget()
    {
        Assert.Null(HostyProviderClient.ResolveSpeechTargetLanguage(null, null, Translating));
        Assert.Null(HostyProviderClient.ResolveSpeechTargetLanguage(null, Automatic with { AutoTranslateReadAloud = false }, Translating));
        Assert.Null(HostyProviderClient.ResolveSpeechTargetLanguage(null, Automatic with { PreferredLanguage = null }, Translating));
        Assert.Null(HostyProviderClient.ResolveSpeechTargetLanguage(null, Automatic, Legacy));
        Assert.Null(HostyProviderClient.ResolveSpeechTargetLanguage(null, Automatic with { PreferredLanguage = "nl-BE" }, Translating));
    }

    [Fact]
    public void ReportsUnsupportedExplicitTargetsWithoutUsingTheProfile()
    {
        var restricted = Assert.Throws<HostyProviderException>(() => HostyProviderClient.ResolveSpeechTargetLanguage("nl-BE", Automatic, Translating));
        var legacy = Assert.Throws<HostyProviderException>(() => HostyProviderClient.ResolveSpeechTargetLanguage("nl-NL", Automatic, Legacy));
        Assert.Equal("speech_target_language_unsupported", restricted.Code);
        Assert.Equal("speech_target_language_unsupported", legacy.Code);
        Assert.Equal(400, restricted.StatusCode);
    }

    [Fact]
    public void AcceptsAFullTagForAProviderWithoutAnAdvertisedRestriction()
    {
        var unrestricted = Legacy with { SupportsTranslation = true };
        Assert.Equal("sr-Cyrl-RS-revised-x-demo",
            HostyProviderClient.ResolveSpeechTargetLanguage(" SR-cyrl-rs-REVISED-x-Demo ", null, unrestricted));
    }

    [Fact]
    public void TrimsUnicodeWhitespaceFromAnExplicitTarget()
    {
        Assert.Equal("nl-NL", HostyProviderClient.ResolveSpeechTargetLanguage("\u0085NL-nl\u0085", null, Translating));
    }

    [Theory]
    [InlineData("")]
    [InlineData("\uFEFFnl-NL")]
    [InlineData("nl-NL\uFEFF")]
    [InlineData("en_US")]
    [InlineData("en--US")]
    [InlineData("en-a")]
    [InlineData("de-1996-1996")]
    [InlineData("en-a-aa-a-bb")]
    [InlineData("x-private")]
    public void RejectsInvalidExplicitTargets(string targetLanguage)
    {
        var unrestricted = Legacy with { SupportsTranslation = true };
        var error = Assert.Throws<HostyProviderException>(() => HostyProviderClient.ResolveSpeechTargetLanguage(targetLanguage, Automatic, unrestricted));
        Assert.Equal("speech_target_language_invalid", error.Code);
        Assert.Equal(400, error.StatusCode);
    }
}
