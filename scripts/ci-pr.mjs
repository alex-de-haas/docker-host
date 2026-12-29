import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const mandatoryJobs = ['changes', 'versions', 'docs', 'ci-policy'];
const runnerJobs = ['node', 'dotnet', 'native-aot', 'rust', 'cardputer', 'workflow'];
const localRoots = new Set(['.claude', '.claude-plugin', '.codex', '.vscode', 'assets', 'channels',
  'distribution', 'docs', 'skills']);
const repositoryFiles = new Set(['.dockerignore', '.editorconfig', '.gitattributes', '.gitignore',
  'AGENTS.md', 'CLAUDE.md', 'Directory.Build.props', 'Directory.Build.targets', 'LICENSE', 'NuGet.config',
  'README.md', 'distribution-apps.json', 'global.json', 'nx.json', 'package.json', 'package-lock.json']);
const require = createRequire(import.meta.url);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

function runNx(args, options = {}) {
  const manifest = require.resolve('nx/package.json');
  const cli = resolve(dirname(manifest), JSON.parse(readFileSync(manifest, 'utf8')).bin.nx);
  return execFileSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options,
  });
}

function commit(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('CI requires a full commit SHA.');
  return git('rev-parse', '--verify', sha + '^{commit}').trim();
}

export function changedPaths(base, head) {
  return git('diff', '--name-only', '--no-renames', '-z', base, head, '--').split('\0').filter(Boolean);
}

