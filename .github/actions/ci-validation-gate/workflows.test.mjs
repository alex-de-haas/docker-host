import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflowDirectory = new URL('../../workflows/', import.meta.url);
const workflow = file => readFileSync(new URL(file, workflowDirectory), 'utf8');

function jobsIn(text) {
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const matches = [...body.matchAll(/^  ([\w-]+):\n/gm)];
  return new Map(matches.map((match, index) => [match[1], body.slice(match.index, matches[index + 1]?.index)]));
}

for (const [file, packagePath, publish] of [
  ['publish-app-sdk.yml', 'packages/app-sdk/**', 'npm publish'],
  ['publish-app-sdk-dotnet.yml', 'packages/app-sdk-dotnet/**', 'dotnet nuget push'],
]) {
  test(`${file} keeps its registry identity and version guards on protected main pushes`, () => {
    const text = workflow(file);
    const jobs = jobsIn(text);
    assert.match(text, /^on:\n  push:\n    branches: \[main\]/m);
    assert.ok(text.includes(`- "${packagePath}"`));
    assert.doesNotMatch(text, /workflow_dispatch:|workflow_run:|^concurrency:|ci-validation-gate/m);
    const source = jobs.get('source');
    assert.match(source, /ref: \$\{\{ github.sha \}\}/);
    assert.ok(source.includes(`node scripts/releases/source.mjs .github/workflows/${file}`));
    assert.doesNotMatch(source, /id-token: write|continue-on-error|always\(/);
    const writer = jobs.get('publish');
    assert.match(writer, /^    needs: source$/m);
    assert.match(writer, /ref: \$\{\{ needs.source.outputs.source-sha \}\}/);
    assert.match(writer, /id-token: write/);
    assert.match(writer, /Skip when the version is already published/);
    assert.ok(writer.includes(publish));
    assert.doesNotMatch(writer, /continue-on-error|always\(/);
  });
}

test('daily writers require the protected push and successful relevant build prerequisites', () => {
  const text = workflow('ready-releases.yml');
  const jobs = jobsIn(text);
  const prepare = jobs.get('prepare');
  assert.match(text, /^on:\n  push:\n    branches: \[main\]/m);
  assert.doesNotMatch(text, /workflow_run:|workflow_dispatch:|git push --force|--clobber/);
  assert.match(prepare, /ref: \$\{\{ github.sha \}\}/);
  assert.ok(prepare.indexOf('node scripts/releases/source.mjs') < prepare.indexOf('node scripts/releases/prepare.mjs'));
  assert.doesNotMatch(prepare, /id-token: write|contents: write|packages: write/);
  for (const name of ['prepare', 'images', 'native', 'publish-platform']) assert.doesNotMatch(jobs.get(name), /continue-on-error:/);
  assert.match(jobs.get('publish-apps'), /uses: actions\/download-artifact[^\n]*\n        continue-on-error: true\n        if: needs.prepare.outputs.has-images/);
  for (const name of ['images', 'native']) {
    assert.match(jobs.get(name), /^    needs: prepare$/m);
    assert.match(jobs.get(name), /overwrite: true/);
  }
  assert.match(jobs.get('images'), /nx run release-artifacts:build-image/);
  assert.match(jobs.get('images'), /tar -xf release-plan\/contexts.tar/);
  assert.match(jobs.get('native'), /nx run release-artifacts:publish-native/);
  const { platform } = JSON.parse(readFileSync(new URL('../../../distribution/release-publisher.json', import.meta.url), 'utf8'));
  assert.deepEqual(platform.rids, ['linux-arm64', 'linux-x64', 'win-x64']);
  assert.deepEqual([...jobs.get('native').matchAll(/\brid: ([\w-]+)/g)].map(match => match[1]), platform.rids);
  assert.deepEqual(platform.bridgeRids, ['osx-arm64', 'linux-arm64', 'linux-x64', 'win-x64']);
  for (const [publisher, builder] of [['publish-apps', 'images'], ['publish-platform', 'native']]) {
    const job = jobs.get(publisher);
    assert.ok(job.includes(`needs: [prepare, ${builder}]`));
    assert.ok(job.includes("needs.prepare.result == 'success'"));
  }
  assert.match(jobs.get('publish-apps'), /needs.prepare.outputs.apps-publish == 'true'.*needs.images.result != 'cancelled'/);
  assert.match(jobs.get('publish-platform'), /needs.native.result == 'success'/);
  for (const name of ['images', 'native', 'publish-apps', 'publish-platform']) {
    assert.match(jobs.get(name), /ref: \$\{\{ needs.prepare.outputs.source \}\}/);
  }
});

test('manual promotion selects a retained release and verifies its original artifacts', () => {
  const text = workflow('promote-release.yml');
  assert.match(text, /if: github.ref == 'refs\/heads\/main'/);
  assert.match(text, /RELEASE_ID: \$\{\{ inputs.release-id \}\}/);
  assert.match(text, /EXPECTED_RELEASE: \$\{\{ inputs.expected-release \}\}/);
  assert.match(text, /PROMOTION_ID: \$\{\{ inputs.request-id \}\}/);
  assert.doesNotMatch(text, /workflow_run:|build-push-action|dotnet publish|continue-on-error:/);
  const implementation = readFileSync(new URL('../../../scripts/releases/publish.mjs', import.meta.url), 'utf8');
  assert.match(implementation, /await verify\(artifact.repository, artifact.digest, artifact.platforms\)/);
  assert.match(implementation, /await prove\(/);
});

test('compatibility bridge remains a manual cutoff and never builds', () => {
  const text = workflow('platform-bridge.yml');
  assert.match(text, /workflow_dispatch:/);
  assert.match(text, /if: github.ref == 'refs\/heads\/main'/);
  assert.match(text, /cancel-in-progress: false/);
  assert.match(text, /RELEASE_ID: \$\{\{ inputs.release-id \}\}/);
  assert.doesNotMatch(text, /workflow_run:|build-push-action|dotnet publish|continue-on-error:/);
});
