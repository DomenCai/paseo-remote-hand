import { z } from "zod";

// 镜像会话的共享约定：会话模式、镜像身份、清单、同步请求、写回状态和错误码。
// 设计见 .agents/notes/2026-12-09-mirror-session-design.md，分工见 2026-12-09-mirror-impl-plan.md。
// 本文件只依赖 zod：client 的 tsconfig 也会检查 shared/，这里不能用 Node 类型。
//
// 方向约定：hand 是同步的协调方，持有写锁、基线和代次。
// - 「拉」= hand → brain 镜像；「推」= brain 镜像 → hand（写回）。
// - mirror.* 普通请求都由 hand 发给 brain；只有 mirror.sync 是 brain 发给 hand 的流，
//   用于 brain MCP 在 hand_bash、hand_paseo 前后请 hand 执行一次推或拉。

// ---------- 会话模式与镜像身份 ----------

/** 缺省一律是 remote：旧版 hand 不发这个字段，已有会话的元数据也没有它。 */
export const SessionModeSchema = z.enum(["remote", "mirror"]);
export type SessionMode = z.infer<typeof SessionModeSchema>;

/** mirrorId 决定 brain 上的镜像目录，会话期间不变。owner 和 provider 持久化不保存代次。 */
export const MirrorIdentitySchema = z.strictObject({ mirrorId: z.uuid() });
export type MirrorIdentity = z.infer<typeof MirrorIdentitySchema>;

/** 每次重拿 hand 工作树的写锁递增代次。只有 mirror.open 能推进 brain 记录的代次，其余需精确匹配。 */
export const MirrorLeaseSchema = MirrorIdentitySchema.extend({ generation: z.int().positive() });
export type MirrorLease = z.infer<typeof MirrorLeaseSchema>;

// ---------- 路径与清单 ----------

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * 相对绑定工作树根的路径，正斜杠分隔。不以 / 开头，没有空段、`.`、`..`，任何一级都不是 `.git`（不分大小写），
 * 不含反斜杠和 NUL。不符合的文件不进镜像，记为 invalid_name。
 */
