---
created: 2026-10-20
updated: 2026-12-18
summary: Nx-selected pull request checks, local integration and daily publication from protected main.
components: [.github, scripts]
---

# CI Feedback Loop

## Everyday Development

GitHub Actions runs required CI on pull requests targeting `main`. Each run checks out the
merge candidate and compares it with the event's base SHA. Pushing a new revision cancels
superseded runs for that PR. The run summary records both revisions and the selected Nx tasks.

Every PR runs planning, version consistency, repository documentation and CI policy checks.
Additional jobs use runners suited to the selected tasks. The `ci-required` aggregate requires
successful mandatory jobs and every group selected by Nx. A missing result, a cancellation,
a failure or a skipped required group blocks the merge.

The admission policy requires an up-to-date PR and the GitHub Actions `ci-required` check,
permits self-merge with zero approvals, applies to administrators and forbids bypass, force
pushes and branch deletion. GitHub enforces this policy in repository settings. The
[migration plan](plan.md) tracks live admission, hosted cache measurements and release acceptance.

## .NET SDK Installation

CI and .NET publication use the shared setup action to install the exact SDK version declared in
the checked-out `global.json`. The local CLI roll-forward policy stays unchanged. Passing an explicit
version to `actions/setup-dotnet` avoids resolving that policy through a floating channel download;
a failed SDK installation still fails the job. The action reads the selected checkout, including
source revisions selected by publication, rather than a separate hard-coded toolchain version.

## Automatic Selection

`scripts/ci-pr.mjs` reads the task graph from `nx affected --target=pr`. Each selected project
declares one runner capability for its `pr` target. Node and managed .NET jobs execute the
selected targets with Nx. NativeAOT, provider, Rust, Swift, Cardputer and workflow checks use their
own runner and toolchain setup. A changed path without a known owner or an ambiguous runner
capability fails planning.

The [Rust SDK workflow](../../../.github/workflows/rust-sdk.yml) runs once as a required
job when Nx selects `app-sdk-rust:pr`, including changes to the workflow itself. The same
workflow checks affected pushes to `main`. Run `npx --no-install nx run app-sdk-rust:pr`
locally with stable Rust, rustfmt and Clippy installed.

The project graph records shared SDK code, linked managed sources, provider runtime, web
assets and build prerequisites. For example, Harness tests depend on their web export.
Repository prose runs the documentation index, format and reservation checks. Documents
uses its own parser fixtures and contributes an application job when its inputs change.
Local runtime acceptance targets are independent of the PR target.

Nx compares the two revisions of the npm lockfile and reads each workspace's declared
external dependencies. Multiple installed versions of a package or optional peers can select
additional Node projects. Provider builds still use their isolated npm dependency projections.

With Node 24, the root SDK from `global.json`, and `npm ci`, inspect a committed change locally:

```bash
npx --no-install nx affected --target=pr --base=origin/main --head=HEAD --graph=stdout
npx --no-install nx show project @haas/hosty-documents
npx --no-install nx run @haas/hosty-documents:pr
```

The Node CI job can restore cacheable tasks from GitHub Actions Cache through a job-local
Nx HTTP endpoint. Entries use an exact task hash, scoped by repository, cache format, Nx
and Node versions, OS and architecture. GitHub limits a PR's writes to its merge ref.
A miss or backend outage runs the task normally. The action reports transfer counts, bytes
and aggregate time at job teardown. The same project targets use Nx's local cache during
development. This configuration uses no Nx Cloud account or token.

NativeAOT runs a cold compile and zero-new-warning check on Linux ARM64/x64 and Windows x64.
Publication builds the Core/CLI pair at its protected source revision for each of these targets.
Hosted macOS Core/CLI builds are paused due to runner availability. Swift Shell changes still
select the separate Xcode check.

## Local Integration Checks

Run affected runtime acceptance locally before creating a pull request. Record commands,
platforms and results in the PR's Verification section, including any checks that could not
run and why. Documentation-only changes need no runtime suite.

The heavyweight `tasks` suite is an optional manual diagnostic, not a routine PR prerequisite.
Run it only on the user's explicit request or under a user-approved verification plan; changing
task or Harness code alone does not select it. Ordinary changes still require affected fast
unit/component tests and builds. Leaving this suite unselected is not a blocking verification gap.
Its full Core/provider/MCP, identity and cleanup journey remains available for a deliberately selected
end-to-end investigation. The optional browser journey follows the same selection rule.

