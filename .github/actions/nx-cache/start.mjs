import { execFileSync, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';

const secret = () => randomBytes(32).toString('hex');

async function start() {
  if (!process.env.ACTIONS_RUNTIME_TOKEN || !process.env.GITHUB_REPOSITORY_ID ||
      !(process.env.ACTIONS_RESULTS_URL || process.env.ACTIONS_CACHE_URL) ||
      process.env.ACTIONS_CACHE_MODE === 'none') return;

  const workspace = process.env.GITHUB_WORKSPACE;
  const lock = JSON.parse(await readFile(join(workspace, 'package-lock.json'), 'utf8'));
  const nxVersion = lock.packages['node_modules/nx']?.version;
  if (!nxVersion) return;
  const root = await mkdtemp(join(await realpath(process.env.RUNNER_TEMP), 'hosty-nx-cache-'));
  let child;
  let phase = 'preparing toolkit';
  try {
    const tools = join(root, 'toolkit');
    const archives = join(root, 'archives');
    await Promise.all([mkdir(tools), mkdir(archives)]);
    for (const name of ['package.json', 'package-lock.json', 'service.mjs', 'server.mjs', 'store.mjs']) {
      await copyFile(new URL(name, import.meta.url), join(tools, name));
    }
    // Install only integrity-locked toolkit dependencies, without lifecycle
    // scripts, outside the checkout and all release input projections.
    const args = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--workspaces=false', '--fetch-retries=0'];
    if (process.platform === 'win32') {
      execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd: tools, timeout: 60000, stdio: 'ignore' });
    } else {
      execFileSync('npm', args, { cwd: tools, timeout: 60000, stdio: 'ignore' });
    }
    phase = 'starting adapter';
    const token = secret();
    const shutdownToken = secret();
    console.log(`::add-mask::${token}`);
    console.log(`::add-mask::${shutdownToken}`);
    child = fork(join(tools, 'service.mjs'), [], {
      cwd: archives, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, GITHUB_WORKSPACE: archives, HOSTY_CACHE_TOKEN: token,
        HOSTY_CACHE_STOP: shutdownToken, HOSTY_NX_VERSION: nxVersion },
    });
    const signal = AbortSignal.timeout(10000);
    const [{ port }] = await Promise.race([
      once(child, 'message', { signal }),
      once(child, 'exit', { signal }).then(() => { throw new Error('Cache server stopped'); }),
    ]);
    phase = 'exporting environment';
    const url = `http://127.0.0.1:${port}`;
    await appendFile(process.env.GITHUB_STATE, `url=${url}\nshutdownToken=${shutdownToken}\nroot=${root}\n`);
    await appendFile(process.env.GITHUB_ENV,
      `NX_SELF_HOSTED_REMOTE_CACHE_SERVER=${url}\nNX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN=${token}\n`);
    child.disconnect();
    child.unref();
    console.log('Nx remote cache is available for this job.');
  } catch {
    child?.kill();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    console.log(`::warning::GitHub task cache unavailable while ${phase}. Nx will run locally.`);
  }
}

try {
  await start();
} catch {
  console.log('::warning::GitHub task cache unavailable. Nx will run locally.');
}
