import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const manifest = path => readFile(path, 'utf8').then(JSON.parse);

// Keep CI target definitions outside the independently versioned npm SDK package.
const sdkInputs = ['nodeTask', '^default', '{workspaceRoot}/scripts/nx-workspace-inputs.mjs'];
const sdkProject = {
  tags: ['pr:node'],
  targets: {
    test: {
      executor: 'nx:run-script',
      options: { script: 'test' },
      cache: true,
      inputs: sdkInputs,
      outputs: [],
    },
    build: {
      executor: 'nx:run-script',
      options: { script: 'build' },
      cache: true,
      inputs: sdkInputs,
      outputs: ['{projectRoot}/dist'],
    },
    'verify-overlay': {
      command: 'node packages/app-sdk/scripts/check-overlay-upgrade.mjs',
      cache: false,
      inputs: sdkInputs,
      dependsOn: ['build'],
    },
    pr: {
      executor: 'nx:noop',
      cache: false,
      inputs: sdkInputs,
      dependsOn: ['test', 'verify-overlay'],
    },
  },
};

function workspaceDependencies(pkg, localPackages) {
  const others = new Set();
  const visited = new Set();
  function visit(current, development) {
    if (visited.has(current.name)) return;
    visited.add(current.name);
    const dependencies = { ...current.dependencies, ...current.optionalDependencies,
      ...current.peerDependencies, ...(development ? current.devDependencies : {}) };
    for (const name of Object.keys(dependencies)) {
      if (localPackages.has(name)) visit(localPackages.get(name), false);
      else others.add(name);
    }
  }
  visit(pkg, true);
  return [...others].sort();
}

// Nx selectors and result hashes share the actual npm inputs from each workspace.
export const createNodes = ['**/package.json', async (files, _options, { workspaceRoot }) => {
  const root = await manifest(join(workspaceRoot, 'package.json'));
  if (!Array.isArray(root.workspaces) || root.workspaces.some(path => typeof path !== 'string'
      || !/^[\w./-]+$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('Declare npm workspaces as repository-relative directories for Nx input discovery.');
  }
  const packages = await Promise.all(root.workspaces.map(async directory => ({
    directory, pkg: await manifest(join(workspaceRoot, directory, 'package.json')),
  })));
  const byName = new Map(packages.map(({ pkg }) => [pkg.name, pkg]));
  const fileSet = new Set(files);
  return packages.filter(({ directory }) => fileSet.has(directory + '/package.json')).map(({ directory, pkg }) => [
    directory + '/package.json',
    { projects: { [directory]: {
      root: directory,
      namedInputs: { workspaceNpm: [{ externalDependencies: workspaceDependencies(pkg, byName) }] },
      ...(directory === 'packages/app-sdk' ? sdkProject : {}),
    } } },
  ]);
}];
