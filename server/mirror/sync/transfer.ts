import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import type { z } from "zod";
import {
  MIRROR_LIMITS, mirrorJsonBytes, mirrorRequests, type BatchResult, type MirrorBatch, type MirrorLease,
  type MirrorScan, type MirrorSkip, type MirrorSummary,
} from "../../../shared/mirror.ts";
import type { RemoteAgentPort } from "../../../shared/remote-agent.ts";
import { remoteRequest } from "../../remote-agent-stream.ts";
import { mirrorError } from "./errors.ts";
import { classifyFile } from "./source.ts";

type Requests = typeof mirrorRequests;
type Method = keyof Requests;
type UploadBlob = z.input<Requests["mirror.upload"]["input"]>["blobs"][number];
type Read = z.input<Requests["mirror.download"]["input"]>["reads"][number];
const gzipAsync = promisify(gzip), gunzipAsync = promisify(gunzip);

export async function encodeMirrorBytes(data: Uint8Array): Promise<{ encoding: "gzip" | "identity"; data: string }> {
  const raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (raw.length >= 128) {
    const compressed = await gzipAsync(raw);
    if (Math.ceil(compressed.length / 3) < Math.ceil(raw.length / 3)) return { encoding: "gzip", data: compressed.toString("base64") };
  }
  return { encoding: "identity", data: raw.toString("base64") };
}

export async function decodeMirrorBytes(encoding: "gzip" | "identity", bytes: Buffer, max: number): Promise<Buffer> {
  if (encoding === "identity") {
    if (bytes.length <= max) return bytes;
    throw mirrorError("limit", "Blob bytes exceed the request budget.");
  }
  try {
    const inflated = await gunzipAsync(bytes, { maxOutputLength: Math.max(1, max) });
    if (inflated.length > max) throw mirrorError("limit", "Inflated blob exceeds the request budget.");
    return inflated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw mirrorError("limit", "Inflated blob exceeds the request budget.");
    if (error instanceof Error && error.message.startsWith("mirror.")) throw error;
    throw mirrorError("invalid", "Invalid gzip blob.");
  }
}

// 除了原始 blob 字节，还要算 base64、JSON 转义、字段和数组分隔符。按未压缩的最大应答预留。
export function downloadFits(reads: readonly Read[]): boolean {
  const dataBytes = reads.reduce((sum, { length }) => sum + length, 0);
  if (reads.length > MIRROR_LIMITS.downloadReads || dataBytes > MIRROR_LIMITS.chunkBytes) return false;
  const blobs = reads.map(({ path, offset }) => ({ found: true, path, offset, encoding: "identity", data: "", eof: false }));
  return mirrorJsonBytes({ blobs }) + reads.reduce((sum, { length }) => sum + 4 * Math.ceil(length / 3), 0) <= MIRROR_LIMITS.responseBytes;
}

interface Window { active: number; waiters: Array<() => void> }
const windows = new WeakMap<RemoteAgentPort, Window>();
async function request<M extends Method>(port: RemoteAgentPort, method: M, input: z.input<Requests[M]["input"]>, signal: AbortSignal) {
  const live = AbortSignal.any([signal, port.signal]);
  live.throwIfAborted();
  let window = windows.get(port);
  if (!window) { window = { active: 0, waiters: [] }; windows.set(port, window); }
  if (window.active < MIRROR_LIMITS.inFlight) window.active++;
  else {
    const slot = window;
    await new Promise<void>((resolve, reject) => {
      const wake = () => { live.removeEventListener("abort", cancel); resolve(); };
      const cancel = () => {
        const i = slot.waiters.indexOf(wake);
        if (i >= 0) slot.waiters.splice(i, 1);
        reject(live.reason);
      };
      slot.waiters.push(wake);
      live.addEventListener("abort", cancel, { once: true });
    });
  }
  try {
    live.throwIfAborted();
    return await remoteRequest(port, method, input, live, { timeoutMs: MIRROR_LIMITS.requestTimeoutMs });
  } finally {
    const next = window.waiters.shift();
    if (next) next();
    else window.active--;
  }
}

/** 只合并同一份扫描；换 scanId 时丢弃已取页并重新从头开始。 */
export async function fetchBrainManifest(port: RemoteAgentPort, mirror: MirrorLease, signal: AbortSignal): Promise<MirrorScan> {
  let scan: MirrorScan = { entries: [], skipped: [] };
  let id: string | undefined, cursor: string | undefined;
  const seen = new Set<string>();
  for (;;) {
    const page = await request(port, "mirror.manifest", { ...mirror, ...(cursor && { cursor }) }, signal);
    if (page.scanId !== id) {
      scan = { entries: [], skipped: [] };
      id = page.scanId;
      seen.clear();
      if (cursor !== undefined) { cursor = undefined; continue; }
    }
    scan.entries.push(...page.entries);
    scan.skipped.push(...page.skipped);
    cursor = page.nextCursor;
    if (cursor !== undefined && seen.has(cursor)) throw mirrorError("invalid", "Manifest cursor repeated.");
    if (cursor === undefined) return scan;
    seen.add(cursor);
  }
}

