#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const core = 'apps/core/src/Haas.Hosty.Core/Haas.Hosty.Core.csproj';
const cli = 'apps/cli/src/Haas.Hosty.Cli/Haas.Hosty.Cli.csproj';
const coreTests = 'apps/core/tests/Haas.Hosty.Core.Tests/Haas.Hosty.Core.Tests.csproj';
const cliTests = 'apps/cli/tests/Haas.Hosty.Cli.Tests/Haas.Hosty.Cli.Tests.csproj';
const windowsFilter = 'FullyQualifiedName~CorePlatformFeedServiceTests|FullyQualifiedName~WindowsProcessControlTests|FullyQualifiedName~SourceSafety_ReviewedRemovalDeletesReadOnlyGitPacks|FullyQualifiedName~FullRemoval_|FullyQualifiedName~UninstalledAppCleanupHttpTests|FullyQualifiedName~StopAsync_OnWindowsKillsAdoptedJobDescendantAfterShellExited|FullyQualifiedName~CoreDevelopmentTests|FullyQualifiedName~ExplicitStop|FullyQualifiedName~SourceDocuments_ReferenceMetadataSupportsLfAndCrLf|FullyQualifiedName~WorkspaceGit_|FullyQualifiedName~WorkspaceDelete_|FullyQualifiedName~JsonStorageTests|FullyQualifiedName~NativeProcessEnvironmentTests|FullyQualifiedName~CoreEnvironmentLaunchTests|FullyQualifiedName~LocalCommandRuntimeAdapterTests.InjectEnvironment_';
export const suites = Object.freeze(['activation', 'dependencies', 'sessions', 'tasks', 'windows', 'storage-layout', 'transport', 'agent-providers', 'opus', 'documents', 'desktop', 'harness-local', 'feedback', 'shell', 'observability', 'skills', 'pull-requests']);
const usage = 'Usage: npm run test:integration -- <' + suites.join('|') + '> [--dry-run]\n'
  + 'Runs one explicitly selected local suite. Builds its fixtures first; no automatic retries.\n'
  + 'activation: .NET, Git, Python, Docker; isolated managed Core Return and recovery\n'
  + 'dependencies: .NET, Python, Docker; dependency startup in an isolated managed Core\n'
  + 'sessions: .NET, Git, Python, Docker; shared workspaces with isolated users and Harness\n'
  + 'pull-requests: .NET, Git, Python, Docker; installed PR reads and scoped streams in a managed Core\n'
  + 'tasks: .NET, Git, Python, Docker; task API, UI and scripted executor in a managed Core\n'
  + 'storage-layout: .NET, Git, Python, Docker; migrate an old app, check multi-group archives, cold restore and cleanup measurements\n'
  + 'windows: Windows and .NET; focused process, path and shared receipt tests\n'
  + 'transport: .NET, Python, Docker; isolated Core/container network checks\n'
  + 'observability: .NET, Git, Python, Docker; Core API counters, trace/log delivery and isolated Telemetry\n'
  + 'desktop: .NET, Git, Python, Docker; role-aware desktop and lifecycle in a managed Core\n'
  + 'documents: .NET, Git, Python, Docker; current docs, workspace progress and scoped events in a managed Core\n'
  + 'shell: .NET, Git, Python, Docker; isolated Shell identity and workspace inventory with browser review\n'
  + 'feedback: .NET, Git, Python, Node/npm, Docker; feedback intake, SDK browser capture and exact-prompt processing in a managed Core\n'
  + 'skills: .NET, Git, Python, Docker; selected Git imports and CLI exports in a managed Core\n'
  + 'harness-local: .NET, Git, Python, Node/npm, Docker; managed Core cached Local development startup and recovery\n'
  + 'agent-providers: .NET, Git, Python, Node/npm, Docker and OpenSSL on macOS/Linux; production Docker consumer, independent Local providers and public session recovery in a managed Core\n'
  + 'opus: Node 24 and uv; builds the app and runs pinned native OPUS-MT Big inference\n'
  + '--dry-run prints prerequisites and commands without running them.';

