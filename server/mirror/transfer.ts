import type { BatchResult, MirrorBatch, MirrorLease, MirrorScan, MirrorSkip, MirrorSummary } from "../../shared/mirror.ts";
import type { RemoteAgentPort } from "../../shared/remote-agent.ts";
import { NotImplementedError } from "../not-implemented.ts";

// hand 端调用 mirror.* 请求的客户端：分页、打包、分片、限制在途请求、批次确认。L3 实现。
// 用 remoteRequest(port, "mirror.…", …, signal, { timeoutMs: MIRROR_LIMITS.requestTimeoutMs }) 发请求。
// 在途请求不超过 MIRROR_LIMITS.inFlight，每个请求的 blob 数据不超过 MIRROR_LIMITS.chunkBytes，给 ping 和取消留出空间。

/** 取 brain 镜像的完整清单（自动翻页）。中途 scanId 变了就从头再取。 */
export async function fetchBrainManifest(port: RemoteAgentPort, mirror: MirrorLease, signal: AbortSignal): Promise<MirrorScan> {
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
 * 处理一个由 L4 分批并持久化好的批次。每次都先用同一 batchId 查 mirror.batch：done 用记录结果，
 * unknown/paused 才用当前代次重交完整原批次；in_progress 等待再查。旧代次只能查，不能执行。
 * 验证应答 batchId 和状态条数与 ops 相符。
 * 不生成 ID，不把断线当作没执行；端口失效交回调用方，用新端口传入同一预算内的批次续接。
 */
export async function applyOnBrain(port: RemoteAgentPort, batch: MirrorBatch, signal: AbortSignal): Promise<BatchResult> {
  void port; void batch; void signal;
  throw new NotImplementedError("applyOnBrain");
}

/** 从 brain 镜像下载文件到 stageDir 下的暂存文件，校验 sha256 后返回 path → 暂存文件路径。不一致的路径不在结果里。 */
export async function downloadFromBrain(
  port: RemoteAgentPort, mirror: MirrorLease, files: ReadonlyArray<{ path: string; sha256: string; size: number }>,
  stageDir: string, signal: AbortSignal,
): Promise<Map<string, string>> {
  void port; void mirror; void files; void stageDir; void signal;
  throw new NotImplementedError("downloadFromBrain");
}

/** 把跳过清单分页写到 brain（mirror.metadata），最后一页带摘要。 */
export async function sendMetadata(
  port: RemoteAgentPort, mirror: MirrorLease, skipped: readonly MirrorSkip[], summary: MirrorSummary, signal: AbortSignal,
): Promise<void> {
  void port; void mirror; void skipped; void summary; void signal;
  throw new NotImplementedError("sendMetadata");
}
