---
created: 2026-10-20
updated: 2026-11-27
summary: Affected component CI, explicit local integration checks and publication of verified main revisions.
components: [.github, scripts]
---

# CI Feedback Loop

## Everyday Development

Implement a coherent feature batch, run the affected local tests and build, and request review of the complete change. A PR push automatically selects its checks; developers do not choose a CI profile for ordinary work. Superseded PR runs are cancelled. Main and manual validation have separate concurrency identities, so a manual run cannot cancel publication's required main validation.

The fast PR path contains classification, version consistency, documentation validation and CI policy tests. Affected components add their lint, type checks, bounded tests and build. Shell and Demo App include their existing unit suites. Component jobs are parallel siblings.

`ci-required` evaluates the actual job results against the classification plan. Every selected job must succeed. Missing, cancelled, failed and unexpectedly skipped jobs fail the aggregate; only unaffected skips are accepted. The policy/wiring tests ensure every workflow job belongs to the aggregate. Main protection requires this GitHub Actions check and keeps strict up-to-date enforcement. The replacement was enabled alongside the original contexts before those contexts were removed, so protection had no gap.

## .NET SDK Installation

CI and .NET publication use the shared setup action to install the exact SDK version declared in
the checked-out `global.json`. The local CLI roll-forward policy stays unchanged. Passing an explicit
version to `actions/setup-dotnet` avoids resolving that policy through a floating channel download;
a failed SDK installation still fails the job. The action reads the selected checkout, including
source revisions selected by publication, rather than a separate hard-coded toolchain version.

## Automatic Selection

`scripts/ci-policy.mjs` owns the inspectable path policy. `scripts/ci-select.mjs` resolves the full source SHA, reads both sides of renames/deletions and publishes the selected job list in the run summary. PRs compare their base with the tested merge revision; main pushes compare their `before` revision with the pushed commit. An initial push without a baseline classifies the entire tracked tree.

- Component source selects its own checks; the shared app SDK selects its Node consumers.
- Codex, Claude Code and Ollama retain independent component selections but share one required
  `agent-providers` job. It installs a projected five-workspace dependency closure once, runs common
  runtime lint/tests once, then lints, tests and builds only the selected provider apps. The shared agent
  runtime selects all three. Harness has no native vendor runtime dependency; provider dependency
  changes do not select Harness when the lockfile dependency projection proves that separation.
- Shared web components select Shell and Harness; provider-consumed theme/fonts also select the
  three agent providers. These inputs do not compile Core or CLI.
- Root Node dependencies select Node consumers. Actual .NET build/toolchain changes select .NET consumers and NativeAOT.
- A strictly validated version-only change in `Directory.Build.props` selects Core, CLI and Core NativeAOT without triggering unrelated speech, SDK or native lifecycle scenarios. Added, deleted, malformed or substantive configuration stays conservative.
- Documentation also selects Plans because its tests exercise the repository document parser contract.
- CI scheduling edits select workflow lint; policy implementation changes and unrecognized inputs conservatively select all checks.

The classification log retains full per-path selection reasons. The job output carries only the
bounded gate contract: version, selected components/profiles, required jobs and an empty reasons
object. This keeps both `CI_PLAN` and the copied `needs` environment small for large changesets,
while the aggregate still validates every required result and rejects failed unexpected jobs.

Core's managed build/unit suite and NativeAOT publication are independent jobs. A production Core source/configuration/dependency change selects NativeAOT; isolated unit-test edits do not require it. The AOT script retains its cold Release compile and zero-new-warning check. CI checks the same four native targets as Core/CLI release publication: macOS ARM64, Linux ARM64/x64 and Windows x64. macOS Intel (`osx-x64`) has no CI build or published build.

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

Manual CI dispatch accepts an exact source revision and runs the remaining normal checks.
The resolved full SHA is recorded and component jobs check out that SHA. CI policy tests
and the aggregate execute the workflow revision, so an older source need not contain the
current gate implementation. Runtime acceptance is invoked locally rather than through
GitHub's manual workflow UI.

Feature plans continue to own browser acceptance, Hosty identity and sandbox checks. Local
integration uses isolated data, normal setup/login and the supported Core-managed lifecycle.

## Publication

`ready-releases.yml` qualifies the exact successful trusted main CI revision, then selects image
and Core/CLI artifact builds independently of the validation component selection. Input fingerprints
and verified original provenance allow unchanged artifacts to be reused by digest. Complete release
metadata is appended before a feed pointer advances. Automatic publication advances daily; the
manual promotion workflow selects an exact retained release for stable without rebuilding it.
The metadata branch serves every configured feed. See the
[release model](../repository-release-model/feature.md) and
[platform release feeds](../platform-release-feeds/feature.md).

PR, failed and cancelled CI runs cannot authorize publication. The two SDK workflows retain their
path-filtered push triggers and wait for the exact main result: their trusted-publisher execution and
automatic provenance stay tied to the package source revision. Cardputer keeps its separate
validated firmware publication workflow.

The publication gate allows up to two minutes, within its existing overall deadline, for a
successful run's exact-attempt `ci-required` job to appear or finish in GitHub's jobs API.
Each retry revalidates the run and attempt; it never publishes from the workflow conclusion alone.
Duplicate required jobs, terminal non-success results, malformed responses and API errors fail
immediately. Automatic publication also rejects a concurrent CI rerun instead of waiting for a
different attempt. Pending and timeout messages include the observed job count/status/conclusion.

