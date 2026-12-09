import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { SelectedPort } from "./direct/selected-port.ts";
import { ProtocolError, RequestNotSent } from "./frames.ts";
import { MAX_FRAME_BYTES, Peer } from "./protocol.ts";
import { mirrorRequests } from "../shared/mirror.ts";
import { legacyHello } from "./legacy-wire-fixture.ts";
import { CONNECTION_WINDOW_BYTES, STREAM_CHUNK_BYTES, STREAM_WINDOW_BYTES } from "./streams.ts";

type Packet = { type: string; streamId?: string; bytes?: number; chunk?: string };

async function pair(
  t: TestContext, route?: (from: "brain" | "hand", frame: Packet, deliver: () => void) => void,
  capabilities: { hand?: string[]; brain?: string[] } = {},
) {
  const frames: Packet[] = [];
  function send(from: "brain" | "hand", receive: () => Peer) {
    return async (text: string) => {
      const frame = JSON.parse(text) as Packet;
      frames.push(frame);
      const deliver = () => queueMicrotask(() => receive().receive(text));
      if (route) route(from, frame, deliver);
      else deliver();
    };
  }
  const left: Peer = new Peer(send("hand", () => right), () => queueMicrotask(() => right.close()), undefined, capabilities.hand);
  const right: Peer = new Peer(send("brain", () => left), () => queueMicrotask(() => left.close()), undefined, capabilities.brain);
  t.after(() => { left.close(); right.close(); });
  left.start();
  right.start();
  await Promise.all([left.ready, right.ready]);
  assert.deepEqual([left.port, right.port], [undefined, undefined]);
  left.activate("hand");
  right.activate("brain");
  assert.ok(left.port && right.port);
  return { hand: left.port, brain: right.port, left, right, frames };
}

test("流在下游拉取前不生产，信用用完后停在当前事件", { timeout: 2000 }, async (t) => {
  const { hand, brain, frames } = await pair(t);
  let produced = 0;
  const large = "👋".repeat(18_000);
  brain.handle("events", async function* () {
    produced++;
    yield large;
    produced++;
    yield "second";
  });
  const stream = hand.open("events", null)[Symbol.asyncIterator]();
  await settle();
  assert.equal(produced, 0);
  assert.deepEqual(await stream.next(), { done: false, value: large });
  await settle();
  assert.equal(produced, 1);
  const firstChunks = frames.filter(({ type }) => type === "stream.data");
  assert.equal(firstChunks.length, Math.ceil(Buffer.byteLength(JSON.stringify(large)) / STREAM_CHUNK_BYTES));
  assert.deepEqual(await stream.next(), { done: false, value: "second" });
  assert.equal(produced, 2);
  assert.equal((await stream.next()).done, true);
});

test("多个流可双向交错，暂停一条流不阻塞其他流或普通请求", { timeout: 2000 }, async (t) => {
  const { hand, brain, frames } = await pair(t);
  const event = "a".repeat(3 * STREAM_CHUNK_BYTES);
  let arrived = 0;
  let release!: () => void;
  const together = new Promise<void>((resolve) => { release = resolve; });
  brain.handle("events", async function* (value) {
    if (++arrived === 2) release();
    await together;
    yield [value, event];
    yield "later";
  });
  hand.handle("other", async function* (value) { yield value; });
  hand.handle("echo", async (value) => value);
  const slow = hand.open("events", "slow")[Symbol.asyncIterator]();
  const fast = hand.open("events", "fast")[Symbol.asyncIterator]();
  const opposite = brain.open("other", event.replace(/^a/, "b"))[Symbol.asyncIterator]();
  const values = await Promise.all([slow.next(), fast.next(), opposite.next(), brain.request("echo", { ok: true })]);
  assert.deepEqual(values.map((entry) => entry && typeof entry === "object" && "done" in entry ? entry.value : entry),
    [["slow", event], ["fast", event], "b" + event.slice(1), { ok: true }]);
  const streamIds = frames.filter(({ type }) => type === "stream.data").map(({ streamId }) => streamId);
  assert.ok(new Set(streamIds).size === 3);
  const handStreams = streamIds.filter((id) => id?.startsWith("h:"));
  assert.notEqual(handStreams[0], handStreams[1]);
  assert.deepEqual(await fast.next(), { done: false, value: "later" });
});

