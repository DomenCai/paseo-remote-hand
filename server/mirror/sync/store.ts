import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, open, readdir, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  BatchResultSchema, MIRROR_LIMITS, MirrorBatchSchema, MirrorDirectoryBindingSchema, MirrorLeaseSchema, MirrorSkipSchema, MirrorSummarySchema, Sha256Schema,
  mirrorJsonBytes, sameEntryState, type ApplyOp, type BatchResult, type ManifestEntry, type MirrorBatch, type MirrorDirectoryBinding, type MirrorLease,
  type MirrorScan, type MirrorSkip, type MirrorSummary, type mirrorRequests,
} from "../../../shared/mirror.ts";
import { readMirrorJson, writeMirrorJson } from "./baseline.ts";
import { mirrorError, mirrorErrorOf } from "./errors.ts";
import { mirrorArchiveDigest } from "./archive.ts";
import { MirrorDirectorySchema, type MirrorLayout } from "./layout.ts";
import { isObservedDirectory, observedDirectoryDetail } from "./reconcile.ts";
import {
  caseKey, checkCase, classifyFile, inspectLeaf, isConflictPath, isExecConfig, mirrorLeaf, missingFile, publishNewMirrorFile,
  readableDirectory, readLeafBytes, safeLink, statIfPresent, statKey, usablePath,
} from "./source.ts";

export interface BlobCache {
  missing(sha256: readonly string[]): Promise<string[]>;
  write(chunk: { sha256: string; size: number; offset: number; data: Uint8Array }): Promise<boolean>;
  materialize(sha256: string, dest: string, executable: boolean): Promise<void>;
}

// 同一进程的独立连接共用这些临界区；插件重启后有意图但无执行者的批次可续接。
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).then(run, run);
  queues.set(key, result);
  const clear = () => { if (queues.get(key) === result) queues.delete(key); };
  void result.then(clear, clear);
  return result;
}

const hashBytes = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const noSignal = new AbortController().signal;

// 分片索引只在进程内；重启丢失未完成的上传，但不影响已校验发布的内容（mirror.has 会补传）。
interface PartialBlob { file: string; size: number; intervals: Array<[number, number]> }
const partials = new Map<string, PartialBlob>();

