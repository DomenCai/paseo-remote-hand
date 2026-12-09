import type { ApplyOp, BatchResult, ManifestEntry, MirrorIdentity, MirrorSkip, MirrorSummary } from "../../shared/mirror.ts";
import type { RemoteAgentPort } from "../../shared/remote-agent.ts";
import { NotImplementedError } from "../not-implemented.ts";

// hand 端调用 mirror.* 请求的客户端：分页、打包、分片、限制在途请求、批次确认。L3 实现。
// 只用 remoteRequest(port, "mirror.…", …, signal) 发请求，并传 { timeoutMs: MIRROR_LIMITS.requestTimeoutMs } 放宽超时。
// 在途请求不超过 MIRROR_LIMITS.inFlight，每个请求的 blob 数据不超过 MIRROR_LIMITS.chunkBytes，给 ping 和取消留出空间。

/** 取 brain 镜像的完整清单（自动翻页）。中途 scanId 变了就从头再取。 */
export async function fetchBrainManifest(port: RemoteAgentPort, mirror: MirrorIdentity, signal: AbortSignal): Promise<ManifestEntry[]> {
  void port; void mirror; void signal;
  throw new NotImplementedError("fetchBrainManifest");
}

/**
 * 把 brain 缓存里缺的内容传过去：先 mirror.has 去重，再按 MIRROR_LIMITS 打包小文件、对大文件按偏移分片，
 * 按收益决定是否 gzip。read 读 hand 上的原始字节（通常是 readHandBlob）。
 */
export async function uploadBlobs(
  port: RemoteAgentPort, mirrorId: string, blobs: ReadonlyArray<{ sha256: string; size: number }>,
  read: (sha256: string, offset: number, length: number) => Promise<Uint8Array>, signal: AbortSignal,
): Promise<void> {
  void port; void mirrorId; void blobs; void read; void signal;
  throw new NotImplementedError("uploadBlobs");
}

/**
 * 发一批 mirror.apply，每批新生成 batchId，超过 MIRROR_LIMITS.applyOps 时拆成多批。
 * 应答丢失（断线、超时）时用同一 batchId 查 mirror.batch：done 用记录的结果，unknown 才重发，in_progress 稍后再查。
 * 不把断线当作没执行。
 */
export async function applyOnBrain(port: RemoteAgentPort, mirror: MirrorIdentity, ops: readonly ApplyOp[], signal: AbortSignal): Promise<BatchResult[]> {
  void port; void mirror; void ops; void signal;
  throw new NotImplementedError("applyOnBrain");
}

/** 从 brain 镜像下载文件到 stageDir 下的暂存文件，校验 sha256 后返回 path → 暂存文件路径。不一致的路径不在结果里。 */
export async function downloadFromBrain(
  port: RemoteAgentPort, mirror: MirrorIdentity, files: ReadonlyArray<{ path: string; sha256: string; size: number }>,
  stageDir: string, signal: AbortSignal,
): Promise<Map<string, string>> {
  void port; void mirror; void files; void stageDir; void signal;
  throw new NotImplementedError("downloadFromBrain");
}

/** 把跳过清单分页写到 brain（mirror.metadata），最后一页带摘要。 */
export async function sendMetadata(
  port: RemoteAgentPort, mirror: MirrorIdentity, skipped: readonly MirrorSkip[], summary: MirrorSummary, signal: AbortSignal,
): Promise<void> {
  void port; void mirror; void skipped; void summary; void signal;
  throw new NotImplementedError("sendMetadata");
}