export function suitePlan(suite, { platform = process.platform, node = process.execPath, env = process.env } = {}) {
  if (!suites.includes(suite)) throw new Error('Unknown integration suite: ' + suite);
  if (suite === 'windows' && platform !== 'win32') throw new Error('The windows suite requires Windows; it cannot be verified on ' + platform + '.');
  const python = platform === 'win32' ? 'python' : 'python3';
  const command = (file, args, env = {}) => ({ file, args, env });
  const dotnet = command('dotnet', ['--version']);
  const docker = command('docker', ['info', '--format', '{{.ServerVersion}}']);
  const pythonCheck = command(python, ['--version']);
  const build = project => command('dotnet', ['build', project]);
  switch (suite) {
    case 'skills':
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli),
        command(python, ['scripts/check-workspace-activation.py', '.', 'skills', '--managed']),
      ] };
    case 'pull-requests':
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli), build('apps/core/tests/Haas.Hosty.PrAcceptance/Haas.Hosty.PrAcceptance.csproj'),
        command('docker', ['build', '-f', 'apps/harness/Dockerfile', '-t', 'hosty-harness-api-acceptance:local', '.']),
        command('docker', ['build', '-f', 'apps/shell/Dockerfile', '-t', 'hosty-shell-acceptance:local', '.']),
        command(python, ['scripts/check-workspace-activation.py', '.', 'pull-requests', '--managed', ...(process.env.HOSTY_ACCEPTANCE_HOLD_UI === '1' ? ['--hold-ui'] : [])]),
      ] };
    case 'observability':
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli),
        command('docker', ['build', '-f', 'apps/shell/Dockerfile', '-t', 'hosty-observability-shell:acceptance', '.']),
        command('docker', ['build', '-f', 'apps/telemetry-backend/Dockerfile', '-t', 'hosty-observability-backend:acceptance', '.']),
        command('docker', ['build', '-f', 'apps/telemetry-ui/Dockerfile', '-t', 'hosty-observability-ui:acceptance', '.']),
        command(python, ['scripts/check-workspace-activation.py', '.', 'observability', '--managed']),
      ] };
    case 'feedback':
    case 'harness-local':
    case 'agent-providers': {
      const image = suite === 'agent-providers' ? `hosty-harness-api-acceptance:${randomUUID()}` : null;
      const namedSpeech = suite === 'harness-local' && env.HOSTY_NAMED_SPEECH_ACCEPTANCE === '1';
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker,
        ...(image && ['linux', 'darwin'].includes(platform) ? [command('openssl', ['version'])] : []),
        command(node, ['--version']), command(node, ['-e', "require('node:child_process').execSync('npm --version', {stdio:'inherit'})"])], steps: [
        build(core), build(cli),
        ...(image ? [
          command(node, ['scripts/check-agent-provider-native.mjs']),
          command('docker', ['build', '-f', 'apps/harness/Dockerfile', '-t', image, '.']),
        ] : []),
        ...(namedSpeech ? [command('docker', ['build', '-f', 'apps/shell/Dockerfile', '-t', 'hosty-shell-acceptance:local', '.'])] : []),
        command(python, ['scripts/check-workspace-activation.py', '.', suite, '--managed'], image ? { HOSTY_AGENT_PROVIDERS_API_IMAGE: image } : {}),
        ...(image ? [
          command(python, ['scripts/check-workspace-activation.py', '.', 'agent-cutover', '--managed'], { HOSTY_AGENT_PROVIDERS_API_IMAGE: image }),
          command(python, ['scripts/check-workspace-activation.py', '.', 'codex-storage', '--managed']),
        ] : []),
      ] };
    }
    case 'activation':
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli),
        command(python, ['scripts/check-workspace-activation.py', '.', 'return', '--managed']),
        command(python, ['scripts/check-workspace-activation.py', '.', 'auto', '--managed']),
      ] };
    case 'dependencies':
      return { prerequisites: [dotnet, pythonCheck, docker], steps: [build(core), build(cli),
        command(python, ['scripts/check-dependency-startup.py', '.']),
      ] };
    case 'tasks':
    case 'sessions': {
      const tag = suite === 'tasks' ? randomUUID() : 'local';
      const image = `hosty-harness-api-acceptance:${tag}`;
      const imageEnvironment = suite === 'tasks' ? { HOSTY_TASKS_API_IMAGE: image } : {};
      const holdUi = suite === 'sessions' && process.env.HOSTY_ACCEPTANCE_HOLD_UI === '1';
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker,
        ...(suite === 'tasks' ? [command(node, ['--version']), command(node, ['-e', "require('node:child_process').execSync('npm --version', {stdio:'inherit'})"])] : [])], steps: [
        build(core), build(cli),
        command('docker', ['build', '-f', 'apps/harness/Dockerfile', '-t', image, '.']),
        ...(holdUi ? [command('docker', ['build', '-f', 'apps/shell/Dockerfile', '-t', 'hosty-shell-acceptance:local', '.'])] : []),
        command(python, ['scripts/check-workspace-activation.py', '.', suite, '--managed', ...(holdUi ? ['--hold-ui'] : [])], imageEnvironment),
      ] };
    }
    case 'storage-layout':
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli),
        command(python, ['scripts/check-workspace-activation.py', '.', 'storage-layout', '--managed']),
      ] };
    case 'windows':
      return { prerequisites: [dotnet, command('git', ['--version'])], steps: [
        command('dotnet', ['test', coreTests, '--filter', windowsFilter]),
        command('dotnet', ['test', cliTests, '--filter', 'FullyQualifiedName~SharedReceiptSharingTests']),
      ] };
    case 'documents': {
      const image = JSON.parse(readFileSync(new URL('../apps/documents/manifest.json', import.meta.url), 'utf8')).services[0].runtimes.docker.image;
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli), command('docker', ['build', '-f', 'apps/documents/Dockerfile', '-t', image.repository + ':' + image.tag, '.']),
        command(python, ['scripts/check-workspace-activation.py', '.', 'documents', '--managed']),
      ] };
    }
    case 'shell': {
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli),
        command('docker', ['build', '-f', 'apps/shell/Dockerfile', '-t', 'hosty-shell-acceptance:local', '.']),
        command(python, ['scripts/check-workspace-activation.py', '.', 'shell', '--managed']),
      ] };
    }
    case 'desktop': {
      const image = JSON.parse(readFileSync(new URL('../apps/desktop/manifest.json', import.meta.url), 'utf8')).services[0].runtimes.docker.image;
      return { prerequisites: [dotnet, command('git', ['--version']), pythonCheck, docker], steps: [
        build(core), build(cli), command('docker', ['build', '-f', 'apps/desktop/Dockerfile', '-t', image.repository + ':' + image.tag, '.']),
        command(python, ['scripts/check-workspace-activation.py', '.', 'desktop', '--managed']),
      ] };
    }
    case 'transport':
      return { prerequisites: [dotnet, pythonCheck, docker], steps: [build(core),
        command(python, ['scripts/check-docker-core-transport.py', 'apps/core/src/Haas.Hosty.Core/bin/Debug/net11.0/hosty-core.dll']),
      ] };
    case 'opus':
      return { prerequisites: [command(node, ['--version']), command('uv', ['--version'])], steps: [
        command(node, ['apps/opus/scripts/build.mjs']),
        command(node, ['--import', 'tsx', '--test', 'apps/opus/test/native.integration.ts'], { HOSTY_OPUS_INTEGRATION: '1' }),
      ] };
  }
}