export function isMirrorPath(value: string): boolean {
  if (!value || value.length > 4096 || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}
export const MirrorPathSchema = z.string().refine(isMirrorPath, "Expected a relative mirror path.");

const size = z.int().nonnegative();
/** 文本：不含 NUL、并且是合法 UTF-8（空文件也算）。原始字节原样保留，包括 BOM 和 CRLF。 */
const textState = z.strictObject({ type: z.literal("text"), sha256: Sha256Schema, size, executable: z.boolean() });
/** 存在但是二进制：不进镜像，只记路径和大小。判定时边读边停，不保证算出整个文件的哈希。 */
const binaryState = z.strictObject({ type: z.literal("binary"), size });
/**
 * 工作树内的符号链接，target 是链接文本（相对路径，解析后仍在工作树内）。
 * v1 只从 hand 同步到 brain；brain 上对链接的增删改不写回，列为未写回。指向工作树外的链接跳过。
 */
const symlinkState = z.strictObject({ type: z.literal("symlink"), target: z.string().min(1).max(4096) });
const absentState = z.strictObject({ type: z.literal("absent") });

/** 某个路径已观察到的状态。absent 表示确认不存在，不等于未观察到。 */
export const EntryStateSchema = z.discriminatedUnion("type", [textState, binaryState, symlinkState, absentState]);
export type EntryState = z.infer<typeof EntryStateSchema>;

/** 对账和 CAS 共用的比较。binary 无内容指纹，不可用作覆盖实际二进制文件的授权。 */
export function sameEntryState(left: EntryState, right: EntryState): boolean {
  switch (left.type) {
    case "text": return right.type === "text" && left.sha256 === right.sha256 && left.executable === right.executable;
    case "symlink": return right.type === "symlink" && left.target === right.target;
    default: return left.type === right.type;
  }
}

export const ManifestEntrySchema = z.discriminatedUnion("type", [
  textState.extend({ path: MirrorPathSchema }),
  binaryState.extend({ path: MirrorPathSchema }),
  symlinkState.extend({ path: MirrorPathSchema }),
]);
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;

/** 跳过且要报告的路径。binary 也在这里计数，方便生成摘要和元数据文件。 */
export const MirrorSkipReasonSchema = z.enum([
  "binary", // 存在但是二进制，只在 hand 上
  "symlink_outside", // 符号链接指向工作树外
  "case_conflict", // 与另一路径只差大小写
  "submodule", // 子模块只记录引用，不递归同步
  "special", // FIFO、socket、设备文件等
  "unreadable", // 读取失败，例如没有权限
  "invalid_name", // 不符合 MirrorPathSchema，或 brain 的平台无法表示
  // 能让 brain 上的 agent 执行命令的项目配置（例如 .claude/settings*.json 的 hooks、.mcp.json、.codex/config.toml），
  // 不进镜像，否则 hand 仓库里的命令会以 brain 用户的身份运行。清单由 L3 确定。
  "exec_config",
]);
export type MirrorSkipReason = z.infer<typeof MirrorSkipReasonSchema>;
export const MirrorSkipSchema = z.strictObject({
  path: z.string().min(1).max(4096), reason: MirrorSkipReasonSchema, size: size.optional(), detail: z.string().max(200).optional(),
});
export type MirrorSkip = z.infer<typeof MirrorSkipSchema>;

/** 分页合并后的扫描；无法枚举的目录须记录跳过的前缀（整个根读不到则扫描失败）。 */
export interface MirrorScan {
  entries: ManifestEntry[];
  skipped: MirrorSkip[];
}

/** 放进 system prompt 的摘要。明细（跳过的路径和二进制清单）经 mirror.metadata 写到镜像目录外。 */
export const MirrorSummarySchema = z.strictObject({
  textFiles: size,
  textBytes: size,
  skipped: z.partialRecord(MirrorSkipReasonSchema, size),
  git: z.strictObject({
    // 分离 HEAD 时 branch 为 null。
    branch: z.string().min(1).max(255).nullable(),
    head: z.string().regex(/^[a-f0-9]{40,64}$/).nullable(),
    // git status --porcelain 的条目数。
    changedPaths: size,
    at: z.iso.datetime(),
  }),
});
export type MirrorSummary = z.infer<typeof MirrorSummarySchema>;

/** agent.create 的 mirror 字段：首次同步使用的租约与摘要；代次不写入 owner。 */
export const MirrorCreateSchema = MirrorLeaseSchema.extend({ summary: MirrorSummarySchema });
export type MirrorCreate = z.infer<typeof MirrorCreateSchema>;

// ---------- 限额 ----------

export const MIRROR_LIMITS = {
  /** 单个请求里 blob 数据解码后的合计字节；大文件按偏移分片。 */
  chunkBytes: 64 * 1024,
  /** 单个请求解压后的合计字节上限。 */
  inflatedBytes: 1024 * 1024,
  /** 普通镜像请求/响应 payload 的字节预算，给 128 KiB 单帧的信封留余量。 */
  responseBytes: 96 * 1024,
  /** 给 512 KiB 流事件信封留余量。 */
  syncReportBytes: 480 * 1024,
  reportPaths: 1000,
  writebackPaths: 50,
  writebackPathBytes: 8 * 1024,
  requestedPaths: 32,
  requestedEntries: 2048,
  includedPaths: 2048,
  manifestPage: 1000,
  hasHashes: 1000,
  uploadBlobs: 64,
  downloadReads: 64,
  applyOps: 256,
  metadataPage: 500,
  /** 建议的在途请求数，给 ping 和取消留出空间（设计：4 到 6）。 */
  inFlight: 4,
  /** 镜像请求放宽后的超时，经 port.request 的 timeoutMs 传入。 */
  requestTimeoutMs: 60_000,
  /** 文本总量上限的默认值。超过就报 limit，并列出最大的几个目录和文件，不截断。 */
  defaultTotalBytes: 256 * 1024 * 1024,
} as const;

// ---------- 错误码 ----------

/**
 * 镜像错误不新增协议错误码（旧版收到未知 code 会断开连接），而是放进 ProtocolError("failure") 的 message：
 * `mirror.<code>: <说明>`。整条不超过 500 字符（error 帧的上限）。同一格式也用于 hand 本机抛给宿主的错误。
 */
export const MirrorErrorCodeSchema = z.enum([
  "limit", // 超过总量或单次限额
  "not_authorized", // 没有开「允许镜像」，或这个项目没有授权
  "busy", // 写锁被别的会话占用
  "conflict", // 同步遇到冲突，需要模型或用户处理
  "unsupported", // 对端没有宣告 mirror-v1，或本版本尚未实现
  "not_git", // 不是 git 工作树
  "stale_generation", // 代次过期：断线后迟到的旧请求，或已被新镜像取代
  "not_found", // 镜像、批次或 blob 不存在
  "branch_drift", // hand 换了分支，而镜像还有没写回的改动
  "invalid", // 请求内容不合法，例如路径越界
]);
export type MirrorErrorCode = z.infer<typeof MirrorErrorCodeSchema>;

const MIRROR_ERROR = /^mirror\.([a-z_]+): ([\s\S]*)$/;
export const MirrorBusinessErrorSchema = z.strictObject({ code: MirrorErrorCodeSchema, detail: z.string().max(500) });

/** 序列化后的 UTF-8 字节数，包含 JSON 转义；shared 不依赖 Node 或浏览器 API。 */
export function mirrorJsonBytes(value: Record<string, unknown> | readonly unknown[] | string): number {
  let bytes = 0;
  for (const char of JSON.stringify(value)) {
    const unit = char.charCodeAt(0);
    if (char.length === 2) bytes += 4;
    else if (unit < 0x80) bytes++;
    else if (unit < 0x800) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

function fitsPayload(value: Record<string, unknown>) { return mirrorJsonBytes(value) <= MIRROR_LIMITS.responseBytes; }

export function formatMirrorError(code: MirrorErrorCode, detail: string): string {
  const head = `mirror.${code}: `;
  return head + (detail.length > 500 - head.length ? detail.slice(0, 500 - head.length - 1) + "…" : detail);
}

export function parseMirrorError(message: string): { code: MirrorErrorCode; detail: string } | undefined {
  const match = MIRROR_ERROR.exec(message);
  const code = match && MirrorErrorCodeSchema.safeParse(match[1]);
  return match && code?.success ? { code: code.data, detail: match[2] } : undefined;
}

// ---------- 写回状态 ----------

/** 每一轮结束时的写回结果，按 agentId + turnId 保存在 hand 上。 */
export const WritebackStatusSchema = z.enum(["written_back", "pending", "conflict", "failed"]);
export type WritebackStatus = z.infer<typeof WritebackStatusSchema>;
export const WritebackModelStateSchema = z.enum(["active", "ended", "unknown"]);

/** 没有写回、也不算冲突的路径。 */
export const NotWrittenBackReasonSchema = z.enum([
  "binary_on_brain", // brain 把文本改成了二进制
  "ignored_on_hand", // brain 新建的路径在 hand 上被 gitignore
  "symlink", // brain 改了符号链接
  "invalid_name", // brain 上的路径不能写回 hand
  "branch_drift", // hand 已换分支，写回暂停
  "unobserved", // 扫描略过了路径/祖先，未确认状态
]);
export type NotWrittenBackReason = z.infer<typeof NotWrittenBackReasonSchema>;

const reportPath = z.string().min(1).max(4096);
const pathList = z.array(reportPath).max(MIRROR_LIMITS.reportPaths);
const syncReportFields = z.strictObject({
  status: WritebackStatusSchema,
  /** 双方都改了且结果不同的路径。工具返回路径供 agent 处理，不生成冲突副本。 */
  conflicts: pathList,
  notWrittenBack: z.array(z.strictObject({ path: reportPath, reason: NotWrittenBackReasonSchema })).max(MIRROR_LIMITS.reportPaths),
  /** 列表被截断时的真实总数。 */
  conflictCount: size.optional(),
  notWrittenBackCount: size.optional(),
  message: z.string().max(2000).optional(),
  /** mirror.sync 业务错误走 result 而不 reset；reset 不携带说明。 */
  error: MirrorBusinessErrorSchema.optional(),
});
function validReport(report: z.infer<typeof syncReportFields>): boolean {
  return (!report.error || report.status !== "written_back") &&
    (report.conflictCount ?? report.conflicts.length) >= report.conflicts.length &&
    (report.notWrittenBackCount ?? report.notWrittenBack.length) >= report.notWrittenBack.length;
}
export const SyncReportSchema = syncReportFields.refine(validReport, "Invalid sync report counts or status.")
  .refine((report) => mirrorJsonBytes(report) <= MIRROR_LIMITS.syncReportBytes, "Sync report exceeds its byte budget.");
export type SyncReport = z.infer<typeof SyncReportSchema>;

export const AppliedWritebackFilesSchema = z.strictObject({
  paths: z.array(MirrorPathSchema).max(MIRROR_LIMITS.writebackPaths),
  total: size,
}).refine(({ paths, total }) => total >= paths.length && mirrorJsonBytes(paths) <= MIRROR_LIMITS.writebackPathBytes);
export type AppliedWritebackFiles = z.infer<typeof AppliedWritebackFilesSchema>;

// 字节限额属于传输，不套到 hand 本地记录（包括附加的轮次字段）。
export const TurnWritebackSchema = syncReportFields.extend({
  // agentId 是 hand Paseo 会话 ID，不是 brain 上的 agentId。
  agentId: z.string().min(1), turnId: z.string().min(1), at: z.iso.datetime(), modelState: WritebackModelStateSchema,
  appliedFiles: AppliedWritebackFilesSchema.optional(),
}).refine(validReport, "Invalid writeback counts or status.");
export type TurnWriteback = z.infer<typeof TurnWritebackSchema>;

// ---------- 请求（hand → brain） ----------

const mirror = MirrorLeaseSchema;
const mirrorRef = MirrorIdentitySchema;
const empty = z.strictObject({});
const base64 = z.base64();
const encoding = z.enum(["identity", "gzip"]);

/** 批次里的一项：期望对方当前是 expect（CAS），把它换成 next。比较规则见 sameEntryState。 */
export const ApplyOpSchema = z.strictObject({
  path: MirrorPathSchema,
  expect: EntryStateSchema,
  next: z.discriminatedUnion("type", [textState, symlinkState, absentState]),
});
export type ApplyOp = z.infer<typeof ApplyOpSchema>;

// applied：已换成 next；conflict：CAS 不符；missing_blob：缺内容；rejected：路径或内容不合法。
const ApplyStatusSchema = z.enum(["applied", "conflict", "missing_blob", "rejected"]);
export interface ApplyResult {
  path: string;
  status: z.infer<typeof ApplyStatusSchema>;
  current?: EntryState;
}

// 线上只回状态，与已持久化的 ops 一一对应。路径/当前状态不放进应答；需要现状时重新扫描。
export const BatchResultSchema = z.strictObject({
  batchId: z.uuid(), results: z.array(ApplyStatusSchema).min(1).max(MIRROR_LIMITS.applyOps),
});
export type BatchResult = z.infer<typeof BatchResultSchema>;
export const MirrorBatchSchema = mirror.extend({ batchId: z.uuid(), ops: z.array(ApplyOpSchema).min(1).max(MIRROR_LIMITS.applyOps) })
  .refine(fitsPayload, "Mirror apply batch exceeds its byte budget.");
export type MirrorBatch = z.infer<typeof MirrorBatchSchema>;

/** 由 hand 提供完整对话 ID 和已经规范化的工作树身份，路径仅在 brain 本地分配。 */
export const MirrorDirectoryBindingSchema = z.strictObject({
  project: z.string().min(1).max(255), worktree: z.string().min(1).max(4096), sessionId: z.string().min(1).max(1024),
});
export type MirrorDirectoryBinding = z.infer<typeof MirrorDirectoryBindingSchema>;

export const mirrorRequests = {
  /** 写回前确认 brain 实现了镜像根身份校验。旧 v2 仍可连接和使用普通远程模式。 */
  "mirror.verify": {
    input: empty,
    output: z.strictObject({ rootIdentity: z.literal(true) }),
  },
  /** 建立或找回镜像目录。拒绝比记录旧的代次；已释放的代次也不能重新打开。 */
  "mirror.open": {
    input: mirror.extend(MirrorDirectoryBindingSchema.shape),
    output: z.strictObject({ created: z.boolean() }),
  },
  /** brain 扫描镜像目录得到的当前清单，按游标分页，响应控制在 MIRROR_LIMITS.responseBytes 内。 */
  "mirror.manifest": {
    input: mirror.extend({
      cursor: z.string().min(1).max(1024).optional(),
      limit: z.int().min(1).max(MIRROR_LIMITS.manifestPage).optional(),
    }),
    output: z.strictObject({
      // 同一次扫描的各页带同一个 scanId；中途镜像被改，brain 换新 scanId，hand 从头再取。
      scanId: z.string().min(1).max(128),
      entries: z.array(ManifestEntrySchema).max(MIRROR_LIMITS.manifestPage),
      skipped: z.array(MirrorSkipSchema).max(MIRROR_LIMITS.manifestPage),
      nextCursor: z.string().min(1).max(1024).optional(),
    }).refine(fitsPayload, "Mirror manifest page exceeds its byte budget."),
  },
  /** brain 的内容寻址缓存里缺哪些内容。只传对方缺的。 */
  "mirror.has": {
    input: mirrorRef.extend({ sha256: z.array(Sha256Schema).min(1).max(MIRROR_LIMITS.hasHashes) }),
    output: z.strictObject({ missing: z.array(Sha256Schema).max(MIRROR_LIMITS.hasHashes) }),
  },
  /**
   * 把内容写进 brain 的缓存（只增不改）。小文件打包在同一请求里，大文件按 offset 分片。
   * 数据只做一次 base64；gzip 按收益决定，解压后合计不超过 MIRROR_LIMITS.inflatedBytes。
   * complete 列出这次请求后已完整收到、且哈希校验通过的内容。
   */
  "mirror.upload": {
    input: mirrorRef.extend({
      blobs: z.array(z.strictObject({
        sha256: Sha256Schema, size, offset: size, encoding, data: base64,
      })).min(1).max(MIRROR_LIMITS.uploadBlobs),
    }),
    output: z.strictObject({ complete: z.array(Sha256Schema).max(MIRROR_LIMITS.uploadBlobs) }),
  },
  /**
   * 把一批改动应用到 brain 镜像。逐文件 CAS，不保证整批原子。brain 按 batchId 记住结果：
   * 同一 batchId 必须是原租约和原 ops：done 返回记录，paused 续做未确认项，有执行者时不得并发应用。
   */
  "mirror.apply": {
    input: MirrorBatchSchema,
    output: BatchResultSchema,
  },
  /** 只读查批次：unknown 无记录，in_progress 有执行者，paused 有记录但无执行者，done 已完成。 */
  "mirror.batch": {
    input: mirrorRef.extend({ batchId: z.uuid() }),
    output: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("unknown") }),
      z.strictObject({ state: z.literal("in_progress") }),
      z.strictObject({ state: z.literal("paused") }),
      z.strictObject({ state: z.literal("done"), result: BatchResultSchema }),
    ]),
  },
  /** 从 brain 镜像读内容，用于写回 hand。hand 拼完后自己校验 sha256；不一致说明读的途中被改，重新对账。 */
  "mirror.download": {
    input: mirror.extend({
      reads: z.array(z.strictObject({ path: MirrorPathSchema, offset: size, length: z.int().positive() }))
        .min(1).max(MIRROR_LIMITS.downloadReads),
    }).refine(({ reads }) => reads.reduce((total, read) => total + read.length, 0) <= MIRROR_LIMITS.chunkBytes,
      "Mirror download exceeds its data budget.").refine(fitsPayload, "Mirror download request exceeds its byte budget."),
    output: z.strictObject({
      blobs: z.array(z.discriminatedUnion("found", [
        z.strictObject({ found: z.literal(true), path: MirrorPathSchema, offset: size, encoding, data: base64, eof: z.boolean() }),
        z.strictObject({ found: z.literal(false), path: MirrorPathSchema }),
      ])).max(MIRROR_LIMITS.downloadReads),
    }).refine(fitsPayload, "Mirror download response exceeds its byte budget."),
  },
  /** 跳过的路径和二进制清单，分页写到镜像目录外的元数据文件。page 从 0 开始，final 的那页带摘要。 */
  "mirror.metadata": {
    input: mirror.extend({
      page: size, final: z.boolean(), skipped: z.array(MirrorSkipSchema).max(MIRROR_LIMITS.metadataPage),
      summary: MirrorSummarySchema.optional(),
    }).refine(fitsPayload, "Mirror metadata page exceeds its byte budget."),
    output: empty,
  },
  /** hand 在主对话归档或撤权时请求清理；只有在线确认宿主及磁盘安全，才返回 removed。
   * probe 只查询该代次是否已移出工作目录，不发起新的清理。
   */
  "mirror.archive": {
    input: mirror.extend({ sessionId: MirrorDirectoryBindingSchema.shape.sessionId, agentId: z.string().min(1).max(1024), baseline: Sha256Schema, probe: z.literal(true).optional() }),
    output: z.strictObject({ removed: z.boolean() }),
  },
} as const;

