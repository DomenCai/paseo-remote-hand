import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { MIRROR_LIMITS, mirrorJsonBytes, mirrorRequests, type MirrorBatch } from "../../../shared/mirror.ts";
import { writeMirrorJson } from "./baseline.ts";
import { mirrorLayout } from "./layout.ts";
import { observedSide } from "./reconcile.ts";
import { openBlobCache, openMirrorStore, openRegisteredMirror } from "./store.ts";

const signal = new AbortController().signal;
const absent = { type: "absent" } as const;
const text = (data: string, executable = false) => ({ type: "text" as const, executable,
  size: Buffer.byteLength(data), sha256: createHash("sha256").update(data).digest("hex") });
async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "mirror-store-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const lease = { mirrorId: randomUUID(), generation: 1 };
  const directory: [string, string, string] = ["device-12345678", "project", "9a412fe7"];
  const layout = mirrorLayout(home, "test-device", lease.mirrorId, directory);
  const open = (lease: { mirrorId: string; generation: number }) => openRegisteredMirror(
    layout.meta, lease, { project: "project", worktree: "/hand/project", sessionId: "9a412fe7-aaaa" },
    async () => ({ directory, layout }),
  );
  const cache = openBlobCache(layout.cache), store = openMirrorStore(layout);
  const put = async (content: string) => {
    const state = text(content);
    assert.equal(await cache.write({ ...state, offset: 0, data: Buffer.from(content) }), true);
    return state;
  };
  return { home, lease, layout, cache, store, put, open };
}

test("缓存乱序分片验哈希；错包丢弃，物化文件不共享 inode", async (t) => {
  const { cache, home, layout } = await fixture(t);
  const data = Buffer.from("abcd"), { sha256, size } = text("abcd");
  assert.deepEqual(await cache.missing([sha256]), [sha256]);
  assert.equal(await cache.write({ sha256, size, offset: 2, data: data.subarray(2) }), false);
  const another = openBlobCache(layout.cache);
  await assert.rejects(another.write({ sha256, size, offset: 0, data: Buffer.from("xx") }), /mirror.invalid/);
  assert.deepEqual(await cache.missing([sha256]), [sha256]);
  assert.equal(await another.write({ sha256, size, offset: 2, data: data.subarray(2) }), false);
  assert.equal(await cache.write({ sha256, size, offset: 0, data: data.subarray(0, 2) }), true);
  assert.deepEqual(await another.missing([sha256]), []);
  const dest = path.join(home, "copy");
  await another.materialize(sha256, dest, true);
  assert.deepEqual(await readFile(dest), data);
  await writeFile(dest, "modified");
  assert.equal(await cache.write({ sha256, size, offset: 0, data: Buffer.from("xxxx") }), true);
  const again = path.join(home, "again");
  await cache.materialize(sha256, again, false);
  assert.deepEqual(await readFile(again), data);
});

test("清单按 JSON 字节分页，跳过不可读祖先并在扫描变化时换 ID", { skip: process.platform === "win32" }, async (t) => {
  const { store, lease, layout, open } = await fixture(t);
  await open(lease);
  // 这些名字会经 JSON 转义，单按项数分页就会超限。
  await Promise.all(Array.from({ length: 240 }, (_, i) => writeFile(path.join(layout.root, `${i}-${"\n".repeat(230)}`), "abc")));
  const locked = path.join(layout.root, "locked");
  await mkdir(locked);
  await writeFile(path.join(locked, "hidden"), "hidden");
  await chmod(locked, 0o100);
  try {
    const first = await store.manifest(lease, undefined, undefined, signal);
    assert.ok(first.nextCursor);
    const entries = [...first.entries], skipped = [...first.skipped];
    let cursor = first.nextCursor;
    while (cursor) {
      const next = await store.manifest(lease, cursor, undefined, signal);
      assert.equal(next.scanId, first.scanId);
      assert.ok(mirrorRequests["mirror.manifest"].output.safeParse(next).success);
      entries.push(...next.entries); skipped.push(...next.skipped);
      cursor = next.nextCursor ?? "";
    }
    assert.ok(mirrorJsonBytes({ ...first }) <= MIRROR_LIMITS.responseBytes);
    assert.ok(skipped.some(({ path, reason }) => path === "locked" && reason === "unreadable"));
    assert.equal(entries.length, 240);
    await writeFile(path.join(layout.root, entries[0].path), "new");
    const changed = await store.manifest(lease, first.nextCursor, undefined, signal);
    assert.notEqual(changed.scanId, first.scanId);
    assert.notDeepEqual(changed.entries[0], first.entries[0]);
  } finally { await chmod(locked, 0o700); }
});

