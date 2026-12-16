import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, suitePlan, suites } from './test-integration.mjs';

const options = { platform: 'darwin', env: {}, log() {} };

test('help, invalid input and dry-run never start processes', () => {
  const noRun = { ...options, run: () => assert.fail('unexpected process') };
  assert.equal(main([], noRun), 0);
  assert.equal(main(['--help'], noRun), 0);
  assert.equal(main(['all'], noRun), 2);
  assert.equal(main(['whisper'], noRun), 2);
  assert.equal(main(['activation', '--unknown'], noRun), 2);
  assert.equal(main(['agent-providers', '--dry-run', 'extra'], noRun), 2);
  for (const suite of suites) assert.equal(main([suite, '--dry-run'], { ...noRun, platform: 'win32' }), 0);
});

test('unsupported Windows acceptance refuses before any process starts', () => {
  assert.equal(main(['windows'], { ...options, run: () => assert.fail('unexpected process') }), 2);
  const plan = suitePlan('windows', { platform: 'win32' });
  assert.equal(plan.steps.length, 2);
  assert.match(plan.steps[0].args.at(-1), /WindowsProcessControlTests/);
  assert.match(plan.steps[0].args.at(-1), /WorkspaceDelete_/);
  assert.match(plan.steps[1].args.at(-1), /SharedReceiptSharingTests/);
});

test('activation uses the host Python and managed isolated scenarios after builds', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    const plan = suitePlan('activation', { platform });
    assert.deepEqual(plan.steps.slice(0, 2).map(step => step.args[0]), ['build', 'build']);
    assert.deepEqual(plan.steps.slice(2).map(step => step.args.slice(1)), [['.', 'return', '--managed'], ['.', 'auto', '--managed']]);
    assert.equal(plan.steps[2].file, platform === 'win32' ? 'python' : 'python3');
    assert.ok(plan.prerequisites.some(step => step.file === 'docker'));
  }
});

test('agent providers check scripted native transports and a production Docker consumer with managed Local providers', () => {
  const plan = suitePlan('agent-providers', { platform: 'darwin', node: '/path with space/node' });
  assert.deepEqual(plan.steps.slice(0, 2).map(step => step.args[0]), ['build', 'build']);
  assert.deepEqual(plan.steps[2], { file: '/path with space/node', args: ['scripts/check-agent-provider-native.mjs'], env: {} });
  const image = plan.steps[3].args[4];
  assert.match(image, /^hosty-harness-api-acceptance:[a-f0-9-]{36}$/);
  assert.deepEqual(plan.steps[3].args, ['build', '-f', 'apps/harness/Dockerfile', '-t', image, '.']);
  assert.deepEqual(plan.steps[4].env, { HOSTY_AGENT_PROVIDERS_API_IMAGE: image });
  assert.deepEqual(plan.steps[5].args, ['scripts/check-workspace-activation.py', '.', 'agent-cutover', '--managed']);
  assert.deepEqual(plan.steps[5].env, plan.steps[4].env);
  assert.deepEqual(plan.steps[6].args, ['scripts/check-workspace-activation.py', '.', 'codex-storage', '--managed']);
  assert.notEqual(suitePlan('agent-providers').steps[3].args[4], image);
  assert.deepEqual(plan.steps[4].args, ['scripts/check-workspace-activation.py', '.', 'agent-providers', '--managed']);
  assert.ok(plan.prerequisites.some(step => step.file === 'docker'));
  assert.equal(plan.steps.filter(step => step.file === 'docker').length, 1);
  assert.throws(() => suitePlan('worker'), /Unknown integration suite/);
});

test('storage layout runs the same managed update and cold restore scenario on Unix and Windows', () => {
  for (const [platform, python] of [['darwin', 'python3'], ['linux', 'python3'], ['win32', 'python']]) {
    const plan = suitePlan('storage-layout', { platform });
    assert.ok(plan.prerequisites.some(step => step.file === 'docker'));
    assert.deepEqual(plan.steps.slice(0, 2).map(step => step.args[0]), ['build', 'build']);
    assert.deepEqual(plan.steps[2], { file: python, args: ['scripts/check-workspace-activation.py', '.', 'storage-layout', '--managed'], env: {} });
  }
});

test('skills builds Core and CLI before running selected imports in a managed child', () => {
  const plan = suitePlan('skills', { platform: 'darwin' });
  assert.deepEqual(plan.steps.slice(0, 2).map(step => step.args[0]), ['build', 'build']);
  assert.deepEqual(plan.steps[2].args, ['scripts/check-workspace-activation.py', '.', 'skills', '--managed']);
  assert.ok(plan.prerequisites.some(step => step.file === 'docker'));
});

test('preflight failure prevents builds and runtime work, preserves exit status and never retries', () => {
  const calls = [];
  const code = main(['activation'], { ...options, run(file) { calls.push(file); return { status: 7 }; } });
  assert.equal(code, 7);
  assert.deepEqual(calls, ['dotnet']);
});

