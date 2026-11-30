/** Runs the pinned app-server on a disposable managed child's native home, before and after Core restore. */
import assert from 'node:assert/strict';
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';
import { CodexConnections } from '../src/connections.ts';
import { CodexLogin } from '../src/connections/codex-login.ts';
import { CodexHarnessAdapter } from '../src/adapter/codex.ts';

const [action, data, cache, session, origin, receipt, revision, edition] = process.argv.slice(2);
assert.equal(new URL(origin).hostname, '127.0.0.1');
const home = path.join(data, 'native-sessions', session);
const marketplace = path.join(path.dirname(receipt), 'fixture-marketplace-' + session);
const marketplacePath = path.join(marketplace, '.agents', 'plugins', 'marketplace.json');
const plugin = 'offline-only';
const pkg = path.join(marketplace, 'plugins', plugin);
const skillInstruction = 'For this installed fixture alone, reply with storage-skill-' + session + '.';
async function waitForModelInput(check) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const observations = await (await fetch(origin + '/observations')).json();
    for (const { encoding, body } of observations) {
      const bytes = Buffer.from(body, 'base64');
      const { input } = JSON.parse((encoding === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString('utf8'));
      if (check(input)) return;
    }
    await delay(35);
  }
  throw new Error('Expected input did not reach the isolated loopback model');
}
async function checkInstalled(client) {
  const { marketplaces } = await client.request('plugin/list', { cwds: [marketplace], marketplaceKinds: ['local'] });
  const entry = marketplaces.flatMap(market => market.plugins).find(item => item.id === 'offline-only@storage-fixture');
  assert.ok(entry?.installed && entry.enabled, 'Pinned Codex recognizes the installed, enabled local plugin');
}
const marker = 'retained-' + session;
const next = 'resumed-' + session;