export async function uploadBlobs(
  port: RemoteAgentPort, mirrorId: string, blobs: ReadonlyArray<{ sha256: string; size: number }>,
  read: (sha256: string, offset: number, length: number) => Promise<Uint8Array>, signal: AbortSignal,
): Promise<void> {
  const all = new Map<string, number>();
  for (const { sha256, size } of blobs) {
    if (all.has(sha256) && all.get(sha256) !== size) throw mirrorError("invalid", "Inconsistent upload sizes.");
    all.set(sha256, size);
  }
  const hashes = [...all.keys()], missing = new Set<string>(), complete = new Set<string>();
  for (let i = 0; i < hashes.length; i += MIRROR_LIMITS.hasHashes) {
    const sha256 = hashes.slice(i, i + MIRROR_LIMITS.hasHashes);
    const asked = new Set(sha256);
    for (const hash of (await request(port, "mirror.has", { mirrorId, sha256 }, signal)).missing) {
      if (!asked.has(hash)) throw mirrorError("invalid", "Unexpected missing blob hash.");
      missing.add(hash);
    }
  }
  let packet: UploadBlob[] = [], wire = 0, inflated = 0;
  // 请求结果立即接上错误处理。读源文件失败或取消时，也等待已经发出的请求停止。
  let active: Array<Promise<void>> = [];
  const failure = new TransferFailure();
  async function flush() {
    if (!packet.length) return;
    failure.check();
    const sent = packet, allowed = new Set(sent.map(({ sha256 }) => sha256));
    active.push(request(port, "mirror.upload", { mirrorId, blobs: sent }, signal).then((reply) => {
      for (const hash of reply.complete) {
        if (!allowed.has(hash)) throw mirrorError("invalid", "Unexpected completed blob hash.");
        complete.add(hash);
      }
    }).catch((error: unknown) => failure.record(error)));
    packet = []; wire = 0; inflated = 0;
    if (active.length < MIRROR_LIMITS.inFlight) return;
    await Promise.all(active);
    active = [];
    failure.check();
  }
  try {
    for (const sha256 of missing) {
      const size = all.get(sha256)!;
      for (let offset = 0; offset < Math.max(1, size); offset += MIRROR_LIMITS.chunkBytes) {
        signal.throwIfAborted();
        port.signal.throwIfAborted();
        failure.check();
        const length = Math.min(MIRROR_LIMITS.chunkBytes, size - offset);
        const raw = length === 0 ? Buffer.alloc(0) : await read(sha256, offset, length);
        if (raw.byteLength !== length) throw mirrorError("conflict", "Hand file size changed while uploading.");
        const blob = { sha256, size, offset, ...await encodeMirrorBytes(raw) };
        const added = Buffer.from(blob.data, "base64").length;
        if (packet.length >= MIRROR_LIMITS.uploadBlobs || wire + added > MIRROR_LIMITS.chunkBytes ||
            inflated + length > MIRROR_LIMITS.inflatedBytes ||
            mirrorJsonBytes({ mirrorId, blobs: [...packet, blob] }) > MIRROR_LIMITS.responseBytes) await flush();
        packet.push(blob); wire += added; inflated += length;
      }
    }
    await flush();
  } finally { await Promise.all(active); }
  failure.check();
  if ([...missing].some((sha) => !complete.has(sha))) throw mirrorError("conflict", "Brain did not verify all uploaded contents.");
}

export async function applyOnBrain(port: RemoteAgentPort, batch: MirrorBatch, signal: AbortSignal): Promise<BatchResult> {
  const live = AbortSignal.any([signal, port.signal]);
  const { mirrorId, batchId } = batch;
  const checked = (result: BatchResult) => {
    if (result.batchId !== batchId || result.results.length !== batch.ops.length) throw mirrorError("invalid", "Batch receipt does not match its operations.");
    return result;
  };
  for (;;) {
    const state = await request(port, "mirror.batch", { mirrorId, batchId }, live);
    if (state.state === "done") return checked(state.result);
    // apply 原子核对租约，不用 mirror.open 激活旧代次，也不在断线时自动重试。
    if (state.state !== "in_progress") return checked(await request(port, "mirror.apply", batch, live));
    await delay(75, undefined, { signal: live });
  }
}

