import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const rustWorkflow = readFileSync(new URL('../.github/workflows/rust-sdk.yml', import.meta.url), 'utf8');
const jobs = Object.fromEntries([...workflow.split('\njobs:\n')[1].matchAll(/^  ([a-z][a-z0-9-]*):\n([\s\S]*?)(?=^  [a-z][a-z0-9-]*:\n|$(?![\s\S]))/gm)]
  .map(match => [match[1], match[2]]));

test('the PR-only workflow consumes the Nx plan and gates every runner group', () => {
  assert.match(workflow, /^  pull_request:\n    branches: \[main\]/m);
  assert.doesNotMatch(workflow, /^  (?:push|schedule|workflow_dispatch):/m);
  assert.match(workflow, /cancel-in-progress: true/);
  assert.match(jobs.changes, /node scripts\/ci-pr.mjs plan/);
  assert.match(jobs.changes, /fetch-depth: 0/);
  assert.match(jobs['ci-required'], /if: always\(\)/);
  assert.match(jobs['ci-required'], /node scripts\/ci-pr.mjs gate/);
  const dependencyList = jobs['ci-required'].match(/needs: \[([^\]]+)\]/)[1].split(',').map(value => value.trim());
  assert.deepEqual(dependencyList.sort(), Object.keys(jobs).filter(name => name !== 'ci-required').sort());
  for (const group of ['node', 'dotnet', 'native-aot', 'providers', 'rust', 'swift', 'cardputer', 'workflow']) {
    assert.match(jobs[group], /if: .*needs\.changes\.outputs/);
  }
  assert.match(jobs.rust, /^    uses: \.\/\.github\/workflows\/rust-sdk\.yml$/m);
  for (const [name, job] of Object.entries({ ...jobs, rust: rustWorkflow })) {
    assert.match(job, /ref: \$\{\{ github.sha \}\}/, name + ' checks a different revision');
    assert.match(job, /persist-credentials: false/, name + ' retained checkout credentials');
  }
});

test('the Rust runner uses the same checks as the local SDK target and pushes to main', () => {
  const project = JSON.parse(readFileSync(new URL('../packages/app-sdk-rust/project.json', import.meta.url), 'utf8'));
  const { cwd, commands } = project.targets.pr.options;
  assert.match(jobs.changes, /rust: \$\{\{ steps\.plan\.outputs\.rust \}\}/);
  assert.match(jobs.rust, /needs\.changes\.outputs\.rust != '\[\]'/);
  assert.match(rustWorkflow, /^  workflow_call:$/m);
  assert.doesNotMatch(rustWorkflow, /^  pull_request:|continue-on-error/m);
  assert.match(rustWorkflow, /^  push:\n    branches: \[main\]\n    paths:\n      - packages\/app-sdk-rust\/\*\*/m);
  assert.ok(rustWorkflow.includes('working-directory: ' + cwd));
  assert.deepEqual(commands, ['cargo +stable fmt --check', 'cargo +stable clippy --all-targets -- -D warnings', 'cargo +stable test']);
  assert.deepEqual([...rustWorkflow.matchAll(/^      - run: (cargo .+)$/gm)].map(match => match[1]), commands);
});

const windowsStorageCommand = '        run: python scripts/check-workspace-activation.py . storage-layout';
const windowsStorageGuard = "        if: runner.os == 'Windows' && hashFiles('scripts/storage_layout_acceptance.py') != ''";
test('Windows native qualification preserves the storage lifecycle and uses the Nx NativeAOT target', () => {
  const job = jobs['native-aot'];
  const steps = job.split('      - name: ');
  const focused = steps.find(step => step.startsWith('Test Windows storage migration and grouped restore'));
  const build = steps.find(step => step.startsWith('Build Windows storage lifecycle fixtures'));
  const run = steps.find(step => step.startsWith('Verify Windows storage lifecycle on native volumes'));
  for (const step of [focused, build, run]) assert.ok(step?.includes(windowsStorageGuard));
  for (const name of ['StorageMigrationTransactionTests', 'StorageLayout', 'GroupedCheckpoint_', 'GroupedLayout_', 'GroupedRestore_']) {
    assert.ok(focused.includes(name));
  }
  assert.match(build, /Haas.Hosty.Core.csproj --configuration Debug/);
  assert.match(build, /Haas.Hosty.Cli.csproj --configuration Debug/);
  assert.ok(steps.indexOf(focused) < steps.indexOf(build) && steps.indexOf(build) < steps.indexOf(run));
  assert.ok(run.split('\n').includes(windowsStorageCommand));
  assert.match(job, /nx run core-native-qualification:pr --rid=/);
  assert.deepEqual([...job.matchAll(/\brid: ([\w-]+)/g)].map(match => match[1]), ['linux-arm64', 'linux-x64', 'win-x64']);
});

test('hosted workflows do not schedule the optional local integration suites', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  for (const name of readdirSync(directory).filter(name => /\.ya?ml$/.test(name))) {
    const source = readFileSync(new URL(name, directory), 'utf8');
    const remainder = source.split('\n').filter(line => line !== windowsStorageCommand).join('\n');
    assert.doesNotMatch(remainder, /check-workspace-activation\.py|check-docker-core-transport\.py|HOSTY_WHISPER_INTEGRATION|npm run test:integration/, name);
  }
  assert.match(jobs['ci-policy'], /scripts\/test-integration\.test\.mjs/);
});

test('provider validation stays a single isolated Linux projection with independent native qualification', () => {
  const job = jobs.providers;
  assert.match(job, /os: \[ubuntu-latest, windows-latest\]/);
  assert.match(job, /nx run repository-checks:providers/);
  assert.match(job, /CI_PROJECTS:.*needs.changes.outputs.providers/);
  assert.match(job, /Delegate=yes/);
  assert.equal((job.match(/writer-scope-acceptance\.mjs required/g) ?? []).length, 2);
  assert.doesNotMatch(job, /continue-on-error/);
  const runBlock = job.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const syntax = spawnSync('bash', ['-n'], { input: runBlock, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});
