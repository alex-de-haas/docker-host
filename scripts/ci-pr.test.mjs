import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { affectedPlan, changedPaths, gateErrors, requiredGroups } from './ci-pr.mjs';

const planned = { node: ['app'], dotnet: [], 'native-aot': [], rust: [], cardputer: [], workflow: [] };
const results = Object.fromEntries(['changes', 'versions', 'docs', 'ci-policy', 'node'].map(job => [job, { result: 'success' }]));
for (const job of Object.keys(planned).filter(key => key !== 'node')) results[job] = { result: 'skipped' };

test('only a complete planned result can pass the required check', () => {
  assert.deepEqual(gateErrors(planned, results), []);
  for (const job of ['changes', 'versions', 'docs', 'ci-policy', 'node']) {
    for (const result of ['skipped', 'failure', 'cancelled', undefined]) {
      assert.match(gateErrors(planned, { ...results, [job]: { result } }).join('\n'), new RegExp(job));
    }
  }
  assert.notDeepEqual(gateErrors(null, results), []);
  assert.notDeepEqual(gateErrors(planned, { ...results, cardputer: { result: 'cancelled' } }), []);
});

test('a planned Rust project requires a successful Rust job', () => {
  const plan = { ...planned, rust: ['app-sdk-rust'] };
  for (const result of ['skipped', 'failure', 'cancelled', undefined]) {
    assert.match(gateErrors(plan, { ...results, rust: { result } }).join('\n'), /rust .*required/);
  }
  assert.deepEqual(gateErrors(plan, { ...results, rust: { result: 'success' } }), []);
});

test('grouped targets use exactly one capability and exclude task prerequisites', () => {
  function graph(tags) {
    return { graph: { nodes: { app: { data: { tags } } } }, tasks: { tasks: {
      'app:pr': { target: { project: 'app', target: 'pr' } },
      'shared:build': { target: { project: 'shared', target: 'build' } },
    } } };
  }
  assert.deepEqual(requiredGroups(graph(['pr:node'])), planned);
  for (const tags of [[], ['pr:node', 'pr:rust']]) {
    assert.throws(() => requiredGroups(graph(tags)), /one runner capability/);
  }
});

test('PR planning reports both sides of renames and rejects unowned changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'hosty-ci-pr-'));
  const previous = process.cwd();
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = message => {
    git('add', '.');
    git('-c', 'user.email=ci@example.invalid', '-c', 'user.name=CI fixture', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const graph = JSON.stringify({ graph: { nodes: {} }, tasks: { tasks: {} } });
  try {
    git('init', '-q');
    writeFileSync(join(root, 'README.md'), 'documentation');
    const app = join(root, 'apps', 'retired');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'project.json'), '{"name":"retired"}');
    writeFileSync(join(app, 'main.txt'), 'retired source');
    const base = commit('base');
    rmSync(app, { recursive: true });
    const removed = commit('remove standalone project');
    process.chdir(root);
    assert.deepEqual(affectedPlan(base, removed, () => graph).paths, ['apps/retired/main.txt', 'apps/retired/project.json']);
    mkdirSync(app);
    writeFileSync(join(app, 'new.txt'), 'no project');
    renameSync(join(root, 'README.md'), join(root, 'unowned name.txt'));
    for (const directory of ['scripts', 'shared']) {
      mkdirSync(join(root, directory));
      writeFileSync(join(root, directory, 'unowned.mjs'), 'export {};');
    }
    const head = commit('rename');
    assert.deepEqual(changedPaths(removed, head), ['README.md', 'apps/retired/new.txt', 'scripts/unowned.mjs', 'shared/unowned.mjs', 'unowned name.txt']);
    assert.throws(() => affectedPlan(base, head, () => graph), /apps\/retired\/new\.txt.*scripts\/unowned\.mjs.*shared\/unowned\.mjs.*unowned name\.txt/);
    assert.throws(() => affectedPlan(head, base, () => graph), /tested PR merge checkout/);
  } finally {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  }
});