Core/CLI publication builds complete paired bundles for macOS ARM64, Linux ARM64, Linux x64 and
Windows x64. Retained input records and immutable completion metadata drive reuse and recovery;
a mutable release tag or a component check selection does not establish publication completion.
The one-time `platform-bridge.yml` workflow freezes the legacy cli-dev bridge after the new
reader-capable platform is qualified. Normal publication no longer replaces rolling cli-dev assets.

Cardputer CI uploads all four firmware/recovery binaries, exact checksums and source metadata. Normal publication downloads from the validated CI run, verifies source, completeness, regular files, checksums and OTA size, then publishes those bytes. Manual recovery builds and verifies the same source when recovering a release. Missing or corrupt normal artifacts fail publication.

Ready release artifacts use the `https://hosty.dev/attestations/release-artifact/v1` predicate.
It binds the original build source, canonical input fingerprint, artifact identity, supported
platforms and successful validation run. Reuse verifies the signing repository/workflow/main ref
and those claims. OCI verification reads bundles from the registry. Native verification downloads
bundles without a predicate query, then applies the custom predicate during signature verification;
temporary bundles are removed after either success or failure. This follows the
[GitHub CLI bundle verification contract](https://cli.github.com/manual/gh_attestation_verify).

The following older provenance format remains applicable to the separate Cardputer publisher.

### Publication Provenance v1

Image and native publishers use the Hosty custom predicate type and build type `https://github.com/alex-de-haas/docker-host/blob/main/docs/features/ci-feedback-loop/feature.md#publication-provenance-v1`. This repository-owned type describes completed-CI publication and manual recovery. Its payload follows the SLSA build-definition/run-details structure, but is stored as a custom attestation: GitHub rejects custom build types under the standard SLSA predicate type. The custom-predicate mode of `actions/attest` signs and stores the same source-bound claims without declaring unsupported SLSA semantics. The [GitHub workflow build type](https://github.com/actions/buildtypes/blob/main/workflow/v1/README.md) excludes `workflow_run`, so these publishers do not claim that type.

The CLI's default verification filter selects SLSA rather than Hosty custom attestations. For a downloaded binary, first download its bundles without a predicate filter, then verify using the bundle path printed by the command. Replace `BUNDLE_PATH` below with that `.jsonl` path (`sha256:<digest>.jsonl` on POSIX or `sha256-<digest>.jsonl` on Windows). This avoids GitHub's lookup API rejecting a custom `predicate_type` query even though attestation storage accepts it.

```bash
gh attestation download ./hosty-cardputer.bin --repo alex-de-haas/docker-host
gh attestation verify ./hosty-cardputer.bin --bundle BUNDLE_PATH \
  --repo alex-de-haas/docker-host \
  --predicate-type https://github.com/alex-de-haas/docker-host/blob/main/docs/features/ci-feedback-loop/feature.md#publication-provenance-v1 \
  --signer-workflow alex-de-haas/docker-host/.github/workflows/cardputer-release.yml
```

The required external parameters are `workflow` (repository URL, main ref and workflow path), `source` (repository URL and validated full commit), `validation` (CI workflow path and successful run ID), and `operation` (`build-image`, `build-native-release`, `publish-verified-ci-firmware` or `build-firmware-for-manual-publication`). The operation distinguishes a firmware artifact consumed from CI from a manual rebuild. The actual trigger remains `workflow_run` or `workflow_dispatch`.

The internal GitHub parameters record the actual trigger, stable numeric repository and owner IDs, runner environment and execution SHA. Missing or invalid identities stop publication before signing. Resolved dependencies bind the publishing repository's main ref to the workflow SHA, the separate source commit to the validated code SHA, and the successful CI run to validation or firmware production. The builder is the signing workflow URL; the invocation identifies the publishing run and attempt. Consumers verify the signed workflow identity and source dependency separately rather than assuming the workflow revision is the artifact's code revision.

The [release model](../repository-release-model/feature.md) governs immutable versions, conflict-safe feed promotion and SDK trusted publication. PR merge artifacts never qualify a different main SHA.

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

- Policy tests cover affected/shared/unknown inputs, semantic version metadata, deleted/renamed paths, exact source resolution and exclusion of local runtime suites from every CI selection.
- Local launcher tests cover explicit selection, prerequisite and command failures, unsupported platforms, shell-free arguments, native inference opt-in and side-effect-free previews.
- Provider runtime tests cover exact-operation authorization, durable public sessions/controls,
  event replay, bounded snapshots, process-stop evidence, configuration/skill pins and independent
  account ownership without personal credentials. Managed acceptance separately covers normal
  Core/app identity, consumer/provider restart independence and isolated resource cleanup.
  Storage-isolation fixtures observe completed event writes through the journal serialization
  boundary used by runtime reads; missing records and storage failures still fail the check.
  Timer-driven failure fixtures observe the real sampler invocation before checking unhealthy
  state, rather than racing a polling deadline equal to the production sampling interval.
- Gate tests cover failed classification, missing/cancelled/failed/required-skipped jobs, workflow coverage and bounded process startup for large changesets without weakening required results.
- Publication tests cover exact main identity, stale source, current run attempts, delayed required-job evidence and its bounded timeout, failed or missing CI, complete verified artifact consumption, and required signing identity/source/workflow fields.
- Native recovery tests cover cumulative unpublished changes, legacy/missing receipts, unchanged releases, renamed/shared paths, truncated comparisons, API failures and failure before the completion receipt is written.
- GitHub Actions syntax and composite shell scripts are linted; docs/index and version checks run on every PR.
- Hosted operating-system and publication results are reported separately from local static/unit validation. Branch protection migrates only after a successful hosted aggregate.
