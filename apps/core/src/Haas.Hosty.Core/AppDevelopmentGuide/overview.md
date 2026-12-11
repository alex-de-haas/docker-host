# Hosty app development

This guide is packaged with the running Core. Each response identifies its Core version, content
revision, manifest schema, selected topic and complete topic index. Read one topic at a time;
there is no all-topics expansion or arbitrary file reader. Refresh after a Core upgrade.

Read `source` before editing, `docker` for Docker runtime structure, `identity` and `sdk` before adapting
a stack, `preview` to run it, and `checks` and `finish` before reporting completion. The default
Node/React bootstrap is a starting point, not a required stack. Plans are optional; follow the
operator's editable workflow instructions without treating them as permission to publish or delete.

Run ordinary checks in the registered worktree. For full integration, install and test in your
own child Core using the `preview` topic. If the operator asks to inspect a preview, keep it
available and share its tested URL. Commit, Accept locally, Use locally and remote publication
follow the operator's instructions. Leave the parent application's state intact. Agent and app
containers are separate. Preview data/users are disposable; canonical source is durable.

Readers:
- Harness development MCP: `app_creation_guide` with optional `{ "topic": "identity" }`.
- Direct Core MCP: `get_app_development_guide` with the same optional topic.
- Operator CLI: `hosty --data-root <root> apps guide --topic identity --format json` (or `text`).
- Authorized control client: `GET /control/v1/apps/development-guide?topic=identity`.

MCP needs its existing reviewed authority. If MCP is disabled or refused, do not circumvent the
decision with a shell command, another credential or a broad CLI bridge. An already authorized typed
coordinator/control reader may retrieve the same content. Guide access itself grants no mutations.