GitHub CI has no activation,
Windows process-control, Docker transport, provider-native acceptance or native speech jobs, nightly risk schedule
or integration dispatch scopes. Ordinary component suites remain intact, including their
existing isolated HTTP/component tests. NativeAOT and Docker-based artifact builds remain
build checks. The Windows NativeAOT matrix entry also runs the focused storage migration
and grouped recovery tests and exercises an old localCommand installation against real
Windows filesystem and locking behavior before publishing the native test artifact.

Use the console entry point from a registered development worktree:

```bash
npm run test:integration -- activation
npm run test:integration -- dependencies
npm run test:integration -- windows
npm run test:integration -- transport
npm run test:integration -- agent-providers
npm run test:integration -- sessions
npm run test:integration -- pull-requests
npm run test:integration -- tasks
npm run test:integration -- harness-local
npm run test:integration -- feedback
npm run test:integration -- opus
npm run test:integration -- desktop
npm run test:integration -- shell
npm run test:integration -- skills
```

The `desktop` suite builds Desktop and exercises normal password login, role-based app access, assignment revocation and lifecycle authorization in the existing parent-managed child Core. `HOSTY_DESKTOP_BROWSER=1` retains that same sandbox for manual UI acceptance until its completion marker is written; the owner then Finishes the environment and verifies removal.

Each command runs only its named suite. No argument prints help and runs nothing; there is
no implicit all-suite mode. Add `--dry-run` to inspect commands without executing them.
The launcher checks prerequisites before building, prints each command, propagates failures
and stops at the first failed step without retrying. It refuses runtime execution under
GitHub Actions. Its small command-construction tests remain in the CI policy job.

