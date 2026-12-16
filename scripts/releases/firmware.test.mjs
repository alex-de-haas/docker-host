import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { firmwareFiles } from '../../.github/actions/ci-validation-gate/verify-cardputer.mjs';
import { candidateTag, checkDestination, completeRelease, findRelease, firmwareId, promoteChannel } from './firmware.mjs';

test('firmware identity follows build inputs and remains stable across unrelated merges', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'firmware-tree-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(cwd, 'apps/shell-cardputer/main'), { recursive: true });
  const put = (p, bytes) => writeFileSync(join(cwd, p), bytes);
  const digest = () => { git('add', '.'); return firmwareId(git('write-tree'), cwd); };
  put('apps/shell-cardputer/main/app.c', 'int version = 1;');
  const build = { command: 'tools/build' };
  put('apps/shell-cardputer/project.json', JSON.stringify({ targets: { build } }));
  const before = digest();
  put('apps/shell-cardputer/README.md', 'Instructions');
  put('apps/shell-cardputer/project.json', JSON.stringify({ targets: { build, pr: {} } }));
  put('README.md', 'Instructions');
  assert.equal(digest(), before);
  put('apps/shell-cardputer/main/app.c', 'int version = 2;');
  assert.notEqual(digest(), before);
  assert.equal(candidateTag(before), 'cardputer-build-' + before);
  assert.throws(() => candidateTag('../main'));
});

const env = { GITHUB_REPOSITORY: 'owner/repo', GITHUB_API_URL: 'https://api.github.test', GH_TOKEN: 'test' };
test('an unpublished interrupted draft can be found on a later page and API failures propagate', async () => {
  const tag = 'cardputer-build-fixture';
  const draft = { draft: true, tag_name: tag };
  const request = async url => {
    if (url.toString().includes('/tags/')) return new Response(null, { status: 404 });
    return Response.json(url.toString().endsWith('page=1') ? Array.from({ length: 100 }, () => ({ tag_name: 'other' })) : [draft]);
  };
  assert.equal(await findRelease(tag, { request, env }), null);
  assert.deepEqual(await findRelease(tag, { request, env, includeDrafts: true }), draft);
  await assert.rejects(findRelease(tag, { request: async () => new Response(null, { status: 500 }), env }), /500/);
});

test('a completed candidate needs every OTA and recovery asset, checksums and evidence', () => {
  const assets = [...firmwareFiles, 'SHA256SUMS', 'verification.json'].map(name => ({ name, state: 'uploaded', size: 10 }));
  assert.equal(completeRelease({ draft: true, assets }), false);
  assert.equal(completeRelease({ draft: false, assets }), true);
  assert.throws(() => completeRelease({ draft: false, assets: assets.slice(1) }), /incomplete/);
  assert.throws(() => completeRelease({ draft: false, assets: [{ ...assets[0], size: 0 }, ...assets.slice(1)] }), /incomplete/);
});

test('manual promotion rejects a stale channel and permits retries of the selected release', () => {
  const first = 'a'.repeat(40), second = 'b'.repeat(40), third = 'c'.repeat(40);
  checkDestination('', 'first', first);
  checkDestination(first, first, second);
  checkDestination(second, first, second);
  assert.throws(() => checkDestination(third, first, second), /changed/);
  assert.throws(() => checkDestination(second, 'main', second), /Expected/);
});

test('only the protected push builds candidates and only manual dispatch invokes OTA promotion', () => {
  const yaml = readFileSync(new URL('../../.github/workflows/cardputer-release.yml', import.meta.url), 'utf8');
  const [build, promotion] = yaml.split('\n  promote:\n');
  assert.match(build, /github.event_name == 'push'.*github.ref_protected/);
  assert.match(build, /subject-path: firmware\/SHA256SUMS/);
  assert.match(build, /source\.mjs .github\/workflows\/cardputer-release.yml/);
  assert.match(promotion, /github.event_name == 'workflow_dispatch'.*github.ref_protected/);
  assert.doesNotMatch(promotion, /docker-build|idf\.py|id-token: write|attestations: write/);
  assert.match(promotion, /firmware\.mjs promote/);
});