if (action === 'seed') {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(path.join(home, 'config.toml'), [
    'model = "fixture-model"', 'model_provider = "fixture"', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
    '[model_providers.fixture]', 'name = "Local fixture"', 'wire_api = "responses"', 'base_url = "' + origin + '/v1"',
    'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n'));
  await mkdir(path.dirname(marketplacePath), { recursive: true });
  await mkdir(path.join(pkg, '.codex-plugin'), { recursive: true });
  await mkdir(path.join(pkg, 'skills', 'offline-fixture'), { recursive: true });
  await writeFile(path.join(pkg, '.codex-plugin', 'plugin.json'), JSON.stringify({
    name: plugin, version: '1.0.0', description: 'Local checkpoint fixture', skills: './skills',
  }));
  await writeFile(path.join(pkg, 'skills', 'offline-fixture', 'SKILL.md'),
    '---\nname: offline-fixture\ndescription: Identify the local checkpoint fixture.\n---\n# Offline fixture skill\n' + skillInstruction + '\n');
  await writeFile(marketplacePath, JSON.stringify({ name: 'storage-fixture', plugins: [{
    name: plugin, source: { source: 'local', path: './plugins/offline-only' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity',
  }] }));
  const seed = new CodexLogin(home);
  try {
    await seed.initialize();
    await seed.request('plugin/install', { marketplacePath, pluginName: plugin });
    await checkInstalled(seed);
    const { thread } = await seed.request('thread/start', { cwd: home, model: 'fixture-model', sandbox: 'read-only', approvalPolicy: 'never' });
    assert.ok(thread.id);
    await seed.request('thread/inject_items', { threadId: thread.id, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: marker }] }] });
    await writeFile(receipt, JSON.stringify({ threadId: thread.id }), { mode: 0o600 });
  } finally { await seed.closeAndWait(); }
} else if (['offline-skill', 'invoke-skill', 'refresh'].includes(action)) {
  const client = new CodexLogin(home);
  try {
    await client.initialize();
    if (action !== 'refresh') {
      await assert.rejects(access(marketplace), { code: 'ENOENT' });
      await assert.rejects(access(path.join(home, '.tmp', 'plugins')), { code: 'ENOENT' });
      const { data: entries } = await client.request('skills/list', { cwds: [home], forceReload: true });
      const installed = await realpath(path.join(home, 'plugins', 'cache', 'storage-fixture', plugin, '1.0.0', 'skills', 'offline-fixture', 'SKILL.md'));
      const skills = entries.flatMap(row => row.skills);
      const skill = skills.find(skill => skill.enabled && skill.path.endsWith(path.join('offline-fixture', 'SKILL.md')));
      assert.ok(skill, 'Fresh offline Codex must resolve the enabled installed plugin skill: ' + JSON.stringify(skills.filter(item => item.path.includes('offline')).map(item => ({name: item.name, enabled: item.enabled}))));
      assert.equal(await realpath(skill.path), installed, 'The native catalogue must point to the installed bundle');
      assert.match(await readFile(skill.path, 'utf8'), /Identify the local checkpoint fixture/);
      if (action === 'invoke-skill') {
        const prompt = 'Use the selected local skill for storage verification ' + session;
        const { thread } = await client.request('thread/start', { cwd: home, model: 'fixture-model', sandbox: 'read-only', approvalPolicy: 'never' });
        const { turn } = await client.request('turn/start', { threadId: thread.id, input: [
          { type: 'text', text: prompt }, { type: 'skill', name: skill.name, path: skill.path },
        ] });
        assert.ok(turn.id);
        // The marker exists only inside the installed SKILL.md body, outside its catalogue description and the user prompt.
        await waitForModelInput(input => {
          const text = JSON.stringify(input);
          return text.includes(prompt) && text.includes(skillInstruction);
        });
      }
    } else {
      assert.match(revision, /^[a-f0-9]{40}$/);
      assert.ok(edition === 'first' || edition === 'second');
      // Thread startup launches the real curated sync against the fixture's HTTP or Git transport.
      await client.request('thread/start', { cwd: home, model: 'fixture-model', sandbox: 'read-only', approvalPolicy: 'never' });
      const marker = path.join(home, '.tmp', 'plugins.sha');
      const until = Date.now() + 20000;
      while ((await readFile(marker, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; })).trim() !== revision) {
        assert.ok(Date.now() < until, 'Pinned Codex did not sync the changed marketplace revision');
        await delay(80);
      }
      assert.equal(await readFile(path.join(home, '.tmp', 'plugins', 'edition.txt'), 'utf8'), edition + ' revision\n');
    }
  } finally { await client.closeAndWait(); }
} else if (action === 'hold') {
  const { threadId } = JSON.parse(await readFile(receipt, 'utf8'));
  const client = new CodexLogin(home);
  try {
    await client.initialize();
    const result = await client.request('thread/read', { threadId, includeTurns: false });
    assert.equal(result.thread.id, threadId);
    await writeFile(receipt + '.holding', 'ready', { mode: 0o600 });
    // An old native probe has no current-generation lease. Keep the actual child alive through
    // provider startup, then close it cleanly when the Python fixture closes its input pipe.
    for await (const command of createInterface({ input: process.stdin })) {
      assert.equal(command, 'read');
      const recheck = await client.request('thread/read', { threadId, includeTurns: true });
      assert.equal(recheck.thread.id, threadId);
      await writeFile(receipt + '.readable', 'ready', { mode: 0o600 });
    }
  } finally { await client.closeAndWait(); }
} else if (action === 'resume') {
  const { threadId } = JSON.parse(await readFile(receipt, 'utf8'));
  const connections = new CodexConnections(data, cache, {});
  assert.equal(await connections.inspectNativeContext(session, threadId), 'available');
  const events = [];
  const run = new CodexHarnessAdapter({ dataDir: data, codexHome: home, isolated: true }).start({
    sessionId: session, cwd: home, nativeConfigHome: home, nativeHome: home, restrictedHost: true,
    model: 'fixture-model', reasoningEffort: 'low', requireNativeResume: true,
    resumeHarnessSessionId: threadId, onEvent: event => events.push(event),
  });
  try {
    run.send(next);
    await waitForModelInput(input => {
      const text = JSON.stringify(input);
      return text.includes(marker) && text.includes(next);
    });
    assert.ok(events.some(event => event.type === 'harness_session' && event.harnessSessionId === threadId), 'The original thread resumed');
  } finally { await run.stopAndWait(); }
} else {
  throw Error('Unexpected native storage fixture action');
}