class TransferFailure {
  #first?: { error: unknown };
  record(error: unknown) { this.#first ??= { error }; }
  check() { if (this.#first) throw this.#first.error; }
}

type Download = { path: string; sha256: string; size: number };

/** 同文件按偏移检查和写入，最后验证完整内容。任何变动/丢失都不返回该路径。 */
export async function downloadFromBrain(
  port: RemoteAgentPort, mirror: MirrorLease, files: ReadonlyArray<Download>, stageDir: string, signal: AbortSignal,
): Promise<Map<string, string>> {
  if (!files.length) return new Map();
  signal.throwIfAborted();
  await mkdir(stageDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(stageDir, "download-"));
  const states = files.map((file, i) => ({ ...file, temp: path.join(dir, String(i)), received: 0, bad: false }));
  type Target = (typeof states)[number];
  let pending: Array<Promise<void>> = [];
  let packet: Array<{ read: Read; target: Target }> = [];
  const failure = new TransferFailure();
  async function flush() {
    if (!packet.length) return;
    failure.check();
    const batch = packet;
    packet = [];
    pending.push((async () => {
      const reads = batch.map(({ read }) => read);
      const { blobs } = await request(port, "mirror.download", { ...mirror, reads }, signal);
      if (blobs.length !== reads.length) throw mirrorError("invalid", "Incomplete download response.");
      for (const [index, { read, target }] of batch.entries()) {
        signal.throwIfAborted();
        const blob = blobs[index];
        if (blob.path !== read.path || (blob.found && blob.offset !== read.offset)) throw mirrorError("invalid", "Mismatched download response.");
        if (!blob.found) { target.bad = true; continue; }
        const data = await decodeMirrorBytes(blob.encoding, Buffer.from(blob.data, "base64"), read.length);
        if (data.length !== Math.min(read.length, target.size - read.offset) || blob.eof !== (read.offset + data.length === target.size)) {
          target.bad = true;
          continue;
        }
        const fd = await open(target.temp, "r+");
        try {
          for (let done = 0; done < data.length;) {
            const { bytesWritten } = await fd.write(data, done, data.length - done, read.offset + done);
            if (!bytesWritten) throw mirrorError("invalid", "Download write did not make progress.");
            done += bytesWritten;
          }
          target.received += data.length;
        } finally { await fd.close(); }
      }
    })().catch((error: unknown) => failure.record(error)));
    if (pending.length < MIRROR_LIMITS.inFlight) return;
    await Promise.all(pending);
    pending = [];
    failure.check();
  }
  try {
    for (const target of states) {
      signal.throwIfAborted();
      await (await open(target.temp, "wx", 0o600)).close();
      for (let offset = 0; offset < Math.max(1, target.size);) {
        const read = { path: target.path, offset, length: Math.min(MIRROR_LIMITS.chunkBytes, Math.max(1, target.size - offset)) };
        const overhead = mirrorJsonBytes({ blobs: [{ found: true, path: read.path, offset, encoding: "identity", data: "", eof: false }] });
        read.length = Math.min(read.length, 3 * Math.floor((MIRROR_LIMITS.responseBytes - overhead) / 4));
        if (read.length <= 0) throw mirrorError("limit", "Download path exceeds the frame budget.");
        if (!downloadFits([...packet.map((item) => item.read), read])) await flush();
        packet.push({ read, target });
        offset += read.length;
      }
    }
    await flush();
    await Promise.all(pending);
    failure.check();
    const result = new Map<string, string>();
    for (const file of states) {
      if (!file.bad && file.received === file.size) {
        const actual = await classifyFile(file.temp, signal);
        if (actual.type === "text" && actual.sha256 === file.sha256 && actual.size === file.size) {
          result.set(file.path, file.temp);
          continue;
        }
      }
      await rm(file.temp, { force: true });
    }
    if (!result.size) await rm(dir, { recursive: true, force: true });
    return result;
  } catch (error) {
    await Promise.all(pending);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function sendMetadata(
  port: RemoteAgentPort, mirror: MirrorLease, skipped: readonly MirrorSkip[], summary: MirrorSummary, signal: AbortSignal,
): Promise<void> {
  let page = 0, rows: MirrorSkip[] = [];
  for (const item of skipped) {
    if (rows.length >= MIRROR_LIMITS.metadataPage ||
        mirrorJsonBytes({ ...mirror, page, final: true, summary, skipped: [...rows, item] }) > MIRROR_LIMITS.responseBytes) {
      await request(port, "mirror.metadata", { ...mirror, page: page++, final: false, skipped: rows }, signal);
      rows = [];
    }
    rows.push(item);
  }
  await request(port, "mirror.metadata", { ...mirror, page, final: true, summary, skipped: rows }, signal);
}