function display(step) {
  return [...Object.entries(step.env).map(([key, value]) => key + '=' + value), step.file, ...step.args]
    .map(value => /[\s|{}]/.test(value) ? JSON.stringify(value) : value).join(' ');
}

export function main(args, { platform = process.platform, env = process.env, cwd = root,
  run = spawnSync, log = console.log } = {}) {
  if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0]))) { log(usage); return 0; }
  if (args.length > 2 || (args[1] && args[1] !== '--dry-run')) { log(usage); return 2; }
  let plan;
  try { plan = suitePlan(args[0], { platform, env }); }
  catch (error) { log(error.message); return 2; }
  const dryRun = args[1] === '--dry-run';
  if (!dryRun && env.GITHUB_ACTIONS === 'true') { log('Integration suites run locally, outside GitHub Actions.'); return 2; }
  log('Local integration: ' + args[0] + ' (' + platform + ')');
  for (const [label, steps] of [['Prerequisite', plan.prerequisites], ['Run', plan.steps]]) {
    for (const step of steps) {
      log(label + ': ' + display(step));
      if (dryRun) continue;
      const result = run(step.file, step.args, { cwd, env: { ...env, ...step.env }, stdio: 'inherit',
        ...(label === 'Prerequisite' ? { timeout: 30_000 } : {}) });
      if (result.error || result.signal || result.status !== 0) {
        log(label + ' failed: ' + (result.error?.message ?? result.signal ?? 'exit ' + result.status));
        return Number.isInteger(result.status) && result.status > 0 ? result.status : 1;
      }
    }
  }
  log(dryRun ? 'Preview only; no checks were executed.' : 'Selected local suite passed.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