test("连接窗口满时多余写入等待，收到回执才继续", { timeout: 3000 }, async (t) => {
  const delayed: Array<() => void> = [];
  let withhold = true;
  const { brain, hand } = await pair(t, (from, frame, deliver) => {
    if (withhold && from === "hand" && frame.type === "stream.credit" && frame.bytes === 0) delayed.push(deliver);
    else deliver();
  });
  const event = "x".repeat(STREAM_WINDOW_BYTES - 2);
  let produced = 0;
  brain.handle("large", async function* () { produced++; yield event; });
  const streams = Array.from({ length: 6 }, () => hand.open("large", null)[Symbol.asyncIterator]());
  let received = 0;
  const pulls = streams.map(async (stream) => {
    const item = await stream.next();
    assert.equal(item.value, event);
    received++;
  });
  await settle();
  assert.equal(produced, 6);
  assert.equal(received, CONNECTION_WINDOW_BYTES / STREAM_WINDOW_BYTES);
  assert.equal(delayed.length, received);
  withhold = false;
  delayed.splice(0).forEach((deliver) => deliver());
  await Promise.all(pulls);
  assert.equal(received, 6);
});

test("释放等待中的迭代器会取消远端处理，其他流继续", { timeout: 2000 }, async (t) => {
  const { brain, hand } = await pair(t);
  let canceled!: () => void;
  const cancellation = new Promise<void>((resolve) => { canceled = resolve; });
  brain.handle("wait", async function* (_, signal) {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => { canceled(); resolve(); }, { once: true }));
    signal.throwIfAborted();
  });
  brain.handle("forward", async function* (value) { yield value; yield "still open"; });
  const stalled = hand.open("wait", null)[Symbol.asyncIterator]();
  const other = hand.open("forward", "ready")[Symbol.asyncIterator]();
  const pending = stalled.next();
  assert.deepEqual(await other.next(), { done: false, value: "ready" });
  await stalled.return?.();
  assert.ok((await pending).done);
  await cancellation;
  assert.deepEqual(await other.next(), { done: false, value: "still open" });
});

test("断线以错误结束每条流并取消双向处理函数", { timeout: 2000 }, async (t) => {
  const { hand, brain, left } = await pair(t);
  const aborted: AbortSignal[] = [];
  for (const port of [hand, brain]) {
    port.handle("wait", async function* (_, signal) {
      aborted.push(signal);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    });
  }
  const streams = [hand, hand, brain].map((port) => port.open("wait", null)[Symbol.asyncIterator]());
  const outcomes = Promise.all(streams.map((stream) => assert.rejects(stream.next(), { code: "disconnected" })));
  await settle();
  assert.equal(aborted.length, 3);
  left.close();
  await outcomes;
  assert.ok(hand.signal.aborted && brain.signal.aborted);
  assert.ok(aborted.every((signal) => signal.aborted));
});

test("普通请求取消会传给对端 handler，端口仍可继续调用", { timeout: 2000 }, async (t) => {
  const { hand, brain } = await pair(t);
  let running!: () => void;
  const started = new Promise<void>((resolve) => { running = resolve; });
  let canceled!: () => void;
  const stopped = new Promise<void>((resolve) => { canceled = resolve; });
  brain.handle("wait", async (_, signal) => {
    running();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => { canceled(); resolve(); }, { once: true }));
    return null;
  });
  brain.handle("echo", async (value) => value);
  const stop = new AbortController();
  const failed = assert.rejects(hand.request("wait", null, stop.signal), { code: "canceled" });
  await started;
  stop.abort();
  await Promise.all([failed, stopped]);
  assert.deepEqual(await hand.request("echo", [1, "two"]), [1, "two"]);
});

test("插件构造的错误把说明传给对端，其他异常只回 failure", { timeout: 2000 }, async (t) => {
  const { hand, brain } = await pair(t);
  brain.handle("limited", async () => { throw new ProtocolError("failure", "This device already has 1 running session(s)."); });
  brain.handle("crash", async () => { throw new Error("ENOENT /home/paseo/secret"); });
  await assert.rejects(hand.request("limited", null), { code: "failure", message: "This device already has 1 running session(s)." });
  await assert.rejects(hand.request("crash", null), { code: "failure", message: "The peer could not complete the Remote hand operation." });
});

