import type { z } from "zod";
import { MIRROR_LIMITS, mirrorJsonBytes, mirrorRequests, type MirrorIdentity, type MirrorLease, type MirrorSummary } from "../../../shared/mirror.ts";
import { mirrorError, mirrorErrorOf } from "./errors.ts";
import { mirrorLayout, type MirrorLayout } from "./layout.ts";
import { assertMirrorAvailable, mirrorSkippedPath, openBlobCache, openMirrorStore, openRegisteredMirror, readMirrorRegistration, verifyMirrorRoot } from "./store.ts";
import { decodeMirrorBytes, downloadFits, encodeMirrorBytes } from "./transfer.ts";

export type MirrorRequestMethod = keyof typeof mirrorRequests;
export type MirrorRequestHandlers = {
  [M in MirrorRequestMethod]: (
    input: z.output<(typeof mirrorRequests)[M]["input"]>, signal: AbortSignal,
  ) => Promise<z.input<(typeof mirrorRequests)[M]["output"]>>;
};

export interface MirrorInfo {
  lease: MirrorLease;
  project: string;
  layout: MirrorLayout;
  /** 最近一次同代次已提交的元数据；分页未结束时不暴露半份结果。 */
  metadata?: { summary: MirrorSummary; skippedPath: string };
}

function layoutFor(paseoHome: string, deviceId: string, mirrorId: string, project = "workspace") {
  try { return mirrorLayout(paseoHome, deviceId, mirrorId, project); }
  catch { throw mirrorError("invalid", "Invalid mirror or device ID."); }
}

/** 单次原子读取返回绑定项目、租约和已发布的元数据，供 L4 恢复 cwd 和提示。 */
export async function readMirrorInfo(paseoHome: string, deviceId: string, mirror: MirrorIdentity, signal?: AbortSignal): Promise<MirrorInfo> {
  return withMirrorError(signal, async () => {
    const { mirrorId } = mirror;
    const meta = layoutFor(paseoHome, deviceId, mirrorId).meta;
    assertMirrorAvailable(meta);
    const record = await readMirrorRegistration(meta);
    if (record?.lease.mirrorId !== mirrorId || record.released) throw mirrorError("not_found", "Mirror is not registered for this device.");
    const layout = layoutFor(paseoHome, deviceId, mirrorId, record.project);
    await verifyMirrorRoot(layout, record);
    assertMirrorAvailable(meta);
    return {
      lease: record.lease, project: record.project, layout,
      ...(record.metadata && { metadata: { summary: record.metadata.summary, skippedPath: mirrorSkippedPath(layout, record.metadata.file) } }),
    };
  });
}

async function withMirrorError<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  try {
    const result = await run();
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (mirrorErrorOf(error)) throw error;
    throw mirrorError("invalid", "Mirror storage operation failed.");
  }
}

