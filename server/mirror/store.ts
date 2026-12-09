import type { z } from "zod";
import type {
  BatchResult, MirrorBatch, MirrorLease, MirrorScan, MirrorSkip, MirrorSummary, mirrorRequests,
} from "../../shared/mirror.ts";
import { NotImplementedError } from "../not-implemented.ts";
import type { MirrorLayout } from "./layout.ts";

// brain 端的镜像存储：内容寻址缓存、物化、扫描、应用批次。L3 实现，L4 在 brain/index.ts 的 attach 里接线。
// 目录约定见 layout.ts。所有路径都要确认落在镜像根目录内，拒绝经由符号链接逃出。

/** 按设备的内容寻址缓存，只增不改。 */
export interface BlobCache {
  /** 返回缓存里没有的哈希。 */
  missing(sha256: readonly string[]): Promise<string[]>;
  /**
   * 写入一段内容（offset 处，已解压）。全部到齐并校验 sha256 后返回 true；校验失败丢弃这份内容并抛 mirror.invalid。
   * 同一内容的分片可能乱序到达。
   */
  write(chunk: { sha256: string; size: number; offset: number; data: Uint8Array }): Promise<boolean>;
  /** 把缓存内容放到镜像里的 dest：复制或 CoW（copyFile 的 COPYFILE_FICLONE），不用硬链接。 */
  materialize(sha256: string, dest: string, executable: boolean): Promise<void>;
}

export function openBlobCache(dir: string): BlobCache {
  void dir;
  throw new NotImplementedError("openBlobCache");
}

export type BatchState = z.output<(typeof mirrorRequests)["mirror.batch"]["output"]>;

/** open 之外的租约操作必须精确匹配代次；应用和清理的校验与修改须在同一临界区。 */
export interface MirrorStore {
  readonly layout: MirrorLayout;
  /** 建立或找回镜像，记录代次。 */
  open(lease: MirrorLease): Promise<{ created: boolean }>;
  /**
   * 扫描镜像目录得到当前清单（跳过 MIRROR_CONFLICT_DIR），按游标分页，单页响应不超过 MIRROR_LIMITS.responseBytes。
   * 用 mtime + size 缓存哈希加速，但不作为覆盖依据。
   */
  manifest(lease: MirrorLease, cursor: string | undefined, limit: number | undefined, signal: AbortSignal):
    Promise<MirrorScan & { scanId: string; nextCursor?: string }>;
  /** 同 ID 必须匹配原租约与原 ops。单一执行者；取消后先停止修改、保留进度再释放执行权，paused 由原批次重交续做。 */
  apply(batch: MirrorBatch, cache: BlobCache, signal: AbortSignal): Promise<BatchResult>;
  /** in_progress 只表示仍有执行者；重启后尚未完成的记录为 paused。旧代次仍可查，但不得继续执行。 */
  batch(batchId: string): Promise<BatchState>;
  /** 读镜像里文件的一段原始字节；文件不存在返回 undefined。 */
  read(lease: MirrorLease, path: string, offset: number, length: number, signal: AbortSignal):
    Promise<{ data: Uint8Array; eof: boolean } | undefined>;
  /** 跳过清单和摘要写到 layout.meta，供 system prompt 和 agent 查询明细。 */
  writeMetadata(lease: MirrorLease, page: number, final: boolean, skipped: readonly MirrorSkip[], summary?: MirrorSummary): Promise<void>;
  /** 匹配当前代次且无在途修改时删除，保留代次水位；不存在返回 false，代次不匹配抛 stale_generation。 */
  release(lease: MirrorLease): Promise<boolean>;
}

/** layout 由 mirrorLayout 算出；只有 mirror.open 带项目名，brain 要把它记在 layout.meta 里，后续请求据 mirrorId 找回。 */
export function openMirrorStore(layout: MirrorLayout): MirrorStore {
  void layout;
  throw new NotImplementedError("openMirrorStore");
}
