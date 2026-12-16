import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { verifyProvenance, artifactPredicate, predicateType } from './evidence.mjs';
import { evidenceFixture } from './source-fixtures.mjs';

const source = 'a'.repeat(40), fingerprint = 'b'.repeat(64);
const receipt = { artifactId: 'cli', buildSourceCommit: source, inputFingerprint: fingerprint, rid: 'win-x64' };
const historical = { schemaVersion: 'hosty-artifact-provenance.0.1', sourceCommit: source, inputFingerprint: fingerprint,
  repository: 'example/repo', artifactId: 'cli', platforms: ['win-x64'], validation: { workflow: '.github/workflows/ci.yml', runId: '42' } };
const result = JSON.stringify([{ verificationResult: { statement: { predicate: historical } } }]);

for (const separator of [':', '-']) test(`native provenance downloads unfiltered bundles and verifies policy (${separator})`, () => {
  let directory, verified = false;
  const run = (_exe, args, options) => {
    if (args[1] === 'download') {
      assert.ok(isAbsolute(args[2]));
      assert.ok(!args.includes('--predicate-type'));
      directory = options.cwd;
      writeFileSync(join(directory, `sha256${separator}${fingerprint}.jsonl`), '{}');
      return '';
    }
    verified = true;
    assert.ok(existsSync(args[args.indexOf('--bundle') + 1]));
    assert.equal(args[args.indexOf('--predicate-type') + 1], predicateType);
    assert.ok(args.includes('--deny-self-hosted-runners'));
    assert.equal(args[args.indexOf('--signer-workflow') + 1], 'example/repo/.github/workflows/ready-releases.yml');
    assert.equal(args[args.indexOf('--source-ref') + 1], 'refs/heads/main');
    return result;
  };
  assert.equal(verifyProvenance('hosty.exe', receipt, 'example/repo', { run }).sourceCommit, source);
  assert.ok(verified);
  assert.ok(!existsSync(directory));
});

test('failed bundle verification removes temporary material without accepting provenance', () => {
  let directory;
  const run = (_exe, args, options) => {
    if (args[1] === 'download') {
      directory = options.cwd;
      writeFileSync(join(directory, `sha256-${fingerprint}.jsonl`), '{}');
      return '';
    }
    throw new Error('untrusted signer');
  };
  assert.throws(() => verifyProvenance('hosty.exe', receipt, 'example/repo', { run }), /untrusted signer/);
  assert.ok(!existsSync(directory));
});

test('OCI proof reads registry bundles with the same signing policy', () => {
  const run = (_exe, args) => {
    assert.equal(args[1], 'verify');
    assert.ok(args.includes('--bundle-from-oci'));
    assert.equal(args[args.indexOf('--predicate-type') + 1], predicateType);
    return result;
  };
  verifyProvenance(`oci://example.test/cli@sha256:${fingerprint}`, receipt, 'example/repo', { run });
});

test('current protected push signature must bind the certificate and exact retained attempt', () => {
  const sourceEvidence = evidenceFixture(source);
  const current = { ...receipt, sourceEvidence };
  const predicate = artifactPredicate({ ...current, sourceCommit: source, repository: 'example/repo', platforms: ['win-x64'] });
  const certificate = { buildTrigger: 'push', sourceRepositoryIdentifier: '123', sourceRepositoryOwnerIdentifier: '456',
    runInvocationURI: 'https://github.com/example/repo/actions/runs/42/attempts/1' };
  const proof = (certificate, claim = predicate) => (_exe, args) => {
    assert.equal(args[args.indexOf('--signer-digest') + 1], source);
    assert.equal(args[args.indexOf('--source-digest') + 1], source);
    return JSON.stringify([{ verificationResult: { statement: { predicate: claim }, signature: { certificate } } }]);
  };
  const uri = `oci://example.test/cli@sha256:${fingerprint}`;
  assert.deepEqual(verifyProvenance(uri, current, 'example/repo', { run: proof(certificate) }), predicate);
  for (const change of [
    { buildTrigger: 'workflow_run' },
    { sourceRepositoryIdentifier: '999' },
    { sourceRepositoryOwnerIdentifier: '999' },
    { runInvocationURI: 'https://github.com/example/repo/actions/runs/42/attempts/2' },
  ]) assert.throws(() => verifyProvenance(uri, current, 'example/repo', { run: proof({ ...certificate, ...change }) }), /does not match/);
  assert.throws(() => verifyProvenance(uri, current, 'example/repo', { run: proof(certificate, historical) }), /does not match/);
  assert.throws(() => verifyProvenance(uri, receipt, 'example/repo', {
    run: () => JSON.stringify([{ verificationResult: { statement: { predicate }, signature: { certificate } } }]),
  }), /does not match/);
});
