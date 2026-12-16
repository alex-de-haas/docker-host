import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { buildContext, materializeContext, canonical, identity, sha256, fullCommit, reusableArtifact, trackedPaths } from './context.mjs';
import { releaseProfileKeys, validatePublisher } from './model.mjs';
import { MetadataStore } from './metadata.mjs';
import { verifyImage } from './registry.mjs';
import { verifyProvenance } from './evidence.mjs';
import { assertProtectedPushEvidence, readProtectedPushEvidence, readyWorkflow } from './source.mjs';

const require = createRequire(import.meta.url);

function readReleaseTargets(root) {
  const manifest = require.resolve('nx/package.json', { paths: [root] });
  const cli = resolve(dirname(manifest), JSON.parse(readFileSync(manifest, 'utf8')).bin.nx);
  const project = JSON.parse(execFileSync(process.execPath, [cli, 'show', 'project', 'release-artifacts', '--json'], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, NX_DOTNET_DISABLE: 'true', NX_DAEMON: 'false', NX_TUI: 'false' },
  }));
  return project.targets;
}

function qualifyReleaseTarget(targets, name) {
  const target = targets?.[name];
  if (!target || target.cache !== false || target.dependsOn?.length) {
    throw new Error(`The Nx release target ${name} must be declared, uncached and self-contained.`);
  }
  return target;
}

