---
created: 2026-12-20
updated: 2026-12-20
summary: Apps use a reviewed Live provider for WebRTC sessions and questions about supplied context while the provider holds the vendor credentials.
components: [apps/core, packages/app-sdk, packages/app-sdk-dotnet]
---

# Live provider

Live v1 follows the [provider consumption](../provider-consumption/feature.md) discovery,
authorization and revocation rules. The provider declares `live` in `provides` and an entry
in `interfaces.live` with a key, endpoint, path, version 1 and capabilities. The operator
reviews this role independently of agent, transcription and speech synthesis access.
A consumer needs `providers.live`. This permission covers current and future confirmed
providers in the category. Calling a provider can incur charges.

## Selection and authority

The backend lists `/api/internal/apps/{appId}/providers/live?named=true` using its
service token. A provider with `implementations.named` publishes a stable ID for each
enabled account. Select an available entry with the desired capability. Pass its provider
app ID, installation ID, key and implementation ID to `POST /providers/live/token` under
the same app prefix. Use the resulting URL and short-lived bearer for the provider call.
The provider introspects the credential with Core and resolves the exact account locally.
Keep credentials out of browser and native responses. Core does not receive session
offers, media, questions or answers through discovery or token issuance.

## Live v1

The following operations are relative to the provider URL. HTTP operations use JSON.

- `GET /capabilities` reports version, readiness and supported capabilities.
- `webrtc` supports `POST /sessions` with an SDP offer in `sdp` and session `instructions`.
  Optional `searchInstructions` request web search delegation. A successful response
  returns the answer SDP in `sdp`. Media flows over the negotiated connection. Clients
  close tracks and the peer connection on exit. Revocation prevents new invocations
  and does not terminate media already negotiated.
- `pcm-stream` supports a server-to-server WebSocket at `/stream` with the same scoped
  bearer on upgrade. The first JSON message carries `instructions`, `context`,
  `microphone` and an optional `question`. A question is required for dictation mode
  with the microphone off. After the text frame `ready`, binary frames carry mono
  little-endian PCM16 at 24 kHz. Only microphone sessions accept client audio.
  Follow-ups are plain text frames. Caption deltas carry `speaker` and `text` as JSON.
  The caller closes the socket on exit. Keep conversation lifetimes bounded.
- `grounded-text` supports `POST /answers` with `instructions`, a text `input` and
  `sourceLabels`. Successful responses contain `answer` and a nonempty `sources` subset
  of the supplied labels. A provider can return 422 for insufficient evidence.

The TypeScript SDK exposes `startLive` and `askLive`. The .NET equivalents are
`StartLiveAsync` and `AskLiveAsync`. Each uses the existing provider binding flow.

## Testing Expectations

Manifest tests reject unversioned Live declarations. Provider HTTP tests exercise
independent permissions, exact provider selection and invalidation. SDK tests use
mock transports to check selection, credential separation and request and response shapes.
