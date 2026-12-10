import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import type { z } from "zod";
import { MIRROR_LIMITS, mirrorJsonBytes, mirrorRequests, type MirrorBatch, type MirrorSkip } from "../../../shared/mirror.ts";
import type { RemoteAgentPort } from "../../../shared/remote-agent.ts";
import { loopback } from "../../provider/test-harness.ts";
import { remoteRequest, toRemoteJson } from "../../remote-agent-stream.ts";
import { createMirrorRequestHandlers, readMirrorInfo, type MirrorRequestHandlers, type MirrorRequestMethod } from "./brain-service.ts";
import { observedSide, reconcile } from "./reconcile.ts";
import { applyToHand, confirmHandAbsent, readHandBlob, selectFiles } from "./source.ts";
import { openBlobCache, openMirrorStore } from "./store.ts";
import { applyOnBrain, downloadFromBrain, fetchBrainManifest, sendMetadata, uploadBlobs } from "./transfer.ts";

const signal = new AbortController().signal;
const noFile = { type: "absent" } as const;
const deviceId = "paired-device";
const directory = { project: "project", worktree: "/worktrees/project", sessionId: "01234567-hand-session-id" };
function connected(paseoHome: string, override: Partial<MirrorRequestHandlers> = {}) {
  const link = loopback(), handlers = { ...createMirrorRequestHandlers({ paseoHome, deviceId }), ...override };
  function attach<M extends MirrorRequestMethod>(method: M) {
    const schema = mirrorRequests[method];
    const handler = handlers[method] as (input: z.output<(typeof mirrorRequests)[M]["input"]>, signal: AbortSignal) => Promise<unknown>;
    link.brain.handle(method, async (input, signal) => toRemoteJson(schema.output.parse(await handler(
      schema.input.parse(input) as z.output<(typeof mirrorRequests)[M]["input"]>, signal))));
  }
  for (const method of Object.keys(mirrorRequests) as MirrorRequestMethod[]) attach(method);
  return link;
}

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "mirror-transfer-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, "hand");
  await mkdir(root);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  const lease = { mirrorId: randomUUID(), generation: 1 };
  const { hand } = connected(home);
  await remoteRequest(hand, "mirror.open", { ...lease, ...directory }, signal);
  const info = await readMirrorInfo(home, deviceId, lease);
  return { home, hand, root, lease, info };
}

test("回环选材上传、拉取、清单对账、下载写回；请求分片/打包、窗口和超时符合预算", async (t) => {
  const { home, hand, root, lease, info } = await fixture(t);
  const big = randomBytes(MIRROR_LIMITS.chunkBytes * 5).toString("hex");
  for (const [name, content] of [["big", big], ["big-copy", big], ["empty", ""], ["small", "small"], ["also-small", "different"], ["gzip", "z".repeat(4000)]]) {
    await writeFile(path.join(root, name), content);
  }
  const selection = await selectFiles(root, { maxTotalBytes: big.length * 3, signal });
  const entries = selection.entries.filter((entry) => entry.type === "text");
  const byHash = new Map(entries.map((entry) => [entry.sha256, entry.path]));
  let inFlight = 0, peak = 0;
  const offsets = new Map<string, Set<number>>();
  let packed = false, compressed = false;
  const traced: RemoteAgentPort = { ...hand, async request(method, input, signal, options) {
    assert.equal(options?.timeoutMs, MIRROR_LIMITS.requestTimeoutMs);
    if (method !== "mirror.upload") return hand.request(method, input, signal, options);
    const upload = mirrorRequests["mirror.upload"].input.parse(input);
    assert.ok(mirrorJsonBytes(upload) <= MIRROR_LIMITS.responseBytes);
    assert.ok(upload.blobs.reduce((sum, { data }) => sum + Buffer.from(data, "base64").byteLength, 0) <= MIRROR_LIMITS.chunkBytes);
    peak = Math.max(peak, ++inFlight);
    packed ||= upload.blobs.length > 1;
    for (const chunk of upload.blobs) {
      const seen = offsets.get(chunk.sha256) ?? new Set<number>();
      assert.ok(!seen.has(chunk.offset));
      seen.add(chunk.offset); offsets.set(chunk.sha256, seen);
      compressed ||= chunk.encoding === "gzip";
    }
    try {
      // 固定请求重叠，不依赖本机 I/O 跑得够慢。
      await delay(35, undefined, { signal });
      return await hand.request(method, input, signal, options);
    } finally { inFlight--; }
  } };
  await uploadBlobs(traced, lease.mirrorId, entries, (sha, offset, length) => readHandBlob(root, byHash.get(sha)!, offset, length, signal), signal);
  assert.equal(peak, MIRROR_LIMITS.inFlight);
  assert.ok(packed && compressed);
  assert.equal(offsets.size, byHash.size);
  assert.ok(offsets.get(entries.find(({ path }) => path === "big")!.sha256)!.size > 1);
  const { entries: before } = await fetchBrainManifest(traced, lease, signal);
  assert.deepEqual(before, []);
  const batch: MirrorBatch = { ...lease, batchId: randomUUID(), ops: entries.map(({ path, ...next }) => ({ path, expect: noFile, next })) };
  assert.deepEqual((await applyOnBrain(traced, batch, signal)).results, entries.map(() => "applied"));
  const baseline = new Map(entries.map(({ path, ...state }) => [path, state]));
  assert.deepEqual((await fetchBrainManifest(traced, lease, signal)).entries, entries);
  const newBig = `${big} changed on brain\n`;
  await writeFile(path.join(info.layout.root, "big"), newBig);
  await writeFile(path.join(info.layout.root, "new-empty"), "");
  await rm(path.join(info.layout.root, "small"));
  const brainScan = await fetchBrainManifest(traced, lease, signal);
  const candidates = new Set([...baseline.keys(), ...brainScan.entries.map(({ path }) => path)]);
  const absentOnHand = await confirmHandAbsent(selection, candidates, signal);
  const actions = reconcile(baseline, observedSide(brainScan, candidates, () => true), observedSide(selection, candidates, (name) => absentOnHand.has(name)));
  const pushes = actions.filter((action) => action.kind === "push");
  assert.deepEqual(pushes.map(({ path }) => path), ["big", "new-empty", "small"]);
  const files = pushes.flatMap(({ path, next }) => next.type === "text" ? [{ path, sha256: next.sha256, size: next.size }] : []);
  const stage = await downloadFromBrain(traced, lease, [...files, { ...files[0], path: "big-copy" }], path.join(home, "downloads"), signal);
  assert.deepEqual([...stage.keys()], ["big", "new-empty"]);
  const ops = pushes.map(({ path, base, next }) => {
    assert.ok(next.type === "absent" || next.type === "text");
    return { path, expect: base, next, staged: stage.get(path) };
  });
  assert.deepEqual((await applyToHand(root, ops, signal)).map(({ status }) => status), ["applied", "applied", "applied"]);
  assert.equal(await readFile(path.join(root, "big"), "utf8"), newBig);
  assert.equal(await readFile(path.join(root, "new-empty"), "utf8"), "");
  await assert.rejects(readFile(path.join(root, "small")), { code: "ENOENT" });
});

