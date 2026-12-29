import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { requiredGroups } from './ci-pr.mjs';

const require = createRequire(import.meta.url);
const manifest = require.resolve('nx/package.json');
const cli = resolve(dirname(manifest), JSON.parse(readFileSync(manifest, 'utf8')).bin.nx);

function select(...paths) {
  const result = execFileSync(process.execPath, [cli, 'affected', '--target=pr', '--stdin', '--graph=stdout'], {
    env: { ...process.env, NX_DAEMON: 'false' }, input: paths.join('\n') + '\n', encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const graph = JSON.parse(result);
  return { groups: requiredGroups(graph), tasks: graph.tasks.tasks, dependencies: graph.tasks.dependencies, projects: graph.graph.nodes };
}

test('prose and known local-only acceptance fixtures do not allocate component jobs', () => {
  const { groups } = select('docs/root.md', 'docs/features/ci-feedback-loop/plan.md',
    'scripts/skills_acceptance.py', 'scripts/core_mcp_acceptance.py');
  assert.ok(Object.values(groups).every(group => group.length === 0), JSON.stringify(groups));
});

test('the PR planner is covered by its own Nx workflow target', () => {
  const { groups } = select('scripts/ci-pr.mjs', 'scripts/ci-pr.test.mjs', 'scripts/ci-pr-graph.test.mjs');
  assert.deepEqual(groups.workflow, ['repository-checks']);
});

test('Rust app SDK sources and its reusable workflow select the Rust runner', () => {
  for (const path of ['Cargo.toml', 'src/agent.rs', 'tests/contract.rs', 'project.json']) {
    const { groups, tasks } = select('packages/app-sdk-rust/' + path);
    assert.deepEqual(groups.rust, ['app-sdk-rust'], path);
    assert.deepEqual(Object.keys(tasks), ['app-sdk-rust:pr'], path);
  }
  const { groups } = select('.github/workflows/rust-sdk.yml');
  assert.deepEqual(groups.rust, ['app-sdk-rust']);
  assert.deepEqual(groups.workflow, ['repository-checks']);
});

test('shared theme and Documents parser inputs reach their actual consumers', () => {
  const { groups } = select('shared/web/hosty-theme.css');
  for (const app of ['shell', 'desktop', 'demo-app', 'documents', 'marketplace', 'telemetry-ui']) {
    assert.ok(groups.node.includes('@haas/hosty-' + app), app);
  }
  assert.deepEqual(select('apps/documents/src/lib/parser.ts').groups.node, ['@haas/hosty-documents']);
  assert.deepEqual(select('scripts/docs-format.mjs').groups.node, ['@haas/hosty-documents']);
});

test('a Core edit and platform version bump stay within Core and CLI', () => {
  const { groups } = select('apps/core/src/Haas.Hosty.Core/AppSourceService.cs',
    'Directory.Build.props', 'channels/product-channels.json');
  assert.deepEqual(groups.dotnet, ['Haas.Hosty.Cli', 'Haas.Hosty.Cli.Tests', 'Haas.Hosty.Core', 'Haas.Hosty.Core.Tests']);
  assert.deepEqual(groups['native-aot'], ['core-native-qualification']);
  assert.deepEqual(groups.node, []);
});

test('changes to a linked Core contract still reach SDK and Telemetry', () => {
  const { groups } = select('apps/core/src/Haas.Hosty.Core/SharedTaskContract.cs');
  for (const project of ['HostySdk.App.Tests', 'Haas.Hosty.TelemetryBackend', 'Haas.Hosty.TelemetryBackend.Tests']) {
    assert.ok(groups.dotnet.includes(project), project);
  }
});

test('linked native inputs and real platform sources select the appropriate toolchains', () => {
  const { groups } = select('shared/CoreBuildProvenance.cs');
  assert.deepEqual(groups.dotnet, ['Haas.Hosty.Cli', 'Haas.Hosty.Cli.Tests', 'Haas.Hosty.Core', 'Haas.Hosty.Core.Tests']);
  assert.deepEqual(groups['native-aot'], ['core-native-qualification']);
  assert.deepEqual(groups.swift, []);
  assert.deepEqual(groups.cardputer, []);
  assert.deepEqual(select('apps/shell-swift/version.txt').groups.swift, ['swift-shell']);
  assert.deepEqual(select('apps/shell-cardputer/version.txt').groups.cardputer, ['cardputer-shell']);
});

test('embedded resources select the managed and native products that consume them', () => {
  const coreJobs = ['Haas.Hosty.Core', 'Haas.Hosty.Core.Tests'];
  for (const resource of ['distribution-apps.json', 'distribution/app-source-migrations.json',
    'assets/hosty-brand/svg/hosty-favicon.svg', 'skills/hosty-platform/SKILL.md']) {
    const { groups } = select(resource);
    assert.deepEqual(groups.dotnet, coreJobs, resource);
    assert.deepEqual(groups['native-aot'], ['core-native-qualification'], resource);
  }
  const { groups } = select('distribution/platform-release.json');
  assert.deepEqual(groups.dotnet, ['Haas.Hosty.Cli', 'Haas.Hosty.Cli.Tests', ...coreJobs]);
  assert.deepEqual(groups['native-aot'], ['core-native-qualification']);
});

test('SDK source consumers are selected without inventing a build dependency', () => {
  const { groups, projects } = select('packages/app-sdk/src/install-react.tsx');
  assert.ok(groups.node.includes('@hosty-sdk/app'));
  assert.ok(groups.node.includes('@haas/hosty-documents'));
  const npmInputs = project => projects[project].data.namedInputs.workspaceNpm[0].externalDependencies;
  assert.ok(npmInputs('@haas/hosty-documents').includes('undici'), 'SDK source consumes undici');
  assert.ok(npmInputs('@haas/hosty-documents').includes('next'));
  assert.ok(!npmInputs('@haas/hosty-documents').includes('@openai/codex'));
});

test('SDK CI configuration is owned by the workspace plugin and preserves the npm build and tests', () => {
  const { groups, tasks, dependencies, projects } = select('scripts/nx-workspace-inputs.mjs');
  const sdk = '@hosty-sdk/app';
  assert.ok(groups.node.includes(sdk));
  assert.deepEqual(dependencies[sdk + ':pr'].map(dependency => dependency.id).sort(), [sdk + ':test', sdk + ':verify-overlay']);
  assert.deepEqual(dependencies[sdk + ':verify-overlay'].map(dependency => dependency.id), [sdk + ':build']);
  const { targets } = projects[sdk].data;
  for (const script of ['test', 'build']) {
    assert.ok(tasks[sdk + ':' + script]);
    assert.equal(targets[script].executor, 'nx:run-script');
    assert.equal(targets[script].options.script, script);
    assert.equal(targets[script].cache, true);
  }
  assert.deepEqual(targets.build.outputs, ['{projectRoot}/dist']);
  assert.equal(targets['verify-overlay'].options.command, 'node packages/app-sdk/scripts/check-overlay-upgrade.mjs');
});