test("批次幂等跨实例，旧代次只允许查询，释放保留水位", async (t) => {
  const { store, cache, lease, layout, put, open } = await fixture(t);
  assert.deepEqual(await open(lease), { created: true });
  const next = await put("hello");
  const batch = { ...lease, batchId: randomUUID(), ops: [{ path: "file", expect: absent, next }] };
  assert.deepEqual(await store.batch(batch.batchId), { state: "unknown" });
  const result = await store.apply(batch, cache, signal);
  assert.deepEqual(result, { batchId: batch.batchId, results: ["applied"] });
  const reloaded = openMirrorStore(layout);
  assert.deepEqual(await reloaded.batch(batch.batchId), { state: "done", result });
  await writeFile(path.join(layout.root, "file"), "changed");
  assert.deepEqual(await reloaded.apply(batch, cache, signal), result);
  assert.equal(await readFile(path.join(layout.root, "file"), "utf8"), "changed");
  await assert.rejects(reloaded.apply({ ...batch, ops: [{ ...batch.ops[0], path: "other" }] }, cache, signal), /mirror.invalid/);
  const newer = { ...lease, generation: 2 };
  assert.deepEqual(await open(newer), { created: false });
  await assert.rejects(store.apply(batch, cache, signal), /mirror.stale_generation/);
  await assert.rejects(store.release(lease), /mirror.stale_generation/);
  assert.deepEqual(await reloaded.batch(batch.batchId), { state: "done", result });
  assert.equal(await reloaded.release(newer), true);
  assert.equal(await reloaded.release(newer), false);
  await assert.rejects(open(newer), /mirror.stale_generation/);
  assert.deepEqual(await open({ ...newer, generation: 3 }), { created: true });
  assert.deepEqual((await reloaded.manifest({ ...newer, generation: 3 }, undefined, undefined, signal)).entries, []);
});

test("brain 清单中的空目录占用路径，但可确认目录内的缺项", async (t) => {
  const { store, lease, layout, open } = await fixture(t);
  await open(lease);
  await mkdir(path.join(layout.root, "empty"));
  const scan = await store.manifest(lease, undefined, undefined, signal);
  const observed = observedSide(scan, ["empty", "empty/missing"], () => true);
  assert.deepEqual(observed, new Map([["empty/missing", absent]]));
});

test("brain 拒绝应用 Codex 项目 hooks 配置", async (t) => {
  const { store, cache, lease, layout, put, open } = await fixture(t);
  await open(lease);
  const next = await put("{}");
  const batch = { ...lease, batchId: randomUUID(), ops: [{ path: ".codex/hooks.json", expect: absent, next }] };
  assert.deepEqual((await store.apply(batch, cache, signal)).results, ["rejected"]);
  await assert.rejects(lstat(path.join(layout.root, ".codex")), { code: "ENOENT" });
});

test("不能经链接、特殊文件、配置或二进制覆盖；合法项目链接可拉取", { skip: process.platform === "win32" }, async (t) => {
  const { store, cache, lease, layout, home, put, open } = await fixture(t);
  await open(lease);
  await symlink(home, path.join(layout.root, "jump"));
  await writeFile(path.join(home, "outside"), "protected");
  await writeFile(path.join(layout.root, "bin"), Buffer.from([0]));
  const next = await put("new");
  const batch: MirrorBatch = { ...lease, batchId: randomUUID(), ops: [
    { path: "jump/outside", expect: absent, next },
    { path: ".mcp.json", expect: absent, next },
    { path: "escape", expect: absent, next: { type: "symlink", target: "jump/outside" } },
    { path: "bin", expect: { type: "binary", size: 1 }, next },
    { path: "AGENTS.md", expect: absent, next },
    { path: "CLAUDE.md", expect: absent, next: { type: "symlink", target: "AGENTS.md" } },
  ] };
  assert.deepEqual((await store.apply(batch, cache, signal)).results, ["rejected", "rejected", "rejected", "conflict", "applied", "applied"]);
  await assert.rejects(store.read(lease, "jump/outside", 0, 10, signal), /mirror.invalid/);
  await assert.rejects(store.read(lease, "CLAUDE.md", 0, 10, signal), /mirror.invalid/);
  assert.equal(await readFile(path.join(home, "outside"), "utf8"), "protected");
  assert.equal(await readFile(path.join(layout.root, "CLAUDE.md"), "utf8"), "new");
});

test("brain 提交新文件时若目标刚被创建，返回 conflict 且保留原内容", async (t) => {
  const { store, cache, lease, layout, put, open } = await fixture(t);
  await open(lease);
  const next = await put("from hand"), file = path.join(layout.root, "new");
  const batch = { ...lease, batchId: randomUUID(), ops: [{ path: "new", expect: absent, next }] };
  const link = fs.link;
  t.mock.method(fs, "link", async (from: string, to: string) => {
    assert.equal(to, file);
    await writeFile(file, "created on brain", { flag: "wx" });
    return link(from, to);
  });
  const result = await store.apply(batch, cache, signal);
  assert.deepEqual(result.results, ["conflict"]);
  assert.deepEqual(await store.batch(batch.batchId), { state: "done", result });
  assert.equal(await readFile(file, "utf8"), "created on brain");
});