| Suite | Preparation and local behavior |
| --- | --- |
| activation | Requires .NET, Git, Python and Docker; builds Core/CLI and runs Return plus detached-helper recovery in parent-owned isolated Core environments. |
| windows | Requires Windows, Git and .NET; runs the focused process/path/document/storage Core tests, workspace deletion regressions and CLI shared-receipt tests. Other operating systems receive an explicit refusal. |
| storage-layout | Requires .NET, Git, Python and Docker. A parent-managed child Core updates a synthetic app with populated storage, checks legacy and grouped ZIPs, restores across layouts, and measures the bytes before and after owner cleanup. |
| dependencies | Requires .NET, Python and Docker; builds Core/CLI and checks dependency waits, recovery, cancellation and boot in a parent-owned isolated Core. |
| skills | Requires .NET, Git, Python and Docker; builds Core/CLI, verifies selected public Git imports, table/JSON output, exports and atomic failures in a parent-owned child Core, then probes the requested awesome-copilot package and Finishes the child. |
| transport | Requires .NET, Python and Docker; builds Core and runs its isolated real-Docker listener/transport fixture. |
| agent-providers | Requires Node 24/npm, .NET, Git, Python and Docker for the parent-managed child Core; builds the production Harness consumer image, checks scripted native transports, installs all three Local providers, and checks Settings, qualified discovery, public session continuity/stop proof and Docker consumer recovery. No personal account or inference credential is used. |
| shell | Requires .NET, Git, Python and Docker; builds Shell and verifies password identity and workspace inventory in a managed child Core. `HOSTY_SHELL_BROWSER_REVIEW` names a private temporary browser checkpoint; its `.continue` marker resumes Finish cleanup. |
| harness-local | Requires Node 24/npm, .NET, Git, Python and Docker for the parent-managed child Core; installs the independent Local providers and verifies cached Harness Local development cold/warm startup, password/app identity, compiled assets, cache recovery and Finish cleanup. |
| feedback | Requires the harness-local prerequisites and Playwright Chromium; verifies annotated capture/drafts, one reviewed batch, exact-prompt outcomes, partial repeat, workspace retention and Finish cleanup. See [feedback acceptance](../app-feedback-inbox/feature.md#testing-expectations). |
| tasks | Optional manual diagnostic under the selection rule above; requires Node 24/npm, .NET, Git, Python and Docker; builds Core/CLI and the Harness consumer image, installs the independent Local providers, and checks human/profile tasks, explicit MCP results, cancellation, existing workspaces and restart in a managed child Core. `HOSTY_TASKS_BROWSER=1` adds the Playwright browser journey. |
| pull-requests | Requires .NET, Git, Python and Docker; uses a test-only provider executable in a parent-managed child Core to verify installed repositories, PR reads, scoped SSE, access isolation and Finish cleanup. |
| sessions | Requires .NET, Git, Python and Docker; builds Core/CLI and the Harness consumer image, then runs multi-user workspace acceptance in a parent-managed child Core with separate password-authenticated users and data. |
| opus | Requires Node 24 and uv; builds the app, verifies real OPUS-MT Big inference, cancellation and model-cache reuse/recovery. `HOSTY_OPUS_TEST_CACHE` reuses a dedicated cache. |

On an isolated native test host without Docker, build Core and CLI in Debug and run
`python3 scripts/check-workspace-activation.py . storage-layout` (use `python` on Windows).
This variant starts a temporary source generation through the CLI and runs the same
localCommand storage checks. Its output identifies the OS and whether a parent Core managed
the child. Each checkpoint reports logical payload bytes, compressed payload bytes, total ZIP
size and elapsed time for the explicit backup. Cleanup reports owner eligibility and measured
usage before and after eviction.

The launcher uses `python3` on Unix and `python` on Windows. Existing fixture entry points
remain available for focused scenarios and supported native modes; see
[workspace activation](../workspace-live-activation/feature.md#testing-expectations).
Passing on macOS does not establish Windows or Linux readiness. Failure diagnostics and
cleanup retain each fixture's existing ownership rules; ordinary app data and provider
credentials remain outside these checks.

The native provider checker is also available as `node scripts/check-agent-provider-native.mjs`.
Its default uses synthetic CLI peers, temporary homes and native child processes. Real installed-CLI
metadata probes require `--installed-clis`; neither mode submits a paid model turn. These checks
cover native process/environment contracts rather than browser identity. The managed scenario
uses normal Core password login and separate app-owned proofs before provider Settings access.
Its default actual agent execution uses the scripted Codex peer; Claude and Ollama installation,
configuration and usage checks are separate from the native transport fixtures. Optional Ollama
inference and browser checks retain their explicit environment gates.

Harness Local acceptance and Docker-to-Local provider transport are distinct checks. Passing the
Local scenario does not establish the Docker consumer path. See the
[agent provider interface](../agent-provider-interface/feature.md#testing-expectations) for the
public execution contract, supported platform matrix and required managed-runtime evidence.

Harness production source preparation uses a Webpack build worker that exits before TypeScript
checking, memory optimizations and one static-page worker. This reduces overlapping build memory
inside the app's Core resource budget while retaining type checking and the static export. The
ordinary direct web build keeps its default bundler. A successful native build does not prove the
same preparation fits a particular Docker memory limit; managed startup checks retain that evidence.

Run the affected target locally to investigate a CI failure. GitHub records the results for each
PR revision in its own run.

Feature plans continue to own browser acceptance, Hosty identity and sandbox checks. Local
integration uses isolated data, normal setup/login and the supported Core-managed lifecycle.

## Publication

A push to protected `main` starts `ready-releases.yml` immediately. The workflow pins its
checkout to the event's SHA and validates the repository, ref, workflow, run and source
identity. Admission to `main` is the validation boundary. Publication proceeds without
looking up a CI run or repeating PR checks.

The release planner compares effective inputs with retained build receipts and reconciles the
current feed state on every push. Nx executes selected builds. The publisher verifies original
signatures and digests before reuse, records complete release metadata and advances `daily`.
Manual promotion names a retained release and the expected destination pointer, revalidates
the bytes and records the promotion. See the [release model](../repository-release-model/feature.md)
and [platform release feeds](../platform-release-feeds/feature.md).

Core and CLI ship paired binaries for all active release RIDs. Existing immutable candidates and
the frozen legacy platform bridge retain their own evidence. The two SDK workflows keep their
path-filtered protected `main` triggers, registry version guards and trusted-publisher identities.

Cardputer PR artifacts provide build evidence for the tested merge candidate. The firmware
publisher builds changed firmware from protected `main` and retains four binaries, checksums
and source metadata as `cardputer-build-<input-digest>`. An operator selects that digest to
promote the verified bytes to the rolling `cardputer-dev` OTA destination.

New Ready release signatures use the `https://hosty.dev/attestations/release-artifact/v1`
predicate with payload schema `hosty-artifact-provenance.0.2`. The signature binds the original
source and workflow commit, publishing run and attempt, artifact, platforms and input fingerprint.
Verification checks the certificate's push identity and claims. Earlier payloads with schema
`hosty-artifact-provenance.0.1` continue to verify under their recorded CI-run contract. For
native artifacts the verifier downloads bundles before applying the custom predicate filter.
See the [GitHub CLI bundle verification contract](https://cli.github.com/manual/gh_attestation_verify).

### Publication Provenance v1

Historical image, native and firmware attestations use the predicate and build type
`https://github.com/alex-de-haas/docker-host/blob/main/docs/features/ci-feedback-loop/feature.md#publication-provenance-v1`.
This section preserves their verification contract. These attestations used custom SLSA-shaped
claims for publication following a successful CI run or manual recovery.

The CLI's default verification filter selects SLSA rather than Hosty custom attestations. For a downloaded binary, first download its bundles without a predicate filter, then verify using the bundle path printed by the command. Replace `BUNDLE_PATH` below with that `.jsonl` path (`sha256:<digest>.jsonl` on POSIX or `sha256-<digest>.jsonl` on Windows). This avoids GitHub's lookup API rejecting a custom `predicate_type` query even though attestation storage accepts it.

```bash
gh attestation download ./hosty-cardputer.bin --repo alex-de-haas/docker-host
gh attestation verify ./hosty-cardputer.bin --bundle BUNDLE_PATH \
  --repo alex-de-haas/docker-host \
  --predicate-type https://github.com/alex-de-haas/docker-host/blob/main/docs/features/ci-feedback-loop/feature.md#publication-provenance-v1 \
  --signer-workflow alex-de-haas/docker-host/.github/workflows/cardputer-release.yml
```

The historical payload records the signing workflow and main ref, full source SHA, validating CI
workflow and run ID, and the build or firmware publication operation. Internal parameters identify
the event (`workflow_run` or `workflow_dispatch`), repository and owner IDs, runner and execution
SHA. Resolved dependencies distinguish the trusted workflow revision, source and validation run.
Verification of those retained signatures uses the workflow and source recorded at publication.

## Feature Readiness And Review

A feature is ready to merge when its agreed scope is implemented, current revision's required CI and relevant feature acceptance pass, documentation/version rules pass, and blocking review findings are resolved. Publication is a separate outcome.

Review the complete change once, collect findings into a consolidated correction batch, then verify the affected paths. A new full review needs a material design change or new evidence. Correctness, data loss, security and supported-runtime failures block completion. Optional suggestions do not automatically restart the loop. A failing check is investigated; repeated reruns are not a fix.

## Historical Migration Verification

The 2026-10-21 local migration verification recorded 208 passing CI-policy, publication, launcher and
documentation tests, workflow lint, composite shell lint, documentation validation and version
consistency. The macOS activation command builds Core/CLI and passes managed Return and
interrupted-helper recovery; both child environments confirm Finish and removal of their
processes, ports and scratch data. Docker transport passes health and authorization checks
from both default and per-app networks. At that baseline, the locally built Harness worker passed process,
mount and native control checks without provider credentials or model turns. Native Whisper
CPU inference passes its Russian speech, silence, capacity and cancellation checks on macOS.
Windows acceptance is not run because the local host is macOS; launcher tests cover its
command selection and refusal on unsupported hosts. Local results do not establish Windows
or Linux native readiness. Hosted validation is reported separately in the pull request.
The worker image and its launcher are retired; the current command above is `agent-providers`.

The `sessions` local integration suite builds Core/CLI and Docker Harness, then exercises explicit
workspace sharing, private conversations, independent session deletion and source retention with
three invited/password-authenticated users in a parent-managed child Core. See
[workspace sessions](../workspace-sessions/feature.md#testing-expectations).

## Testing Expectations

Harness Vitest workers use the test build of React even when a native provider starts with
`NODE_ENV=production`. In that environment use `npm ci --include=dev` to install the test tools.
File-symlink fixtures require a Windows account that can create symbolic links or a test host with
that capability.

- Graph and planner tests cover shared inputs, docs-only changes, actual Documents changes, changed path ownership, deletion/rename handling, merge-candidate identity and exclusion of local acceptance from PR groups.
- Local launcher tests cover explicit selection, prerequisite and command failures, unsupported platforms, shell-free arguments, native inference opt-in and side-effect-free previews.
- Provider runtime tests cover exact-operation authorization, durable public sessions/controls,
  event replay, bounded snapshots, process-stop evidence, configuration/skill pins and independent
  account ownership without personal credentials. Managed acceptance separately covers normal
  Core/app identity, consumer/provider restart independence and isolated resource cleanup.
  Storage-isolation fixtures observe completed event writes through the journal serialization
  boundary used by runtime reads; missing records and storage failures still fail the check.
  Timer-driven failure fixtures observe the real sampler invocation before checking unhealthy
  state, rather than racing a polling deadline equal to the production sampling interval.
- Aggregate tests cover invalid plans, missing results, cancellations, failed or skipped required jobs and coverage of workflow groups.
- Publication tests cover protected-push identity, original and current provenance formats, complete verified artifacts, retry and release-pointer concurrency.
- Recovery checks exercise missing receipts, unchanged releases, incomplete uploads and preservation of existing channel pointers.
- GitHub Actions syntax and composite shell scripts are linted; docs/index and version checks run on every PR.
- Rollout acceptance records green and rejected PR admission, fresh-runner cache behavior and a real daily publication and manual promotion in the migration plan.
