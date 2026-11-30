/** Synthetic responses for the two official catalogue requests in the isolated Core acceptance fixture. */
import { appendFile, readFile } from 'node:fs/promises';

const originalFetch = globalThis.fetch;
const fixture = process.env.HOSTY_TEST_CURATED_GITHUB;
if (!fixture) throw new Error('Missing isolated catalogue responses');
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== 'https://api.github.com') return originalFetch(input, options);
  const replies = JSON.parse(await readFile(fixture, 'utf8'));
  const resource = url.pathname + url.search;
  const response = replies[resource];
  await appendFile(fixture + '.requests', JSON.stringify({ resource, status: response ? 200 : 503 }) + '\n');
  return response ? Response.json(response) : new Response(null, { status: 503 });
};
