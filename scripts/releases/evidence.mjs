import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fullCommit, canonical } from './context.mjs';
import { assertProtectedPushEvidence, readyWorkflow } from './source.mjs';

export const predicateType = 'https://hosty.dev/attestations/release-artifact/v1';

export function artifactPredicate({ sourceCommit, inputFingerprint, repository, sourceEvidence, artifactId, platforms }) {
  if (!fullCommit(sourceCommit) || !/^[a-f0-9]{64}$/.test(inputFingerprint)) throw new Error('Incomplete artifact provenance.');
  assertProtectedPushEvidence(sourceEvidence, { repository, sourceCommit, workflowPath: readyWorkflow });
  return { schemaVersion: 'hosty-artifact-provenance.0.2', repository, sourceCommit, inputFingerprint,
    artifactId, platforms, sourceEvidence };
}
export function verifyProvenance(subject, receipt, repository, { run = execFileSync } = {}) {
  const source = receipt.sourceEvidence;
  if (source !== undefined) assertProtectedPushEvidence(source, { repository, sourceCommit: receipt.buildSourceCommit, workflowPath: readyWorkflow });
  const options = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 };
  const image = subject.startsWith('oci://');
  const artifact = image ? subject : resolve(subject);
  const directory = image ? null : mkdtempSync(join(tmpdir(), 'hosty-attestations-'));
  let results;
  try {
    let bundle = ['--bundle-from-oci'];
    if (!image) {
      // Fetch without a custom predicate query; enforce the predicate during signature verification.
      run('gh', ['attestation', 'download', artifact, '--repo', repository], { ...options, cwd: directory });
      const files = readdirSync(directory).filter(name => /^sha256[:-][a-f0-9]{64}\.jsonl$/.test(name));
      if (files.length !== 1) throw new Error('Expected one downloaded artifact attestation bundle.');
      bundle = ['--bundle', join(directory, files[0])];
    }
    const output = run('gh', ['attestation', 'verify', artifact, '--repo', repository, ...bundle,
      '--signer-workflow', `${repository}/${readyWorkflow}`, '--source-ref', 'refs/heads/main',
      ...(source ? ['--signer-digest', source.workflowCommit, '--source-digest', source.sourceCommit] : []),
      '--predicate-type', predicateType, '--deny-self-hosted-runners', '--format', 'json'], options);
    results = JSON.parse(output);
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
  const match = results.find(result => {
    const verification = result.verificationResult;
    const predicate = verification?.statement?.predicate;
    if (predicate?.repository !== repository || predicate.artifactId !== receipt.artifactId ||
      !Array.isArray(predicate.platforms) ||
      canonical(predicate.platforms.toSorted()) !== canonical((receipt.platforms ?? [receipt.rid]).toSorted()) ||
      predicate.sourceCommit !== receipt.buildSourceCommit || predicate.inputFingerprint !== receipt.inputFingerprint) return false;
    if (!source) {
      // Historical signatures were created by workflow_run or manual recovery. Their workflow
      // execution SHA can differ from the separately recorded, validated build source.
      return predicate.schemaVersion === 'hosty-artifact-provenance.0.1' &&
        predicate.validation?.workflow === '.github/workflows/ci.yml' && /^[1-9]\d*$/.test(predicate.validation?.runId ?? '');
    }
    const certificate = verification.signature?.certificate;
    return predicate.schemaVersion === 'hosty-artifact-provenance.0.2' &&
      canonical(predicate.sourceEvidence) === canonical(source) &&
      (certificate?.buildTrigger ?? certificate?.githubWorkflowTrigger) === 'push' &&
      certificate.sourceRepositoryIdentifier === source.repositoryId &&
      certificate.sourceRepositoryOwnerIdentifier === source.repositoryOwnerId &&
      certificate.runInvocationURI === `https://github.com/${repository}/actions/runs/${source.runId}/attempts/${source.runAttempt}`;
  });
  if (!match) throw new Error('Signed artifact provenance does not match the retained source/input fingerprint.');
  return match.verificationResult.statement.predicate;
}
