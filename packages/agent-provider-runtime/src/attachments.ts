import { sameProvider } from "./provider-ref.js";
import { constants, type Dir } from "node:fs";
import { lstat, open, opendir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { AgentAttachment, AgentProviderRef } from "@hosty-sdk/app/agent";
import { AgentApiError } from "@hosty-sdk/app/agent";
import { validateAgentAttachmentChunk } from "@hosty-sdk/app/agent/server";
import { durableMkdir, durableWriteFile } from "./internal/persistence.js";
import { bytesHash, sameActor, type Actor } from "./store.js";
import { collectionLimit, type StorageCleanupCandidate, type StorageCleanupGroup } from "./storage-cleanup.js";
import type { StorageNativeGate } from "./storage-native-gate.js";
import { describeStorageTree, removeStorageTree, storageMountPoints } from "./storage-tree.js";

export type AttachmentChunk = { digest: string; sizeBytes: number; mediaType: string; name?: string; count: number; data: string };
type Chunk = { index: number; hash: string; size: number };
type Record = { owner: Actor; provider?: AgentProviderRef; metadata: Omit<AttachmentChunk, "data">; chunks: Chunk[]; attachment?: AgentAttachment;
  staging?: { version: 1; touchedAt: number } };
const uploadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
const stagingName = "attachment-upload-staging";
export const attachmentStagingIdleMs = 24 * 60 * 60_000;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const stat = (file: string) => lstat(file, { bigint: true }).catch(error => { if (errorCode(error) === "ENOENT") return null; throw error; });
const maxBytes = 25 * 1024 * 1024, chunkBytes = 512 * 1024;

/** Inputs become provider-owned immutable assets before a native process can see a local path. */
export class AttachmentStore {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly directory: string, readonly provider: AgentProviderRef,
    private readonly cache?: string, private readonly clock = Date.now) {}
  private serial<T>(operation: () => Promise<T>) {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
  private folder(id: string) { if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) throw new AgentApiError("invalid_attachment", "Invalid attachment identity.", 400); return path.join(this.directory, id); }
  private async load(id: string, owner: Actor): Promise<Record | null> {
    try { const record = JSON.parse(await readFile(path.join(this.folder(id), "record.json"), "utf8")) as Record;
      const target = record.provider ?? record.attachment?.owner;
      if (!sameActor(record.owner, owner) || (target ? !sameProvider(target, this.provider) : this.provider.implementationId != null)) throw new AgentApiError("attachment_not_found", "Attachment not found.", 404); return record;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  private async cacheRoot(create = false) {
    if (!this.cache) return;
    const root = await realpath(this.cache);
    const binding = await stat(this.cache);
    if (!binding?.isDirectory()) throw new AgentApiError("attachment_unavailable", "Attachment staging is unavailable.", 503);
    const directory = path.join(root, stagingName);
    if (create) {
      const mounts = await storageMountPoints();
      // Core can bind the app's declared cache root. A nested staging mount is foreign.
      if (mounts.has(directory)) throw new AgentApiError("attachment_unavailable", "Attachment staging is unavailable.", 503);
      await durableMkdir(directory);
    }
    const info = await stat(directory);
    if (!info) return;
    if (!info.isDirectory() || info.dev !== binding.dev || await realpath(directory) !== directory)
      throw new AgentApiError("attachment_unavailable", "Attachment staging is unavailable.", 503);
    return directory;
  }
  private async stagedFolder(root: string, id: string, create = false) {
    const directory = path.join(root, id);
    if (create) {
      if ((await storageMountPoints()).has(directory)) throw new AgentApiError("attachment_unavailable", "Attachment staging is unavailable.", 503);
      await durableMkdir(directory);
    }
    const info = await stat(directory);
    if (!info) return;
    if (!info.isDirectory() || info.dev !== (await lstat(root, { bigint: true })).dev || await realpath(directory) !== directory)
      throw new AgentApiError("attachment_unavailable", "Attachment staging is unavailable.", 503);
    return directory;
  }
  async chunk(id: string, index: number, input: AttachmentChunk, owner: Actor): Promise<{ attachment: AgentAttachment | null; received: number[] }> {
    return this.serial(async () => {
      validateAgentAttachmentChunk(input, index);
      const data = Buffer.from(input.data, "base64");
      if (data.length !== Math.min(chunkBytes, input.sizeBytes - index * chunkBytes)) throw new AgentApiError("invalid_attachment", "Attachment chunk length does not match its declared position.", 400);
      const { data: _, ...metadata } = input;
      const previous = await this.load(id, owner);
      const record: Record = previous ?? { owner, provider: this.provider, metadata, chunks: [],
        ...(this.cache ? { staging: { version: 1, touchedAt: this.clock() } } : {}) };
      if (JSON.stringify(record.metadata) !== JSON.stringify(metadata)) throw new AgentApiError("request_conflict", "Attachment identity has different metadata.", 409);
      const existing = record.chunks.find(chunk => chunk.index === index), hash = bytesHash(data);
      if (existing && existing.hash !== hash) throw new AgentApiError("request_conflict", "Attachment chunk has different bytes.", 409);
      const directory = this.folder(id), receipt = path.join(directory, "record.json");
      const result = () => ({ attachment: record.attachment ?? null, received: record.chunks.map(chunk => chunk.index).sort((a, b) => a - b) });
      if (record.attachment) {
        // A completed upload is a receipt replay even when every staging file has gone.
        await this.reclaimFinalized(id, record).catch(() => {});
        return result();
      }
      if (record.staging && record.staging.version !== 1) throw new AgentApiError("attachment_unavailable", "Attachment staging needs recovery.", 503);
      await durableMkdir(directory);
      if (!existing) record.chunks.push({ index, hash, size: data.length });
      let staging = directory;
      if (record.staging) {
        const root = await this.cacheRoot(true);
        if (!root) throw new AgentApiError("attachment_unavailable", "Attachment staging is unavailable.", 503);
        record.staging.touchedAt = this.clock();
        // Persist ownership and the exact hash before publishing a cache file. After a
        // crash or eviction identical bytes can fill a missing chunk under the same ID.
        await durableWriteFile(receipt, JSON.stringify(record));
        staging = (await this.stagedFolder(root, id, true))!;
      }
      const target = path.join(staging, `${index}.chunk`);
      if (record.staging) {
        if (!await stat(target)) await durableWriteFile(target, data);
        else {
          const prior = await exactFile(target, data.length);
          if (!prior || bytesHash(prior) !== hash) throw new AgentApiError("attachment_unavailable", "A staged chunk failed verification.", 503);
        }
      } else if (!existing) {
        await durableWriteFile(target, data);
      }
      const received: number[] = [];
      for (const chunk of record.chunks) {
        const physical = await stat(path.join(staging, `${chunk.index}.chunk`));
        if (physical?.isFile() && physical.nlink === 1n && physical.size === BigInt(chunk.size)) received.push(chunk.index);
      }
      if (received.length === input.count) {
        const parts: Buffer[] = [];
        for (const entry of [...record.chunks].sort((a, b) => a.index - b.index)) {
          const bytes = await exactFile(path.join(staging, `${entry.index}.chunk`), entry.size);
          if (!bytes || bytesHash(bytes) !== entry.hash) throw new AgentApiError("attachment_digest_mismatch", "Attachment content does not match its immutable digest.", 409);
          parts.push(bytes);
        }
        const bytes = Buffer.concat(parts);
        if (bytes.length !== input.sizeBytes || bytesHash(bytes) !== input.digest) throw new AgentApiError("attachment_digest_mismatch", "Attachment content does not match its immutable digest.", 409);
        await durableWriteFile(path.join(directory, "content"), bytes);
        record.attachment = { owner: this.provider, id, digest: input.digest, sizeBytes: input.sizeBytes, mediaType: input.mediaType, ...(input.name ? { name: input.name } : {}) };
      }
      if (!record.staging || record.attachment) await durableWriteFile(receipt, JSON.stringify(record));
      if (record.attachment) {
        await this.reclaimFinalized(id, record, true).catch(() => {});
        return result();
      }
      return { attachment: null, received: received.sort((a, b) => a - b) };
    });
  }
  private async reclaimFinalized(id: string, record: Record, publishedContent = false) {
    if (!validAttachmentRecord(record, id, this.provider) || !record.attachment) return;
    const directory = await realpath(this.folder(id));
    if (!(await stat(this.folder(id)))?.isDirectory()) return;
    const cacheRoot = record.staging && await this.cacheRoot();
    const staging = record.staging ? cacheRoot && await this.stagedFolder(cacheRoot, id) : directory;
    if (!staging) return;
    const mounts = await storageMountPoints();
    if (mounts.has(directory) || mounts.has(staging)) return;
    const candidates: { file: string; chunk: Chunk }[] = [];
    for (const chunk of record.chunks) {
      const file = path.join(staging, `${chunk.index}.chunk`);
      if (!mounts.has(file) && (await stat(file))?.isFile()) candidates.push({ file, chunk });
    }
    if (!candidates.length) return;
    if (!publishedContent && !await verifiedContent(directory, record.attachment, mounts)) return;
    for (const { file, chunk } of candidates) {
      const staged = await exactFile(file, chunk.size);
      if (staged && bytesHash(staged) === chunk.hash) await unlink(file);
    }
    if (record.staging) await rmdir(staging).catch(error => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
    });
  }

  /** Reclaim pre-upgrade duplicate chunks only after checking the retained accepted content.
   * A bounded cursor keeps large historical installations moving without rescanning the same prefix. */
  startLegacyCollection(gate: StorageNativeGate): () => void {
    let cursor: Dir | undefined, timer: NodeJS.Timeout | undefined, stopped = false;
    const tick = async () => {
      if (stopped) return;
      let finished = false;
      try {
        await gate(() => this.serial(async () => {
          if (stopped) return;
          const mounts = await storageMountPoints();
          const root = await realpath(this.directory).catch(error => { if (errorCode(error) === "ENOENT") return; throw error; });
          if (!root || !(await stat(this.directory))?.isDirectory() || mounts.has(root)) { finished = true; return; }
          cursor ??= await opendir(root);
          let budget = 100 * 1024 * 1024;
          const deadline = Date.now() + 4000;
          for (let examined = 0; examined < 128 && budget > 0 && Date.now() <= deadline; examined++) {
            const entry = await cursor.read();
            if (!entry) {
              await cursor.close(); cursor = undefined; finished = true;
              return;
            }
            if (!entry.isDirectory() || !uploadId.test(entry.name)) continue;
            try {
              const owner = await this.maintenanceRecord(entry.name, mounts);
              if (!owner || owner.record.staging || !owner.record.attachment) continue;
              budget -= owner.record.attachment.sizeBytes;
              await this.reclaimFinalized(entry.name, owner.record);
            } catch { /* Preserve an unreadable or changed record while the cursor advances. */ }
          }
        }));
      } catch {
        await this.serial(async () => { await cursor?.close().catch(() => {}); cursor = undefined; });
      }
      if (!stopped) {
        timer = setTimeout(() => void tick(), finished ? 6 * 60 * 60_000 : 60_000);
        timer.unref();
      }
    };
    timer = setTimeout(() => void tick(), 30_000);
    timer.unref();
    return () => {
      stopped = true;
      clearTimeout(timer);
      void this.serial(async () => { await cursor?.close().catch(() => {}); cursor = undefined; });
    };
  }

  private async maintenanceRecord(id: string, mounts: Set<string>) {
    const root = await realpath(this.directory);
    const directory = path.join(root, id), file = path.join(directory, "record.json");
    const info = await stat(directory);
    if (!(await stat(this.directory))?.isDirectory() || !info?.isDirectory() ||
      info.dev !== (await lstat(root, { bigint: true })).dev || await realpath(directory) !== directory ||
      mounts.has(root) || mounts.has(directory) || mounts.has(file)) return;
    const size = (await stat(file))?.size;
    if (size === undefined || size > 32_768n) return;
    const bytes = await exactFile(file, Number(size));
    if (!bytes) return;
    const record: Record = JSON.parse(bytes.toString("utf8"));
    if (!validAttachmentRecord(record, id, this.provider)) return;
    return { record, directory, identity: bytesHash(bytes) };
  }
  cleanup(gate: StorageNativeGate): StorageCleanupGroup {
    const withOwners = async <T>(action: (root: string, mounts: Set<string>) => Promise<T>, missingRoot?: T) => {
      const result = await gate(() => this.serial(async () => {
        const root = await this.cacheRoot(), mounts = await storageMountPoints();
        if (!root) return missingRoot;
        if (mounts.has(root)) return;
        return await action(root, mounts);
      }));
      return result.acquired ? result.value : undefined;
    };
    const candidate = async (root: string, id: string, mounts: Set<string>) => {
      const directory = await this.stagedFolder(root, id);
      if (!directory || mounts.has(directory)) return;
      const owner = await this.maintenanceRecord(id, mounts), record = owner?.record;
      if (!owner || !record?.staging || record.staging.touchedAt > this.clock() - attachmentStagingIdleMs) return;
      if (record.attachment && !await verifiedContent(owner.directory, record.attachment, mounts)) return;
      let files = 0, bytes = 0;
      for await (const entry of await opendir(directory)) {
        const name = /^(\d+)\.chunk(?:\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.tmp)?$/.exec(entry.name);
        const chunk = name && record.chunks.find(chunk => String(chunk.index) === name[1]);
        const file = path.join(directory, entry.name);
        if (!entry.isFile() || !chunk || mounts.has(file) || ++files > 100) return;
        const contents = await exactFile(file, chunk.size);
        if (!contents || bytesHash(contents) !== chunk.hash) return;
        bytes += chunk.size;
      }
      const tree = await describeStorageTree(root, directory, mounts, false, 102);
      if (!files || tree?.files !== files || tree.bytes !== bytes) return;
      return { id, ...tree, proof: tree.proof + ":" + owner.identity };
    };
    return {
      modes: ["cache", "recoverable", "optional"],
      async inventory() {
        return await withOwners(async (root, mounts) => {
          const found: StorageCleanupCandidate[] = [];
          let examined = 0;
          const deadline = Date.now() + 5000;
          for await (const entry of await opendir(root)) {
            if (++examined > 1024 || found.length >= collectionLimit || Date.now() > deadline) break;
            if (!entry.isDirectory() || !uploadId.test(entry.name)) continue;
            const item = await candidate(root, entry.name, mounts).catch(() => undefined);
            if (item) found.push(item);
          }
          return found;
        }) ?? [];
      },
      async remove(reviewed, mutation) {
        if (!uploadId.test(reviewed.id) || !reviewed.proof) return;
        const [device, inode, birth] = reviewed.proof.split(":");
        const tree = { ...reviewed, proof: [device, inode, birth].join(":") };
        const applied = await withOwners(async (root, mounts) => {
          const target = path.join(root, reviewed.id);
          const detached = path.join(root, `.${reviewed.id}.hosty-cleanup-${mutation.requestId}`, "tree");
          if (!mutation.committed && (!mutation.started || !await stat(detached))) {
            const current = await candidate(root, reviewed.id, mounts).catch(() => undefined);
            if (current?.identity !== reviewed.identity || current.proof !== reviewed.proof) return false;
          }
          return removeStorageTree(root, target, mounts, tree, mutation, false, 102);
        }, mutation.committed ? true : false);
        if (!applied && mutation.started)
          throw new AgentApiError("storage_owner_busy", "The upload cleanup can finish when its owner is available.", 503);
      },
    };
  }
  async resolve(ref: AgentAttachment, owner: Actor): Promise<string> {
    if (!sameProvider(ref.owner, this.provider)) throw new AgentApiError("attachment_owner_mismatch", "Copy the attachment into this execution provider before starting a run.", 409);
    const record = await this.load(ref.id, owner);
    if (!record?.attachment || record.attachment.digest !== ref.digest || record.attachment.sizeBytes !== ref.sizeBytes || record.attachment.mediaType !== ref.mediaType)
      throw new AgentApiError("attachment_not_found", "The exact immutable attachment is unavailable.", 404);
    const file = path.join(this.folder(ref.id), "content"), bytes = await readFile(file);
    if (bytesHash(bytes) !== ref.digest) throw new AgentApiError("attachment_unavailable", "Stored attachment integrity verification failed.", 503);
    return file;
  }
}

async function exactFile(file: string, size: number) {
  const before = await stat(file);
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(size) || size > maxBytes) return null;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const matches = (actual: Awaited<ReturnType<typeof stat>>) => actual?.isFile() && actual.nlink === 1n &&
      actual.dev === before.dev && actual.ino === before.ino && actual.size === before.size &&
      actual.mtimeNs === before.mtimeNs && actual.ctimeNs === before.ctimeNs;
    if (!matches(await handle.stat({ bigint: true }))) return null;
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = await handle.read(bytes, offset, size - offset, offset);
      if (!read.bytesRead) return null;
      offset += read.bytesRead;
    }
    return matches(await handle.stat({ bigint: true })) && matches(await stat(file)) ? bytes : null;
  } finally { await handle.close(); }
}

