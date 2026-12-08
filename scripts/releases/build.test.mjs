import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildImage, buildNative } from './build.mjs';

const imageDigest = 'sha256:' + 'a'.repeat(64);

test('the Nx Docker target builds and pushes only the checked release plan context', () => {
  const root = mkdtempSync(join(tmpdir(), 'hosty-release-build-'));
  try {
    const planPath = join(root, 'release-plan.json'), output = join(root, 'output');
    const recipe = { id: 'api', repository: 'example/api', dockerfile: 'apps/api/Dockerfile',
      platforms: ['linux/amd64', 'linux/arm64'], buildArgs: { BASE: 'example/base#one' } };
    const plan = { images: [{ recipe, decision: 'build' }] };
    const env = { IMAGE_ID: 'api', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2', GITHUB_OUTPUT: output };
    buildImage(plan, planPath, env, (command, args) => {
      assert.equal(command, 'docker');
      assert.deepEqual(args.slice(0, 4), ['buildx', 'build', '--file', join(root, 'contexts/api/apps/api/Dockerfile')]);
      assert.ok(args.includes('linux/amd64,linux/arm64'));
      assert.ok(args.includes('example/api:candidate-42-2'));
      assert.ok(args.includes('BASE=example/base#one'));
      for (const flag of ['--push', '--provenance=mode=max', '--sbom=true']) assert.ok(args.includes(flag));
      assert.equal(args.at(-1), join(root, 'contexts/api'));
      writeFileSync(args[args.indexOf('--metadata-file') + 1], JSON.stringify({ 'containerimage.digest': imageDigest }));
    });
    assert.equal(readFileSync(output, 'utf8'), `digest=${imageDigest}\n`);
    assert.throws(() => buildImage(plan, planPath, { ...env, IMAGE_ID: 'other' }), /not selected/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('native release target builds and retains both matching executables for its selected RID', () => {
  const root = mkdtempSync(join(tmpdir(), 'hosty-native-build-')), working = process.cwd();
  try {
    process.chdir(root);
    const plan = { platform: { selected: true }, config: { platform: { rids: ['win-x64'] } } };
    const env = { RID: 'win-x64', ARTIFACT_SUFFIX: 'windows-x64.exe', ARTIFACT_OUTPUT: join(root, 'artifacts') };
    const calls = [];
    buildNative(plan, env, (command, args) => {
      assert.equal(command, 'dotnet');
      assert.deepEqual(args.slice(2, 8), ['--configuration', 'Release', '--runtime', 'win-x64', '--self-contained', 'true']);
      assert.equal(args[0], 'publish');
      const output = args.at(-1);
      const exe = output === 'native-cli' ? 'hosty.exe' : 'hosty-core.exe';
      mkdirSync(output);
      writeFileSync(join(output, exe), exe);
      calls.push(args[1]);
    });
    assert.deepEqual(calls, ['apps/cli/src/Haas.Hosty.Cli/Haas.Hosty.Cli.csproj', 'apps/core/src/Haas.Hosty.Core/Haas.Hosty.Core.csproj']);
    assert.equal(readFileSync(join(env.ARTIFACT_OUTPUT, 'hosty-windows-x64.exe'), 'utf8'), 'hosty.exe');
    assert.equal(readFileSync(join(env.ARTIFACT_OUTPUT, 'hosty-core-windows-x64.exe'), 'utf8'), 'hosty-core.exe');
    assert.throws(() => buildNative(plan, { ...env, RID: 'linux-x64' }), /Unexpected native release target/);
    assert.throws(() => buildNative({ ...plan, platform: { selected: true, recoveryOnly: true } }, env), /Unexpected native release target/);
  } finally {
    process.chdir(working);
    rmSync(root, { recursive: true, force: true });
  }
});
