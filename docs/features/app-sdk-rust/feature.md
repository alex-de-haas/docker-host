---
created: 2026-12-15
updated: 2026-12-15
summary: Rust backends exchange app grants, discover installed providers and invoke Agent v2 through Core authorization.
components: [packages/app-sdk-rust]
---

# Rust app SDK

The [hosty-app crate](../../../packages/app-sdk-rust/README.md) is a standalone MIT-licensed Rust 2021 backend dependency. Its package version is independent of Core. It uses asynchronous HTTP with rustls and returns JSON values for the public contracts.

## App identity

A reusable client reads the trusted Core origin, application ID and service credential. Protocol discovery sends no identity. The backend exchanges a one-time browser code and PKCE verifier for an app grant. Revalidation requires an active grant for this app with a user ID and host role. The app owns browser navigation, session storage and role checks.

## Agent execution

The provider directory requires the app's `providers.agent` permission. It includes named implementations and keeps only v2 entries with an installation identity. The backend checks the user before showing the directory and selects a specific provider reference for that user. The provider owns its connections and model catalog.

Every operation requests a Core binding with the exact provider, method, relative path and SHA-256 body digest. The SDK rejects a changed installation or expired binding and disables HTTP redirects. Only the scoped token and optional admission reference accompany the provider operation. The Docker runtime flag rewrites loopback provider hosts to reach the host from a container. A provider HTTP 401 triggers one fresh authorization attempt.

Session creation, revision-based turns, run lookup, decision responses, controls and cancellation use the Agent v2 routes. JSON commands and responses have a one MiB limit. Event observation returns the raw SSE response for the caller to validate, checkpoint and reconnect. Continuing a native session uses another run with fresh revisions and an explicit resume request.

## Embedded panels

The backend can verify a parent window's origin using the UI bootstrap endpoint. Core binds the current user, calling installation and parent installation to a single host. The SDK rejects malformed origins, mismatched app IDs and responses that omit the requested origin. The application must check the returned user against its session before allowing its embedded client to report readiness.

## Assistant providers

The provider backend validates each incoming Assistant v1 bearer with Core using the registered interface key and its own service credential. The response identifies the current user, calling app and installation. The app applies its own role policy and scopes stored handoffs to that identity. The optional app directory lookup requires `apps.read` and allows providers to validate application references before delivering a draft.

## Testing Expectations

- Exercise PKCE exchange, app identity mismatches and inactive grants against local HTTP fixtures.
- Check the assistant audience, required identities, app directory and separation of service credentials from user grants.
- Verify provider selection, authorization metadata, exact command bytes, credential separation, scoped token renewal, redirects, payload bounds and replay cursor forwarding.
- Check Docker loopback resolution independently of the installed platform.
- The [Rust SDK workflow](../../../.github/workflows/rust-sdk.yml) checks formatting, Clippy, HTTP fixtures and the compiled example on relevant pull requests and pushes to main.
