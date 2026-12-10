import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { mirrorArchiveDigest } from "./archive.ts";
import { writeMirrorJson } from "./baseline.ts";
import { createMirrorRequestHandlers, readMirrorInfo } from "./brain-service.ts";

const signal = new AbortController().signal;
const deviceId = "670c92dd" + "0".repeat(56);
const first = { mirrorId: randomUUID(), generation: 1, project: "paseo", worktree: "/main/paseo", sessionId: "0b6c1634-01" };
const second = { ...first, mirrorId: randomUUID(), sessionId: "0b6c1634-02" };

async function homeFor(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "mirror-storage-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("同机同名工作树及同前缀 hand 对话分开，重连和设备改名不改变已分配路径", async (t) => {
  const home = await homeFor(t);
  const handlers = createMirrorRequestHandlers({ paseoHome: home, deviceId, deviceName: "Macbook Pro" });
  const otherTree = { ...second, mirrorId: randomUUID(), worktree: "/worktrees/paseo" };
  await handlers["mirror.open"](first, signal);
  await Promise.all([second, otherTree].map((entry) => handlers["mirror.open"](entry, signal)));
  const [a, b, c] = await Promise.all([first, second, otherTree].map(async (lease) => (await readMirrorInfo(home, deviceId, lease)).layout));
  assert.match(a.root, /[/\\]mirrors[/\\]Macbook-Pro-670c92dd[/\\]paseo[/\\]0b6c1634$/);
  assert.equal(path.dirname(b.root), path.dirname(a.root));
  assert.match(path.basename(b.root), /^0b6c1634-/);
  assert.match(path.basename(path.dirname(c.root)), /^paseo-[0-9a-f]{6}$/);
  assert.equal(a.cache, b.cache);
  assert.equal(b.cache, c.cache);
  await writeFile(path.join(a.root, "private.txt"), "private changes stay in A");
  await assert.rejects(readFile(path.join(b.root, "private.txt")), { code: "ENOENT" });
  const reconnected = createMirrorRequestHandlers({ paseoHome: home, deviceId, deviceName: "Renamed device" });
  assert.equal((await reconnected["mirror.open"]({ ...first, project: "renamed" }, signal)).created, false);
  assert.equal((await readMirrorInfo(home, deviceId, first)).layout.root, a.root);
  assert.equal(await readFile(path.join(a.root, "private.txt"), "utf8"), "private changes stay in A");
  await assert.rejects(reconnected["mirror.open"]({ ...first, worktree: otherTree.worktree }, signal), /another hand worktree or conversation/);
  await assert.rejects(reconnected["mirror.open"]({ ...first, sessionId: second.sessionId }, signal), /another hand worktree or conversation/);
});

