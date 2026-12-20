# SDK capabilities by stack

Use published packages and inspect their installed exports. Core, npm @hosty-sdk/app and NuGet
HostySdk.App version independently; a Core version does not imply identical SDK capabilities.
This guide describes the packages available with this Core source, not hypothetical API parity.

| Capability | TypeScript @hosty-sdk/app | .NET HostySdk.App | Other languages |
| --- | --- | --- | --- |
| Browser login and recovery | AppIdentityBridge from /react, appFetch from /browser-auth, /app-code proof helpers | No browser bridge or code exchange; pair with a TS UI or implement the identity topic | Implement browser initiation, PKCE/callback correlation and server exchange |
| Backend app identity | /server has the Next validator; /session/server formats an already validated session | AddHostyAppAuthentication, Hosty authentication scheme, Core revalidation | POST token/revalidate with own app service credential |
| Scoped/MCP credentials | /scoped-token, /oauth-resource | HostyScopedTokenClient; IntrospectMcpAsync only for MCP handlers | Use the documented purpose-bound introspection protocol, not ordinary app revalidation |
| Provider consumption | /providers and /providers/server | HostyProviderClient | Explicitly implement provider discovery/credential contract |
| App-owned secrets | /server has Next secret helpers; no general browser secret access | AddHostySecrets and server secret client | Authenticated Core app-secret API from the backend only |
| Child Core/sandbox coordinator | /sandbox/server and /sandbox/react | No equivalent environment coordinator in this package | Use reviewed typed Core APIs; no broad host CLI bridge |
| Browser embedding/UI integration | /embedder, /ui, /ui/react, /theme, /continuity/browser | No browser UI adapters | Implement browser contract or reuse a TS frontend |

### Named provider implementations

An interface entry with the capability `implementations.named` publishes its current options
from the provider backend. Publish a complete snapshot for each declared key through
`ProviderClient.publishImplementations(kind, key, { revision, implementations })`.
Each entry carries `id`, `displayName` and `available`. Keep the ID stable across renames and
use a fresh identity when replacing an account. Persist the positive, increasing revision and
resubmit the same snapshot after startup. An empty list withdraws every option for that key.
A named entry must resolve to one endpoint. Use the full service-qualified endpoint key when
multiple services use the same port key. A single matching port key is sufficient. An entry
may omit the endpoint key when the installation has exactly one endpoint.

Consumers use `listImplementations(kind)` or `ListImplementationsAsync(kind)`. Save the app ID,
installation ID, interface key and optional implementation ID for each selection. Use the label
only for display. Pass the whole selection when requesting capabilities, transcription or
synthesis. The provider resolves the exact implementation from server-side credential introspection.
The legacy `list` and `ListAsync` methods return static entries.

### Live v1

Review the provider role `live` and grant consumers `providers.live` separately. Use
`listImplementations("live")` or `ListImplementationsAsync("live")` and select an available
version 1 entry with the desired capability. Keep credentials on the server. With `webrtc`,
`startLive` or `StartLiveAsync` exchanges SDP through `POST /sessions`. The request carries
`sdp`, `instructions` and optionally `searchInstructions`. Only return the answer SDP
to the client. With `grounded-text`, `askLive` or `AskLiveAsync` sends `instructions`, `input`
and `sourceLabels` to `POST /answers` and receives `answer` and `sources`. Treat status 422
as insufficient evidence. Use the reviewed provider flow for both operations.

Text-to-speech v1 requires the reviewed provider role `text-to-speech` and the consumer grant
`providers.text-to-speech`. The provider serves `GET /capabilities` with `version: 1`, `ready`,
`backend`, `mediaTypes` containing `audio/pcm` and a positive `maxCharacters` up to 4,000 UTF-16
code units. `POST /speech` accepts JSON `{"text":"..."}` and streams mono signed little-endian
PCM16 at 24 kHz with media type `audio/pcm;rate=24000`. Cancel the request and stop generating
when the listener stops. Keep section text and audio out of logs.

A translating speech implementation advertises `supportsTranslation: true` and may limit the
supported languages through `targetLanguages`. It accepts an additional `targetLanguage` BCP 47 tag
on `POST /speech`. The consumer resolves the tag against the selected implementation before
forwarding the full tag. A supported generic tag such as `en` also accepts the region-specific
`en-GB`. The consumer uses the explicit target first, then the authenticated user's self-profile
when automatic translation is enabled. For original-language speech, send only `text`.

Plain Node must not import /server: it imports `server-only` and assumes a Next/React server.
The packaged Node bootstrap's auth.ts shows direct HTTP exchange/revalidation with the pure
/app-code and /continuity helpers; preserve its recovery behavior when replacing the framework.
.NET can register authentication as follows (application authorization still applies):

```csharp
var hosty = HostyAppOptions.FromConfiguration(builder.Configuration, "com.example.notes");
builder.Services.AddHostyAppAuthentication(hosty, options =>
{
    options.IdentityCookieName = "notes_hosty_identity";
    options.MapHostRole = role => role == "host.admin" ? "admin" : "user";
});
// Add the app's authorization policies and authentication/authorization middleware as usual.
```

Rust, Python and other stacks do not require an unofficial SDK. Implement the exact requests in
`identity`, using server-only injected credentials, bounded HTTP timeouts and redirects disabled.
Keep browser and server responsibilities separate. A local server or health response is not a
substitute for testing real Hosty login in standalone and embedded views.

CoreEnvironmentClient remains available from @hosty-sdk/app/sandbox/server for environment
coordinators. The single-app SandboxClient and readSandboxIdentity/readSandboxTarget exports are
removed. Applications use ordinary Core session and directory contracts, with app-owned roles;
no runtime-specific identity branch or HOSTY_SANDBOX_* variables are needed.
