import type { ApplyOp, ApplyResult, EntryState, ManifestEntry, MirrorSkip, MirrorSummary } from "../../shared/mirror.ts";
import { NotImplementedError } from "../not-implemented.ts";

// hand 端的镜像来源：选材、清单、读内容、把 brain 的改动写回工作树。L3 实现，L4 接线。
// 所有 git 调用都用参数数组、不经 shell，并且不改 hand 的暂存区（不执行 git add、git reset，也不写 index）。

export interface Selection {
  /** 绑定工作树的根目录（git rev-parse --show-toplevel 之下的当前目录也可以，见 isGitWorktree）。已 realpath。 */
  root: string;
  /** 文本、二进制和工作树内的符号链接，按 path 排序。 */
  entries: ManifestEntry[];
  /** 跳过且要报告的路径（含 binary），写进镜像外的元数据。 */
  skipped: MirrorSkip[];
  summary: MirrorSummary;
}

/** git rev-parse --is-inside-work-tree；monorepo 的子目录也算。不是 git 工作树时由调用方报 mirror.not_git。 */
export async function isGitWorktree(cwd: string, signal: AbortSignal): Promise<boolean> {
  void cwd; void signal;
  throw new NotImplementedError("isGitWorktree");
}

/**
 * 选材：git ls-files -z -co --exclude-standard（.git/info/exclude 和全局 excludes 也生效），不设额外的敏感文件规则。
 * 逐个文件 classifyFile，边读边判断、边算哈希，不把整个文件读进内存。
 * 文本合计超过 maxTotalBytes 时抛 mirror.limit，说明里列出最大的几个目录和文件，不悄悄截断。
 */
export async function selectFiles(root: string, options: { maxTotalBytes: number; signal: AbortSignal }): Promise<Selection> {
  void root; void options;
  throw new NotImplementedError("selectFiles");
}

/**
 * 流式判定单个文件：不含 NUL 且是合法 UTF-8 才是 text（空文件也是），GBK、UTF-16 按 binary。
 * text 给出 sha256、大小和可执行位；binary 一旦判定就可以停止读取。文件不存在时返回 absent。
 * 符号链接、特殊文件由 selectFiles 处理，不经过这里。
 */
export async function classifyFile(file: string, signal: AbortSignal): Promise<EntryState> {
  void file; void signal;
  throw new NotImplementedError("classifyFile");
}

/** 读 hand 工作树里某个文件的一段原始字节，用于上传到 brain 缓存。 */
export async function readHandBlob(root: string, path: string, offset: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
  void root; void path; void offset; void length; void signal;
  throw new NotImplementedError("readHandBlob");
}

/** git check-ignore：brain 上新建的路径写回前要过这一关（brain 上没有 .git）。返回被忽略的路径。 */
export async function checkIgnored(root: string, paths: readonly string[], signal: AbortSignal): Promise<Set<string>> {
  void root; void paths; void signal;
  throw new NotImplementedError("checkIgnored");
}

/** 当前分支、HEAD 和 git status 的条目数，作为带时间点的上下文。分支漂移检测也用它。 */
export async function gitState(root: string, signal: AbortSignal): Promise<MirrorSummary["git"]> {
  void root; void signal;
  throw new NotImplementedError("gitState");
}

/** 写回 hand 的一项。next 为 text 时，staged 是已下载并校验过 sha256 的暂存文件（与目标同一文件系统，便于原子替换）。 */
export type HandApplyOp = ApplyOp & { staged?: string };

/**
 * 把 brain 的改动写回 hand 工作树。逐文件 CAS：当前状态与 expect 不符就不动它，结果记为 conflict。
 * 只替换文件内容和可执行位，不碰暂存区：同一个文件已暂存和未暂存的修改，写回后都要原样保留（验收用例）。
 * 不整批原子；调用方根据每项结果推进基线。
 */
export async function applyToHand(root: string, ops: readonly HandApplyOp[], signal: AbortSignal): Promise<ApplyResult[]> {
  void root; void ops; void signal;
  throw new NotImplementedError("applyToHand");
}
