import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { ALL_JOBS, BASE_JOBS, fullPlan, evaluateGate } from './ci-policy.mjs';

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const jobs = Object.fromEntries([...workflow.split('\njobs:\n')[1].matchAll(/^  ([a-z][a-z0-9-]*):\n([\s\S]*?)(?=^  [a-z][a-z0-9-]*:\n|$(?![\s\S]))/gm)].map(match => [match[1], match[2]]));

test('all workflow jobs participate in the stable aggregate and policy', () => {
  assert.deepEqual(Object.keys(jobs).filter(job => job !== 'ci-required').sort(), [...ALL_JOBS].sort());
  const dependencies = jobs['ci-required'].match(/    needs: \[([^\]]+)\]/)[1].split(',').map(value => value.trim());
  assert.deepEqual(dependencies.sort(), [...ALL_JOBS].sort());
  assert.match(jobs['ci-required'], /if: always\(\)/);
  assert.match(jobs['ci-required'], /CI_NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/);
  const outputs = jobs.changes;
  for (const job of ALL_JOBS.filter(job => !BASE_JOBS.includes(job))) {
    const key = job === 'actionlint' ? 'workflows' : job.replaceAll('-', '_');
    assert.match(outputs, new RegExp(`^      ${key}:`, 'm'), `Missing selection output for ${job}`);
    assert.ok(jobs[job].includes(`if: needs.changes.outputs.${key} == 'true'`), `Missing policy condition for ${job}`);
  }
  const results = Object.fromEntries(ALL_JOBS.map(job => [job, { result: 'success' }]));
  assert.deepEqual(evaluateGate(fullPlan(), results), []);
  for (const job of ALL_JOBS) {
    assert.ok(evaluateGate(fullPlan(), { ...results, [job]: { result: 'skipped' } }).length, `Gate accepted unexpectedly skipped ${job}`);
  }
});

test('qualification checks selected source and cannot cancel main push validation', () => {
  for (const [job, content] of Object.entries(jobs)) {
    if (job === 'changes') continue;
    if (['ci-policy', 'ci-required'].includes(job)) {
      assert.match(content, /ref: \$\{\{ github.sha \}\}/, `${job} must use the executing workflow policy even for older manual source`);
      continue;
    }
    assert.match(content, /ref: \$\{\{ needs.changes.outputs.sha(?: \|\| github.sha)? \}\}/, `${job} checks a different revision`);
  }
  assert.match(workflow, /group: .*github.event_name/);
  assert.match(workflow, /cancel-in-progress: \$\{\{ github.event_name == 'pull_request' \|\| github.event_name == 'workflow_dispatch' \}\}/);
  assert.match(jobs['core-aot'], /needs: changes/);
  assert.doesNotMatch(jobs['core-aot'], /needs: (?:\[.*core|core\s)/);
  assert.doesNotMatch(workflow, /^  workspaces:/m);
});

const windowsStorageCommand = '        run: python scripts/check-workspace-activation.py . storage-layout';
const windowsStorageGuard = "        if: runner.os == 'Windows' && hashFiles('scripts/storage_layout_acceptance.py') != ''";
test('Windows native qualification builds Debug Core and CLI and exercises the storage lifecycle', () => {
  const job = jobs['core-aot'];
  const steps = job.split('      - name: ');
  assert.equal(workflow.split('\n').filter(line => line === windowsStorageCommand).length, 1);
  const focused = steps.find(step => step.startsWith('Test Windows storage migration and grouped restore'));
  const build = steps.find(step => step.startsWith('Build Windows storage lifecycle fixtures'));
  const run = steps.find(step => step.startsWith('Verify Windows storage lifecycle on native volumes'));
  for (const step of [focused, build, run]) assert.ok(step?.includes(windowsStorageGuard));
  for (const name of ['StorageMigrationTransactionTests', 'StorageLayout', 'GroupedCheckpoint_', 'GroupedLayout_', 'GroupedRestore_'])
    assert.ok(focused.includes(name));
  for (const project of ['apps/core/src/Haas.Hosty.Core/Haas.Hosty.Core.csproj', 'apps/cli/src/Haas.Hosty.Cli/Haas.Hosty.Cli.csproj'])
    assert.ok(build.includes('dotnet build ' + project + ' --configuration Debug'));
  assert.ok(steps.indexOf(focused) < steps.indexOf(build) && steps.indexOf(build) < steps.indexOf(run));
  assert.ok(run.split('\n').includes(windowsStorageCommand));
  assert.doesNotMatch(run, /--managed|--docker/);
});

test('GitHub workflows cannot schedule the removed local integration suites', () => {
  assert.doesNotMatch(workflow, /^  schedule:/m);
  assert.doesNotMatch(workflow, /inputs\.scope|^      scope:/m);
  const directory = new URL('../.github/workflows/', import.meta.url);
  for (const name of readdirSync(directory).filter(name => /\.ya?ml$/.test(name))) {
    const text = readFileSync(new URL(name, directory), 'utf8');
    const remaining = name === 'ci.yml' ? text.split('\n').filter(line => line !== windowsStorageCommand).join('\n') : text;
    assert.doesNotMatch(remaining, /check-workspace-activation\.py|check-docker-core-transport\.py|check-harness-worker\.mjs|HOSTY_WHISPER_INTEGRATION|npm run test:integration/, name);
  }
  assert.match(jobs['ci-policy'], /scripts\/test-integration\.test\.mjs/);
});


test('provider CI installs one isolated closure and runs the common suite once', () => {
  assert.ok(jobs['agent-providers']);
  for (const slug of ['codex-provider', 'claude-code-provider', 'ollama-provider']) assert.equal(jobs[slug], undefined);
  assert.match(jobs['agent-providers'], /node scripts\/ci-agent-providers\.mjs/);
  assert.match(jobs['agent-providers'], /CI_PLAN: \$\{\{ needs\.changes\.outputs\.plan \}\}/);
  assert.match(jobs['agent-providers'], /Older qualified source/);
  assert.doesNotMatch(jobs['agent-providers'], /continue-on-error/);
});


test('provider current-source and historical fallback shell is valid before either branch executes', () => {
  const providerJob = jobs['agent-providers'];
  const blocks = providerJob.split('        run: |\n').slice(1)
    .map(value => value.split('\n      - name:')[0].replace(/^ {10}/gm, ''));
  assert.equal(blocks.length, 2);
  for (const block of blocks) {
    const result = spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.match(providerJob, /os: \[ubuntu-latest, windows-latest\]/);
  assert.match(blocks[1], /Delegate=yes/);
  assert.equal((providerJob.match(/writer-scope-acceptance\.mjs required/g) ?? []).length, 2);
});
