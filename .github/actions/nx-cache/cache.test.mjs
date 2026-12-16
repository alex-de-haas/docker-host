import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCacheServer } from './server.mjs';
import { actionsStore, canWrite } from './store.mjs';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'nx-cache-test-'));
  const storage = new Map();
  const store = {
    async restore(hash, name) {
      if (!storage.has(hash)) return false;
      await writeFile(join(directory, name), storage.get(hash));
      return true;
    },
    async save(hash, name) {
      if (storage.has(hash)) return 409;
      storage.set(hash, await readFile(join(directory, name)));
      return 200;
    },
  };
  const server = createCacheServer({ store, token: 'test-secret', shutdownToken: 'stop-secret', directory, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  function request(method, path, body, token = 'test-secret') {
    return fetch(url + path, { method, headers: { authorization: `Bearer ${token}` }, body });
  }
  return { request, storage, url };
}

test('Nx cache streams exact immutable binary archives over authenticated loopback', async t => {
  const { request } = await fixture(t);
  const bytes = Buffer.from([7, 0, 29, 13, 255]);
  const path = '/v1/cache/12345';
  assert.equal((await request('GET', path)).status, 404);
  assert.equal((await request('PUT', path, bytes, 'other')).status, 401);
  assert.equal((await request('PUT', path, bytes)).status, 200);
  assert.equal((await request('PUT', path, Buffer.from('second'))).status, 409);
  const restored = await request('GET', path);
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
  assert.equal((await request('GET', '/v1/cache/other')).status, 404);
  assert.equal((await request('POST', '/shutdown')).status, 401);
});

test('read-only, oversized and unavailable cache operations use Nx miss/decline semantics', async t => {
  const unavailable = () => { throw new Error('backend unavailable'); };
  const { request, url } = await fixture(t, { store: { restore: unavailable, save: unavailable } });
  const oversized = httpRequest(url + '/v1/cache/x', { method: 'PUT', headers: {
    'content-length': 256 * 1024 * 1024 + 1, authorization: 'Bearer test-secret',
  } });
  const reply = once(oversized, 'response');
  oversized.end();
  assert.equal((await reply)[0].statusCode, 403);
  assert.equal((await request('GET', '/v1/cache/a')).status, 404);
  assert.equal((await request('PUT', '/v1/cache/a', Buffer.from('ok'))).status, 403);
  const ro = await fixture(t, { writable: false });
  assert.equal((await ro.request('PUT', '/v1/cache/a', Buffer.from('ok'))).status, 403);
});

test('a cancelled upload cannot enter the cache', async t => {
  const { url, request, storage } = await fixture(t);
  const partial = httpRequest(url + '/v1/cache/x', { method: 'PUT', headers: {
    authorization: 'Bearer test-secret', 'content-length': 10, expect: '100-continue',
  } });
  partial.on('error', () => {});
  const accepted = once(partial, 'continue');
  partial.flushHeaders();
  await accepted;
  await new Promise(resolve => partial.write('abc', resolve));
  partial.destroy();
  await request('POST', '/shutdown', undefined, 'stop-secret');
  assert.equal(storage.size, 0);
});

test('a stalled backend declines within budget and discards a late reply', async t => {
  const recover = Promise.withResolvers();
  const { request } = await fixture(t, { backendTimeoutMs: 30, store: {
    async restore() { await recover.promise; return false; },
    async save() { await recover.promise; return 200; },
  } });
  try {
    const [download, upload] = await Promise.all([
      request('GET', '/v1/cache/x'), request('PUT', '/v1/cache/y', Buffer.from('ok')),
    ]);
    assert.equal(download.status, 404);
    assert.equal(upload.status, 403);
  } finally {
    recover.resolve();
  }
  assert.equal((await request('POST', '/shutdown', undefined, 'stop-secret')).status, 200);
});

test('toolkit primary keys are exact, scoped and stable across runner directories', async () => {
  const settings = { repoId: '306', nxVersion: '24.1.1', platform: 'linux', arch: 'x64', nodeVersion: 'v24' };
  const saves = new Set();
  const toolkit = {
    async saveCache(paths, key) {
      assert.deepEqual(paths, ['file.nx-archive']);
      if (saves.has(key)) return -1;
      saves.add(key);
      return 1;
    },
    async restoreCache(paths, key, fallbacks) {
      assert.deepEqual(fallbacks, []);
      return saves.has(key) ? key : key + '-partial';
    },
  };
  const store = actionsStore(toolkit, settings);
  assert.equal(await store.save('a', 'file.nx-archive'), 200);
  assert.equal(await store.restore('a', 'file.nx-archive'), true);
  assert.equal(await store.restore('b', 'file.nx-archive'), false);
  assert.equal(await store.save('a', 'file.nx-archive'), 409);
  for (const field of Object.keys(settings)) {
    assert.equal(await actionsStore(toolkit, { ...settings, [field]: 'other' }).restore('a', 'file.nx-archive'), false);
  }
});

test('only the protected push or a PR merge ref can write, subject to runner cache mode', () => {
  const env = (event, ref, mode) => ({ GITHUB_EVENT_NAME: event, GITHUB_REF: ref, ACTIONS_CACHE_MODE: mode });
  assert.equal(canWrite(env('pull_request', 'refs/pull/42/merge', 'write')), true);
  assert.equal(canWrite({ ...env('push', 'refs/heads/main', 'write'), GITHUB_REF_PROTECTED: 'true' }), true);
  assert.equal(canWrite(env('push', 'refs/heads/main', 'write')), false);
  assert.equal(canWrite(env('pull_request', 'refs/pull/42/merge', 'read')), false);
  assert.equal(canWrite(env('pull_request_target', 'refs/heads/main', 'write')), false);
  assert.equal(canWrite(env('push', 'refs/heads/topic', 'write')), false);
});

test('pinned Nx restores a deleted output on a separate local cache and executes on outage', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdir, symlink } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const root = await mkdtemp(join(tmpdir(), 'hosty-nx-client-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const modules = fileURLToPath(new URL('../../../node_modules/', import.meta.url));
  await symlink(modules, join(workspace, 'node_modules'), 'junction');
  const write = (name, value) => writeFile(join(workspace, name), value);
  await write('package.json', JSON.stringify({ name: 'cache-fixture', private: true }));
  await write('nx.json', JSON.stringify({ neverConnectToCloud: true }));
  await write('project.json', JSON.stringify({
    name: 'cache-fixture',
    targets: { build: {
      command: 'node build.mjs', cache: true, inputs: ['{projectRoot}/input.txt', '{projectRoot}/build.mjs'],
      outputs: ['{projectRoot}/dist'],
    } },
  }));
  await write('input.txt', 'first');
  await write('build.mjs', [
    "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "const input = readFileSync('input.txt', 'utf8');",
    "appendFileSync(process.env.TEST_EXECUTIONS, input + '\\n');",
    "if (input === 'fail') process.exit(1);",
    "mkdirSync('dist', { recursive: true });",
    "writeFileSync('dist/output', input);",
  ].join('\n'));
  const { url, storage } = await fixture(t);
  const run = async (label, serverUrl) => promisify(execFile)(process.execPath, [
    join(modules, 'nx/dist/bin/nx.js'), 'run', 'cache-fixture:build', '--outputStyle=static',
  ], {
    cwd: workspace, timeout: 60000,
    env: { ...process.env, CI: 'true', NX_DAEMON: 'false', NX_ISOLATE_PLUGINS: 'false',
      NX_CACHE_DIRECTORY: join(root, label, 'cache'), NX_WORKSPACE_DATA_DIRECTORY: join(root, label, 'data'),
      NX_NATIVE_FILE_CACHE_DIRECTORY: join(root, 'native'),
      NX_SELF_HOSTED_REMOTE_CACHE_SERVER: serverUrl, NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN: 'test-secret',
      TEST_EXECUTIONS: join(root, 'executions') },
  });
  await run('cold', url);
  assert.equal(storage.size, 1, 'the real Nx client uploaded its task archive');
  await rm(join(workspace, 'dist'), { recursive: true });
  await run('warm', url);
  assert.equal(await readFile(join(workspace, 'dist/output'), 'utf8'), 'first');
  assert.equal(await readFile(join(root, 'executions'), 'utf8'), 'first\n');
  await write('input.txt', 'updated');
  await run('changed', url);
  assert.equal(await readFile(join(workspace, 'dist/output'), 'utf8'), 'updated');
  const rejected = () => { throw new Error('test outage'); };
  const failedBackend = await fixture(t, { store: { save: rejected, restore: rejected } });
  await write('input.txt', 'outage');
  await run('outage', failedBackend.url);
  await write('input.txt', 'fail');
  await assert.rejects(run('failing', failedBackend.url), { code: 1 });
  assert.equal(await readFile(join(root, 'executions'), 'utf8'), 'first\nupdated\noutage\nfail\n');
});

test('post-job shutdown waits for an in-flight save and reports transferred bytes', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { request } = await fixture(t, { store: {
    async save() { started.resolve(); await finish.promise; return 200; },
  } });
  const put = request('PUT', '/v1/cache/x', Buffer.from('archive'));
  await started.promise;
  const shutdown = request('POST', '/shutdown', undefined, 'stop-secret');
  finish.resolve();
  assert.equal((await put).status, 200);
  const metrics = await (await shutdown).json();
  assert.equal(metrics.uploads, 1);
  assert.equal(metrics.bytesUploaded, 7);
});
