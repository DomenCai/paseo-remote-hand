import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { observedSide, reconcile } from "./reconcile.ts";
import { applyToHand, caseConflicts, checkIgnored, classifyFile, confirmHandAbsent, gitState, isGitWorktree, selectFiles } from "./source.ts";

const signal = new AbortController().signal;
const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root }).toString();
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function fixture(t: TestContext) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "mirror-source-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "repo");
  await mkdir(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Mirror test");
  git(root, "config", "user.email", "mirror@example.invalid");
  git(root, "config", "core.autocrlf", "false");
  const put = async (file: string, data: string | Buffer, mode = 0o644) => {
    const dest = path.join(root, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, data, { mode });
  };
  return { root, temp, put };
}

test("git 选材包含跟踪与未忽略文件，保护执行配置；monorepo 仍以绑定子目录为根", async (t) => {
  const { root, temp, put } = await fixture(t);
  await put(".gitignore", "ignored.txt\n");
  await put("tracked.txt", "tracked");
  git(root, "add", "tracked.txt");
  await put(".gitignore", "ignored.txt\ntracked.txt\n");
  await put("ignored.txt", "ignore");
  await put(".git/info/exclude", "local.txt\n");
  await put("local.txt", "ignore");
  await writeFile(path.join(temp, "global-excludes"), "global.txt\n");
  git(root, "config", "core.excludesfile", path.join(temp, "global-excludes"));
  await put("global.txt", "ignore");
  await put(".env", "synthetic fixture only");
  await put("pkg/one.txt", "package");
  await put("AGENTS.md", "Hello");
  await put(".claude/skills/demo/SKILL.md", "context");
  for (const name of [".claude/settings.json", ".claude/settings.local.json", ".mcp.json", ".codex/config.toml", ".codex/hooks.json"]) await put(name, "{}");
  git(root, "add", ".codex/hooks.json");
  const selection = await selectFiles(root, { signal, maxTotalBytes: 4096 });
  assert.deepEqual(selection.entries.map(({ path }) => path), [".claude/skills/demo/SKILL.md", ".env", ".gitignore", "AGENTS.md", "pkg/one.txt", "tracked.txt"]);
  assert.equal(selection.summary.skipped.exec_config, 5);
  assert.deepEqual(selection.skipped.find(({ path }) => path === ".codex/hooks.json"), { path: ".codex/hooks.json", reason: "exec_config" });
  assert.deepEqual(await checkIgnored(root, ["tracked.txt", "global.txt", "ignored.txt", "local.txt", "new.txt"], signal), new Set(["global.txt", "ignored.txt", "local.txt"]));
  const sub = await selectFiles(path.join(root, "pkg"), { signal, maxTotalBytes: 4096 });
  assert.equal(sub.root, path.join(root, "pkg"));
  assert.deepEqual(sub.entries.map(({ path }) => path), ["one.txt"]);
  assert.equal(sub.summary.git.branch, "main");
  const outside = path.join(temp, "outside");
  await mkdir(outside);
  assert.equal(await isGitWorktree(outside, signal), false);
  await assert.rejects(selectFiles(outside, { signal, maxTotalBytes: 4096 }), /mirror.not_git/);
  await assert.rejects(selectFiles(root, { signal, maxTotalBytes: 1 }), /mirror.limit: .*Largest directories: .*Largest files: /);
});

test("UTF-8 流式分类保留空文件、BOM、CRLF 和跨块字符；NUL、非法 UTF-8、GBK、UTF-16 是二进制", async (t) => {
  const { root, put } = await fixture(t);
  const content = [Buffer.alloc(0), Buffer.from("\ufeffone\r\ntwo\r\n"), Buffer.from(`${"A".repeat(65535)}你好`),
    Buffer.from([65, 0]), Buffer.from([0x80]), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from("hello", "utf16le"), Buffer.from([0xe2, 0x82])];
  for (const [i, bytes] of content.entries()) {
    await put(`file${i}`, bytes);
    const file = path.join(root, `file${i}`);
    const executable = i === 1 && process.platform !== "win32";
    if (executable) await chmod(file, 0o755);
    assert.deepEqual(await classifyFile(file, signal), i < 3 ? { type: "text", size: bytes.length, executable, sha256: sha(bytes) } : { type: "binary", size: bytes.length });
  }
  assert.deepEqual(await classifyFile(path.join(root, "deleted"), signal), { type: "absent" });
});

