import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { MIRROR_LIMITS, mirrorJsonBytes, mirrorRequests, type MirrorBatch } from "../../shared/mirror.ts";
import { writeMirrorJson } from "./baseline.ts";
import { mirrorLayout } from "./layout.ts";
import { openBlobCache, openMirrorStore } from "./store.ts";

const signal = new AbortController().signal;
const absent = { type: "absent" } as const;
const text = (data: string, executable = false) => ({ type: "text" as const, executable,
  size: Buffer.byteLength(data), sha256: createHash("sha256").update(data).digest("hex") });
async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "mirror-store-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const lease = { mirrorId: randomUUID(), generation: 1 };
  const layout = mirrorLayout(home, "test-device", lease.mirrorId, "project");
  const cache = openBlobCache(layout.cache), store = openMirrorStore(layout);
  const put = async (content: string) => {
    const state = text(content);
    assert.equal(await cache.write({ ...state, offset: 0, data: Buffer.from(content) }), true);
    return state;
  };
  return { home, lease, layout, cache, store, put };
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
  const { store, lease, layout } = await fixture(t);
  await store.open(lease);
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
  const { store, cache, lease, layout, put } = await fixture(t);
  assert.deepEqual(await store.open(lease), { created: true });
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
  assert.deepEqual(await reloaded.open(newer), { created: false });
  await assert.rejects(store.apply(batch, cache, signal), /mirror.stale_generation/);
  await assert.rejects(store.release(lease), /mirror.stale_generation/);
  assert.deepEqual(await reloaded.batch(batch.batchId), { state: "done", result });
  assert.equal(await reloaded.release(newer), true);
  assert.equal(await reloaded.release(newer), false);
  await assert.rejects(store.open(newer), /mirror.stale_generation/);
  assert.deepEqual(await reloaded.open({ ...newer, generation: 3 }), { created: true });
  assert.deepEqual((await reloaded.manifest({ ...newer, generation: 3 }, undefined, undefined, signal)).entries, []);
});

test("不能经链接、特殊文件、配置或二进制覆盖；合法项目链接可拉取", { skip: process.platform === "win32" }, async (t) => {
  const { store, cache, lease, layout, home, put } = await fixture(t);
  await store.open(lease);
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

test("重建 store 从持久意图核对改名提交点，不重新覆盖已提交后恢复旧内容的文件", async (t) => {
  const { store, cache, lease, layout, put } = await fixture(t);
  await store.open(lease);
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