function channelFixture(t, { first = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'firmware-channel-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = [...firmwareFiles, 'SHA256SUMS'];
  const primary = firmwareFiles[0], id = 'a'.repeat(64), source = 'b'.repeat(40), prior = 'c'.repeat(40);
  const bytes = name => Buffer.from('new:' + name);
  const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  for (const name of files) writeFileSync(join(directory, name), bytes(name));
  const remote = { sha: first ? '' : prior, state: null };
  let nextId = 1;
  const make = (name, data) => ({ id: nextId++, name, state: 'uploaded', size: data.length, digest: digest(data) });
  if (!first) remote.state = { draft: false, assets: files.map(name => make(name, Buffer.from('old:' + name))) };
  const names = () => remote.state.assets.map(asset => asset.name);
  const asset = name => remote.state?.assets.find(asset => asset.name === name);
  const changes = [];
  const operations = {
    id, source, expected: first ? 'first' : prior, directory,
    readTag: () => remote.sha,
    lease: current => { assert.equal(current, remote.sha); changes.push(['lease', current]); remote.sha = source; },
    lookup: () => structuredClone(remote.state),
    create: () => { changes.push(['create']); assert.equal(remote.state, null); remote.state = { draft: true, assets: [] }; },
    upload: file => {
      const name = basename(file);
      assert.ok(name.startsWith('stage-' + id + '-'));
      assert.ok(!asset(name), 'stage uploads never overwrite an existing asset');
      changes.push(['upload', name]);
      remote.state.assets.push(make(name, readFileSync(file)));
    },
    rename: (assetId, name) => {
      assert.equal(remote.sha, source, 'the tag lease precedes renaming a canonical asset');
      assert.ok(!asset(name), 'renames never overwrite a release asset');
      const selected = remote.state.assets.find(item => item.id === assetId);
      assert.ok(selected);
      changes.push(['rename', selected.name, name]);
      selected.name = name;
    },
    remove: assetId => {
      const selected = remote.state.assets.find(item => item.id === assetId);
      assert.ok(selected);
      changes.push(['remove', selected.name]);
      remote.state.assets = remote.state.assets.filter(item => item.id !== assetId);
    },
    finish: () => { changes.push(['finish']); remote.state.draft = false; },
  };
  return { files, primary, id, source, prior, remote, changes, operations, asset, names,
    nextDigest: name => digest(bytes(name)) };
}

test('rolling OTA upload failure leaves the prior bytes and tag available', async t => {
  const f = channelFixture(t);
  const prior = structuredClone(f.asset(f.primary));
  const regularUpload = f.operations.upload;
  f.operations.upload = file => {
    if (file.endsWith(f.primary)) throw new Error('Upload failed');
    regularUpload(file);
  };
  await assert.rejects(promoteChannel(f.operations), /Upload failed/);
  assert.deepEqual(f.asset(f.primary), prior);
  assert.equal(f.remote.sha, f.prior);
  assert.ok(f.changes.every(([action]) => action === 'upload'));
});

test('stale tag after staging prevents all canonical asset changes', async t => {
  const f = channelFixture(t);
  const prior = structuredClone(f.asset(f.primary));
  const regularUpload = f.operations.upload;
  f.operations.upload = file => {
    regularUpload(file);
    if (file.endsWith(f.primary)) f.remote.sha = 'd'.repeat(40);
  };
  await assert.rejects(promoteChannel(f.operations), /rolling channel changed/);
  assert.deepEqual(f.asset(f.primary), prior);
  assert.ok(f.changes.every(([action]) => action === 'upload'));
});

test('failed OTA rename restores the old image, and a retry installs the same staged image', async t => {
  const f = channelFixture(t);
  const prior = structuredClone(f.asset(f.primary));
  const rename = f.operations.rename;
  f.operations.rename = (assetId, name) => {
    if (name === f.primary && assetId !== prior.id) throw new Error('Rename failed');
    rename(assetId, name);
  };
  await assert.rejects(promoteChannel(f.operations), /Rename failed/);
  assert.deepEqual(f.asset(f.primary), prior);
  assert.equal(f.asset('stage-' + f.id + '-' + f.primary).digest, f.nextDigest(f.primary));
  assert.equal(f.remote.sha, f.source);
  const firstUploads = f.changes.filter(([action]) => action === 'upload').length;
  f.operations.rename = rename;
  await promoteChannel(f.operations);
  assert.equal(f.asset(f.primary).digest, f.nextDigest(f.primary));
  assert.equal(f.changes.filter(([action]) => action === 'upload').length, firstUploads);
  assert.deepEqual(f.names().sort(), f.files.toSorted());
});

test('a lost rename response does not restore old bytes over a successfully activated image', async t => {
  const f = channelFixture(t);
  const rename = f.operations.rename;
  f.operations.rename = (assetId, name) => {
    rename(assetId, name);
    if (name === f.primary) throw new Error('Response lost');
  };
  await promoteChannel(f.operations);
  assert.equal(f.asset(f.primary).digest, f.nextDigest(f.primary));
  assert.equal(f.remote.sha, f.source);
});

test('first publication recovers a draft and starter upload, then retries without changing bytes', async t => {
  const f = channelFixture(t, { first: true });
  const upload = f.operations.upload;
  f.operations.upload = file => {
    f.remote.state.assets.push({ id: 1000, name: basename(file), state: 'starter', size: 0 });
    throw new Error('Upload interrupted');
  };
  await assert.rejects(promoteChannel(f.operations), /Upload interrupted/);
  assert.equal(f.remote.state.draft, true);
  assert.equal(f.remote.sha, '');
  f.operations.upload = upload;
  await promoteChannel(f.operations);
  assert.equal(f.remote.state.draft, false);
  assert.equal(f.remote.sha, f.source);
  assert.ok(f.changes.some(([action, name]) => action === 'remove' && name.startsWith('stage-')));
  assert.equal(f.changes.filter(([action]) => action === 'create').length, 1);
  const priorAssets = structuredClone(f.remote.state.assets);
  await promoteChannel(f.operations);
  assert.deepEqual(f.remote.state.assets, priorAssets);
});
