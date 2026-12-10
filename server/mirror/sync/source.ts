import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import fs, { chmod, copyFile, lstat, mkdir, mkdtemp, open, opendir, readdir, readlink, realpath, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { isMirrorPath, MIRROR_LIMITS, sameEntryState, type ApplyOp, type ApplyResult, type EntryState, type ManifestEntry, type MirrorScan, type MirrorSkip, type MirrorSkipReason, type MirrorSummary } from "../../../shared/mirror.ts";
import { mirrorError, mirrorErrorOf } from "./errors.ts";
import { MIRROR_CONFLICT_DIR } from "./layout.ts";
import { isObservedDirectory, observedDirectoryDetail } from "./reconcile.ts";

// hand 仅从工作树读写；git 命令不用 shell，也禁止可选的 index 刷新。
export interface Selection extends MirrorScan {
  /** 绑定范围的 realpath；可以是 git 根下的子目录。 */
  root: string;
  summary: MirrorSummary;
}

function git(cwd: string, args: string[], signal: AbortSignal, accepted = [0], input?: Buffer): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd, signal, encoding: "buffer", maxBuffer: 128 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }, (error, stdout) => {
      if (signal.aborted) reject(signal.reason);
      else if (!error || (typeof error.code === "number" && accepted.includes(error.code))) resolve(stdout);
      else reject(mirrorError("invalid", `Git ${args[0]} failed.`));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export async function isGitWorktree(cwd: string, signal: AbortSignal): Promise<boolean> {
  const reply = await git(cwd, ["rev-parse", "--is-inside-work-tree"], signal, [0, 128]);
  return reply.toString().trim() === "true";
}

const absent = { type: "absent" } as const;
const noFollow = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const decoder = () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function readableDirectory(info: Stats): boolean {
  return info.isDirectory() && (process.platform === "win32" || !!(info.mode & 0o444));
}

export function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export async function statIfPresent(file: string): Promise<Stats | undefined> {
  return lstat(file).catch((error: unknown) => {
    if (!missingFile(error)) throw error;
    return undefined;
  });
}

export function isConflictPath(relative: string): boolean {
  return relative.split("/", 1)[0].toLowerCase() === MIRROR_CONFLICT_DIR;
}

// 只排除 Claude/Codex 项目级可执行配置及其后代；skills、CLAUDE.md、AGENTS.md 等照常复制。
// Claude settings*.json、Codex hooks.json 可启用 hooks；.mcp.json 和 Codex config*.toml 可配置 MCP。
export function isExecConfig(relative: string): boolean {
  return /^(?:\.mcp\.json|\.claude\/settings[^/]*\.json|\.codex\/(?:config(?:\.local)?\.toml|hooks\.json))(?:\/|$)/i.test(relative);
}

export function usablePath(relative: string): boolean {
  return isMirrorPath(relative) && (process.platform !== "win32" || relative.split("/").every((part) =>
    !/[<>:"|?*\x01-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)));
}

/** 路径逐级核查，不跟随父级链接；文件本身由调用方用 lstat 或 O_NOFOLLOW 处理。 */
export async function mirrorLeaf(root: string, relative: string, createParents = false): Promise<string> {
  if (!usablePath(relative) || isConflictPath(relative) || isExecConfig(relative)) throw mirrorError("invalid", "Path is outside the mirror scope.");
  const rootStat = await statIfPresent(root);
  if (!rootStat?.isDirectory() || await realpath(root) !== root) throw mirrorError("invalid", "Mirror root is not a real directory.");
  const parts = relative.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    const next = path.join(current, part);
    let info = await statIfPresent(next);
    if (!info && createParents) {
      await checkCase(current, part);
      await mkdir(next).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      info = await statIfPresent(next);
    }
    if (!info) break;
    if (!info.isDirectory() || await realpath(next) !== next || await statIfPresent(path.join(next, ".git")))
      throw mirrorError("invalid", "Path has an unsafe ancestor or crosses a nested Git worktree.");
    current = next;
  }
  return path.join(root, ...parts);
}

/** 不覆盖大小写别名，也不在已有同折叠名称的目录里新增文件。 */
export async function checkCase(parent: string, name: string): Promise<void> {
  const folded = caseKey(name);
  if ((await readdir(parent)).some((other) => other !== name && caseKey(other) === folded)) {
    throw mirrorError("invalid", "Path has a case alias.");
  }
}

export async function safeLink(root: string, file: string, target: string): Promise<boolean> {
  if (!target || target.length > 4096 || path.isAbsolute(target) || /^[A-Za-z]:/.test(target) || /[\\\0]/.test(target)) return false;
  // 不先 normalize：link/../x 中的 link 可能改变 .. 的含义，必须按路径实际解析顺序检查。
  let dir = path.dirname(file);
  let parts = target.split("/");
  let links = 0;
  while (parts.length) {
    const [part, ...rest] = parts;
    parts = rest;
    if (!part || part === ".") continue;
    const next = part === ".." ? path.dirname(dir) : path.join(dir, part);
    const relative = path.relative(root, next).split(path.sep).join("/");
    if (relative && (!usablePath(relative) || isConflictPath(relative) || isExecConfig(relative))) return false;
    if (next === file) return false;
    const info = await statIfPresent(next);
    if (!info?.isSymbolicLink()) {
      if (info && parts.some(Boolean) && !info.isDirectory()) return false;
      dir = next;
      continue;
    }
    if (++links > 40) return false;
    const nested = decoder().decode(await readlink(next, { encoding: "buffer" }));
    if (path.isAbsolute(nested) || /^[A-Za-z]:/.test(nested) || /[\\\0]/.test(nested)) return false;
    parts = [...nested.split("/"), ...parts];
  }
  return true;
}

export function statKey(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.mode}`;
}

/** 只对普通文件读流，保留原始字节并确认读取期间没有换 inode、改权限或修改内容。 */
export async function classifyFile(file: string, signal: AbortSignal, maxBytes = Infinity): Promise<EntryState> {
  signal.throwIfAborted();
  const initial = await statIfPresent(file);
  if (!initial) return absent;
  if (!initial.isFile()) throw mirrorError("invalid", "Not a regular file.");
  const fd = await open(file, noFollow);
  try {
    const before = await fd.stat();
    if (!before.isFile() || statKey(before) !== statKey(initial)) throw mirrorError("conflict", "File changed while opening it.");
    const overLimit = () => mirrorError("limit", "File exceeds the remaining text byte limit.");
    if (before.size > maxBytes) throw overLimit();
    const hash = createHash("sha256"), utf8 = decoder(), buffer = Buffer.allocUnsafe(64 * 1024);
    let binary = false, count = 0;
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await fd.read(buffer);
      if (bytesRead === 0) break;
      count += bytesRead;
      if (count > maxBytes) throw overLimit();
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) { binary = true; break; }
      try { utf8.decode(bytes, { stream: true }); }
      catch { binary = true; break; }
      hash.update(bytes);
    }
    if (!binary) {
      try { utf8.decode(); } catch { binary = true; }
    }
    const after = await statIfPresent(file);
    if (!after || statKey(before) !== statKey(after) || (!binary && count !== before.size)) {
      throw mirrorError("conflict", "File changed while scanning it.");
    }
    signal.throwIfAborted();
    return binary ? { type: "binary", size: before.size } : {
      type: "text", size: count, sha256: hash.digest("hex"), executable: (before.mode & 0o111) !== 0,
    };
  } finally { await fd.close(); }
}

export async function inspectLeaf(root: string, file: string, info: Stats | undefined, signal: AbortSignal): Promise<EntryState | MirrorSkipReason> {
  if (!info) return absent;
  if (info.isSymbolicLink()) {
    const target = decoder().decode(await readlink(file, { encoding: "buffer" }));
    return await safeLink(root, file, target) ? { type: "symlink", target } : "symlink_outside";
  }
  return info.isFile() ? classifyFile(file, signal) : "special";
}

export function caseKey(name: string): string { return name.normalize("NFC").toLowerCase(); }

export function caseConflicts(paths: Iterable<string>): Set<string> {
  const spelling = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const rel of paths) {
    let prefix = "";
    for (const part of rel.split("/")) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = caseKey(prefix), previous = spelling.get(key);
      if (previous === undefined) spelling.set(key, prefix);
      else if (previous !== prefix) { conflicts.add(previous); conflicts.add(prefix); }
    }
  }
  return conflicts;
}

function splitNul(data: Buffer): Buffer[] {
  const result: Buffer[] = [];
  for (let offset = 0; offset < data.length;) {
    const end = data.indexOf(0, offset);
    if (end < 0) throw mirrorError("invalid", "Incomplete Git path list.");
    result.push(data.subarray(offset, end));
    offset = end + 1;
  }
  return result;
}

async function gitIndexScope(root: string, signal: AbortSignal) {
  const staged = await git(root, ["ls-files", "-z", "-t", "--stage"], signal);
  const links = new Set<string>(), sparse = new Set<string>();
  for (const record of splitNul(staged)) {
    const tab = record.indexOf(9);
    if (tab < 0) continue;
    const relative = record.subarray(tab + 1).toString();
    if (record.subarray(2, 9).toString() === "160000 ") links.add(relative);
    if (record[0] === 0x53) sparse.add(relative); // S: skip-worktree
  }
  return { links, sparse };
}

function coveringPrefix(relative: string, prefixes: ReadonlySet<string>): string | undefined {
  for (let i = relative.indexOf("/"); i >= 0; i = relative.indexOf("/", i + 1)) {
    const prefix = relative.slice(0, i);
    if (prefixes.has(prefix)) return prefix;
  }
  return prefixes.has(relative) ? relative : undefined;
}

/** 选材后再观察文件；git 的缺项（ignored、漏扫、范围外）本身不能作为删除证据。 */
export async function selectFiles(root: string, options: { maxTotalBytes: number; signal: AbortSignal; included?: ReadonlySet<string> }): Promise<Selection> {
  const { signal, maxTotalBytes } = options;
  if (!await isGitWorktree(root, signal)) throw mirrorError("not_git", "Use remote mode for a non-Git workspace.");
  root = await realpath(root);
  // 根不可枚举时，不能返回看似成功的空清单。
  if (!readableDirectory(await lstat(root))) throw mirrorError("invalid", "Cannot enumerate worktree root.");
  await readdir(root);
  const [names, { links, sparse }, gitInfo] = await Promise.all([
    git(root, ["ls-files", "-z", "-co", "--exclude-standard"], signal), gitIndexScope(root, signal), gitState(root, signal),
  ]);
  const candidates = new Set<string>();
  const skips = new Map<string, MirrorSkip>();
  const skip = (path: string, reason: MirrorSkipReason, size?: number) => {
    path = path.slice(0, 4096);
    skips.set(path, { path, reason, ...(size === undefined ? {} : { size }) });
  };
  for (const bytes of splitNul(names)) {
    try {
      const relative = decoder().decode(bytes);
      if (relative.endsWith("/")) links.add(relative.slice(0, -1)); // 未跟踪的嵌套仓库
      candidates.add(relative.replace(/\/$/, ""));
    } catch { skip(bytes.toString(), "invalid_name"); }
  }
  const extras = new Set([...options.included ?? []].filter((relative) => !candidates.has(relative)));
  for (const relative of extras) candidates.add(relative);
  const collisions = caseConflicts(candidates), entries: ManifestEntry[] = [];
  const blocked = new Set<string>();
  let textFiles = 0, textBytes = 0;
  for (const relative of [...candidates].sort()) {
    signal.throwIfAborted();
    if (isConflictPath(relative) || coveringPrefix(relative, blocked)) continue;
    const collision = coveringPrefix(relative, collisions), link = coveringPrefix(relative, links);
    if (collision) { skip(collision, "case_conflict"); continue; }
    if (link) { skip(link, "submodule"); continue; }
    if (isExecConfig(relative)) { skip(relative, "exec_config"); continue; }
    if (!usablePath(relative)) { skip(relative, "invalid_name"); continue; }
    try {
      // ls-files 可能仍列出已被链接或不可读目录遮住的已跟踪文件；记录那个祖先。
      let parent = root;
      let prefix = "";
      for (const part of relative.split("/").slice(0, -1)) {
        parent = path.join(parent, part);
        prefix = prefix ? `${prefix}/${part}` : part;
        try {
          const info = await statIfPresent(parent);
          if (!info) break;
          if (!info.isDirectory() || await realpath(parent) !== parent) {
            skip(prefix, info.isSymbolicLink() ? "symlink_outside" : "special");
            blocked.add(prefix);
            break;
          }
          if (await statIfPresent(path.join(parent, ".git"))) { skip(prefix, "submodule"); blocked.add(prefix); break; }
          if (!readableDirectory(info)) throw mirrorError("invalid", "Unreadable directory.");
        } catch { skip(prefix, "unreadable"); blocked.add(prefix); break; }
      }
      if (coveringPrefix(relative, blocked)) continue;
      const file = await mirrorLeaf(root, relative);
      const info = await statIfPresent(file);
      if (info?.isDirectory()) {
        // 已跟踪文件可能被替换成目录。路径仍被占用，但可读目录不遮住明确选中的子项。
        if (!readableDirectory(info) || await realpath(file) !== file) throw mirrorError("invalid", "Unreadable directory.");
        await readdir(file);
        skips.set(relative, { path: relative, reason: "special", detail: observedDirectoryDetail });
        continue;
      }
      if (extras.has(relative) && info?.isSymbolicLink()) { skip(relative, "special"); continue; }
      const state = await inspectLeaf(root, file, info, signal);
      if (typeof state === "string") skip(relative, state);
      else if (state.type === "absent" && sparse.has(relative)) skip(relative, "unreadable");
      else if (state.type !== "absent") {
        entries.push({ path: relative, ...state });
        if (state.type === "binary") skip(relative, "binary", state.size);
        if (state.type === "text") { textFiles++; textBytes += state.size; }
      }
    } catch { signal.throwIfAborted(); skip(relative, "unreadable"); }
  }
  if (textBytes > maxTotalBytes) throw selectionLimit(entries, textBytes, maxTotalBytes);
  const skipped = [...skips.values()];
  const counts: MirrorSummary["skipped"] = {};
  for (const { reason } of skipped) counts[reason] = (counts[reason] ?? 0) + 1;
  return { root, entries, skipped, summary: { textFiles, textBytes, skipped: counts, git: gitInfo } };
}

export type RequestedSkip = { path: string; reason: MirrorSkipReason | "not_text" | "not_found" | "entry_limit" | "size_limit" | "inclusion_limit" };

/** 仅显式 pull 使用。只走实际目录，不跟随链接；普通选择集继续负责全量大小和删除证据。 */
export async function selectRequested(
  selection: Selection, paths: readonly string[], included: ReadonlySet<string>, signal: AbortSignal,
): Promise<{ selection: Selection; paths: Set<string>; extra: Set<string>; skipped: RequestedSkip[] }> {
  const { root } = selection;
  const { links } = await gitIndexScope(root, signal);
  const known = new Map(selection.entries.map((entry) => [entry.path, entry]));
  const blocked = new Map(selection.skipped.filter((skip) => !isObservedDirectory(skip)).map((skip) => [skip.path, skip.reason]));
  const blockedPaths = new Set(blocked.keys());
  const selected = new Set<string>();
  const extra = new Map<string, ManifestEntry>();
  const skipped = new Map<string, RequestedSkip>();
  const visited = new Set<string>();
  let entriesLeft = MIRROR_LIMITS.requestedEntries;
  let requestBytesLeft = MIRROR_LIMITS.defaultTotalBytes;
  let totalBytesLeft = MIRROR_LIMITS.defaultTotalBytes - selection.summary.textBytes;
  const skip = (p: string, reason: RequestedSkip["reason"]) => { skipped.set(p, { path: p, reason }); };

  async function visit(relative: string, explicit: boolean) {
    if (visited.has(relative)) return;
    visited.add(relative);
    signal.throwIfAborted();
    if (coveringPrefix(relative, links)) return skip(relative, "submodule");
    if (!usablePath(relative) || isConflictPath(relative)) return skip(relative, "invalid_name");
    if (isExecConfig(relative)) return skip(relative, "exec_config");
    const prefix = coveringPrefix(relative, blockedPaths);
    if (prefix) return skip(relative, blocked.get(prefix)!);
    try {
      if (explicit) {
        let dir = root;
        for (const part of relative.split("/")) {
          const parent = await statIfPresent(dir);
          if (!parent) break;
          if (!parent.isDirectory() || await realpath(dir) !== dir) return skip(relative, "symlink_outside");
          if (dir !== root && await statIfPresent(path.join(dir, ".git"))) return skip(relative, "submodule");
          await checkCase(dir, part);
          dir = path.join(dir, part);
        }
      }
      const file = await mirrorLeaf(root, relative);
      const info = await statIfPresent(file);
      if (!info) return skip(relative, "not_found");
      if (info.isSymbolicLink()) return skip(relative, "not_text");
      if (info.isDirectory()) {
        if (await realpath(file) !== file || !readableDirectory(info)) return skip(relative, "unreadable");
        if (await statIfPresent(path.join(file, ".git"))) return skip(relative, "submodule");
        const children: string[] = [];
        for await (const item of await opendir(file)) {
          signal.throwIfAborted();
          if (--entriesLeft < 0) return skip(relative, "entry_limit");
          if (item.name.includes("�")) { skip(relative + "/" + item.name, "invalid_name"); continue; }
          children.push(item.name);
        }
        const collisions = caseConflicts(children);
        for (const child of children.sort()) {
          const name = `${relative}/${child}`;
          if (collisions.has(child)) skip(name, "case_conflict");
          else await visit(name, false);
        }
        return;
      }
      if (!info.isFile()) return skip(relative, "special");
      const current = known.get(relative);
      if (current && current.type !== "text") return skip(relative, "not_text");
      if (!current && !included.has(relative) && included.size + extra.size >= MIRROR_LIMITS.includedPaths)
        return skip(relative, "inclusion_limit");
      const budget = Math.min(requestBytesLeft, current ? requestBytesLeft : totalBytesLeft);
      if (info.size > budget) return skip(relative, "size_limit");
      const state = current ?? await classifyFile(file, signal, budget);
      if (state.type !== "text") return skip(relative, state.type === "binary" ? "binary" : "not_text");
      if (state.size > budget) return skip(relative, "size_limit");
      selected.add(relative);
      requestBytesLeft -= state.size;
      if (!current) {
        extra.set(relative, { path: relative, ...state });
        totalBytesLeft -= state.size;
      }
    } catch (error) {
      signal.throwIfAborted();
      skip(relative, mirrorErrorOf(error)?.code === "limit" ? "size_limit" : "unreadable");
    }
  }

  for (const relative of paths) await visit(relative, true);
  const ignored = await checkIgnored(root, [...extra.keys()], signal);
  return {
    selection: { ...selection, entries: [...selection.entries, ...extra.values()] },
    paths: selected, extra: ignored, skipped: [...skipped.values()],
  };
}

function selectionLimit(entries: ManifestEntry[], total: number, max: number) {
  const directories = new Map<string, number>(), files = new Map<string, number>();
  for (const entry of entries) {
    if (entry.type !== "text") continue;
    files.set(entry.path, entry.size);
    const dir = path.posix.dirname(entry.path);
    directories.set(dir, (directories.get(dir) ?? 0) + entry.size);
  }
  const largest = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([name, bytes]) => `${JSON.stringify(name.slice(0, 34))} (${bytes} B)`).join(", ");
  return mirrorError("limit", `Text selection ${total} B exceeds ${max} B. Largest directories: ${largest(directories)}. Largest files: ${largest(files)}.`);
}

export async function readLeafBytes(file: string, offset: number, length: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const fd = await open(file, noFollow);
  try {
    const info = await fd.stat();
    if (!info.isFile()) throw mirrorError("invalid", "Not a regular file.");
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      signal.throwIfAborted();
      const { bytesRead } = await fd.read(buffer, read, length - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    signal.throwIfAborted();
    return { data: buffer.subarray(0, read), eof: offset + read >= (await fd.stat()).size };
  } finally { await fd.close(); }
}

export async function readHandBlob(root: string, relative: string, offset: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
  const file = await mirrorLeaf(root, relative);
  return (await readLeafBytes(file, offset, length, signal)).data;
}

export async function checkIgnored(root: string, paths: readonly string[], signal: AbortSignal): Promise<Set<string>> {
  if (!paths.length) return new Set();
  if (paths.some((relative) => !usablePath(relative))) throw mirrorError("invalid", "Invalid path for Git ignore check.");
  // ./ 避免以冒号开头的文件名被 Git 当作 pathspec magic。
  const input = Buffer.from(paths.map((relative) => `./${relative}\0`).join(""));
  const result = await git(root, ["check-ignore", "-z", "--stdin"], signal, [0, 1], input);
  return new Set(splitNul(result).map((item) => decoder().decode(item).replace(/^\.\//, "")));
}

/** 给 observedSide 提供 hand 的缺项证据；只确认范围内、未被 ignore 或 gitlink 遮住的路径。 */
export async function confirmHandAbsent(selection: Selection, paths: Iterable<string>, signal: AbortSignal, included: ReadonlySet<string> = new Set()): Promise<Set<string>> {
  const { root } = selection;
  const candidates: string[] = [], { links, sparse } = await gitIndexScope(root, signal);
  const seen = new Set(selection.entries.map(({ path }) => path));
  const directories = new Set(selection.skipped.filter(isObservedDirectory).map(({ path }) => path));
  const skipped = new Set(selection.skipped.filter((skip) => !isObservedDirectory(skip)).map(({ path }) => path));
  const dirs = new Map<string, Set<string>>();
  for (const relative of paths) {
    signal.throwIfAborted();
    if (seen.has(relative) || directories.has(relative) || sparse.has(relative) ||
        coveringPrefix(relative, links) || coveringPrefix(relative, skipped)) continue;
    if (!usablePath(relative) || isExecConfig(relative) || isConflictPath(relative)) continue;
    try {
      let dir = root;
      for (const part of relative.split("/")) {
        let names = dirs.get(dir);
        if (!names) {
          const state = await statIfPresent(dir);
          if (!state || !readableDirectory(state) || await realpath(dir) !== dir ||
              (dir !== root && await statIfPresent(path.join(dir, ".git")))) break;
          names = new Set((await readdir(dir)).map(caseKey));
          dirs.set(dir, names);
        }
        if (!names.has(caseKey(part))) { candidates.push(relative); break; }
        dir = path.join(dir, part);
      }
    } catch { signal.throwIfAborted(); }
  }
  const ignored = await checkIgnored(root, candidates.filter((relative) => !included.has(relative)), signal);
  return new Set(candidates.filter((relative) => !ignored.has(relative)));
}

export async function gitState(root: string, signal: AbortSignal): Promise<MirrorSummary["git"]> {
  const [branch, head, status] = await Promise.all([
    git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal, [0, 1]),
    git(root, ["rev-parse", "--verify", "HEAD"], signal, [0, 128]),
    git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", "--", "."], signal),
  ]);
  const hash = head.toString().trim();
  return { branch: branch.toString().trim() || null, head: /^[a-f0-9]{40,64}$/.test(hash) ? hash : null,
    changedPaths: splitNul(status).length, at: new Date().toISOString() };
}

export type HandApplyOp = ApplyOp & { staged?: string };

/** 仅链接独立暂存文件，原子发布新路径；不覆盖并发创建的文件。 */
export async function publishNewMirrorFile(staged: string, file: string): Promise<void> {
  try { await fs.link(staged, file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw mirrorError("conflict", "File appeared during mirror apply.");
    throw error;
  }
}

async function publishNewHandFile(staged: string, file: string): Promise<void> {
  try { await publishNewMirrorFile(staged, file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"].includes(code)) {
      throw mirrorError("unsupported", "The hand filesystem does not support or allow the hard links required for atomic file creation.");
    }
    throw error;
  }
}

function writebackMode(mode: number, executable: boolean): number {
  const currentExec = mode & 0o111;
  // 已有执行位原样保留；首次开启给 owner，并只给本机 umask 允许且原本可读的组/其他用户。
  const allowedExec = 0o100 | (((mode & 0o044) >> 2) & ~process.umask());
  return (mode & 0o666) | (executable ? currentExec || allowedExec : 0);
}

/** 写回只改工作树；每项最后一次复核重新读取哈希和可执行位，不用扫描缓存。
 * 新建不覆盖；替换现有文件时，Node 的跨平台文件 API 无法锁住其它进程在复核与改名之间的写入。 */
export async function applyToHand(root: string, ops: readonly HandApplyOp[], signal: AbortSignal, included: ReadonlySet<string> = new Set()): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [], { links, sparse } = await gitIndexScope(root, signal);
  for (const op of ops) {
    signal.throwIfAborted();
    const apply = async (): Promise<Omit<ApplyResult, "path">> => {
      if (op.next.type === "symlink" || op.expect.type === "symlink" || coveringPrefix(op.path, links)) return { status: "rejected" };
      const file = await mirrorLeaf(root, op.path);
      const compare = async (expectedMode?: number) => {
        await mirrorLeaf(root, op.path);
        const parent = path.dirname(file);
        if (await statIfPresent(parent)) await checkCase(parent, path.basename(file));
        const info = await statIfPresent(file);
        const state = await inspectLeaf(root, file, info, signal);
        return (expectedMode !== undefined && info?.mode !== expectedMode) ||
          typeof state === "string" || state.type === "binary" || !sameEntryState(state, op.expect)
          ? { status: "conflict" as const, current: typeof state === "string" ? undefined : state } : undefined;
      };
      const conflict = await compare();
      if (conflict) return conflict;
      if (op.next.type === "absent") {
        signal.throwIfAborted();
        if (op.expect.type !== "absent") await unlink(file);
        return { status: "applied" };
      }
      if (!op.staged) return { status: "missing_blob" };
      if (op.expect.type === "absent" && (sparse.has(op.path) || (!included.has(op.path) && (await checkIgnored(root, [op.path], signal)).has(op.path)))) {
        return { status: "rejected" };
      }
      await mirrorLeaf(root, op.path, true);
      await checkCase(path.dirname(file), path.basename(file));
      const tempDir = await mkdtemp(path.join(path.dirname(file), ".remote-hand-stage-"));
      const temp = path.join(tempDir, "file");
      try {
        await copyFile(op.staged, temp, constants.COPYFILE_EXCL);
        const mode = (await statIfPresent(file))?.mode ?? (0o666 & ~process.umask());
        await chmod(temp, writebackMode(mode, op.next.executable));
        const staged = await classifyFile(temp, signal);
        if (!sameEntryState(staged, op.next) || staged.type !== "text" || staged.size !== op.next.size) return { status: "rejected" };
        const latest = await compare(op.expect.type === "absent" ? undefined : mode);
        if (latest) return latest;
        signal.throwIfAborted();
        if (op.expect.type === "absent") await publishNewHandFile(temp, file);
        else await rename(temp, file);
        return { status: "applied" };
      } finally { await rm(tempDir, { recursive: true, force: true }); }
    };
    const result = await apply().catch((error: unknown): Omit<ApplyResult, "path"> => {
      signal.throwIfAborted();
      const code = mirrorErrorOf(error)?.code;
      if (code === "unsupported") throw error;
      return { status: missingFile(error) || code === "conflict" ? "conflict" : "rejected" };
    });
    results.push({ path: op.path, ...result });
  }
  return results;
}
