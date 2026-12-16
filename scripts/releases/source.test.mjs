import assert from 'node:assert/strict';
import test from 'node:test';
import { assertProtectedPushEvidence, assertSamePublicationRun, protectedPushEvidence } from './source.mjs';
import { evidenceFixture, pushFixture } from './source-fixtures.mjs';

test('protected push evidence binds source, builder and the actual invocation', () => {
  const { env, event, workflow } = pushFixture();
  assert.deepEqual(protectedPushEvidence(env, event, workflow), evidenceFixture());
  env.GITHUB_RUN_ATTEMPT = '2';
  const retry = protectedPushEvidence(env, event, workflow);
  assert.equal(retry.runAttempt, '2');
  assertSamePublicationRun(evidenceFixture(), retry);
  assert.throws(() => assertSamePublicationRun(evidenceFixture(), { ...retry, runId: '44' }), /different protected publication run/);
});

test('rejects events outside the protected exact push', () => {
  const { env, event, workflow } = pushFixture();
  for (const change of [
    { GITHUB_EVENT_NAME: 'workflow_dispatch' }, { GITHUB_EVENT_NAME: 'workflow_run' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REF: 'refs/heads/app-releases' }, { GITHUB_REF: 'refs/tags/platform-1' }, { GITHUB_REF_PROTECTED: 'false' },
    { GITHUB_SHA: 'b'.repeat(40) }, { GITHUB_WORKFLOW_SHA: 'b'.repeat(40) },
    { GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/ci.yml@refs/heads/main' },
    { GITHUB_REPOSITORY_ID: '5' }, { GITHUB_REPOSITORY_OWNER_ID: '7' },
    { GITHUB_RUN_ID: '0' }, { GITHUB_RUN_ATTEMPT: '-2' },
  ]) assert.throws(() => protectedPushEvidence({ ...env, ...change }, event, workflow), /protected main push/);
  for (const change of [
    { ref: 'refs/heads/another' }, { after: 'b'.repeat(40) }, { before: '0'.repeat(40) },
    { before: event.after }, { deleted: true }, { created: true }, { forced: true },
    { repository: { ...event.repository, full_name: 'a/fork' } },
  ]) assert.throws(() => protectedPushEvidence(env, { ...event, ...change }, workflow), /protected main push/);
});

test('retained evidence cannot qualify a different publisher or commit', () => {
  const evidence = evidenceFixture();
  assert.throws(() => assertProtectedPushEvidence(evidence, { workflowPath: '.github/workflows/cardputer-release.yml' }), /Invalid/);
  assert.throws(() => assertProtectedPushEvidence(evidence, { sourceCommit: 'c'.repeat(40) }), /Invalid/);
});