test("gitlink、链接、大小写别名和跳过祖先不被当作删除", { skip: process.platform === "win32" }, async (t) => {
  const { root, temp, put } = await fixture(t);
  await put("AGENTS.md", "context");
  git(root, "add", "AGENTS.md");
  git(root, "commit", "-qm", "fixture");
  const state = await gitState(root, signal);
  assert.equal(state.head, git(root, "rev-parse", "HEAD").trim());
  git(root, "update-index", "--add", "--cacheinfo", `160000,${state.head},vendor`);
  await put("vendor/body", "don't recurse");
  await put("dir/tracked", "kept in index");
  git(root, "add", "dir/tracked");
  await rm(path.join(root, "dir"), { recursive: true });
  await symlink("..", path.join(root, "dir"));
  await symlink("AGENTS.md", path.join(root, "CLAUDE.md"));
  await writeFile(path.join(temp, "outside"), "outside");
  await symlink("../outside", path.join(root, "escape"));
  await symlink("escape", path.join(root, "chain"));
  await put("priv/tracked", "private");
  git(root, "add", "priv/tracked");
  await chmod(path.join(root, "priv"), 0o100);
  t.after(() => chmod(path.join(root, "priv"), 0o700).catch(() => {}));
  try {
    await put("One/A", "first");
    await put("one/B", "second");
    const caseSensitive = (await readdir(root)).includes("one");
    const selected = await selectFiles(root, { signal, maxTotalBytes: 4096 });
    assert.ok(selected.entries.some((entry) => entry.path === "CLAUDE.md" && entry.type === "symlink" && entry.target === "AGENTS.md"));
    for (const [path, reason] of [["vendor", "submodule"], ["escape", "symlink_outside"], ["chain", "symlink_outside"], ["dir", "symlink_outside"], ["priv", "unreadable"]]) {
      assert.ok(selected.skipped.some((skip) => skip.path === path && skip.reason === reason), `${path}: ${JSON.stringify(selected.skipped)}`);
    }
    if (caseSensitive) assert.deepEqual(selected.skipped.filter(({ reason }) => reason === "case_conflict").map(({ path }) => path), ["One", "one"]);
    else t.diagnostic("文件系统大小写不敏感；不执行仅大小写冲突断言。");
    assert.deepEqual(await confirmHandAbsent(selected, ["vendor/other", "dir/tracked", "deleted", "AGENTS.md"], signal), new Set(["deleted"]));
  } finally { await chmod(path.join(root, "priv"), 0o700); }
});

test("前缀大小写冲突不依赖文件系统是否允许同时创建这两个路径", () => {
  assert.deepEqual(caseConflicts(["One/A", "one/B", "Same/c", "Same/d"]), new Set(["One", "one"]));
});

test("已跟踪文件变成可读目录后，同步新子文件，但目录本身不算 absent", async (t) => {
  const { root, put } = await fixture(t);
  await put("node", "tracked");
  git(root, "add", "node");
  await rm(path.join(root, "node"));
  await put("node/child", "wanted");
  const scan = await selectFiles(root, { signal, maxTotalBytes: 4096 });
  const keys = ["node", "node/child", "node/missing"];
  const handAbsent = await confirmHandAbsent(scan, keys, signal);
  assert.deepEqual(handAbsent, new Set(["node/missing"]));
  const hand = observedSide(scan, keys, (key) => handAbsent.has(key));
  const brain = observedSide({ entries: [], skipped: [] }, keys, () => true);
  assert.equal(observedSide(scan, keys, () => true).has("node"), false);
  const { path: relative, ...next } = scan.entries[0];
  assert.equal(relative, "node/child");
  assert.deepEqual(reconcile(new Map(), brain, hand), [{ kind: "pull", path: relative, base: { type: "absent" }, next }]);
});

test("稀疏工作树隐藏的跟踪文件不算删除", async (t) => {
  const { root, put } = await fixture(t);
  await put("hidden", "tracked");
  git(root, "add", "hidden");
  git(root, "update-index", "--skip-worktree", "hidden");
  await rm(path.join(root, "hidden"));
  const selection = await selectFiles(root, { signal, maxTotalBytes: 4096 });
  assert.deepEqual(selection.entries, []);
  assert.deepEqual(await confirmHandAbsent(selection, ["hidden", "missing"], signal), new Set(["missing"]));
});