/** hand_sync 与 mirror.sync 共用校验，路径按绑定项目的相对路径解释。 */
export const HandSyncInputSchema = z.strictObject({
  op: z.enum(["pull", "push", "status", "diff"]),
  paths: z.array(MirrorPathSchema.refine((p) => !/^[A-Za-z]:/.test(p), "Expected a project-relative path."))
    .min(1).max(MIRROR_LIMITS.requestedPaths).optional()
    .describe("Project-relative paths with forward slashes. diff and force pull each require exactly one file path."),
  force: z.literal(true).optional()
    .describe("Only for pull of one conflicted text file: explicitly replace the brain version with the current hand version."),
})
  .refine(({ op, paths }) => op !== "diff" || paths?.length === 1, "Mirror diff requires one file path.")
  .refine(({ op, paths, force }) => !force || (op === "pull" && paths?.length === 1), "Force is only available for pull of one file path.")
  .refine((input) => mirrorJsonBytes(input) <= MIRROR_LIMITS.responseBytes, "Mirror sync path list is too large.");
export type HandSyncInput = z.infer<typeof HandSyncInputSchema>;

// ---------- 流（brain → hand） ----------

export const MirrorSyncEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("progress"), phase: z.enum(["scan", "transfer", "apply"]), done: size, total: size.optional(),
  }),
  z.strictObject({ type: z.literal("result"), report: SyncReportSchema }),
  z.strictObject({ type: z.literal("manual_result"), text: z.string().max(16_384), isError: z.boolean() }),
]);
export type MirrorSyncEvent = z.infer<typeof MirrorSyncEventSchema>;

const syncSession = mirror.extend({ agentId: z.string().min(1) });
const syncTurn = { turnId: z.string().min(1).max(1024).optional() };
export const mirrorStreams = {
  /**
   * brain MCP 在命令类工具前后请 hand 同步：before_command 推（写回 hand），after_command 拉（hand → 镜像）。
   * 最后一个事件是 result；断线时结果未知，调用方按「不确定」处理，不自动重跑命令。
   */
  "mirror.sync": {
    input: z.discriminatedUnion("reason", [
      syncSession.extend({ reason: z.literal("before_command"), direction: z.literal("push"), ...syncTurn }),
      syncSession.extend({ reason: z.literal("after_command"), direction: z.literal("pull") }),
      syncSession.extend({ reason: z.literal("manual"), sync: HandSyncInputSchema, ...syncTurn }),
    ]),
    event: MirrorSyncEventSchema,
  },
} as const;
