import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from './context.mjs';
import { assertReadyPlanEvidence, readProtectedPushEvidence, readyWorkflow } from './source.mjs';

export const nativeSuffixes = { 'osx-arm64': 'darwin-arm64', 'linux-arm64': 'linux-arm64', 'linux-x64': 'linux-x64', 'win-x64': 'windows-x64.exe' };

export function buildImage(plan, planPath, env, run = execFileSync) {
  const image = plan.images.find(candidate => candidate.recipe.id === env.IMAGE_ID && candidate.decision === 'build');
  if (!image) throw new Error('The image was not selected for this release.');
  const recipe = image.recipe;
  const context = join(dirname(resolve(planPath)), 'contexts', recipe.id);
  const temporary = mkdtempSync(join(tmpdir(), 'hosty-buildx-'));
  try {
    const metadataFile = join(temporary, 'metadata.json');
    const candidate = `${recipe.repository}:candidate-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
    const args = ['buildx', 'build', '--file', join(context, recipe.dockerfile),
      '--platform', recipe.platforms.join(','), '--tag', candidate, '--push',
      '--provenance=mode=max', '--sbom=true', '--metadata-file', metadataFile];
    for (const [name, value] of Object.entries(recipe.buildArgs ?? {})) args.push('--build-arg', `${name}=${value}`);
    run('docker', [...args, context], { stdio: 'inherit' });
    const output = JSON.parse(readFileSync(metadataFile, 'utf8'))['containerimage.digest'];
    if (!digest(output)) throw new Error('Docker did not return a valid image digest.');
    appendFileSync(env.GITHUB_OUTPUT, `digest=${output}\n`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function buildNative(plan, { RID: rid, ARTIFACT_SUFFIX: suffix, ARTIFACT_OUTPUT = 'release-artifacts' }, run = execFileSync) {
  if (!plan.platform.selected || plan.platform.recoveryOnly || !plan.config.platform.rids.includes(rid) ||
    !Object.hasOwn(nativeSuffixes, rid) || nativeSuffixes[rid] !== suffix) throw new Error('Unexpected native release target.');
  mkdirSync(ARTIFACT_OUTPUT, { recursive: true });
  for (const [role, project, name] of [['cli', 'Cli', 'hosty'], ['core', 'Core', 'hosty-core']]) {
    const output = `native-${role}`;
    run('dotnet', ['publish', `apps/${role}/src/Haas.Hosty.${project}/Haas.Hosty.${project}.csproj`,
      '--configuration', 'Release', '--runtime', rid, '--self-contained', 'true', '--output', output], { stdio: 'inherit' });
    copyFileSync(join(output, name + (rid === 'win-x64' ? '.exe' : '')), join(ARTIFACT_OUTPUT, `${name}-${suffix}`));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const planPath = env.RELEASE_PLAN ?? 'release-plan/release-plan.json';
  const plan = JSON.parse(readFileSync(planPath));
  const evidence = readProtectedPushEvidence(readyWorkflow);
  assertReadyPlanEvidence(plan, evidence);
  if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== evidence.sourceCommit ||
    execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8' }).trim()) {
    throw new Error('Release build requires a clean checkout of the exact protected push.');
  }
  if (process.argv[2] === 'image') buildImage(plan, planPath, env);
  else if (process.argv[2] === 'native') buildNative(plan, env);
  else throw new Error('Expected image or native release build.');
}
