import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const mainRef = 'refs/heads/main';
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);
const positiveId = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const repositoryName = value => typeof value === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value);
const workflowName = value => typeof value === 'string' && /^\.github\/workflows\/[\w.-]+\.yml$/.test(value);

export const readyWorkflow = '.github/workflows/ready-releases.yml';

export function assertProtectedPushEvidence(evidence, { repository, sourceCommit, workflowPath } = {}) {
  if (evidence?.kind !== 'protected-push' || evidence.ref !== mainRef ||
    !repositoryName(evidence.repository) || !workflowName(evidence.workflow) ||
    !positiveId(evidence.repositoryId) || !positiveId(evidence.repositoryOwnerId) ||
    !positiveId(evidence.runId) || !positiveId(evidence.runAttempt) ||
    !commit(evidence.before) || !commit(evidence.sourceCommit) || evidence.before === evidence.sourceCommit ||
    evidence.workflowCommit !== evidence.sourceCommit ||
    (repository !== undefined && evidence.repository !== repository) ||
    (sourceCommit !== undefined && evidence.sourceCommit !== sourceCommit) ||
    (workflowPath !== undefined && evidence.workflow !== workflowPath)) {
    throw new Error('Invalid protected main push evidence.');
  }
  return evidence;
}

export function protectedPushEvidence(env, event, workflowPath) {
  const repository = env.GITHUB_REPOSITORY;
  const sourceCommit = env.GITHUB_SHA;
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== mainRef || env.GITHUB_REF_PROTECTED !== 'true' ||
    event?.ref !== mainRef || event.after !== sourceCommit || event.forced !== false ||
    event.deleted !== false || event.created !== false ||
    event.repository?.full_name !== repository || String(event.repository?.id) !== env.GITHUB_REPOSITORY_ID ||
    String(event.repository?.owner?.id) !== env.GITHUB_REPOSITORY_OWNER_ID ||
    env.GITHUB_WORKFLOW_REF !== `${repository}/${workflowPath}@${mainRef}`) {
    throw new Error('Publication requires the exact protected main push from the publishing repository.');
  }
  return assertProtectedPushEvidence({
    kind: 'protected-push',
    repository,
    repositoryId: env.GITHUB_REPOSITORY_ID,
    repositoryOwnerId: env.GITHUB_REPOSITORY_OWNER_ID,
    ref: env.GITHUB_REF,
    sourceCommit,
    before: event.before,
    workflow: workflowPath,
    workflowCommit: env.GITHUB_WORKFLOW_SHA,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
  });
}

export function readProtectedPushEvidence(workflowPath, env = process.env) {
  return protectedPushEvidence(env, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')), workflowPath);
}

export function assertSamePublicationRun(expected, observed) {
  assertProtectedPushEvidence(expected);
  assertProtectedPushEvidence(observed);
  const fields = ['repository', 'repositoryId', 'repositoryOwnerId', 'ref', 'sourceCommit', 'before', 'workflow', 'workflowCommit', 'runId'];
  if (fields.some(field => expected[field] !== observed[field])) {
    throw new Error('Release evidence comes from a different protected publication run.');
  }
}

export function assertReadyPlanEvidence(plan, observed) {
  assertProtectedPushEvidence(plan.sourceEvidence, { repository: plan.repository, sourceCommit: plan.sourceCommit, workflowPath: readyWorkflow });
  assertSamePublicationRun(plan.sourceEvidence, observed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const evidence = readProtectedPushEvidence(process.argv[2]);
  appendFileSync(process.env.GITHUB_OUTPUT, `source-sha=${evidence.sourceCommit}\nsource-evidence=${JSON.stringify(evidence)}\nbefore=${evidence.before}\n`);
}
