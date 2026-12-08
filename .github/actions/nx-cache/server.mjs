import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_TRANSFERS = 4;
function respond(response, status) {
  if (!response.headersSent && !response.destroyed) response.writeHead(status).end();
}

export function createCacheServer({ store, token, shutdownToken, writable = true, directory = process.cwd(), backendTimeoutMs = 20000 }) {
  const transfers = new Map();
  let transferCount = 0;
  const events = new EventEmitter();
  const metrics = { downloads: 0, uploads: 0, bytesDownloaded: 0, bytesUploaded: 0, transferMs: 0 };
  let closing = false;

  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/shutdown') {
      if (request.headers.authorization !== `Bearer ${shutdownToken}`) return respond(response, 401);
      closing = true;
      server.close();
      if (transfers.size) {
        try {
          await once(events, 'idle', { signal: AbortSignal.timeout(10000) });
        } catch {
          respond(response, 503);
          server.closeAllConnections();
          return;
        }
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(metrics));
      return;
    }
    if (request.headers.authorization !== `Bearer ${token}`) return respond(response, 401);
    const hash = /^\/v1\/cache\/([a-zA-Z0-9_-]{1,128})$/.exec(request.url)?.[1];
    if (!hash) return respond(response, 404);
    const writing = request.method === 'PUT';
    if (!writing && request.method !== 'GET') return respond(response, 405);
    // Nx treats GET 404 as a miss and PUT 403 as a declined upload. Contention
    // and unavailable storage must let the original task execute normally.
    const unavailable = writing ? 403 : 404;
    if (closing || transferCount >= MAX_TRANSFERS || (writing && !writable)) {
      return respond(response, unavailable);
    }
    const length = Number(request.headers['content-length']);
    if (writing && (!Number.isSafeInteger(length) || length < 1 || length > MAX_ARCHIVE_BYTES)) {
      return respond(response, 403);
    }
    // Keep the relative archive name stable for GitHub's cache version. A
    // follow-up request can arrive before cleanup of the same name finishes.
    const previous = transfers.get(hash);
    const current = Promise.withResolvers();
    transfers.set(hash, current.promise);
    transferCount++;
    // A stalled backend may finish after Nx has moved on. Keep the file lock
    // until it actually finishes so a late toolkit response cannot replace a
    // later request's archive. Teardown bounds the remaining background work.
    const deadline = setTimeout(() => respond(response, unavailable), backendTimeoutMs);
    await previous;
    const started = performance.now();
    const name = `${hash}.nx-archive`;
    const file = join(directory, name);
    try {
      if (response.writableEnded || response.destroyed) return;
      if (writing) {
        await pipeline(request, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
        if (!request.complete || (await lstat(file)).size !== length) return respond(response, 400);
        const status = await store.save(hash, name);
        if (response.writableEnded || response.destroyed) return;
        if (status === 200) {
          metrics.uploads++;
          metrics.bytesUploaded += length;
        }
        return respond(response, status);
      }
      if (!await store.restore(hash, name)) return respond(response, 404);
      const info = await lstat(file);
      if (!info.isFile() || !info.size || info.size > MAX_ARCHIVE_BYTES) return respond(response, 404);
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size });
      await pipeline(createReadStream(file), response);
      metrics.downloads++;
      metrics.bytesDownloaded += info.size;
    } catch {
      if (!response.headersSent && !response.destroyed) respond(response, unavailable);
      else response.destroy();
    } finally {
      clearTimeout(deadline);
      try {
        await rm(file, { force: true });
      } catch {
        // The entire private staging directory is removed at teardown.
      } finally {
        metrics.transferMs += Math.round(performance.now() - started);
        transferCount--;
        if (transfers.get(hash) === current.promise) transfers.delete(hash);
        current.resolve();
        if (!transfers.size) events.emit('idle');
      }
    }
  });
  server.requestTimeout = 2 * 60 * 1000;
  return server;
}