test("归档保留活动、离线、未同步和未确认批次；干净时只清理自己的目录并可重建", async (t) => {
  const home = await homeFor(t);
  let lifecycle: "idle" | "running" | "offline" = "running";
  let checks = 0;
  const handlers = createMirrorRequestHandlers({ paseoHome: home, deviceId, canArchive: async (_lease, agentId) => {
    assert.equal(agentId, "brain-a");
    checks++;
    if (lifecycle === "offline") throw new Error("unavailable");
    return lifecycle === "idle";
  } });
  const open = handlers["mirror.open"], archive = handlers["mirror.archive"];
  await open(first, signal);
  await open(second, signal);
  const a = (await readMirrorInfo(home, deviceId, first)).layout;
  const b = (await readMirrorInfo(home, deviceId, second)).layout;
  await writeFile(path.join(b.root, "untouched.txt"), "this is the other session");
  const content = "agreed";
  const agreed = { type: "text" as const, size: content.length, executable: false, sha256: createHash("sha256").update(content).digest("hex") };
  await handlers["mirror.upload"]({ mirrorId: first.mirrorId, blobs: [{
    sha256: agreed.sha256, size: agreed.size, encoding: "identity", offset: 0, data: Buffer.from(content).toString("base64"),
  }] }, signal);
  const baseline = mirrorArchiveDigest([["file.txt", agreed]]);
  const lease = { mirrorId: first.mirrorId, generation: first.generation };
  const batch = { ...lease, batchId: randomUUID(), ops: [{ path: "file.txt", expect: { type: "absent" as const }, next: agreed }] };
  await handlers["mirror.apply"](batch, signal);
  const request = { ...lease, sessionId: first.sessionId, agentId: "brain-a", baseline };
  assert.deepEqual(await archive({ ...request, probe: true }, signal), { removed: false });
  assert.equal(checks, 0);
  assert.deepEqual(await archive(request, signal), { removed: false });
  lifecycle = "offline";
  await assert.rejects(archive(request, signal), /storage operation failed/);
  assert.equal(await readFile(path.join(a.root, "file.txt"), "utf8"), content);

  lifecycle = "idle";
  await writeFile(path.join(a.root, "file.txt"), "new brain content");
  assert.deepEqual(await archive(request, signal), { removed: false });
  await writeFile(path.join(a.root, "file.txt"), content);
  await writeFile(path.join(a.root, "untracked.bin"), Buffer.from([0, 1]));
  assert.deepEqual(await archive(request, signal), { removed: false });
  await rm(path.join(a.root, "untracked.bin"));
  await writeFile(path.join(a.root, ".remote-hand-conflicts"), "unobserved");
  assert.deepEqual(await archive(request, signal), { removed: false });
  await rm(path.join(a.root, ".remote-hand-conflicts"));

  const paused = path.join(a.meta, "batches", `${batch.batchId}.json`);
  await writeMirrorJson(paused, { batch, results: [], intent: true });
  assert.deepEqual(await archive(request, signal), { removed: false });
  await writeMirrorJson(paused, { batch, results: ["applied"], intent: false });

  assert.deepEqual(await archive(request, signal), { removed: true });
  await assert.rejects(lstat(a.root), { code: "ENOENT" });
  // 连接或回执丢失，可按同一个代次核对删除；不会把恢复后的镜像当旧目录删掉。
  assert.deepEqual(await createMirrorRequestHandlers({ paseoHome: home, deviceId })["mirror.archive"]({ ...request, probe: true }, signal), { removed: true });
  assert.equal(await readFile(path.join(b.root, "untouched.txt"), "utf8"), "this is the other session");
  assert.deepEqual(await handlers["mirror.has"]({ mirrorId: second.mirrorId, sha256: [agreed.sha256] }, signal), { missing: [] });
  assert.deepEqual(await open({ ...first, generation: 2 }, signal), { created: true });
  await assert.rejects(readFile(path.join(a.root, "file.txt")), { code: "ENOENT" });
  await assert.rejects(archive(request, signal), /stale_generation/);
  assert.equal((await readMirrorInfo(home, deviceId, first)).layout.root, a.root);
});

test("本地替换设备目录为链接后，不在链接目标建镜像或归档已有内容", { skip: process.platform === "win32" }, async (t) => {
  const home = await homeFor(t);
  const handlers = createMirrorRequestHandlers({ paseoHome: home, deviceId, canArchive: async () => true });
  await handlers["mirror.open"](first, signal);
  const { root } = (await readMirrorInfo(home, deviceId, first)).layout;
  const device = path.dirname(path.dirname(root)), outside = path.join(home, "relocated");
  await rename(device, outside);
  await symlink(outside, device);
  await assert.rejects(handlers["mirror.open"](second, signal), /symbolic link/);
  const { mirrorId, generation, sessionId } = first;
  await assert.rejects(handlers["mirror.archive"]({
    mirrorId, generation, sessionId, agentId: "brain-a", baseline: mirrorArchiveDigest([]),
  }, signal), /symbolic link/);
  assert.ok((await lstat(path.join(outside, path.relative(device, root)))).isDirectory());
  await assert.rejects(lstat(path.join(outside, "paseo", "0b6c1634-0")), { code: "ENOENT" });
});
