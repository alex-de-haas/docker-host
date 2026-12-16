---
status: In Progress
created: 2026-11-12
updated: 2026-12-08
summary: Use Nx for affected PR checks, admit changes through protected main, publish daily on merge and manually promote verified releases to other channels.
components: [.github, scripts, apps, packages, distribution]
---

# Nx CI Acceleration

## Goal and scope

The owner approved this plan for implementation on 2026-12-08.

Run the required CI once per merge candidate. Use Nx locally and in GitHub Actions to select
and execute the work each change needs. Start the daily publisher as soon as the change lands
on protected `main`. Operators promote a finished release to another channel by its immutable ID.
Use GitHub for cache storage and run the entire pipeline without Nx Cloud.

The November proposal kept the path classifier and added caching inside the jobs it selected.
On December 8 the owner chose to move selection into Nx as well. In PR #885, two local
acceptance scripts fell through the classifier to the full matrix. Both the
[PR](https://github.com/alex-de-haas/docker-host/actions/runs/48072648097) and
[main](https://github.com/alex-de-haas/docker-host/actions/runs/48086395279) executed 27 jobs.
On main, two macOS jobs initially failed to acquire runners. Selecting tasks before allocating
runners addresses that failure mode. See the [current CI](feature.md) and
[release model](../repository-release-model/feature.md) for the starting point.

## Target workflow

| Event | Decision and work | Completion |
| --- | --- | --- |
| PR targeting `main` | Check out GitHub's tested merge candidate. Compare it with the PR base. Have Nx select tasks and their prerequisites, then allocate only the required runner types. Cancel superseded PR runs. | The GitHub Actions check `ci-required` succeeds when planning and all required work succeed. Missing, cancelled, failed or unexpectedly skipped work fails the check. |
| Push to protected `main` | Start daily immediately for the exact push SHA. Resolve release inputs, build or reuse the required artifacts, verify and sign them, and record a complete release before advancing its daily pointer. | Each target has a recoverable publication result. The publisher trusts admission to the protected branch. It does not rerun PR CI, look up a green PR, compare Git trees or wait for a push-CI run. |
| Operator promotes to another configured channel | Select the target, destination channel and retained release ID through manual dispatch. Verify the release, original digests and expected destination pointer. | Advance the destination to those same bytes. Retain the promotion receipt and idempotent retry behavior. |

### Admission to main

Require a pull request, zero approving reviews, the `ci-required` check from GitHub Actions,
and an up-to-date branch before merge. Apply these rules to admins, apps and automation with
no bypass actors. Block force pushes and deletion of `main`. The author can merge their own
green PR. PR jobs run with validation permissions. Publishing and signing credentials belong
to the trusted release jobs. Changes to `app-releases` and release tags must not retrigger daily.

### The Nx graph

Pin a compatible Nx version and use existing npm workspaces, package scripts and supported
plugins. Represent ordinary .NET build/test dependencies through MSBuild. Expose NativeAOT,
Swift/Xcode and Cardputer/ESP-IDF work as targets with their actual tools and platform
requirements. Mark explicitly local acceptance suites as local, including the opt-in `tasks`
suite. Keep local contributor commands usable and give shared prerequisites one execution per
compatible runner environment.

The PR planning job uses [task-based affected selection](https://nx.dev/docs/features/ci-features/affected).
Group the resulting tasks by runner capability and validate the results against that plan.
Keep the small repository-wide checks, including version consistency and the CI policy itself.
Retire duplicate path-to-component rules once the Nx graph covers their intended checks.
Model the inputs actually read, including SDK source, shared CSS/fonts, linked C# sources,
projected lockfile dependencies, build scripts and toolchains. Give each local acceptance
script an owner. Exercise unknown inputs, deletions and renames so a planning gap is visible.

Harness tests consume its web export. Model the build prerequisite, the export files and the
configured output directory. Model direct SDK source imports in Next apps and the shared
runtime in provider apps. Preserve provider dependency projection and platform-specific checks.
Keep cold NativeAOT compilation, native smoke/update checks and live integration outside the
result cache. Core/CLI embeds repository, commit, dirty state and project path in its binaries.
Build publishable binaries for their actual `main` revision and RID.

### Documentation and the Documents app

Remove the test in `apps/documents/src/lib/parser.test.ts` that walks the repository's real
feature, plan and vision files to compare parser verdicts. Use small app-owned fixtures for
valid and malformed input, links, metadata and deliverable parsing. Run Documents checks for
changes to the app, its fixtures and actual dependencies such as `scripts/docs-format.mjs`.
If a fixture test reads the canonical validator, include that validator among the test inputs.

A prose-only change under `docs/` runs the repository documentation checks and the required
lightweight aggregate. It selects zero Documents lint, test or build tasks. Keep the existing
`docs-index.mjs --check` validation of links, frontmatter, deliverables and generated index.
Treat content intentionally shipped in a release according to that artifact's declared inputs.

### Cache on GitHub Actions

Cache reproducible tasks by exact hash using the [Nx HTTP cache protocol](https://nx.dev/docs/kb/self-hosted-caching)
and a job-local adapter backed by GitHub Actions Cache. Keep entries immutable and scoped to
the repository, format and tool versions. Declare complete output paths and hash the relevant
runtime versions, OS/architecture, flags and build environment. Preserve GitHub's PR merge-ref
isolation. PRs can reuse accessible trusted entries and entries from their own ref. A daily
release must not depend on reading a cache populated by its PR or on a separate cache-warming CI.
A cache miss or outage runs the underlying task. A failing task still fails the check.
Exclude cache state and CI-only dependencies from runtime images and source fingerprints.

### Daily, recovery and promotion

Use the protected `push` event as the publisher's source of authority. Pin the checkout and all
builds in a run to that event's SHA. Replace the exact-main-CI lookup and its consumers in
Ready releases, Cardputer, npm and NuGet. Update release records, attestations and verifiers
to identify the actual protected source, builder and publishing run/attempt. Continue to verify
previously published releases against the evidence format under which they were produced.

- **Apps and platform.** Use Nx to execute build targets. The release planner compares effective
  inputs with retained artifacts and reads the actual feed state. Verify original provenance
  and digests before reuse. Reconcile interrupted publications on a later push or retry, even
  when its diff is docs-only. Concurrent pushes must never move a channel back to an older
  candidate. Preserve complete Core/CLI pairs across all supported RIDs.
- **SDK registries.** Preserve the npm and NuGet trusted-publisher bindings and dedicated
  workflow identities. Publish eligible new versions from protected main, with the existing
  version/duplicate guards. These registries have their own package-version lifecycle.
- **Cardputer.** When firmware inputs change, build the release bundle from the protected SHA
  and retain verified binaries, checksums and provenance. Remove the dependency on an artifact
  from a main CI run. Treat promotion to the separate rolling `cardputer-dev` destination as a
  manual operation using that retained firmware. Preserve the asset layout consumed by OTA clients.
- **Channels.** Daily is the only automatically advanced Hosty feed. Manual promotion to stable
  or another configured destination reuses retained artifacts, including on retry. Preserve
  existing feed history, installation defaults and the already-frozen platform compatibility bridge.

## Deliverables

- [x] D1. Pin Nx and model npm, managed .NET and platform-specific targets, shared dependencies, local acceptance ownership and contributor entry points.
- [x] D2. Declare task inputs, outputs and toolchain identities and prove selection, invalidation and restoration with representative source, configuration and dependency changes.
- [x] D3. Isolate Nx tooling and cache state from runtime dependency projections, release fingerprints and native build identity.
- [ ] D4. Implement and verify the GitHub-backed cache adapter with exact-key restoration, PR isolation, clean shutdown and ordinary task execution after a miss or outage.
- [x] D5. Make the Nx task graph drive the PR-only matrix and required aggregate. Retire the duplicate selector and the post-merge CI trigger in coordination with D8 and D9.
- [ ] D6. Validate workflow behavior and record comparable cold/warm runs, selected tasks, runner minutes, critical-path duration, queue delay and cache transfer overhead.
- [ ] D7. Update current-behavior and contributor documentation, report the version outcome, regenerate the index and retire this plan when all deliverables pass.
- [x] D8. Enforce PR-only admission to main with zero required approvals, current successful GitHub Actions checks and no bypass, including for administrators.
- [ ] D9. Move daily and its dependent publishers to protected main-push evidence. Verify migration of provenance, interrupted and concurrent runs, plus manual promotion of retained releases.
- [x] D10. Remove the real-repository parser test and the docs-to-Documents trigger. Verify fixture coverage and the independent repository documentation checks.

## Verification on December 8

- GitHub reports an [active rule for main](https://github.com/alex-de-haas/docker-host/rules/29034717)
  with an empty bypass list, a required pull request, zero approving reviews and a strict
  GitHub Actions `ci-required` check. Force pushes and branch deletion are blocked.
- The previous [PR #885 run](https://github.com/alex-de-haas/docker-host/actions/runs/48072648097)
  ran all 27 jobs. Wall time was 38m 14s. Summing job start-to-completion times gives
  121m 47s of runner execution before billing multipliers or rounding. Median time from job
  creation to start was 2s. Swift waited 10m 46s and Linux x64 NativeAOT ran for 37m 35s.
  The old workflow did not record per-task cache transfer time.
- The new graph replay of the 42 paths in #885 selects six Nx tasks across the Harness
  service and web projects, including their two aggregate targets. The docs-only replay selects zero application tasks. Editing the Documents parser
  selects Documents. The fixture suite passes all 164 Documents tests, and its production
  build passes in the projected release Docker context. A local Documents build took 5.8s
  cold and restored its removed output in 2.1s, including its original build ID and standalone
  server. The Nx SDK PR target passed all 880 npm SDK tests and its overlay package check.
  The managed CLI test target also passed. A Linux replay restored the deleted Harness web
  export before executing its consumer. Two existing test fixtures leaked a synthetic Node
  preload into child processes. Scoping their environment overrides fixed both cases.
  The Linux rerun passed all 3,222 Harness tests. A fresh-cache comparison matched SHA-256
  for all 2,655 exported files after restoration. Nx omitted an empty Next.js build-ID directory.
- A second replay of dependency PR #883 uses Nx's built-in lockfile comparison with both
  Git revisions. The SDK consumers, providers, managed Core checks and workflow checks are
  selected. Swift, Cardputer and the NativeAOT matrix are omitted. Nx may select additional
  Node projects when several versions of a package or optional peers occur in the graph.
  Each selected provider still installs its own projected dependency closure.
- A clean root npm install accepts the lockfile. New Nx tooling stays out of runtime projections.
  Comparison with the original lock across the existing workspaces preserves resolved package
  versions and archives. npm also aligned two existing workspace specifiers for `ws` and
  refreshed a peer marker. The changed release builder and its input format can cause a
  one-time rebuild at cutover. CI target metadata alone does not invalidate application or
  native contexts. The Nx workspace plugin defines SDK checks outside the published npm package.
- Cache tests use the pinned Nx client with a fresh local cache and a removed output. They
  cover restoration, input changes, backend outages, failed tasks, PR write scope and shutdown.
  A local GitHub cache-service fixture also exercises the official toolkit v2 upload and restore.
- Local publisher tests cover legacy evidence, protected-push identity, original digests,
  interrupted uploads, reruns, concurrent daily updates and manual promotion. The Cardputer
  host checks, digest-pinned ESP-IDF build and verification of all four OTA/recovery binaries
  passed locally.
  Published package versions and the platform/app version numbers are unchanged by this CI work.
- All 240 local tests for the CI graph and gate, cache, release contracts, repository
  documentation and launchers passed. The pinned actionlint and ShellCheck, repository
  version checks and documentation index checks passed.
- [PR #886](https://github.com/alex-de-haas/docker-host/pull/886) exercises the new graph on
  GitHub. Its first hosted planning job passed and selected the platform matrix for the
  migration. Its [cold Node job](https://github.com/alex-de-haas/docker-host/actions/runs/48118863010/job/147664608903)
  uploaded 25 Nx cache entries (54,204,295 bytes) and restored none. Total transfer time
  was 17.8s. That job also exposed a one-second test deadline while a background preflight
  persisted its outcome. The PR records the final required check and warm-run measurements.
  The signed daily and its manual promotion require a protected main push and an operator
  promotion respectively.

## Rollout and acceptance

1. Compare the Nx plan with recorded changes before giving it control of runner allocation.
   Replay #885, an SDK/lockfile update, a shared theme edit, a linked C# source change, a
   docs-only edit and a real Documents parser change. Record the expected tasks and omissions.
   For #885 the known local acceptance scripts must not allocate Swift, NativeAOT or firmware jobs.
2. On two fresh GitHub runners, compare the same cacheable task cold and warm, deleting local
   outputs before restoration. Run its consumer, then change an input and verify a miss. Test
   PR cache isolation, backend outage and failed commands. Separate task savings from runner
   queue time and Docker emulation when reporting the measurements.
3. Keep the existing required check in force while migrating. Verify the effective main
   rules and successful, failed, stale and cancelled PR cases before enabling push-based
   publication. Demonstrate a self-merge after green CI with zero approvals, and rejection
   of direct or bypass pushes using a disposable protected branch with equivalent rules.
4. Cut over release triggers, consumers and evidence readers together. Exercise a main push
   producing exactly one daily invocation for its SHA, a no-change artifact, a failed upload
   followed by a docs-only merge, two overlapping releases and a rerun. Verify all SDK and
   firmware outputs and identities, and successful manual promotion with identical digests.
   Confirm stable stays at its previous release until the operator promotes it.
5. If cutover fails, pause writes to release destinations while preserving built artifacts
   and feed history. Restore a compatible validation/publisher pair before resuming.
   Record hosted evidence and run the repository's docs and workflow checks at completion.