test('failed scenario stops remaining work; paths and arguments are passed without a shell', () => {
  const calls = [];
  const code = main(['activation'], { ...options, cwd: '/workspace with spaces', run(file, args, opts) {
    calls.push({ file, args });
    assert.equal(opts.cwd, '/workspace with spaces');
    assert.equal(opts.shell, undefined);
    return { status: args.includes('return') ? 23 : 0 };
  } });
  assert.equal(code, 23);
  assert.ok(!calls.some(call => call.args.includes('auto')));
});

test('missing binaries and terminated processes fail instead of reporting success', () => {
  for (const result of [{ error: new Error('ENOENT'), status: null }, { signal: 'SIGTERM', status: null }, { status: null }]) {
    assert.equal(main(['opus'], { ...options, run: () => result }), 1);
  }
});

test('native inference is opt-in and preserves caller environment without modifying it', () => {
  const env = { HOSTY_OPUS_INTEGRATION: 'caller-value', PATH: '/bin' };
  let inference = 0;
  assert.equal(main(['opus'], { ...options, env, run(file, args, opts) {
    if (args.includes('apps/opus/test/native.integration.ts')) {
      inference++;
      assert.equal(opts.env.HOSTY_OPUS_INTEGRATION, '1');
      assert.equal(opts.env.PATH, '/bin');
      assert.deepEqual(args, ['--import', 'tsx', '--test', 'apps/opus/test/native.integration.ts']);
    }
    return { status: 0 };
  } }), 0);
  assert.equal(inference, 1);
  assert.equal(env.HOSTY_OPUS_INTEGRATION, 'caller-value');
});

test('OPUS builds before inference, uses uv, and opts in without requiring Docker', () => {
  const plan = suitePlan('opus', { node: '/node with spaces' });
  assert.deepEqual(plan.prerequisites.map(step => step.file), ['/node with spaces', 'uv']);
  assert.deepEqual(plan.steps[0].args, ['apps/opus/scripts/build.mjs']);
  assert.equal(plan.steps[1].env.HOSTY_OPUS_INTEGRATION, '1');
  assert.ok(plan.steps.every(step => step.file === '/node with spaces'));
});

test('GitHub Actions cannot accidentally opt into the local runtime suites', () => {
  assert.equal(main(['activation'], { ...options, env: { GITHUB_ACTIONS: 'true' }, run: () => assert.fail('unexpected process') }), 2);
});

test('console entry point returns a nonzero exit for an invalid suite', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./test-integration.mjs', import.meta.url)), 'all'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /Unknown integration suite/);
});

test('Harness local acceptance uses managed Core and the native runtime without building Docker app images', () => {
  const plan = suitePlan('harness-local', { platform: 'darwin' });
  assert.deepEqual(plan.steps.slice(0, 2).map(step => step.args[0]), ['build', 'build']);
  assert.deepEqual(plan.steps[2].args, ['scripts/check-workspace-activation.py', '.', 'harness-local', '--managed']);
  assert.ok(plan.prerequisites.some(step => step.args.some(arg => arg.includes('npm --version'))));
  assert.ok(!plan.steps.some(step => step.file === 'docker'));
});

test('named speech runs against the built Shell image in the managed child', () => {
  const plan = suitePlan('harness-local', { env: { HOSTY_NAMED_SPEECH_ACCEPTANCE: '1' } });
  assert.deepEqual(plan.steps.filter(step => step.file === 'docker').map(step => step.args),
    [['build', '-f', 'apps/shell/Dockerfile', '-t', 'hosty-shell-acceptance:local', '.']]);
  assert.deepEqual(plan.steps.at(-1).args, ['scripts/check-workspace-activation.py', '.', 'harness-local', '--managed']);
});

test('tasks builds one isolated Harness consumer image and runs inside a managed child Core', () => {
  const plan = suitePlan('tasks');
  assert.deepEqual(plan.steps.slice(0, 2).map(step => step.args[0]), ['build', 'build']);
  const image = plan.steps[2].args[4];
  assert.match(image, /^hosty-harness-api-acceptance:[a-f0-9-]{36}$/);
  assert.equal(plan.steps.filter(step => step.file === 'docker').length, 1);
  assert.ok(plan.prerequisites.some(step => step.args.some(arg => arg.includes('npm --version'))));
  assert.deepEqual(plan.steps.at(-1).env, { HOSTY_TASKS_API_IMAGE: image });
  assert.notEqual(suitePlan('tasks').steps[2].args[4], image);
  assert.deepEqual(plan.steps.at(-1).args, ['scripts/check-workspace-activation.py', '.', 'tasks', '--managed']);
});

test('observability builds all affected images and uses the managed child fixture', () => {
  const plan = suitePlan('observability');
  assert.equal(plan.steps.filter(step => step.file === 'docker' && step.args[0] === 'build').length, 3);
  assert.deepEqual(plan.steps.at(-1).args, ['scripts/check-workspace-activation.py', '.', 'observability', '--managed']);
});


test('feedback uses native Harness and managed Core with browser acceptance', () => {
  const plan = suitePlan('feedback', { platform: 'darwin' });
  assert.deepEqual(plan.steps[2].args, ['scripts/check-workspace-activation.py', '.', 'feedback', '--managed']);
  assert.equal(plan.steps.some(step => step.bin === 'docker' && step.args.includes('build')), false);
});