test("没有能力要宣告时 hello 与旧版逐字相同，双方读到空集", { timeout: 2000 }, async (t) => {
  // 显式传空集：各任务打开自己的能力后，这条仍然检验「不宣告时线上格式不变」。
  const { hand, brain, frames } = await pair(t, undefined, { hand: [], brain: [] });
  const hellos = frames.filter(({ type }) => type === "hello");
  assert.equal(hellos.length, 2);
  for (const hello of hellos) assert.deepEqual(Object.keys(hello).sort(), ["pluginVersion", "port", "protocolVersion", "type"]);
  assert.equal(hand.peerCapabilities.size, 0);
  assert.equal(brain.peerCapabilities.size, 0);
});

test("新端宣告能力、对端是旧版：照常握手，新端读到空集，旧端看不到新字段", { timeout: 2000 }, async (t) => {
  const { hand, brain, frames } = await pair(t, undefined, { hand: ["hand-paseo", "mirror-v1"], brain: [] });
  assert.deepEqual([...brain.peerCapabilities].sort(), ["hand-paseo", "mirror-v1"]);
  assert.equal(hand.peerCapabilities.size, 0);
  const hellos = frames.filter(({ type }) => type === "hello") as Array<Packet & { capabilities?: string[] }>;
  assert.deepEqual(hellos.map(({ capabilities }) => capabilities), [["hand-paseo", "mirror-v1"], undefined]);
  assert.deepEqual(legacyHello.parse(hellos[0]), hellos[1]);
  // 握手后端口照常可用。
  brain.handle("echo", async (value) => value);
  assert.deepEqual(await hand.request("echo", { ok: true }), { ok: true });
});

test("双方都宣告能力时各自读到对端的集合，SelectedPort 沿用 relay 连接的能力", { timeout: 2000 }, async (t) => {
  const { hand, brain } = await pair(t, undefined, { hand: ["hand-view"], brain: ["mirror-v1"] });
  assert.deepEqual([...hand.peerCapabilities], ["mirror-v1"]);
  assert.deepEqual([...brain.peerCapabilities], ["hand-view"]);
  assert.deepEqual([...new SelectedPort(hand).peerCapabilities], ["mirror-v1"]);
});

test("hello 按非严格 schema 解析：旧版据此忽略 capabilities，本版也忽略不认识的字段并保留未知能力名", { timeout: 2000 }, async (t) => {
  const sent: string[] = [];
  const peer = new Peer(async (text) => { sent.push(text); }, () => {}, undefined, []);
  t.after(() => peer.close());
  peer.start();
  peer.receive(JSON.stringify({
    type: "hello", protocolVersion: 1, pluginVersion: "9.9.9", port: true,
    capabilities: ["mirror-v1", "future-x"], future: { anything: true },
  }));
  await peer.ready;
  assert.deepEqual([...peer.peerCapabilities].sort(), ["future-x", "mirror-v1"]);
  assert.equal(JSON.parse(sent[0]).capabilities, undefined);
});

test("能力名格式不对算协议错误", { timeout: 2000 }, async (t) => {
  const peer = new Peer(async () => {}, () => {});
  t.after(() => peer.close());
  peer.start();
  peer.receive(JSON.stringify({ type: "hello", protocolVersion: 1, pluginVersion: "9.9.9", port: true, capabilities: ["Bad Name"] }));
  await assert.rejects(peer.ready, { code: "invalid" });
});

test("批次应答丢失后复用持久化的 batchId 在新端口查询，不重复应用", { timeout: 2000 }, async (t) => {
  const batch = { mirrorId: "e78f2cbc-8358-4334-aa18-5f24c822bab7", generation: 1,
    batchId: "b3e1d625-9c20-47e2-926f-2c888e8a82d8", ops: [{ path: "a", expect: { type: "absent" }, next: { type: "absent" } }] };
  const journal = JSON.stringify(batch);
  const first = await pair(t, (from, frame, deliver) => {
    if (from !== "brain" || frame.type !== "response") deliver();
  });
  const saved = new Map<string, ReturnType<(typeof mirrorRequests)["mirror.apply"]["output"]["parse"]>>();
  let applied!: () => void;
  const ready = new Promise<void>((resolve) => { applied = resolve; });
  first.brain.handle("mirror.apply", async (input) => {
    const { batchId, ops } = mirrorRequests["mirror.apply"].input.parse(input);
    const result = mirrorRequests["mirror.apply"].output.parse({ batchId, results: ops.map(() => "applied") });
    saved.set(batchId, result);
    applied();
    return result;
  });
  const lost = assert.rejects(first.hand.request("mirror.apply", batch), { code: "disconnected" });
  await ready;
  await settle(); // handler 已应用并尝试发应答，回环丢弃这一帧。
  first.left.close();
  await lost;
  const second = await pair(t);
  second.brain.handle("mirror.batch", async (input) => {
    const query = mirrorRequests["mirror.batch"].input.parse(input);
    return { state: "done", result: saved.get(query.batchId)! };
  });
  const { mirrorId, batchId } = mirrorRequests["mirror.apply"].input.parse(JSON.parse(journal));
  assert.deepEqual(await second.hand.request("mirror.batch", { mirrorId, batchId }), { state: "done", result: { batchId, results: ["applied"] } });
});

