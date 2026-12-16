import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { firmwareFiles, verifyCardputer } from '../../.github/actions/ci-validation-gate/verify-cardputer.mjs';

const workflow = '.github/workflows/cardputer-release.yml';
const channel = 'cardputer-dev';
const assets = [...firmwareFiles, 'SHA256SUMS', 'verification.json'];
const hexCommit = /^[0-9a-f]{40}$/;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const gh = (...args) => execFileSync('gh', args, { stdio: 'inherit' });

export function firmwareId(source, cwd = process.cwd()) {
  if (!hexCommit.test(source)) throw new Error('Expected the full build commit.');
  const tree = execFileSync('git', ['ls-tree', '-r', '-z', source, '--', 'apps/shell-cardputer',
    workflow, 'scripts/releases/firmware.mjs', 'scripts/releases/source.mjs',
    '.github/actions/ci-validation-gate/prepare-cardputer.mjs',
    '.github/actions/ci-validation-gate/verify-cardputer.mjs'], { cwd });
  // Only the release target contributes to the firmware recipe. PR-only checks and
  // contributor instructions can change independently of the retained binaries.
  const projectPath = 'apps/shell-cardputer/project.json';
  const project = JSON.parse(execFileSync('git', ['show', source + ':' + projectPath], { cwd, encoding: 'utf8' }));
  if (!project.targets?.build) throw new Error('Missing firmware release build target.');
  const entries = tree.toString('utf8').split('\0').filter(line => line
    && !line.endsWith('\tapps/shell-cardputer/project.json')
    && !line.endsWith('\tapps/shell-cardputer/README.md'));
  if (!entries.some(line => line.includes('\tapps/shell-cardputer/main/'))) throw new Error('Missing firmware sources.');
  return createHash('sha256').update(entries.join('\0')).update('\0').update(JSON.stringify(project.targets.build)).digest('hex');
}

export function candidateTag(id) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Expected a 64-character firmware release ID.');
  return 'cardputer-build-' + id;
}

export async function findRelease(tag, { includeDrafts = false, request = fetch, env = process.env } = {}) {
  const base = new URL('/repos/' + env.GITHUB_REPOSITORY + '/releases', env.GITHUB_API_URL);
  const headers = { authorization: 'Bearer ' + env.GH_TOKEN, accept: 'application/vnd.github+json' };
  const lookup = await request(base + '/tags/' + encodeURIComponent(tag), { headers });
  if (lookup.ok) return lookup.json();
  if (lookup.status !== 404) throw new Error('Release lookup failed: HTTP ' + lookup.status);
  if (!includeDrafts) return null;
  // Drafts can be absent from the by-tag endpoint. Only writers need this recovery path.
  for (let page = 1; ; page++) {
    const response = await request(base + '?per_page=100&page=' + page, { headers });
    if (!response.ok) throw new Error('Draft lookup failed: HTTP ' + response.status);
    const records = await response.json();
    const record = records.find(item => item.tag_name === tag);
    if (record) return record;
    if (records.length < 100) return null;
  }
}

export function completeRelease(record) {
  if (!record || record.draft) return false;
  const present = new Set(record.assets.filter(asset => asset.state === 'uploaded' && asset.size > 0).map(asset => asset.name));
  if (!assets.every(name => present.has(name))) throw new Error('Retained firmware release has incomplete assets.');
  return true;
}

async function inspect(source) {
  const id = firmwareId(source);
  const build = !completeRelease(await findRelease(candidateTag(id)));
  appendFileSync(process.env.GITHUB_OUTPUT, 'release-id=' + id + '\nbuild=' + build + '\n');
}

async function retain(source, id, directory) {
  if (firmwareId(source) !== id || git('rev-parse', 'HEAD') !== source) throw new Error('Firmware build identity changed.');
  const tag = candidateTag(id);
  const previous = await findRelease(tag, { includeDrafts: true });
  if (completeRelease(previous)) return;
  // A retry can finish an interrupted draft. Published candidates are never overwritten.
  if (previous) gh('release', 'edit', tag, '--target', source);
  else gh('release', 'create', tag, '--target', source, '--draft', '--prerelease', '--latest=false',
    '--title', 'Cardputer firmware ' + id, '--notes', 'Retained firmware for manual promotion from ' + source + '.');
  gh('release', 'upload', tag, ...assets.map(name => join(directory, name)), '--clobber');
  gh('release', 'edit', tag, '--draft=false', '--latest=false');
  if (!completeRelease(await findRelease(tag))) throw new Error('Firmware release was not finalized.');
}

export function checkDestination(current, expected, target) {
  if (expected !== 'first' && !hexCommit.test(expected)) throw new Error('Expected the current channel commit or first.');
  if (current !== target && current !== (expected === 'first' ? '' : expected)) {
    throw new Error('The rolling channel changed since the operator selected the release.');
  }
}

const rollingFiles = [...firmwareFiles.slice(1), 'SHA256SUMS', firmwareFiles[0]];
const assetNamed = (release, name) => release?.assets.find(asset => asset.name === name);

function matches(asset, file) {
  return asset?.state === 'uploaded' && asset.size === file.size && asset.digest === file.digest;
}

