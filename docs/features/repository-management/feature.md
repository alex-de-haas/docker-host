---
created: 2026-12-19
updated: 2026-12-19
summary: Core MCP looks up, lists and creates empty GitHub repositories with the acting user's selected connection.
components: [apps/core, apps/harness]
---

# GitHub repository management

The [Core MCP](../core-mcp/feature.md) Git group exposes three operations. Each takes an
`input` object with the acting user's `connectionId`, available from `pr_connections`.
The GitHub provider uses the existing per-user connection lock, token refresh, fixed API host,
response size limit and account request budget. Credentials remain inside Core.

| Tool | Additional input | Result |
| --- | --- | --- |
| `repository_get` | `fullName` in `owner/name` form | Metadata for a visible repository. A 404 can also mean the caller lacks access. |
| `repository_list` | `page` from 1, `limit` from 1 through 100 (default 30) | Accessible repositories sorted by full name and a nullable `nextPage`. Keep the limit fixed across pages. |
| `repository_create` | UUID `requestId`, bare `name`, optional `visibility` | An empty repository owned by the connected account. Visibility defaults to `public` and also accepts `private`. |

Results include `fullName`, an HTTPS Git URL in `repository`, `visibility`, `defaultBranch`
and `canPush` when GitHub reports that permission. The default branch name alone does not
establish that a ref exists. Creation verifies the account and returned ownership, name and
visibility. It adds no files, license, local remote or push.

The [app creation guide](../app-prototype-workspaces/feature.md) and app skill ask for missing
visibility and license choices together before creating a remote. The agent passes visibility
explicitly and adds a license to local source only when requested. To publish an authorized
local app, pass the returned URL, reviewed target branch and connection to `remote_connect`.
After reviewing the missing target and accepted local commit, use `remote_push_base` with
that commit as `expectedTargetHead`. Existing remote history retains its overwrite protections.

## Authority

A current administrator is required. Direct scoped clients need `mcp:read` and `mcp:workspaces`
plus `mcp:repository-read` for lookup and listing or `mcp:repository-create` for creation.
Installed callers use source access and the corresponding `core.repositories.read` or
`core.repositories.create` permission. Harness declares both as optional. Core's per-tool
approvals apply these permissions within the approved invocation. Publication write alone
does not authorize repository management. Connection discovery keeps its publication-read check.

The [GitHub creation endpoint](https://docs.github.com/en/rest/repos/repos#create-a-repository-for-the-authenticated-user)
accepts OAuth `public_repo` or `repo` for public repositories and requires `repo` for private
ones. Core checks known OAuth scopes before creation. GitHub evaluates tokens with unknown
scope metadata and personal access tokens. The device flow selects repository access from
the user's choice and requests `workflow`, `user:email` and `offline_access` independently
of the MCP catalog. A new tool does not expand an existing GitHub grant.

## Replay and audit

Core saves an owner-only receipt under `core/development/repository-creations` before the
create request. The key binds the Hosty user and UUID. The fingerprint covers the input,
provider and account. Identical retries return the saved result or refusal. Different arguments
conflict. After a lost response, retry with the same input. A pending receipt returns
`publication_repository_create_uncertain`. Inspect the repository with `repository_get` before
taking further action. A matching name cannot prove which request created it. Core never
reissues an uncertain POST. The audit action `development.repository.create` records the actor,
target, request ID, provider, requested visibility and outcome.

## Testing Expectations

Use Core HTTP tests with a simulated GitHub transport for scope isolation, private access,
empty public and private creation, malformed input, account verification, cancellation or
response loss, concurrent replay, audit and secret exclusion. Exercise the local remote tests
with a bare Git repository for base push and preservation of existing history.