function validAttachmentRecord(record: Record | null, id: string, provider: AgentProviderRef) {
  if (!record || !record.metadata || !Array.isArray(record.chunks) || !record.owner ||
    ![record.owner.userId, record.owner.principalId, record.owner.callerAppId, record.owner.callerInstallation].every(value => typeof value === "string" && value.length > 0)) return false;
  const { metadata, attachment, staging } = record, target = record.provider ?? attachment?.owner;
  if (!target || !sameProvider(target, provider) || !digest.test(metadata.digest) ||
    !Number.isSafeInteger(metadata.sizeBytes) || metadata.sizeBytes < 0 || metadata.sizeBytes > maxBytes ||
    metadata.count !== Math.max(1, Math.ceil(metadata.sizeBytes / chunkBytes)) ||
    !record.chunks.length || record.chunks.length > metadata.count ||
    new Set(record.chunks.map(chunk => chunk?.index)).size !== record.chunks.length ||
    staging && (staging.version !== 1 || !Number.isSafeInteger(staging.touchedAt) || staging.touchedAt < 0)) return false;
  if (attachment && (!sameProvider(attachment.owner, provider) || attachment.id !== id || attachment.digest !== metadata.digest ||
    attachment.sizeBytes !== metadata.sizeBytes || attachment.mediaType !== metadata.mediaType || record.chunks.length !== metadata.count)) return false;
  return record.chunks.every(chunk => chunk && Number.isInteger(chunk.index) && chunk.index >= 0 && chunk.index < metadata.count &&
    chunk.size === Math.min(chunkBytes, metadata.sizeBytes - chunk.index * chunkBytes) && digest.test(chunk.hash));
}

async function verifiedContent(directory: string, attachment: AgentAttachment, mounts: Set<string>) {
  const file = path.join(directory, "content");
  if (mounts.has(file)) return false;
  const bytes = await exactFile(file, attachment.sizeBytes);
  return bytes !== null && bytesHash(bytes) === attachment.digest;
}
