import { createHash } from 'node:crypto';

// Keep the file name supplied to the toolkit stable. GitHub hashes the archive
// paths into the cache version as well as matching the opaque primary key.
export function actionsStore(toolkit, { repoId, nxVersion, platform, arch, nodeVersion }) {
  const prefix = createHash('sha256')
    .update(JSON.stringify([repoId, nxVersion, platform, arch, nodeVersion]))
    .digest('hex');
  const keyFor = hash => `hosty-nx-v1-${prefix}-${hash}`;
  return {
    async restore(hash, file) {
      const key = keyFor(hash);
      if (await toolkit.restoreCache([file], key, [], { lookupOnly: true }) !== key) return false;
      return await toolkit.restoreCache([file], key, []) === key;
    },
    async save(hash, file) {
      const key = keyFor(hash);
      if (await toolkit.saveCache([file], key) > 0) return 200;
      const existing = await toolkit.restoreCache([file], key, [], { lookupOnly: true });
      return existing === key ? 409 : 403;
    },
  };
}

export function canWrite({ GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_REF_PROTECTED: protectedRef, ACTIONS_CACHE_MODE: mode }) {
  // GitHub scopes PR writes to their merge ref. Privileged event types with
  // a PR payload must not be used to populate the default-branch cache.
  return mode !== 'read' && mode !== 'none' && (
    (event === 'pull_request' && /^refs\/pull\/\d+\/merge$/.test(ref)) ||
    (event === 'push' && ref === 'refs/heads/main' && protectedRef === 'true')
  );
}
