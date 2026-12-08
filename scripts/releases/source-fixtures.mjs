import { readyWorkflow } from './source.mjs';

export function pushFixture(sourceCommit = 'a'.repeat(40), repository = 'example/repo', workflow = readyWorkflow) {
  const ref = 'refs/heads/main';
  const env = {
    GITHUB_EVENT_NAME: 'push', GITHUB_REF: ref, GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: sourceCommit,
    GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: '123', GITHUB_REPOSITORY_OWNER_ID: '456',
    GITHUB_WORKFLOW_REF: `${repository}/${workflow}@${ref}`, GITHUB_WORKFLOW_SHA: sourceCommit,
    GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1',
  };
  const event = { ref, after: sourceCommit, before: 'f'.repeat(40), forced: false, deleted: false, created: false,
    repository: { full_name: repository, id: 123, owner: { id: 456 } } };
  return { env, event, workflow };
}

export function evidenceFixture(...args) {
  const { env, event, workflow } = pushFixture(...args);
  return { kind: 'protected-push', repository: env.GITHUB_REPOSITORY, repositoryId: env.GITHUB_REPOSITORY_ID,
    repositoryOwnerId: env.GITHUB_REPOSITORY_OWNER_ID, ref: event.ref, sourceCommit: event.after, before: event.before,
    workflow, workflowCommit: env.GITHUB_WORKFLOW_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT };
}