for (const scenario of ["pending", "published", "replaced", "removed"] as const) {
  test(`brain 原子新建的中断恢复：${scenario}`, async (t) => {
    const { store, cache, lease, layout, put, open } = await fixture(t);
    await open(lease);
    const next = await put("new bytes"), file = path.join(layout.root, "new");
    const batch = { ...lease, batchId: randomUUID(), ops: [{ path: "new", expect: absent, next }] };
    const stage = path.join(layout.meta, "apply-stage", `${batch.batchId}.0`);
    const cancel = new AbortController(), link = fs.link;
    const publish = t.mock.method(fs, "link", async (from: string, to: string) => {
      assert.deepEqual([from, to], [stage, file]);
      if (scenario !== "pending") {
        // 留出时间戳精度，模拟发布后被另一个进程改动。
        if (scenario === "removed") await delay(25);
        await link(from, to);
      }
      cancel.abort();
      cancel.signal.throwIfAborted();
    });
    await assert.rejects(store.apply(batch, cache, cancel.signal), { name: "AbortError" });
    assert.equal(publish.mock.callCount(), 1);
    publish.mock.restore();
    const reloaded = openMirrorStore(layout);
    assert.deepEqual(await reloaded.batch(batch.batchId), { state: "paused" });
    if (scenario === "replaced" || scenario === "removed") await rm(file);
    if (scenario === "replaced") await writeFile(file, "new bytes"); // 内容相同，但不是我们的 inode。
    const result = await reloaded.apply(batch, cache, signal);
    assert.deepEqual(result.results, [scenario === "replaced" || scenario === "removed" ? "conflict" : "applied"]);
    await assert.rejects(lstat(stage), { code: "ENOENT" });
    if (scenario === "removed") await assert.rejects(lstat(file), { code: "ENOENT" });
    else assert.equal(await readFile(file, "utf8"), "new bytes");
  });
}

for (const [scenario, initialTarget, status] of [
  ["发布前中断", undefined, "applied"],
  ["发布后、回执前中断", "target", "applied"],
  ["现场链接指向不同目标", "other", "conflict"],
] as const) {
  test(`brain 新建链接的批次重交：${scenario}`, { skip: process.platform === "win32" }, async (t) => {
    const { store, cache, lease, layout, open } = await fixture(t);
    await open(lease);
    const batch: MirrorBatch = { ...lease, batchId: randomUUID(), ops: [
      { path: "link", expect: absent, next: { type: "symlink", target: "target" } },
    ] };
    const file = path.join(layout.root, "link");
    // 模拟意图已落盘但回执未落盘的现场，按场景留下已创建的链接。
    await writeMirrorJson(path.join(layout.meta, "batches", `${batch.batchId}.json`), { batch, results: [], intent: true });
    if (initialTarget) await symlink(initialTarget, file);
    const before = initialTarget ? await lstat(file, { bigint: true }) : undefined;
    const reloaded = openMirrorStore(layout);
    assert.deepEqual(await reloaded.batch(batch.batchId), { state: "paused" });
    const result = await reloaded.apply(batch, cache, signal);
    assert.deepEqual(result.results, [status]);
    assert.deepEqual(await reloaded.batch(batch.batchId), { state: "done", result });
    assert.equal(await fs.readlink(file), initialTarget ?? "target");
    if (before) {
      const after = await lstat(file, { bigint: true });
      assert.equal(after.ino, before.ino);
      assert.equal(after.ctimeNs, before.ctimeNs);
    }
  });
}

test("重建 store 从持久意图核对改名提交点，不重新覆盖已提交后恢复旧内容的文件", async (t) => {
  const { store, cache, lease, layout, put, open } = await fixture(t);
  await open(lease);
  const expect = await put("old"), next = await put("new");
  for (const scenario of ["rename-pending", "rename-committed", "changed-back", "delete-committed"]) {
    const file = path.join(layout.root, scenario), batchId = randomUUID();
    const batch: MirrorBatch = { ...lease, batchId, ops: [{ path: scenario, expect, next: scenario === "delete-committed" ? absent : next }] };
    const stage = path.join(layout.meta, "apply-stage", `${batchId}.0`);
    await mkdir(path.dirname(stage), { recursive: true });
    // 模拟进程在写入 intent 后、写回执前退出时磁盘上的状态。stage 移走（删除则移入）代表提交过。
    await writeMirrorJson(path.join(layout.meta, "batches", `${batchId}.json`), { batch, results: [], intent: true });
    if (scenario !== "delete-committed") await writeFile(file, scenario === "rename-committed" ? "new" : "old");
    if (scenario === "rename-pending" || scenario === "delete-committed") await writeFile(stage, scenario === "rename-pending" ? "new" : "old");
    const reloaded = openMirrorStore(layout);
    assert.deepEqual(await reloaded.batch(batchId), { state: "paused" });
    assert.deepEqual((await reloaded.apply(batch, cache, signal)).results, [scenario === "changed-back" ? "conflict" : "applied"]);
    if (scenario === "delete-committed") await assert.rejects(readFile(file), { code: "ENOENT" });
    else assert.equal(await readFile(file, "utf8"), scenario === "changed-back" ? "old" : "new");
  }
});