test("写回用现状 CAS，拒绝二进制、忽略文件和 chmod 漂移，不改已暂存的内容或 index", async (t) => {
  const { root, temp, put } = await fixture(t);
  const f = path.join(root, "f"), staged = path.join(temp, "download"), index = path.join(root, ".git", "index");
  await put("f", "initial");
  git(root, "add", "f");
  git(root, "commit", "-qm", "base");
  await put("f", "staged");
  git(root, "add", "f");
  await put("f", "unstaged");
  await put(".gitignore", "no.txt\n");
  const beforeIndex = await readFile(index), cached = git(root, "diff", "--cached");
  const expect = await classifyFile(f, signal);
  await writeFile(staged, "brain");
  const next = await classifyFile(staged, signal);
  assert.equal(next.type, "text");
  if (process.platform !== "win32") {
    await chmod(f, 0o755);
    assert.equal((await applyToHand(root, [{ path: "f", expect, next, staged }], signal))[0].status, "conflict");
    assert.equal(await readFile(f, "utf8"), "unstaged");
    await chmod(f, 0o644);
  }
  await put("bin", Buffer.from([0]));
  const statuses = await applyToHand(root, [
    { path: "bin", expect: { type: "binary", size: 1 }, next, staged },
    { path: "no.txt", expect: { type: "absent" }, next, staged },
    { path: "f", expect, next, staged },
  ], signal);
  assert.deepEqual(statuses.map(({ status }) => status), ["conflict", "rejected", "applied"]);
  assert.equal(await readFile(f, "utf8"), "brain");
  assert.deepEqual(await readFile(index), beforeIndex);
  assert.equal(git(root, "diff", "--cached"), cached);
  assert.ok(!(await readdir(path.dirname(index))).includes("index.lock"));
});

test("hand 提交新文件时若目标刚被创建，返回 conflict 且保留原内容", async (t) => {
  const { root, temp } = await fixture(t);
  const file = path.join(root, "new"), staged = path.join(temp, "download");
  await writeFile(staged, "from brain");
  const next = await classifyFile(staged, signal);
  assert.equal(next.type, "text");
  const link = fs.link;
  t.mock.method(fs, "link", async (from: string, to: string) => {
    assert.equal(to, file);
    await writeFile(file, "created locally", { flag: "wx" });
    return link(from, to);
  });
  const result = await applyToHand(root, [{ path: "new", expect: { type: "absent" }, next, staged }], signal);
  assert.deepEqual(result, [{ path: "new", status: "conflict" }]);
  assert.equal(await readFile(file, "utf8"), "created locally");
  assert.deepEqual(await readdir(root), [".git", "new"]);
});

for (const code of ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"]) {
  test(`hand 无法用硬链接发布时明确报 unsupported：${code}`, async (t) => {
    const { root, temp } = await fixture(t);
    const file = path.join(root, "new"), staged = path.join(temp, "download");
    await writeFile(staged, "from brain");
    const next = await classifyFile(staged, signal);
    assert.equal(next.type, "text");
    const link = t.mock.method(fs, "link", async () => {
      throw Object.assign(new Error("cannot hard link"), { code });
    });
    await assert.rejects(applyToHand(root, [{ path: "new", expect: { type: "absent" }, next, staged }], signal),
      /mirror\.unsupported: .*hard links required for atomic file creation/);
    assert.equal(link.mock.callCount(), 1);
    await assert.rejects(stat(file), { code: "ENOENT" });
    assert.deepEqual(await readdir(root), [".git"]);
  });
}

test("hand 只改内容时保留 0700；改变可执行状态时按本机权限启停", { skip: process.platform === "win32" }, async (t) => {
  const { root, temp } = await fixture(t);
  const file = path.join(root, "private"), staged = path.join(temp, "download");
  await writeFile(file, "before");
  await chmod(file, 0o700);
  await writeFile(staged, "after");
  for (const [executable, mode] of [[true, 0o700], [false, 0o600], [true, 0o700]] as const) {
    await chmod(staged, mode);
    const expect = await classifyFile(file, signal), next = await classifyFile(staged, signal);
    assert.equal(next.type, "text");
    assert.equal(next.executable, executable);
    assert.deepEqual(await applyToHand(root, [{ path: "private", expect, next, staged }], signal), [{ path: "private", status: "applied" }]);
    assert.equal((await stat(file)).mode & 0o777, mode);
    assert.equal(await readFile(file, "utf8"), "after");
  }
});