function workspaceRoots(pkg) {
  if (!Array.isArray(pkg.workspaces) || pkg.workspaces.some(path => typeof path !== 'string'
    || !/^[\w./-]+$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('expected an explicit list of npm workspace paths.');
  }
  return [...pkg.workspaces].sort();
}

const gitJson = (sha, path) => JSON.parse(git('show', sha + ':' + path));

export function requiredGroups(graph) {
  if (!graph.graph?.nodes || !graph.tasks?.tasks) throw new Error('Nx returned an invalid task graph.');
  const groups = Object.fromEntries(runnerJobs.map(job => [job, []]));
  for (const { target } of Object.values(graph.tasks.tasks)) {
    if (target.target !== 'pr') continue;
    const tags = graph.graph.nodes[target.project]?.data?.tags ?? [];
    const capabilities = runnerJobs.filter(job => tags.includes('pr:' + job));
    if (capabilities.length !== 1) throw new Error('PR target needs exactly one runner capability: ' + target.project);
    groups[capabilities[0]].push(target.project);
  }
  for (const projects of Object.values(groups)) projects.sort();
  return groups;
}

function unownedPaths(paths, base, graph) {
  const projects = Object.values(graph.graph.nodes).map(project => project.data);
  const roots = projects.map(project => project.root).filter(root => root !== '.');
  if (existsSync('package.json')) {
    try { roots.push(...workspaceRoots(gitJson(base, 'package.json'))); }
    catch { /* The active graph still checks ownership if the old manifest cannot be read. */ }
  }
  const declared = projects.flatMap(project => [
    ...Object.values(project.namedInputs ?? {}).flat(),
    ...Object.values(project.targets ?? {}).flatMap(target => target.inputs ?? []),
  ]);
  if (existsSync('nx.json')) declared.push(...Object.values(JSON.parse(readFileSync('nx.json', 'utf8')).namedInputs ?? {}).flat());
  const prefix = '{workspaceRoot}/';
  const filesets = declared.filter(input => typeof input === 'string' && input.startsWith(prefix)).map(input => input.slice(prefix.length));
  const match = filesets.length ? createRequire(require.resolve('nx/package.json'))('minimatch').minimatch : () => false;
  const existingTools = new Set(git('ls-tree', '-r', '-z', '--name-only', base, '--', 'scripts/').split('\0'));
  // A removed standalone Nx app no longer has a root in the active graph.
  // Limit base ownership to deleted files in the same project as its deleted descriptor.
  const deletedApps = new Set(git('diff', '--name-only', '--no-renames', '--diff-filter=D', '-z',
    base, 'HEAD', '--', 'apps/').split('\0'));
  return paths.filter(path => !repositoryFiles.has(path) && !localRoots.has(path.split('/')[0])
    && !(deletedApps.has(path) && deletedApps.has(path.split('/').slice(0, 2).join('/') + '/project.json'))
    && !roots.some(root => path.startsWith(root + '/'))
    && !filesets.some(pattern => match(path, pattern, { dot: true }))
    && !existingTools.has(path) && !path.startsWith('scripts/experiments/'));
}

export function affectedPlan(baseRevision, headRevision, nx = runNx) {
  const base = commit(baseRevision);
  const head = commit(headRevision);
  if (git('rev-parse', 'HEAD').trim() !== head) throw new Error('Nx must plan from the tested PR merge checkout.');
  const paths = changedPaths(base, head);
  const graph = JSON.parse(nx(['affected', '--target=pr', '--base=' + base, '--head=' + head, '--graph=stdout']));
  const groups = requiredGroups(graph);
  const unowned = unownedPaths(paths, base, graph);
  if (unowned.length) throw new Error('Changed paths without a CI project or repository owner: ' + unowned.map(path => JSON.stringify(path)).join(', '));
  return { base, head, paths, groups, tasks: Object.keys(graph.tasks.tasks).sort() };
}

export function gateErrors(groups, needs) {
  if (!groups || Object.keys(groups).length !== runnerJobs.length ||
      runnerJobs.some(job => !Array.isArray(groups[job]) || groups[job].some(project => typeof project !== 'string')))
    return ['Missing or invalid Nx execution plan.'];
  return [...mandatoryJobs, ...runnerJobs].flatMap(job => {
    const required = mandatoryJobs.includes(job) || groups[job].length > 0;
    const result = needs?.[job]?.result;
    if (result === 'success' || (!required && result === 'skipped')) return [];
    return [job + ' concluded ' + (result ?? 'without a result') + (required ? ' (required)' : '') + '.'];
  });
}

function recordPlan() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request' || event.pull_request?.base?.ref !== 'main') {
    throw new Error('CI plans GitHub pull request merge candidates targeting main.');
  }
  const plan = affectedPlan(event.pull_request.base.sha, process.env.GITHUB_SHA);
  const outputs = { groups: plan.groups, ...plan.groups };
  appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([name, value]) => name + '=' + JSON.stringify(value)).join('\n') + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Nx PR plan\n\nBase: `' + plan.base + '`\n\nSource: `' + plan.head +
      '`\n\n' + plan.paths.length + ' changed paths, ' + plan.tasks.length + ' selected tasks.\n\n' +
      plan.tasks.map(task => '- `' + task + '`').join('\n') + '\n');
  }
  console.log(JSON.stringify(plan, null, 2));
}

function runSelected() {
  const projects = JSON.parse(process.env.CI_PROJECTS ?? 'null');
  if (!Array.isArray(projects) || !projects.length || projects.some(project => !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(project))) {
    throw new Error('Expected the non-empty project list from the Nx planning job.');
  }
  runNx(['run-many', '--target=pr', '--projects=' + projects.join(','), '--parallel=' + (process.env.CI_PARALLEL || '2'),
    '--outputStyle=static-failures-only'], { stdio: 'inherit' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    switch (process.argv[2]) {
      case 'plan': recordPlan(); break;
      case 'run': runSelected(); break;
      case 'gate': {
        const errors = gateErrors(JSON.parse(process.env.CI_GROUPS || 'null'), JSON.parse(process.env.CI_NEEDS_JSON || 'null'));
        if (errors.length) throw new Error(errors.join('\n'));
        break;
      }
      default: throw new Error('Usage: node scripts/ci-pr.mjs plan|run|gate');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
