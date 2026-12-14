import { test } from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { zstdDecompressSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexConnections } from '../src/connections.ts';
import { CodexHarnessAdapter } from '../src/adapter/codex.ts';
import { CodexLogin } from '../src/connections/codex-login.ts';
import { CodexNativeCustody } from '../src/connections/native-custody.ts';
import { bootIdentity, readBootIdentity } from '../src/connections/boot-identity.ts';
import { TrackedNativeProcesses } from '@hosty/agent-provider-runtime/native';
import { trackedAdapter } from '@hosty/agent-provider-runtime/tracked-adapter';
import { checkContextProtocol } from './codex-context-native.mjs';
import { checkPredictionProtocol } from './codex-prediction-native.mjs';

const installed = process.env.HOSTY_TEST_PROVIDER_INSTALLED_CLI === '1';
test(`${installed ? 'installed' : 'injected fake'} Codex metadata/context/prediction controls submit no model turn`, { timeout: 60000 }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'provider-controls-'));
  const previous = process.env.HOSTY_HARNESS_CODEX_COMMAND;
  let client;
  try {
    if (!installed) process.env.HOSTY_HARNESS_CODEX_COMMAND = fileURLToPath(new URL('./fake-codex-native-controls.mjs', import.meta.url));
    client = new CodexLogin(home); await client.initialize();
    const models = (await client.request('model/list', { limit: 100, includeHidden: false })).data;
    assert.ok(Array.isArray(models));
    if (installed) {
      const astra = models.find(model => model.model === 'gpt-6.3-astra');
      assert.ok(astra?.supportedReasoningEfforts.some(option => option.reasoningEffort === 'high'),
        'The pinned client exposes GPT-6.3-Astra and its reasoning controls in a clean home');
    }
    assert.equal(await client.request('account/rateLimits/read', {}).then(() => 'unexpected', () => 'unavailable'), 'unavailable');
    await client.closeAndWait(); client = undefined;
    await checkPredictionProtocol(home, { fake: !installed });
    await checkContextProtocol(home, { fake: !installed });
    if (!installed) {
      const methods = (await readFile(path.join(home, 'native-control-methods.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).method);
      assert.ok(methods.includes('model/list')); assert.ok(methods.includes('thread/prediction/request'));
      assert.equal(methods.some(method => method === 'turn/start' || method.startsWith('account/login')), false);
    }
  } finally {
    await client?.closeAndWait(); await rm(home, { recursive: true, force: true });
    if (previous === undefined) delete process.env.HOSTY_HARNESS_CODEX_COMMAND; else process.env.HOSTY_HARNESS_CODEX_COMMAND = previous;
  }
});


test('installed Codex resumes the exact persisted thread and supplies its retained input to a local model fixture', { skip: !installed, timeout: 20000 }, async () => {
  const data = await mkdtemp(path.join(os.tmpdir(), 'provider-resume-')), sessionId = randomUUID();
  const home = path.join(data, 'native-sessions', sessionId);
  const cache = await mkdtemp(path.join(os.tmpdir(), 'provider-resume-cache-'));
  const marker = 'retained-' + randomUUID(), next = 'new-' + randomUUID();
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (req.method === 'POST' && req.url?.endsWith('/responses')) {
      const body = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes;
      requests.push(JSON.parse(body.toString()));
    }
    // The local fixture observes the real native model payload; no inference or model account is needed.
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'End of local fixture.' } }));
  });
  let seed, resumed;
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const connections = new CodexConnections(data, cache, {});
    const managedHome = await connections.nativeStorage.prepare(sessionId, true);
    const discovery = path.join(managedHome, 'cache', 'remote_plugin_catalog');
    const legacy = path.join(managedHome, 'cache', 'codex_apps_tools');
    await rm(legacy, { force: true });
    await mkdir(legacy);
    await writeFile(path.join(legacy, 'catalog.json'), 'legacy discovery payload');
    const legacyIdentity = await lstat(legacy, { bigint: true });
    const port = server.address().port;
    await writeFile(path.join(home, 'config.toml'), [
      'model = "fixture-model"', 'model_provider = "fixture"', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
      '[model_providers.fixture]', 'name = "Local fixture"', 'wire_api = "responses"',
      'base_url = "http://127.0.0.1:' + port + '/v1"', 'request_max_retries = 0', 'stream_max_retries = 0',
    ].join('\n'));
    seed = new CodexLogin(home); await seed.initialize();
    const started = await seed.request('thread/start', { cwd: home, model: 'fixture-model', sandbox: 'read-only', approvalPolicy: 'never' });
    const id = started.thread.id;
    await seed.request('thread/inject_items', { threadId: id, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: marker }] }] });
    assert.equal(await connections.inspectNativeContext(sessionId, id), 'available');
    await connections.nativeStorage.prepare(sessionId, true);
    assert.equal((await lstat(legacy, { bigint: true })).ino, legacyIdentity.ino);
    assert.equal(await readFile(path.join(legacy, 'catalog.json'), 'utf8'), 'legacy discovery payload');
    await seed.closeAndWait(); seed = undefined;
    await writeFile(path.join(discovery, 'fixture.json'), 'rebuildable discovery payload');
    assert.equal(await readFile(path.join(cache, 'codex-native-sessions', sessionId, 'remote_plugin_catalog', 'fixture.json'), 'utf8'), 'rebuildable discovery payload');
    // The archive omits the cache links and recovery may have no surviving cache.
    const nestedCache = path.join(home, 'cache');
    for (const entry of await readdir(nestedCache, { withFileTypes: true }))
      if (entry.isSymbolicLink()) await rm(path.join(nestedCache, entry.name));
    await rm(cache, { recursive: true, force: true });
    const restored = new CodexConnections(data, cache, {});
    assert.equal(await restored.inspectNativeContext(sessionId, id), 'available');
    assert.ok((await lstat(discovery)).isSymbolicLink());
    assert.ok((await lstat(legacy)).isDirectory());
    assert.equal(await readFile(path.join(legacy, 'catalog.json'), 'utf8'), 'legacy discovery payload');
    assert.equal(await restored.inspectNativeContext(sessionId, randomUUID()), 'missing');
    const events = [];
    const baseAdapter = new CodexHarnessAdapter({ dataDir: data, codexHome: home, isolated: true });
    // The existing restricted adapter does not expose a command tool or approve escalation.
    // Track its real pinned app-server with the same exit evidence and reader receipt used by the provider.
    const supportsProcessFixture = process.platform === 'linux' || process.platform === 'darwin';
    const scope = supportsProcessFixture ? await TrackedNativeProcesses.create(data, randomUUID(), randomUUID(), undefined, true) : undefined;
    const retainedReader = scope && await restored.nativeCustody.acquireReader(sessionId);
    const adapter = scope ? trackedAdapter(baseAdapter, scope, retainedReader.finish, true) : baseAdapter;
    resumed = adapter.start({
      sessionId, cwd: home, nativeConfigHome: home, nativeHome: home, restrictedHost: true, model: 'fixture-model', reasoningEffort: 'low', requireNativeResume: true,
      resumeHarnessSessionId: id, onEvent: event => events.push(event),
    });
    resumed.send(next);
    const deadline = Date.now() + 8000;
    while (!requests.length && !events.some(e => e.type === 'error') && Date.now() < deadline) await delay(25);
    assert.ok(events.some(e => e.type === 'harness_session' && e.harnessSessionId === id), 'exact native session resumed');
    const toolNames = requests.flatMap(request => (request.tools ?? []).flatMap(tool =>
      [tool.name ?? tool.type, ...(tool.tools ?? []).map(member => member.name)]));
    assert.ok(toolNames.length, 'inspected the actual restricted tool catalog sent to the model');
    assert.ok(!toolNames.some(name => /^(exec_command|write_stdin|shell|local_shell|computer|computer_use|spawn_agent|node_repl|code_mode)$/.test(name)),
      'The restricted catalog contains an unrestricted native tool: ' + toolNames.join(', '));
    assert.ok(requests.some(r => JSON.stringify(r.input).includes(marker) && JSON.stringify(r.input).includes(next)), 'both saved and new input reached local model');
    if (scope) {
      assert.equal((await restored.nativeCustody.withExclusive(sessionId, async () => null)).acquired, false, 'active app-server owns native home');
      await resumed.stopAndWait(); resumed = undefined;
      const closedAt = Date.now() + 5000;
      for (;;) {
        const done = await restored.nativeCustody.withExclusive(sessionId, async () => null);
        if (done.acquired) break;
        assert.ok(Date.now() < closedAt, 'real confirmed exit clears the current-boot reader');
        await delay(30);
      }
      assert.deepEqual(await scope.evidence().then(evidence => [evidence.stopped, evidence.allClosed, evidence.spawnCount]), [true, true, 1]);
      const currentBoot = await readBootIdentity(data);
      if (process.platform === 'linux') assert.ok(currentBoot, 'Linux container supplied a real current boot UUID');
      if (currentBoot) {
        const previousBoot = new CodexNativeCustody(data, async () => bootIdentity(process.platform, randomUUID()));
        await (await previousBoot.acquireReader(sessionId)).finish(false);
        assert.equal((await previousBoot.withExclusive(sessionId, async () => null)).acquired, false, 'ambiguous same-boot receipt prevents mutation');
      }
      const localBundle = path.join(home, 'plugins', 'cache', 'only-local', 'package.json');
      await mkdir(path.dirname(localBundle), { recursive: true });
      await writeFile(localBundle, 'fixture local package');
      const config = await readFile(path.join(home, 'config.toml'), 'utf8');
      const target = { sessionId, nativeId: id, bindings: [] };
      const reviewed = await restored.eraseNativeContext(target, 'preview');
      assert.ok(reviewed.files > 0 && reviewed.bytes > 0, 'closed native context is eligible after previous-boot receipts are re-evaluated');
      assert.equal((await restored.eraseNativeContext(target, 'apply', reviewed.identity)).files, reviewed.files);
      assert.equal(await restored.inspectNativeContext(sessionId, id), 'missing');
      assert.equal(await readFile(path.join(home, 'config.toml'), 'utf8'), config);
      assert.equal(await readFile(localBundle, 'utf8'), 'fixture local package');
    }
  } finally {
    await seed?.closeAndWait(); await resumed?.stopAndWait();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
    await rm(cache, { recursive: true, force: true });
  }
});