test("批次只应用一部分被取消：新端口查到 paused 后用原代次与原批次续交", { timeout: 2000 }, async (t) => {
  const batch = mirrorRequests["mirror.apply"].input.parse({
    mirrorId: "e78f2cbc-8358-4334-aa18-5f24c822bab7", generation: 2, batchId: "b3e1d625-9c20-47e2-926f-2c888e8a82d8",
    ops: ["a", "b"].map((path) => ({ path, expect: { type: "absent" }, next: { type: "absent" } })),
  });
  const query = { mirrorId: batch.mirrorId, batchId: batch.batchId };
  const applied: string[] = [];
  let state: "in_progress" | "paused" | "done" = "in_progress";
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let stopped!: () => void;
  const finished = new Promise<void>((resolve) => { stopped = resolve; });
  const first = await pair(t);
  first.brain.handle("mirror.apply", async (_, signal) => {
    applied.push(batch.ops[0].path);
    started();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    state = "paused";
    stopped();
    signal.throwIfAborted();
    return null;
  });
  const pending = assert.rejects(first.hand.request("mirror.apply", batch), { code: "disconnected" });
  await ready;
  assert.deepEqual(applied, ["a"]);
  first.left.close();
  await Promise.all([pending, finished]);
  const second = await pair(t);
  const result = { batchId: batch.batchId, results: ["applied", "applied"] };
  second.brain.handle("mirror.batch", async () => mirrorRequests["mirror.batch"].output.parse(state === "done" ? { state, result } : { state }));
  second.brain.handle("mirror.apply", async (input) => {
    const resumed = mirrorRequests["mirror.apply"].input.parse(input);
    if (resumed.generation !== batch.generation) throw new ProtocolError("failure", "mirror.stale_generation: Old batch lease.");
    assert.deepEqual(resumed, batch);
    assert.equal(state, "paused");
    applied.push(...resumed.ops.slice(applied.length).map(({ path }) => path));
    state = "done";
    return mirrorRequests["mirror.apply"].output.parse(result);
  });
  assert.deepEqual(await second.hand.request("mirror.batch", query), { state: "paused" });
  await assert.rejects(second.hand.request("mirror.apply", { ...batch, generation: 1 }), /mirror\.stale_generation/);
  assert.deepEqual(await second.hand.request("mirror.apply", batch), result);
  assert.deepEqual(await second.hand.request("mirror.batch", query), { state: "done", result });
  assert.deepEqual(applied, ["a", "b"]);
});

test("本端 size 拒绝可证明未发出；对端同码失败不算未发送", { timeout: 2000 }, async (t) => {
  const { brain, hand } = await pair(t);
  let requests = 0;
  brain.handle("limited", async () => { requests++; throw new ProtocolError("limit"); });
  await assert.rejects(hand.request("limited", "x".repeat(MAX_FRAME_BYTES)), RequestNotSent);
  assert.equal(requests, 0);
  await assert.rejects(hand.request("limited", null), (error: unknown) =>
    error instanceof ProtocolError && error.code === "limit" && !(error instanceof RequestNotSent));
  assert.equal(requests, 1);
});

test("普通请求可以按需改超时", { timeout: 2000 }, async (t) => {
  const { hand, brain } = await pair(t);
  brain.handle("never", (_, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })));
  const started = Date.now();
  await assert.rejects(hand.request("never", null, undefined, { timeoutMs: 30 }), { code: "timeout" });
  assert.ok(Date.now() - started < 1000);
});