test("翻页时扫描变化会从新首页开始，不混用两次扫描", async (t) => {
  const { home, lease, info } = await fixture(t);
  await writeFile(path.join(info.layout.root, "a"), "a");
  await writeFile(path.join(info.layout.root, "b"), "b");
  const base = createMirrorRequestHandlers({ paseoHome: home, deviceId });
  const starts: boolean[] = [];
  const { hand } = connected(home, { async "mirror.manifest"(input, signal) {
    starts.push(!input.cursor);
    const page = await base["mirror.manifest"]({ ...input, limit: 1 }, signal);
    if (starts.length === 1) {
      await rm(path.join(info.layout.root, "a"));
      await writeFile(path.join(info.layout.root, "c"), "c");
    }
    return page;
  } });
  const scan = await fetchBrainManifest(hand, lease, signal);
  assert.deepEqual(scan.entries.map(({ path }) => path), ["b", "c"]);
  assert.deepEqual(starts, [true, false, true, false]);
});

test("丢失 apply 应答后用新端口查询 done，不重发也不覆盖现场", async (t) => {
  const { root, home, lease, info } = await fixture(t);
  const link = connected(home);
  await writeFile(path.join(root, "f"), "round trip");
  const [{ path: relative, ...next }] = (await selectFiles(root, { maxTotalBytes: 100, signal })).entries;
  assert.equal(next.type, "text");
  await uploadBlobs(link.hand, lease.mirrorId, [next], (_, offset, length) => readHandBlob(root, relative, offset, length, signal), signal);
  const batch = { ...lease, batchId: randomUUID(), ops: [{ path: "f", expect: noFile, next }] };
  let applies = 0;
  const broken: RemoteAgentPort = { ...link.hand, async request(method, input, signal, options) {
    const result = await link.hand.request(method, input, signal, options);
    if (method === "mirror.apply") { applies++; link.disconnect(); throw new Error("lost receipt"); }
    return result;
  } };
  await assert.rejects(applyOnBrain(broken, batch, signal), /lost receipt/);
  const newPort = connected(home).hand;
  await writeFile(path.join(info.layout.root, "f"), "later edit");
  const requests: string[] = [];
  const observed: RemoteAgentPort = { ...newPort, request(method, ...args) { requests.push(method); return newPort.request(method, ...args); } };
  assert.deepEqual(await applyOnBrain(observed, batch, signal), { batchId: batch.batchId, results: ["applied"] });
  assert.deepEqual(requests, ["mirror.batch"]);
  assert.equal(applies, 1);
  assert.equal(await readFile(path.join(info.layout.root, "f"), "utf8"), "later edit");
});

