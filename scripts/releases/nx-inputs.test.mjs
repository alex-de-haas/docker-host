import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildContext, projectNpm } from './context.mjs';

const workspace = 'apps/example';
const archive = { version: '1.0.0', resolved: 'https://registry.npmjs.org/example/-/example-1.0.0.tgz', integrity: 'sha512-example' };

test('root Nx tooling is absent from runtime projections while an explicit workspace dependency survives', () => {
  const pkg = { name: 'hosty', workspaces: [workspace], devDependencies: { formatter: '1.0.0' } };
  const lock = { lockfileVersion: 3, packages: { '': pkg, [workspace]: { name: 'example' }, 'node_modules/formatter': archive } };
  const reference = projectNpm(pkg, lock, [workspace]);
  const tooling = { ...pkg, devDependencies: { ...pkg.devDependencies, nx: '1.0.0', '@nx/js': '1.0.0', '@nx/dotnet': '1.0.0' } };
  const updated = structuredClone(lock);
  updated.packages[''] = tooling;
  updated.packages['node_modules/nx'] = archive;
  assert.deepEqual(projectNpm(tooling, updated, [workspace]), reference);
  updated.packages[workspace].dependencies = { nx: '1.0.0' };
  const explicit = projectNpm(tooling, updated, [workspace]);
  assert.deepEqual(explicit.lock.packages['node_modules/nx'], archive);
  assert.deepEqual(explicit.package.devDependencies, pkg.devDependencies);
});

test('release context ignores Nx configuration and cache while real files named project.json remain inputs', t => {
  const root = mkdtempSync(join(tmpdir(), 'hosty-nx-inputs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['app/fixture', '.nx/cache']) mkdirSync(join(root, dir), { recursive: true });
  const put = (path, contents) => writeFileSync(join(root, path), contents);
  put('app/manifest.json', '{}');
  put('app/fixture/project.json', '{"kind":"runtime"}');
  const recipe = { inputs: ['app', '.nx', 'nx.json'], dockerfile: 'app/manifest.json' };
  const paths = ['app/manifest.json', 'app/fixture/project.json'];
  const original = buildContext(root, recipe, { paths });
  put('app/project.json', JSON.stringify({ $schema: '../node_modules/nx/schemas/project-schema.json', targets: {} }));
  put('.nx/cache/result', 'bytes');
  put('nx.json', '{}');
  paths.push('app/project.json', '.nx/cache/result', 'nx.json');
  assert.equal(buildContext(root, recipe, { paths }).fingerprint, original.fingerprint);
  put('app/fixture/project.json', '{"kind":"changed"}');
  assert.notEqual(buildContext(root, recipe, { paths }).fingerprint, original.fingerprint);
});
