import * as toolkit from '@actions/cache';
import { createCacheServer } from './server.mjs';
import { actionsStore, canWrite } from './store.mjs';

if (!toolkit.isFeatureAvailable()) throw new Error('Cache service unavailable');
const store = actionsStore(toolkit, {
  repoId: process.env.GITHUB_REPOSITORY_ID,
  nxVersion: process.env.HOSTY_NX_VERSION,
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
});
const server = createCacheServer({ store, token: process.env.HOSTY_CACHE_TOKEN,
  shutdownToken: process.env.HOSTY_CACHE_STOP, writable: canWrite(process.env) });
server.on('close', () => process.exit(0));
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