/** 只处理引擎的普通请求；提示、轮次状态及真实连接注册归 L4。 */
export function createMirrorRequestHandlers({ paseoHome, deviceId }: { paseoHome: string; deviceId: string }): MirrorRequestHandlers {
  const locate = (id: string, project?: string) => layoutFor(paseoHome, deviceId, id, project);
  // scan 的哈希缓存随连接保留；各连接的修改仍由 store 的同一临界区协调。
  const stores = new Map<string, ReturnType<typeof openMirrorStore>>();
  async function storeFor(id: string, includeReleased = false) {
    const hint = locate(id);
    const record = await readMirrorRegistration(hint.meta);
    if (record?.lease.mirrorId !== id || (!includeReleased && record.released)) return undefined;
    let store = stores.get(id);
    if (!store) {
      store = openMirrorStore(locate(id, record.project));
      stores.set(id, store);
    }
    return store;
  }
  async function requireStore(id: string) {
    const store = await storeFor(id, true);
    if (!store) throw mirrorError("not_found", "Mirror is not registered for this device.");
    return store;
  }
  const cacheFor = (mirrorId: string) => openBlobCache(locate(mirrorId).cache);

  return {
    "mirror.verify": (_, signal) => withMirrorError(signal, async () => ({ rootIdentity: true as const })),
    "mirror.open": ({ mirrorId, generation, project }, signal) => withMirrorError(signal, () =>
      openRegisteredMirror(locate(mirrorId, project), { mirrorId, generation }, project, (name) => locate(mirrorId, name), signal)),
    "mirror.manifest": ({ mirrorId, generation, cursor, limit }, signal) => withMirrorError(signal, async () =>
      (await requireStore(mirrorId)).manifest({ mirrorId, generation }, cursor, limit, signal)),
    "mirror.has": ({ mirrorId, sha256 }, signal) => withMirrorError(signal, async () => {
      if (!await storeFor(mirrorId)) throw mirrorError("not_found", "Mirror is not registered for this device.");
      return { missing: await cacheFor(mirrorId).missing(sha256) };
    }),
    "mirror.upload": (input, signal) => withMirrorError(signal, async () => {
      if (!await storeFor(input.mirrorId)) throw mirrorError("not_found", "Mirror is not registered for this device.");
      if (mirrorJsonBytes(input) > MIRROR_LIMITS.responseBytes) throw mirrorError("limit", "Upload exceeds the frame budget.");
      const encoded = input.blobs.map(({ data }) => Buffer.from(data, "base64"));
      if (encoded.reduce((sum, bytes) => sum + bytes.length, 0) > MIRROR_LIMITS.chunkBytes) throw mirrorError("limit", "Upload exceeds the blob budget.");
      const cache = cacheFor(input.mirrorId), chunks = [];
      let remaining: number = MIRROR_LIMITS.inflatedBytes;
      for (const [index, { encoding, sha256, offset, size }] of input.blobs.entries()) {
        signal.throwIfAborted();
        const data = await decodeMirrorBytes(encoding, encoded[index], remaining);
        if (offset > size || data.length > size - offset || (size > 0 && !data.length)) throw mirrorError("invalid", "Invalid blob range.");
        remaining -= data.length;
        chunks.push({ sha256, offset, size, data });
      }
      const complete = new Set<string>();
      for (const chunk of chunks) {
        signal.throwIfAborted();
        if (await cache.write(chunk)) complete.add(chunk.sha256);
      }
      return { complete: [...complete] };
    }),
    "mirror.apply": (batch, signal) => withMirrorError(signal, async () =>
      (await requireStore(batch.mirrorId)).apply(batch, cacheFor(batch.mirrorId), signal)),
    "mirror.batch": ({ mirrorId, batchId }, signal) => withMirrorError(signal, async () =>
      (await requireStore(mirrorId)).batch(batchId)),
    "mirror.download": ({ mirrorId, generation, reads }, signal) => withMirrorError(signal, async () => {
      const store = await requireStore(mirrorId);
      if (!downloadFits(reads)) throw mirrorError("limit", "Download exceeds the response budget.");
      const blobs: z.input<(typeof mirrorRequests)["mirror.download"]["output"]>["blobs"] = [];
      for (const read of reads) {
        const found = await store.read({ mirrorId, generation }, read.path, read.offset, read.length, signal);
        if (!found) blobs.push({ found: false, path: read.path });
        else blobs.push({ found: true, path: read.path, offset: read.offset, eof: found.eof, ...await encodeMirrorBytes(found.data) });
      }
      return { blobs };
    }),
    "mirror.metadata": ({ mirrorId, generation, page, final, skipped, summary }, signal) => withMirrorError(signal, async () =>
      (await requireStore(mirrorId)).writeMetadata({ mirrorId, generation }, page, final, skipped, summary).then(() => ({}))),
    "mirror.release": ({ mirrorId, generation }, signal) => withMirrorError(signal, async () => {
      const store = await storeFor(mirrorId, true);
      if (!store) return { removed: false };
      const removed = await store.release({ mirrorId, generation });
      stores.delete(mirrorId);
      return { removed };
    }),
  };
}