async function replaceChannelAsset(file, { lookup, rename }) {
  const release = await lookup();
  const current = assetNamed(release, file.name);
  if (matches(current, file)) return;
  const staged = assetNamed(release, file.staged);
  if (!matches(staged, file)) throw new Error('Missing verified staged OTA asset: ' + file.name);
  if (current && assetNamed(release, file.backup)) throw new Error('Conflicting OTA backup: ' + file.name);
  try {
    if (current) await rename(current.id, file.backup);
    await rename(staged.id, file.name);
  } catch (error) {
    // A rename can succeed even when GitHub's response is lost. Inspect names before
    // trying to restore the previous asset, and keep that asset's bytes throughout.
    try {
      const after = await lookup();
      const active = assetNamed(after, file.name);
      if (matches(active, file)) return;
      const backup = assetNamed(after, file.backup);
      if (!active && backup) await rename(backup.id, file.name);
    } catch (rollback) {
      throw new AggregateError([error, rollback], 'Could not restore the previous OTA asset name: ' + file.name);
    }
    throw error;
  }
}

export async function promoteChannel({ id, expected, source, directory, readTag, lease,
  lookup, create, upload, rename, remove, finish }) {
  candidateTag(id);
  if (!hexCommit.test(source)) throw new Error('Expected the full build commit.');
  checkDestination(await readTag(), expected, source);
  const files = rollingFiles.map(name => {
    const bytes = readFileSync(join(directory, name));
    return { name, staged: 'stage-' + id + '-' + name, backup: 'backup-' + id + '-' + name,
      size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
  });

  if (!await lookup()) await create();
  for (const file of files) {
    const release = await lookup();
    if (matches(assetNamed(release, file.name), file)) continue;
    const staged = assetNamed(release, file.staged);
    // GitHub can leave a zero-byte starter asset after a failed upload.
    if (staged?.state === 'starter' && staged.size === 0) await remove(staged.id);
    else if (staged) {
      if (!matches(staged, file)) throw new Error('Staged OTA asset differs from the verified bytes: ' + file.name);
      continue;
    }
    const local = join(directory, file.staged);
    copyFileSync(join(directory, file.name), local);
    await upload(local);
    if (!matches(assetNamed(await lookup(), file.staged), file)) {
      throw new Error('Upload did not retain the verified staged OTA asset: ' + file.name);
    }
  }

  const current = await readTag();
  checkDestination(current, expected, source);
  await lease(current);
  for (const file of files) await replaceChannelAsset(file, { lookup, rename });
  const activated = await lookup();
  if (files.some(file => !matches(assetNamed(activated, file.name), file))) {
    throw new Error('The rolling OTA release does not contain every verified asset.');
  }
  await finish();
  for (const file of files) {
    const backup = assetNamed(activated, file.backup);
    if (backup) await remove(backup.id);
  }
}

async function promote(id, expected) {
  const tag = candidateTag(id);
  if (!completeRelease(await findRelease(tag))) throw new Error('The selected firmware release is not ready.');
  const source = git('rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}');
  git('merge-base', '--is-ancestor', source, process.env.GITHUB_SHA);
  if (firmwareId(source) !== id) throw new Error('Retained tag and build inputs disagree.');
  const ref = 'refs/tags/' + channel;
  const readTag = () => git('ls-remote', '--refs', 'origin', ref).split(/\s/)[0];
  checkDestination(readTag(), expected, source);
  const temporary = mkdtempSync(join(tmpdir(), 'hosty-firmware-'));
  const verified = join(temporary, 'verified');
  try {
    gh('release', 'download', tag, '--dir', temporary, ...assets.flatMap(name => ['--pattern', name]));
    verifyCardputer(temporary, source, verified);
    gh('attestation', 'verify', join(verified, 'SHA256SUMS'), '--repo', process.env.GITHUB_REPOSITORY,
      '--signer-workflow', process.env.GITHUB_REPOSITORY + '/' + workflow, '--source-ref', 'refs/heads/main',
      '--source-digest', source, '--deny-self-hosted-runners');
    const endpoint = assetId => 'repos/' + process.env.GITHUB_REPOSITORY + '/releases/assets/' + assetId;
    await promoteChannel({ id, expected, source, directory: verified, readTag,
      lease: current => git('push', '--force-with-lease=' + ref + ':' + current, 'origin', source + ':' + ref),
      lookup: () => findRelease(channel, { includeDrafts: true }),
      create: () => gh('release', 'create', channel, '--draft', '--prerelease', '--target', source,
        '--title', 'Hosty Cardputer development firmware', '--notes', 'Manually promoted Cardputer firmware.'),
      upload: file => gh('release', 'upload', channel, file),
      rename: (assetId, name) => gh('api', '--method', 'PATCH', endpoint(assetId), '-f', 'name=' + name),
      remove: assetId => gh('api', '--method', 'DELETE', endpoint(assetId)),
      finish: () => gh('release', 'edit', channel, '--draft=false', '--prerelease', '--latest=false',
        '--notes', 'Firmware release ' + id + ' from ' + source + '.'),
    });
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'inspect') await inspect(...args);
  else if (command === 'retain') await retain(...args);
  else if (command === 'promote') await promote(...args);
  else throw new Error('Expected inspect, retain or promote.');
}
