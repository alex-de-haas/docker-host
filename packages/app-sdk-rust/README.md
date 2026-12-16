# Rust app SDK

The `hosty-app` crate provides an async backend client for Core app grants and the Agent v2 provider interface. It uses Tokio, reqwest with rustls, and JSON values for protocol payloads.

## Configuration

Use `Client::from_env()` in the trusted backend. Core supplies `HOSTY_CORE_ORIGIN`, `HOSTY_APP_ID` and `HOSTY_APP_SERVICE_TOKEN`. Set `HOSTY_RUNTIME_TYPE=docker` in the container runtime environment so loopback provider URLs use `host.docker.internal`. The app needs the `providers.agent` permission. Use `Client::new(origin, app_id, service_token)` for a local backend with explicit configuration.

Check `client.protocol().await?["version"] == 2` before initiating a PKCE login. The app handles browser state, redirects and cookies. Call `client.exchange(code, verifier).await?` and keep the returned `accessToken` private. Revalidate it before granting access to the user's data. Bind that data to the returned `userId` and enforce your app's role policy using `hostRole`.

## Verify the parent of an embedded panel

Call `client.ui_bootstrap(grant, parent_origin).await?` using the browser's exact message origin. Match the returned user to the signed-in user before sending identity metadata to that window. The parent must still match the original frame and origin. Keep the grant and service credential on the backend.

## Receive an Assistant v1 request

Pass the incoming bearer and the provider's registered key to `client.verify_assistant(token, key).await?` on every request. Core checks the caller and current authorization. Enforce your own role policy on the returned `hostRole` and isolate data by `userId`, `callerAppId` and `callerInstallation`. Never reuse this token as a browser grant. With the optional `apps.read` permission, `client.app_directory().await?` returns the installed applications. Keep the directory server-side.

## Start a turn

Ask the user to select an available entry from `client.providers(grant).await?`. Pass this entry to `client.agent`. Use `agent.connections(None)` and follow each page's `nextCursor`. Offer ready connections and use `agent.models(connection_id)` to select an available model. The following example accepts that selection and starts a turn with stable, distinct session and run UUIDs.

```no_run
use hosty_app::{Agent, Error};
use serde_json::{json, Value};

async fn first_turn(agent: &Agent, connection: &Value, model: &str,
                    session_id: &str, run_id: &str, prompt: &str) -> Result<Value, Error> {
    let session = agent.create_session(session_id, &json!({
        "configuration": {"connection": {
            "id": connection["id"], "revision": connection["revision"]
        }}
    })).await?;
    agent.start_run(session_id, run_id, &json!({
        "expectedSessionRevision": session["revision"],
        "configurationRevision": session["configurationRevision"],
        "continuation": "start",
        "selection": {"model": model, "reasoningEffort": null},
        "input": {"text": prompt}
    })).await
}
```

For another turn on a resumable session, fetch `agent.session(session_id)` for fresh revisions and use `"continuation": "resume"` with a new run UUID. Reconcile uncertain delivery with `agent.run(run_id)` before retrying. Keep the same IDs and command bytes for a retry. To request cancellation call `agent.cancel(run_id, &json!({"requestId": request_id}))` with a stable request UUID and check subsequent run state for confirmation.

`agent.events(run_id, cursor)` returns a raw SSE response. Bound the frame size, verify the run and generation, and save the frame ID only after persisting the corresponding `agent` event. On gaps retrieve a current snapshot before continuing. A `renew` frame carries no agent event. Dropping the stream stops observation, leaving execution unchanged.

A run snapshot can include up to 16 entries in `outputs`. For each `ready` entry call
`agent.output(run_id, output_id, size_bytes, sha256).await?` using the entry's `id`, `sizeBytes` and `sha256`.
The SDK checks the size (up to 32 MiB) and digest. Persist those bytes under an application-owned key
before calling `agent.ack_output(run_id, output_id, sha256).await?`. The provider may then release its copy.
Retry an uncertain acknowledgement with the same digest.

## Checks

Run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` from this folder. HTTP fixtures use loopback without Core credentials or a running provider.