export async function prepareRelease({ root, output, sourceCommit, sourceEvidence, repository, force = false,
  store, verify = verifyImage, prove = verifyProvenance, resolveExternal = true, releaseTargets }) {
  if (!fullCommit(sourceCommit) || !repository) throw new Error('Preparation requires an exact publication source.');
  assertProtectedPushEvidence(sourceEvidence, { repository, sourceCommit, workflowPath: readyWorkflow });
  // Nx applies target defaults before execution. Use the same resolved declarations here.
  releaseTargets ??= readReleaseTargets(root);
  const config = validatePublisher(JSON.parse(readFileSync(join(root, 'distribution/release-publisher.json'))));
  store ??= new MetadataStore(root, config.metadataBranch);
  const head = store.refresh(), paths = trackedPaths(root);
  const plan = { schemaVersion: 'hosty-release-plan.0.2', sourceCommit, sourceEvidence, repository,
    config, metadataHead: head, images: [], apps: [], platform: null, force };
  mkdirSync(join(output, 'contexts'), { recursive: true });
  // A resolved builder image is also passed to setup-buildx, so it describes the actual builder.
  let builder, frontend;
  if (resolveExternal) {
    builder = await verify('moby/buildkit', 'buildx-stable-1', ['linux/amd64']);
    frontend = await verify('docker/dockerfile', '1', ['linux/amd64']);
  }
  let imageBuild;
  if (config.images.length) {
    const setup = readFileSync(join(root, readyWorkflow), 'utf8').match(/uses: docker\/setup-(?:buildx|qemu)-action@[^\s]+/g) ?? [];
    const recipe = sha256(readFileSync(join(root, 'scripts/releases/build.mjs')));
    imageBuild = identity({ setup, recipe, target: qualifyReleaseTarget(releaseTargets, 'build-image') });
  }
  for (const configured of config.images) {
    const recipe = structuredClone(configured);
    recipe.toolchain.contextImplementation = identity(['scripts/releases/context.mjs','scripts/releases/docker-inputs.mjs','scripts/npm-workspace.mjs'].map(file => sha256(readFileSync(join(root, file)))));
    recipe.toolchain.imageBuild = imageBuild;
    if (frontend) recipe.toolchain.frontend = `${frontend.repository}@${frontend.digest}`;
    if (builder) recipe.toolchain.builder = `${builder.repository}@${builder.digest}`;
    if (recipe.resolveBases) {
      recipe.buildArgs = {};
      for (const [arg, image] of Object.entries(recipe.resolveBases)) {
        const resolved = resolveExternal ? await verify(image.repository, image.tag, recipe.platforms) : image;
        recipe.buildArgs[arg] = `${resolved.repository}@${resolved.digest}`;
      }
    }
    const context = buildContext(root, recipe, { paths });
    const previous = store.json(head, `artifacts/images/${recipe.id}/current.json`);
    plan.images.push({ recipe: context.recipe, inputFingerprint: context.fingerprint, previous, decision: 'unchanged-app', reason: 'No effective release change.' });
    materializeContext(context, join(output, 'contexts', recipe.id));
    writeFileSync(join(output, `${recipe.id}.inputs.json`), canonical(context.record) + '\n');
  }
  for (const app of config.apps) {
    const manifest = JSON.parse(readFileSync(join(root, app.manifest)));
    releaseProfileKeys(manifest, app);
    const sourceContext = buildContext(root, { inputs: app.sourceInputs, dockerfile: app.manifest, platforms: [], reusable: false,
      ...(app.sourceWorkspaces?.length ? { workspaces: app.sourceWorkspaces, retainRootScripts: true } : {}),
      ...(app.sourceIgnoreOptionalPeers === true ? { ignoreOptionalPeers: true } : {}) }, { paths });
    const images = plan.images.filter(i => i.recipe.appId === app.id);
    const excluded = app.excludedDevelopmentProfiles ?? [];
    const inputFingerprint = identity({ manifest, profiles: app.profiles, sourceFingerprint: sourceContext.fingerprint,
      ...(excluded.length > 0 ? { excludedDevelopmentProfiles: excluded.toSorted() } : {}),
      images: images.map(i => ({ id: i.recipe.id, inputFingerprint: i.inputFingerprint })) });
    const previous = store.json(head, `apps/${app.id}/candidate.json`);
    const changed = force || previous?.inputFingerprint !== inputFingerprint;
    const feedState = store.json(head, `apps/${app.id}/feed-state.json`);
    const recoveryOnly = !changed && config.feeds.some(f => f.policy === 'validated-source' && feedState?.feeds?.[f.id]?.releaseId !== previous.releaseId);
    const selected = changed || recoveryOnly;
    plan.apps.push({ app, manifest, inputFingerprint, sourceFingerprint: sourceContext.fingerprint, previous, selected, recoveryOnly,
      reason: force ? 'Explicit forced build/recovery.' : selected ? 'Effective manifest, source/setup or artifact inputs changed.' : 'Complete release inputs match the retained candidate.' });
    if (!selected || recoveryOnly) continue;
    for (const image of images) {
      image.decision = 'build'; image.reason = force ? 'Explicit forced rebuild.' : 'No verified matching artifact.';
      if (!force && reusableArtifact(image.previous, image.recipe, image.inputFingerprint)) {
        try {
          await verify(image.previous.repository, image.previous.digest, image.recipe.platforms);
          await prove(`oci://${image.previous.repository}@${image.previous.digest}`, image.previous, repository);
          image.decision = 'reuse'; image.reason = 'Exact input fingerprint, platform graph and original signed provenance verified.';
        } catch (error) { image.reason = `Retained artifact failed verification; rebuild: ${error.message}`; }
      } else if (!image.recipe.reusable) image.reason = image.recipe.inputFallback ?? image.recipe.reuseConstraint ?? 'An unpinned Docker input prevents verified reuse.';
    }
  }
  const nativeInputs = config.platform.inputs.flatMap(path => path === 'shared/*.cs' ? paths.filter(p => /^shared\/[^/]+\.cs$/.test(p)) : [path]);
  const nativeContext = buildContext(root, { inputs: nativeInputs, dockerfile: 'Directory.Build.props', rids: config.platform.rids }, { paths });
  const nativeFingerprint = identity({ context: nativeContext.fingerprint, target: qualifyReleaseTarget(releaseTargets, 'publish-native') });
  const previousNative = store.json(head, 'platform/candidate.json');
  const nativeChanged = force || previousNative?.inputFingerprint !== nativeFingerprint;
  const nativeFeedState = store.json(head, 'platform/feed-state.json');
  const nativeRecovery = !nativeChanged && config.feeds.some(f => f.policy === 'validated-source' && nativeFeedState?.feeds?.[f.id]?.releaseId !== previousNative.releaseId);
  plan.platform = { inputFingerprint: nativeFingerprint, previous: previousNative,
    selected: nativeChanged || nativeRecovery, recoveryOnly: nativeRecovery,
    version: /<Version>([^<]+)<\/Version>/.exec(readFileSync(join(root, 'Directory.Build.props'), 'utf8'))?.[1] };
  writeFileSync(join(output, 'release-plan.json'), canonical(plan) + '\n');
  execFileSync('tar', ['-cf', join(output, 'contexts.tar'), '-C', output, 'contexts']);
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sourceEvidence = readProtectedPushEvidence(readyWorkflow);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== sourceEvidence.sourceCommit || execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8' }).trim())
    throw new Error('Publication must use the clean checkout of the exact protected main push.');
  const plan = await prepareRelease({ root: process.cwd(), output: resolve(process.env.RELEASE_OUTPUT ?? 'release-plan'),
    sourceCommit: sourceEvidence.sourceCommit, sourceEvidence, repository: sourceEvidence.repository });
  const builds = plan.images.filter(i => i.decision === 'build').map(i => ({ id: i.recipe.id, dockerfile: i.recipe.dockerfile,
    repository: i.recipe.repository, platforms: i.recipe.platforms.join(','), builder: i.recipe.toolchain.builder }));
  if (process.env.GITHUB_OUTPUT) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.GITHUB_OUTPUT, `images=${JSON.stringify({ include: builds })}\nhas-images=${builds.length > 0}\napps-publish=${plan.apps.some(app => app.selected)}\nplatform=${plan.platform.selected && !plan.platform.recoveryOnly}\nplatform-publish=${plan.platform.selected}\n`);
  }
  console.log(JSON.stringify({ source: plan.sourceEvidence, images: plan.images.map(i => ({ id: i.recipe.id, decision: i.decision, reason: i.reason })), apps: plan.apps.map(a => ({ id: a.app.id, selected: a.selected, reason: a.reason })), platform: plan.platform }, null, 2));
}
