import type {
  ApplyOp, BatchResult, ManifestEntry, MirrorIdentity, MirrorSkip, MirrorSummary,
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

export type BatchState =
  | { state: "unknown" }
  | { state: "in_progress" }
  | { state: "done"; result: BatchResult };

/** 一个镜像目录。除 open 和 release 外，修改操作都要核对代次：比记录的旧就抛 mirror.stale_generation。 */
export interface MirrorStore {
  readonly layout: MirrorLayout;
  /** 建立或找回镜像，记录代次。 */
  open(identity: MirrorIdentity): Promise<{ created: boolean }>;
  /**
   * 扫描镜像目录得到当前清单（跳过 MIRROR_CONFLICT_DIR），按游标分页，单页响应不超过 MIRROR_LIMITS.responseBytes。
   * 用 mtime + size 缓存哈希加速，但不作为覆盖依据。
   */
  manifest(identity: MirrorIdentity, cursor: string | undefined, limit: number | undefined, signal: AbortSignal):
    Promise<{ scanId: string; entries: ManifestEntry[]; nextCursor?: string }>;
  /** 逐项 CAS 应用批次，按 batchId 记住结果；同一 batchId 再来时直接返回记录。 */
  apply(identity: MirrorIdentity, batchId: string, ops: readonly ApplyOp[], cache: BlobCache, signal: AbortSignal): Promise<BatchResult>;
  batch(batchId: string): Promise<BatchState>;
  /** 读镜像里文件的一段原始字节；文件不存在返回 undefined。 */
  read(identity: MirrorIdentity, path: string, offset: number, length: number, signal: AbortSignal):
    Promise<{ data: Uint8Array; eof: boolean } | undefined>;
  /** 跳过清单和摘要写到 layout.meta，供 system prompt 和 agent 查询明细。 */
  writeMetadata(identity: MirrorIdentity, page: number, final: boolean, skipped: readonly MirrorSkip[], summary?: MirrorSummary): Promise<void>;
  /** 删除镜像目录和元数据；不存在时返回 false。 */
  release(): Promise<boolean>;
}

/** layout 由 mirrorLayout 算出；只有 mirror.open 带项目名，brain 要把它记在 layout.meta 里，后续请求据 mirrorId 找回。 */
export function openMirrorStore(layout: MirrorLayout): MirrorStore {
  void layout;
  throw new NotImplementedError("openMirrorStore");
}