test("断线取消只留下已确认项：在途为 in_progress，退出为 paused，原批次只补未确认项", async (t) => {
  const { home, root, hand, lease, info } = await fixture(t);
  await writeFile(path.join(root, "first"), "one");
  await writeFile(path.join(root, "second"), "two");
  const entries = (await selectFiles(root, { maxTotalBytes: 100, signal })).entries.filter((entry) => entry.type === "text");
  await uploadBlobs(hand, lease.mirrorId, entries, (sha, off, len) => readHandBlob(root, entries.find((row) => row.sha256 === sha)!.path, off, len, signal), signal);
  const cache = openBlobCache(info.layout.cache), store = openMirrorStore(info.layout);
  const batch: MirrorBatch = { ...lease, batchId: randomUUID(), ops: entries.map(({ path, ...next }) => ({ path, expect: noFile, next })) };
  let unblock!: () => void;
  const started = new Promise<void>((resolve) => { unblock = resolve; });
  const stalled = connected(home, { "mirror.apply": (input, callSignal) => store.apply(input, {
    ...cache,
    async materialize(hash, dest, executable) {
      if (hash === entries[1].sha256) {
        unblock();
        await delay(5000, undefined, { signal: callSignal });
      }
      await cache.materialize(hash, dest, executable);
    },
  }, callSignal) });
  const run = assert.rejects(applyOnBrain(stalled.hand, batch, signal), { name: "AbortError" });
  const ref = { mirrorId: lease.mirrorId, batchId: batch.batchId };
  await started;
  assert.deepEqual(await remoteRequest(hand, "mirror.batch", ref, signal), { state: "in_progress" });
  await assert.rejects(remoteRequest(hand, "mirror.apply", batch, signal), /mirror.busy/);
  await assert.rejects(remoteRequest(hand, "mirror.archive", { ...lease, sessionId: directory.sessionId, agentId: "agent", baseline: "a".repeat(64), probe: true }, signal), /mirror.busy/);
  stalled.disconnect();
  await run;
  const recovered = connected(home).hand;
  assert.deepEqual(await remoteRequest(recovered, "mirror.batch", ref, signal), { state: "paused" });
  await writeFile(path.join(info.layout.root, "first"), "never replay confirmed item");
  assert.deepEqual((await applyOnBrain(recovered, batch, signal)).results, ["applied", "applied"]);
  assert.equal(await readFile(path.join(info.layout.root, "first"), "utf8"), "never replay confirmed item");
  assert.equal(await readFile(path.join(info.layout.root, "second"), "utf8"), "two");
});

test("设备隔离、首开项目名稳定、元数据分页原子发布，gzip 解压超限拒绝", async (t) => {
  const { home, root, hand, lease, info } = await fixture(t);
  const { summary } = await selectFiles(root, { maxTotalBytes: 100, signal });
  const rows: MirrorSkip[] = Array.from({ length: 400 }, (_, i) => ({ path: `${i}/${"名".repeat(200)}`, reason: "binary", size: i }));
  assert.equal(info.metadata, undefined);
  await remoteRequest(hand, "mirror.metadata", { ...lease, page: 0, final: false, skipped: rows.slice(0, 1) });
  assert.equal((await readMirrorInfo(home, deviceId, lease)).metadata, undefined);
  await sendMetadata(hand, lease, rows, summary, signal);
  const stored = await readMirrorInfo(home, deviceId, lease);
  assert.deepEqual(stored.metadata?.summary, summary);
  assert.deepEqual(JSON.parse(await readFile(stored.metadata!.skippedPath, "utf8")), rows);
  await remoteRequest(hand, "mirror.metadata", { ...lease, page: 0, final: false, skipped: [] });
  assert.deepEqual((await readMirrorInfo(home, deviceId, lease)).metadata, stored.metadata);
  await assert.rejects(readMirrorInfo(home, "other-device", lease), /mirror.not_found/);
  await assert.rejects(createMirrorRequestHandlers({ paseoHome: home, deviceId: "other-device" })["mirror.has"]({ mirrorId: lease.mirrorId, sha256: ["a".repeat(64)] }, signal), /mirror.not_found/);
  const huge = Buffer.alloc(MIRROR_LIMITS.inflatedBytes + 1, 65);
  await assert.rejects(remoteRequest(hand, "mirror.upload", { mirrorId: lease.mirrorId, blobs: [
    { sha256: "a".repeat(64), offset: 0, size: huge.length, encoding: "gzip", data: gzipSync(huge).toString("base64") },
  ] }, signal), /mirror.limit/);
  const next = { ...lease, generation: 2 };
  assert.deepEqual(await remoteRequest(hand, "mirror.open", { ...next, ...directory, project: "ignore new name" }), { created: false });
  const current = await readMirrorInfo(home, deviceId, next);
  assert.equal(current.project, info.project);
  assert.equal(current.layout.root, info.layout.root);
  assert.equal(current.metadata, undefined);
  const archive = { sessionId: directory.sessionId, agentId: "agent", baseline: "a".repeat(64), probe: true } as const;
  await assert.rejects(remoteRequest(hand, "mirror.archive", { ...lease, ...archive }), /mirror.stale_generation/);
  assert.deepEqual(await remoteRequest(hand, "mirror.archive", { ...next, ...archive }), { removed: false });
  assert.equal((await readMirrorInfo(home, deviceId, lease)).layout.root, stored.layout.root);
});