export function openBlobCache(dir: string): BlobCache {
  function blobPath(sha: string) {
    if (!Sha256Schema.safeParse(sha).success) throw mirrorError("invalid", "Invalid blob hash.");
    return path.resolve(dir, sha.slice(0, 2), sha);
  }
  async function cached(file: string) {
    const info = await statIfPresent(file);
    if (info && !info.isFile()) throw mirrorError("invalid", "Invalid cache entry.");
    return !!info;
  }
  return {
    async missing(hashes) {
      const missing: string[] = [];
      // 分窗口避免一个 has 请求同时打开上千个 fd。
      for (let i = 0; i < hashes.length; i += 32) {
        const slice = hashes.slice(i, i + 32);
        const present = await Promise.all(slice.map((sha) => cached(blobPath(sha))));
        missing.push(...slice.filter((_, i) => !present[i]));
      }
      return missing;
    },
    write({ sha256, size, offset, data }) {
      const dest = blobPath(sha256);
      return serialized(dest, async () => {
        if (!Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || offset < 0 || size < offset ||
            data.byteLength > size - offset || (size !== 0 && data.byteLength === 0)) {
          throw mirrorError("invalid", "Invalid blob range.");
        }
        if (await cached(dest)) return true;
        let partial = partials.get(dest);
        const discard = async (file: string) => {
          partials.delete(dest);
          await rm(file, { force: true });
        };
        if (partial && partial.size !== size) {
          await discard(partial.file);
          throw mirrorError("invalid", "Inconsistent blob size.");
        }
        if (!partial) {
          await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
          const file = path.join(path.dirname(dest), `.${sha256}.part`);
          await rm(file, { force: true });
          await (await open(file, "wx", 0o600)).close();
          partial = { file, size, intervals: [] };
          partials.set(dest, partial);
        }
        try {
          const fd = await open(partial.file, "r+");
          try {
            for (let done = 0; done < data.byteLength;) {
              const { bytesWritten } = await fd.write(data, done, data.byteLength - done, offset + done);
              if (!bytesWritten) throw mirrorError("invalid", "Blob write did not make progress.");
              done += bytesWritten;
            }
          } finally { await fd.close(); }
          partial.intervals = mergeRange(partial.intervals, offset, offset + data.byteLength);
          if (partial.intervals.length !== 1 || partial.intervals[0][0] !== 0 || partial.intervals[0][1] !== size) return false;
          const state = await classifyFile(partial.file, noSignal);
          if (state.type !== "text" || state.sha256 !== sha256 || state.size !== size) throw mirrorError("invalid", "Blob hash or text content does not match.");
          // 仅用于原子发布缓存文件，不会把硬链接交给镜像工作树。
          await link(partial.file, dest).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
          await discard(partial.file);
          return true;
        } catch (error) {
          await discard(partial.file);
          throw error;
        }
      });
    },
    async materialize(sha256, dest, executable) {
      const source = blobPath(sha256);
      if (!await cached(source)) throw mirrorError("not_found", "Blob is missing from the cache.");
      await copyFile(source, dest, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      await chmod(dest, executable ? 0o755 : 0o644);
    },
  };
}

function mergeRange(ranges: Array<[number, number]>, start: number, end: number): Array<[number, number]> {
  const next: Array<[number, number]> = [];
  for (const [a, b] of [...ranges, [start, end] as [number, number]].sort((a, b) => a[0] - b[0])) {
    const last = next.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(b, last[1]);
    else next.push([a, b]);
  }
  return next;
}

export type BatchState = z.output<(typeof mirrorRequests)["mirror.batch"]["output"]>;
export interface MirrorStore {
  readonly layout: MirrorLayout;
  manifest(lease: MirrorLease, cursor: string | undefined, limit: number | undefined, signal: AbortSignal):
    Promise<MirrorScan & { scanId: string; nextCursor?: string }>;
  apply(batch: MirrorBatch, cache: BlobCache, signal: AbortSignal): Promise<BatchResult>;
  batch(batchId: string): Promise<BatchState>;
  read(lease: MirrorLease, path: string, offset: number, length: number, signal: AbortSignal):
    Promise<{ data: Uint8Array; eof: boolean } | undefined>;
  writeMetadata(lease: MirrorLease, page: number, final: boolean, skipped: readonly MirrorSkip[], summary?: MirrorSummary): Promise<void>;
  release(lease: MirrorLease, beforeRemove?: () => Promise<void>): Promise<boolean>;
  archive(lease: MirrorLease, sessionId: string, baseline: string, signal: AbortSignal, canArchive: () => Promise<boolean>, probe?: true): Promise<boolean>;
}

const registrationSchema = MirrorDirectoryBindingSchema.extend({
  lease: MirrorLeaseSchema, directory: MirrorDirectorySchema, released: z.boolean(),
  rootStamp: z.string().min(1),
  metadata: z.strictObject({ summary: MirrorSummarySchema, file: z.uuid() }).optional(),
});
type Registration = z.infer<typeof registrationSchema>;
const registrationPath = (meta: string) => path.join(meta, "registration.json");
const skippedPath = (meta: string, file: string) => path.join(meta, "metadata", `${file}.json`);
export const readMirrorRegistration = (meta: string) => readMirrorJson(registrationPath(meta), registrationSchema);
export const mirrorSkippedPath = (layout: MirrorLayout, file: string) => skippedPath(layout.meta, file);

async function rootStamp(root: string) {
  const info = await bigStat(root);
  if (!info) return undefined;
  if (!info.isDirectory()) throw mirrorError("conflict", "The registered mirror root is no longer a directory.");
  // 目录内容会改变 ctime；用身份与创建时间区分原目录和同路径替换。
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function checkRoot(stamp: string | undefined, expected: string | undefined): string {
  if (!stamp || (expected !== undefined && stamp !== expected))
    throw mirrorError("conflict", "The registered mirror directory is missing or was replaced. Restore it before syncing.");
  return stamp;
}

/** mirrors、设备、工作树均须是登记树内的真实目录，不沿本地符号链接访问外部路径。 */
async function checkedMirrorPath(layout: MirrorLayout, createParents = false): Promise<string> {
  const tree = path.dirname(layout.root), device = path.dirname(tree), mirrors = path.dirname(device);
  const data = path.dirname(mirrors);
  if (createParents) await mkdir(data, { recursive: true, mode: 0o700 });
  let parent = await realpath(data);
  for (const segment of [path.basename(mirrors), path.basename(device), path.basename(tree)]) {
    parent = path.join(parent, segment);
    if (createParents) await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent)
      throw mirrorError("conflict", "A registered mirror directory cannot be reached through a symbolic link.");
  }
  return path.join(parent, path.basename(layout.root));
}

export async function verifyMirrorRoot(layout: MirrorLayout, record: Registration): Promise<string> {
  const root = await checkedMirrorPath(layout);
  checkRoot(await rootStamp(root), record.rootStamp);
  return root;
}

const batchRecordSchema = z.strictObject({
  batch: MirrorBatchSchema, results: BatchResultSchema.shape.results.element.array().max(MIRROR_LIMITS.applyOps), intent: z.boolean(),
  createStamp: z.string().optional(),
}).refine(({ batch, results, intent }) => results.length <= batch.ops.length && (!intent || results.length < batch.ops.length));
type BatchRecord = z.infer<typeof batchRecordSchema>;
type Status = BatchResult["results"][number];
const executing = new Map<string, string>();
const removing = new Set<string>();
export function assertMirrorAvailable(meta: string) {
  if (removing.has(path.resolve(meta))) throw mirrorError("busy", "This mirror is being removed.");
}
const isSameBatch = (left: MirrorBatch, right: MirrorBatch) => JSON.stringify(left) === JSON.stringify(right);
const resultOf = (record: BatchRecord): BatchResult => ({ batchId: record.batch.batchId, results: record.results });

function checkLease(record: Registration | undefined, lease: MirrorLease): Registration {
  if (record?.lease.mirrorId !== lease.mirrorId) throw mirrorError("not_found", "Mirror is not registered.");
  if (record.lease.generation !== lease.generation || record.released) throw mirrorError("stale_generation", "Mirror lease is no longer current.");
  return record;
}

export function openMirrorStore(layout: MirrorLayout): MirrorStore {
  const key = path.resolve(layout.meta);
  const batchPath = (id: string) => {
    if (!z.uuid().safeParse(id).success) throw mirrorError("invalid", "Invalid mirror batch ID.");
    return path.join(key, "batches", `${id}.json`);
  };
  const readBatch = (id: string) => readMirrorJson(batchPath(id), batchRecordSchema);
  const getLease = async (lease: MirrorLease) => checkLease(await readMirrorRegistration(key), lease);
  const resolvedRoot = (lease: MirrorLease) => getLease(lease).then((record) => verifyMirrorRoot(layout, record));
  const hashes: CachedHashes = new Map();
  function forLease<T>(lease: MirrorLease, signal: AbortSignal, run: () => Promise<T>) {
    assertMirrorAvailable(key);
    return serialized(key, async () => {
      signal.throwIfAborted();
      await getLease(lease);
      return run();
    });
  }
  async function removal(lease: MirrorLease, run: (record: Registration) => Promise<boolean>) {
    const current = await readMirrorRegistration(key);
    if (current?.lease.mirrorId === lease.mirrorId && current.lease.generation !== lease.generation)
      throw mirrorError("stale_generation", "Mirror lease is no longer current.");
    if (executing.has(key) || queues.has(key)) throw mirrorError("busy", "Mirror operations are still running.");
    assertMirrorAvailable(key);
    removing.add(key);
    try {
      return await serialized(key, async () => {
        const record = await readMirrorRegistration(key);
        if (!record || record.lease.mirrorId !== lease.mirrorId) return false;
        if (record.lease.generation !== lease.generation) throw mirrorError("stale_generation", "Mirror lease is no longer current.");
        return run(record);
      });
    } finally { removing.delete(key); }
  }
  async function forgetWorkFiles(record: Registration) {
    await writeMirrorJson(registrationPath(key), { ...record, released: true, metadata: undefined });
    for (const name of ["metadata", "metadata-pages", "apply-stage"])
      await rm(path.join(key, name), { recursive: true, force: true });
    hashes.clear();
  }
  return {
    layout,
    manifest: (lease, cursor, limit, signal) => forLease(lease, signal, async () => {
      const root = await resolvedRoot(lease);
      const scan = await scanMirror(root, hashes, signal);
      await resolvedRoot(lease);
      return manifestPage(lease, scan, cursor, limit);
    }),
    async apply(input, cache, signal) {
      const batch = MirrorBatchSchema.parse(input);
      const file = batchPath(batch.batchId);
      if (executing.has(key)) throw mirrorError("busy", "A mirror batch is already running.");
      executing.set(key, batch.batchId);
      try {
        return await forLease(batch, signal, async () => {
          const previous = await readBatch(batch.batchId);
          if (previous && !isSameBatch(batch, previous.batch)) throw mirrorError("invalid", "Batch ID is bound to different operations or a different lease.");
          const record: BatchRecord = previous ?? { batch, results: [], intent: false };
          if (!previous) await writeMirrorJson(file, record);
          if (record.results.length === batch.ops.length) return resultOf(record);
          const stageDir = path.join(key, "apply-stage");
          await mkdir(stageDir, { recursive: true, mode: 0o700 });
          const root = await resolvedRoot(batch);
          while (record.results.length < batch.ops.length) {
            signal.throwIfAborted();
            const i = record.results.length;
            const temp = path.join(stageDir, `${batch.batchId}.${i}`);
            const status = await applyOne(root, batch.ops[i], cache, temp, record, signal, async (createStamp) => {
              await writeMirrorJson(file, { ...record, intent: true, createStamp });
              record.intent = true;
              record.createStamp = createStamp;
            });
            record.results.push(status);
            record.intent = false;
            delete record.createStamp;
            // 不受取消影响：先持久化本项的结果，之后才丢弃意图的文件证据。
            await writeMirrorJson(file, record);
            await rm(temp, { force: true });
          }
          return resultOf(record);
        });
      } finally { executing.delete(key); }
    },
    async batch(id) {
      const record = await readBatch(id);
      if (!record) return { state: "unknown" };
      if (record.results.length === record.batch.ops.length) return { state: "done", result: resultOf(record) };
      return { state: executing.get(key) === id ? "in_progress" : "paused" };
    },
    read: (lease, relative, offset, length, signal) => forLease(lease, signal, async () => {
      const file = await mirrorLeaf(await resolvedRoot(lease), relative);
      const info = await statIfPresent(file);
      if (!info) return undefined;
      if (!info.isFile()) throw mirrorError("invalid", "Not a readable mirror file.");
      return readLeafBytes(file, offset, length, signal).catch((error: unknown) => {
        if (!missingFile(error)) throw error;
        return undefined;
      });
    }),
    writeMetadata: (lease, page, final, skipped, summary) => forLease(lease, noSignal, async () => {
      await commitMetadata(key, await getLease(lease), page, final, skipped, summary);
    }),
    release: (lease, beforeRemove) => removal(lease, async (record) => {
      await beforeRemove?.();
      const root = await checkedMirrorPath(layout);
      const stamp = await rootStamp(root);
      if (stamp !== undefined) checkRoot(stamp, record.rootStamp);
      // 用户主动清理仍保留原来的代次水位。
      await forgetWorkFiles(record);
      await rm(root, { recursive: true, force: true });
      return !record.released;
    }),
    archive: (lease, sessionId, baseline, signal, canArchive, probe) => removal(lease, async (record) => {
      if (record.sessionId !== sessionId) throw mirrorError("invalid", "Mirror belongs to another conversation.");
      const tombstone = path.join(key, "archived-root");
      const root = await checkedMirrorPath(layout);
      const quarantined = await rootStamp(tombstone);
      const current = await rootStamp(root);
      if (quarantined) {
        // 改名是删除工作目录的提交点；响应丢失后只可继续删除同一个已移出的目录。
        if (current || quarantined !== record.rootStamp) throw mirrorError("conflict", "The archived mirror directory was replaced.");
      } else if (record.released) {
        if (current) throw mirrorError("conflict", "The mirror directory was not removed.");
        return true;
      } else {
        if (current !== record.rootStamp) throw mirrorError("conflict", "Cannot verify the registered mirror directory.");
        if (probe) return false;
        const batches = await readdir(path.join(key, "batches")).catch((error: unknown) => {
          if (missingFile(error)) return [];
          throw error;
        });
        for (const name of batches) {
          if (!name.endsWith(".json")) continue;
          const batch = await readBatch(name.slice(0, -5));
          if (!batch || batch.results.length !== batch.batch.ops.length) return false;
        }
        // 不复用会话缓存；任何不受同步范围覆盖的磁盘内容都无法确认已写回。
        if (!await canArchive()) return false;
        const scan = await scanMirror(root, new Map(), signal, true);
        if (scan.skipped.some((item) => !isObservedDirectory(item)) ||
          mirrorArchiveDigest(scan.entries.map(({ path, ...state }) => [path, state])) !== baseline) return false;
        const confirmed = await checkedMirrorPath(layout);
        if (root !== confirmed || await rootStamp(confirmed) !== current) return false;
        signal.throwIfAborted();
        await rename(root, tombstone);
      }
      await forgetWorkFiles(record);
      await rm(tombstone, { recursive: true, force: true });
      return true;
    }),
  };
}

/** 首次登记与恢复都在镜像的临界区；只用完整身份取回已分配的目录。 */
export async function openRegisteredMirror(
  meta: string, lease: MirrorLease, binding: MirrorDirectoryBinding,
  locate: (directory?: z.output<typeof MirrorDirectorySchema>) => Promise<{ directory: z.output<typeof MirrorDirectorySchema>; layout: MirrorLayout }>,
  signal?: AbortSignal,
) {
  const key = path.resolve(meta);
  assertMirrorAvailable(key);
  return serialized(key, async () => {
    const record = await readMirrorRegistration(key);
    signal?.throwIfAborted();
    if (record && (record.lease.mirrorId !== lease.mirrorId || record.lease.generation > lease.generation ||
      (record.released && record.lease.generation === lease.generation))) throw mirrorError("stale_generation", "Mirror lease is no longer current.");
    if (record && (record.worktree !== binding.worktree || record.sessionId !== binding.sessionId))
      throw mirrorError("invalid", "Mirror is registered to another hand worktree or conversation.");
    const { directory, layout } = await locate(record?.directory);
    const created = !record || record.released;
    const root = await checkedMirrorPath(layout, created);
    if (created) {
      const existing = await rootStamp(root);
      if (record?.released && existing === record.rootStamp) await rm(root, { recursive: true, force: true });
      else if (existing && (record || (await readdir(root)).length))
        throw mirrorError("conflict", "Mirror directory exists outside its registration.");
      if (!existing || record?.released) await mkdir(root, { mode: 0o700 });
    }
    const stamp = checkRoot(await rootStamp(root), created ? undefined : record.rootStamp);
    if (created || record.lease.generation !== lease.generation) {
      const { project, worktree, sessionId } = record ?? binding;
      await writeMirrorJson(registrationPath(key), { lease, project, worktree, sessionId, directory, released: false, rootStamp: stamp });
    }
    return { created };
  });
}

const bigStat = (file: string) => lstat(file, { bigint: true }).catch((error: unknown) => {
  if (!missingFile(error)) throw error;
  return undefined;
});
const createStampOf = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.nlink}`;

async function resumeCreate(file: string, stage: string, createStamp: string | undefined, current: ApplyOp["expect"], next: ApplyOp["next"]): Promise<Status | undefined> {
  const temp = await bigStat(stage);
  if (!temp || !createStamp) return "conflict";
  const target = await bigStat(file);
  // 新建用 link 发布，回执前保留两条路径。必须是同一 inode，不能把其他进程写的相同内容当成我们的提交。
  if (target && temp.nlink > 1n && temp.ino !== 0n && temp.dev === target.dev && temp.ino === target.ino) {
    return sameEntryState(current, next) ? "applied" : "conflict";
  }
  // 目标再次消失也不能直接重试：link/unlink 会改变暂存 inode 的 ctime。
  if (target || current.type !== "absent" || createStampOf(temp) !== createStamp) return "conflict";
  return undefined;
}

async function resumeIntent(op: ApplyOp, file: string, stage: string, stamp: string | undefined, current: ApplyOp["expect"]) {
  if (op.expect.type === "absent" && op.next.type !== "absent") {
    // 已有期望目标即可确认；仍无链接则走独占创建，不覆盖并发写入。
    if (op.next.type === "symlink") {
      if (current.type === "absent") return undefined;
      return sameEntryState(current, op.next) ? "applied" : "conflict";
    }
    return resumeCreate(file, stage, stamp, current, op.next);
  }
  // 替换/删除仍以改名为提交点；暂存文件移出/移入可判断是否已提交。
  const stageExists = !!await statIfPresent(stage);
  if ((op.next.type === "absent") === stageExists) return sameEntryState(current, op.next) ? "applied" : "conflict";
  return undefined;
}

async function applyOne(
  root: string, op: ApplyOp, cache: BlobCache, stage: string, record: Pick<BatchRecord, "intent" | "createStamp">,
  signal: AbortSignal, persistIntent: (createStamp?: string) => Promise<void>,
): Promise<Status> {
  const recovering = record.intent;
  const deleting = op.next.type === "absent";
  const creating = !deleting && op.expect.type === "absent";
  const observe = async () => {
    const file = await mirrorLeaf(root, op.path);
    const parent = path.dirname(file);
    if (await statIfPresent(parent)) await checkCase(parent, path.basename(file));
    return inspectLeaf(root, file, await statIfPresent(file), signal);
  };
  try {
    const file = await mirrorLeaf(root, op.path);
    const current = await observe();
    if (typeof current === "string" || current.type === "binary") return "conflict";
    if (recovering) {
      const status = await resumeIntent(op, file, stage, record.createStamp, current);
      if (status !== undefined) return status;
    }
    if (!sameEntryState(current, op.expect)) return "conflict";
    if (sameEntryState(current, op.next)) return "applied";
    if (!deleting) {
      await mirrorLeaf(root, op.path, true);
      if (!recovering) await rm(stage, { force: true });
      if (op.next.type === "text") {
        if (!recovering) await cache.materialize(op.next.sha256, stage, op.next.executable);
        else if (!sameEntryState(await classifyFile(stage, signal), op.next)) return "rejected";
        const stat = await lstat(stage);
        if (!stat.isFile() || stat.size !== op.next.size || ((stat.mode & 0o111) !== 0) !== op.next.executable) return "rejected";
      } else if (op.next.type === "symlink" && !creating) {
        if (!await safeLink(root, file, op.next.target)) return "rejected";
        if (!recovering) await symlink(op.next.target, stage);
        else if (await readlink(stage) !== op.next.target) return "rejected";
      }
    }
    signal.throwIfAborted();
    if (!recovering) await persistIntent(creating && op.next.type === "text" ? createStampOf(await lstat(stage, { bigint: true })) : undefined);
    // 等待写意图后，仍需复核现场；这里没有使用清单缓存。
    if (op.next.type === "symlink" && !await safeLink(root, file, op.next.target)) return "rejected";
    const checked = await observe();
    if (typeof checked === "string" || checked.type === "binary" || !sameEntryState(checked, op.expect)) return "conflict";
    signal.throwIfAborted();
    if (!creating) await rename(deleting ? file : stage, deleting ? stage : file);
    else if (op.next.type === "symlink") await symlink(op.next.target, file);
    else await publishNewMirrorFile(stage, file);
    return "applied";
  } catch (error) {
    signal.throwIfAborted();
    const business = mirrorErrorOf(error)?.code;
    if (business === "not_found") return "missing_blob";
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (business === "conflict" || code === "ENOENT" || (creating && code === "EEXIST")) return "conflict";
    if (business === "invalid" || ["EXDEV", "ELOOP", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "ENAMETOOLONG",
      "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code)) return "rejected";
    throw error;
  }
}

type CachedHashes = Map<string, { key: string; sha256: string }>;
async function scanMirror(
  root: string, hashes: CachedHashes, signal: AbortSignal, forArchive = false,
): Promise<MirrorScan> {
  const entries: ManifestEntry[] = [], skipped: MirrorSkip[] = [];
  const present = new Set<string>();
  const skip = (relative: string, reason: MirrorSkip["reason"], size?: number) => {
    skipped.push({ path: relative.slice(0, 4096), reason, ...(size === undefined ? {} : { size }) });
  };
  async function visit(dir: string, prefix: string): Promise<void> {
    signal.throwIfAborted();
    let names: Buffer[], starting: string;
    try {
      const info = await lstat(dir);
      if (!readableDirectory(info) || await realpath(dir) !== dir) throw mirrorError("invalid", "Cannot enumerate mirror directory.");
      starting = statKey(info);
      names = await readdir(dir, { encoding: "buffer" });
      if (prefix && !names.length) {
        skipped.push({ path: prefix.slice(0, -1), reason: "special", detail: observedDirectoryDetail });
      }
    } catch (error) {
      if (!prefix) throw error;
      skip(prefix, "unreadable");
      return;
    }
    const decoded = names.flatMap((name) => {
      try { return [new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(name)]; }
      catch { skip(`${prefix}${name.toString()}`, "invalid_name"); return []; }
    }).sort();
    const folded = new Map<string, number>();
    for (const name of decoded) folded.set(caseKey(name), (folded.get(caseKey(name)) ?? 0) + 1);
    for (const name of decoded) {
      signal.throwIfAborted();
      const rel = `${prefix}${name}`;
      if (isConflictPath(rel)) {
        if (forArchive) skip(rel, "special");
        continue;
      }
      if (folded.get(caseKey(name))! > 1) { skip(rel, "case_conflict"); continue; }
      if (!usablePath(rel)) { skip(rel, "invalid_name"); continue; }
      if (isExecConfig(rel)) { skip(rel, "exec_config"); continue; }
      const file = path.join(dir, name);
      try {
        const info = await lstat(file);
        if (info.isDirectory()) {
          await visit(file, `${rel}/`);
          continue;
        }
        const key = statKey(info), cached = hashes.get(rel);
        if (info.isFile() && cached?.key === key) {
          entries.push({ path: rel, type: "text", size: info.size, sha256: cached.sha256, executable: (info.mode & 0o111) !== 0 });
          present.add(rel);
          continue;
        }
        const state = await inspectLeaf(root, file, info, signal);
        if (typeof state === "string") skip(rel, state);
        else if (state.type === "absent") skip(rel, "unreadable");
        else {
          const entry: ManifestEntry = { path: rel, ...state };
          entries.push(entry);
          if (entry.type === "binary") skip(rel, "binary", entry.size);
          if (entry.type === "text" && statKey(await lstat(file)) === key) { hashes.set(rel, { key, sha256: entry.sha256 }); present.add(rel); }
        }
      } catch { signal.throwIfAborted(); skip(rel, "unreadable"); }
    }
    // 归档扫描期间新增、移动或删除目录项时不作清理依据。
    if (forArchive && statKey(await lstat(dir)) !== starting)
      throw mirrorError("conflict", "Mirror changed during archive verification.");
  }
  await visit(root, "");
  for (const rel of hashes.keys()) if (!present.has(rel)) hashes.delete(rel);
  return { entries, skipped: skipped.map((entry) => ({ ...entry, path: entry.path.replace(/\/$/, "") })) };
}

function manifestPage(lease: MirrorLease, scan: MirrorScan, cursor: string | undefined, limit: number = MIRROR_LIMITS.manifestPage): MirrorScan & { scanId: string; nextCursor?: string } {
  const scanId = hashBytes(JSON.stringify([lease.generation, scan]));
  const count = scan.entries.length + scan.skipped.length;
  let index = 0;
  if (cursor) {
    const match = /^([a-f0-9]{64}):(\d+)$/.exec(cursor);
    if (!match) throw mirrorError("invalid", "Invalid manifest cursor.");
    if (match[1] === scanId) {
      index = Number(match[2]);
      if (!Number.isSafeInteger(index) || index <= 0 || index >= count) throw mirrorError("invalid", "Manifest cursor is out of range.");
    }
  }
  const output: MirrorScan & { scanId: string; nextCursor?: string } = { scanId, entries: [], skipped: [] };
  // 用最大游标预留预算，按实际 JSON 转义后的字节数累加。
  let bytes = mirrorJsonBytes({ ...output, nextCursor: `${scanId}:${count}` });
  for (let added = 0; added < limit && index < count; added++, index++) {
    const entry = scan.entries[index];
    const item = entry ?? scan.skipped[index - scan.entries.length];
    const list = entry ? output.entries : output.skipped;
    const extra = Buffer.byteLength(JSON.stringify(item)) + (list.length ? 1 : 0);
    if (bytes + extra > MIRROR_LIMITS.responseBytes) break;
    bytes += extra;
    if (entry) output.entries.push(entry);
    else output.skipped.push(scan.skipped[index - scan.entries.length]);
  }
  if (index < count) output.nextCursor = `${scanId}:${index}`;
  return output;
}

const metadataProgress = z.strictObject({ generation: z.int().positive(), nextPage: z.int().positive() });
async function commitMetadata(meta: string, record: Registration, page: number, final: boolean, skipped: readonly MirrorSkip[], summary?: MirrorSummary) {
  if (final !== (summary !== undefined)) throw mirrorError("invalid", "Only the final metadata page carries a summary.");
  const dir = path.join(meta, "metadata-pages"), progressFile = path.join(dir, "progress.json");
  if (page === 0) await rm(dir, { recursive: true, force: true });
  else {
    const progress = await readMirrorJson(progressFile, metadataProgress);
    if (progress?.generation !== record.lease.generation || progress.nextPage !== page) throw mirrorError("invalid", "Metadata pages are out of order.");
  }
  if (summary === undefined) {
    await writeMirrorJson(path.join(dir, `${page}.json`), skipped);
    await writeMirrorJson(progressFile, { generation: record.lease.generation, nextPage: page + 1 });
    return;
  }
  const all: MirrorSkip[] = [];
  const schema = z.array(MirrorSkipSchema);
  for (let i = 0; i < page; i++) {
    const rows = await readMirrorJson(path.join(dir, `${i}.json`), schema);
    if (!rows) throw mirrorError("invalid", "Metadata page is missing.");
    all.push(...rows);
  }
  const file = randomUUID();
  await writeMirrorJson(skippedPath(meta, file), [...all, ...skipped]);
  await writeMirrorJson(registrationPath(meta), { ...record, metadata: { summary, file } });
  await rm(dir, { recursive: true, force: true });
}
