import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { remoteAgentStreams, type RemoteAgentJson } from "../../shared/remote-agent.ts";
import { handProviderId } from "../../shared/settings.ts";
import { RemoteEventQueue } from "../remote-agent-stream.ts";
import { createHandProvider, type HandBrain } from "./index.ts";
import { eventually, fakePaseo, loopback, watchSessionConnection } from "./test-harness.ts";

function fixture(t: TestContext) {
  const fake = fakePaseo();
  let brain: HandBrain = { id: "mini", name: "Mac mini", status: "disconnected", allowedModels: null };
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  const hand = createHandProvider({
    listBrains: () => [brain],
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async readPolicy() { return { mode: "full" }; },
    async authorizeProject() {},
  });
  t.after(hand.dispose);
  return {
    fake, hand, changed,
    configure(patch: Partial<HandBrain>) { brain = { ...brain, ...patch }; changed(); },
    connect: () => hand.registration("mini", "Provider label").connect({ versions: [1], capabilities: ["session.persistence"] }),
    watch(agentId: string, paseo = fake.api) {
      const status = watchSessionConnection(hand, paseo, agentId);
      t.after(status.close);
      return status;
    },
  };
}

const cwd = process.cwd();
const ready = { type: "ready", activeTurnId: null } as const;
const config = (agentId: string) => ({ cwd, model: "claude/sonnet", env: { PASEO_AGENT_ID: agentId }, mcpServers: {}, settings: {}, persist: true });

test("按 hand agent 订阅：快照、掉线、逐会话 ready、终止与关闭", { timeout: 10_000 }, async (t) => {
  const { hand, changed, configure, connect, watch } = fixture(t);
  const connection = await connect();
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const a = watch("hand-a");
  const b = watch("hand-b");
  const wrongIds = [watch("provider-a"), watch("brain-a")];
  assert.deepEqual(await a.waitFor(null), { agentId: "hand-a", brainName: null, status: null });
  async function restore(suffix: string) {
    await connection.send({
      type: "session.open", sessionId: `provider-${suffix}`, requestId: `open-${suffix}`, history: "skip",
      config: config(`hand-${suffix}`),
      persistence: { version: 1, data: { cwd, brainId: "mini", agentId: `brain-${suffix}`, model: "claude/sonnet" } },
    });
  }
  await restore("a");
  await restore("b");
  assert.equal(a.latest()?.status, "reconnecting");
  assert.equal(b.latest()?.status, "reconnecting");
  const current = watch("hand-a"); // 客户端回到前台才订阅，也立即看到掉线状态。
  assert.deepEqual(current.snapshots, [{ agentId: "hand-a", brainName: "Mac mini", status: "reconnecting" }]);

  function bringOnline() {
    const pair = loopback();
    t.after(pair.disconnect);
    const queues = new Map(["brain-a", "brain-b"].map((id) => [id, new RemoteEventQueue<RemoteAgentJson>(4)]));
    pair.brain.handle("agent.events", (params, signal) => {
      const { agentId } = remoteAgentStreams["agent.events"].input.parse(params);
      return queues.get(agentId)!.read(signal);
    });
    configure({ status: "connected", port: pair.hand });
    return { pair, a: queues.get("brain-a")!, b: queues.get("brain-b")! };
  }
  const first = bringOnline();
  first.a.push(ready);
  first.b.push(ready);
  await a.waitFor("connected");
  await b.waitFor("connected");
  first.pair.disconnect();
  assert.equal(a.latest()?.status, "reconnecting");
  assert.equal(b.latest()?.status, "reconnecting");

  current.close();
  const beforeRelease = current.snapshots.length;
  const second = bringOnline();
  second.a.push({ type: "history_gap" });
  await eventually(() => events.some((event) => event.type === "session.notice" && event.notice.id === "remote-hand.history"), "replayed history gap");
  assert.equal(a.latest()?.status, "reconnecting", "transport and even history replay are not readiness");
  assert.equal(b.latest()?.status, "reconnecting");
  second.a.push(ready);
  await a.waitFor("connected");
  assert.equal(b.latest()?.status, "reconnecting", "another agent on the same brain is not yet ready");
  assert.equal(current.snapshots.length, beforeRelease, "released subscribers receive no updates");
  for (const unknown of wrongIds) assert.deepEqual(unknown.snapshots.map(({ status }) => status), [null]);
  assert.deepEqual(events.flatMap((event) => event.type === "session.notice" ? [event.notice.id] : []), ["remote-hand.history"]);

  second.a.end(new Error("event stream stopped"));
  await a.waitFor("disconnected");
  changed();
  assert.deepEqual(second.pair.opened, ["agent.events", "agent.events"], "terminal stream error is not retried on this port");
  assert.deepEqual(watch("hand-a").snapshots, [{ agentId: "hand-a", brainName: "Mac mini", status: "disconnected" }]);

  configure({ status: "revoked", port: undefined });
  second.pair.disconnect();
  assert.equal(b.latest()?.status, "disconnected", "a revoked brain is not retried");
  await connection.send({ type: "session.close", requestId: "close-a", sessionId: "provider-a" });
  assert.deepEqual(await a.waitFor(null), { agentId: "hand-a", brainName: null, status: null });
  await hand.dispose();
  assert.deepEqual(b.latest(), { agentId: "hand-b", brainName: null, status: null });
});

test("已保存会话空闲回收后仍可订阅，重开后到 ready 才恢复", { timeout: 10_000 }, async (t) => {
  const { fake, configure, connect, watch } = fixture(t);
  const agentId = "hand-saved";
  const providerId = handProviderId("mini");
  await (await fake.api.workspaces.open(cwd)).agents.create({ agentId, config: { provider: `${providerId}/claude/sonnet` } });
  const persistence = { version: 1, data: { cwd, brainId: "mini", agentId: "brain-saved", model: "claude/sonnet" } };
  const stored = {
    ...fake.records.get(agentId)!.snapshot(), status: "closed" as const, archivedAt: null as string | null,
    persistence: { provider: providerId, sessionId: "plugin:fixture", metadata: { pluginProviderPersistence: persistence } },
  };
  const paseo: PaseoApi = { ...fake.api, agents: { ...fake.api.agents, ref(agent) {
    const handle = fake.api.agents.ref(agent);
    return handle.id !== agentId ? handle : { ...handle, async refresh() { return { agent: stored, project: null }; } };
  } } };
  const open = (connection: Awaited<ReturnType<typeof connect>>) => connection.send({
    type: "session.open", sessionId: "provider-saved", requestId: "open", history: "skip", config: config(agentId), persistence,
  });
  const before = watch(agentId, paseo);
  assert.deepEqual(await before.waitFor("reconnecting"), { agentId, brainName: "Mac mini", status: "reconnecting" });
  const connection = await connect();
  await open(connection);
  await connection.send({ type: "session.close", sessionId: "provider-saved", requestId: "idle-cleanup" });
  const resumedWatch = watch(agentId, paseo);
  assert.deepEqual(await resumedWatch.waitFor("reconnecting"), before.latest());
  configure({ status: "revoked" });
  await resumedWatch.waitFor("disconnected");
  configure({ status: "disconnected" });
  await resumedWatch.waitFor("reconnecting");

  const pair = loopback();
  t.after(pair.disconnect);
  const queue = new RemoteEventQueue<RemoteAgentJson>(4);
  pair.brain.handle("agent.events", (_, signal) => queue.read(signal));
  configure({ port: pair.hand, status: "connected" });
  assert.deepEqual(pair.opened, [], "watching must not wake the runtime");
  const expectedOutage = ["reconnecting", "disconnected", "reconnecting"];
  assert.deepEqual(before.snapshots.map(({ status }) => status), expectedOutage);
  assert.deepEqual(resumedWatch.snapshots.map(({ status }) => status), expectedOutage);
  const reopened = await connect();
  await open(reopened);
  assert.equal(resumedWatch.latest()?.status, "reconnecting", "the port alone must not clear the outage");
  queue.push(ready);
  await resumedWatch.waitFor("connected");

  stored.archivedAt = new Date().toISOString();
  await reopened.close();
  await resumedWatch.waitFor(null);
  assert.deepEqual(resumedWatch.snapshots.map(({ status }) => status), [...expectedOutage, "connected", null]);
});

test("在线首条提示：ready 已到但回执未到时，不报告重连", { timeout: 10_000 }, async (t) => {
  const { configure, connect, watch } = fixture(t);
  const pair = loopback();
  t.after(pair.disconnect);
  const queue = new RemoteEventQueue<RemoteAgentJson>(4);
  let readySent = false;
  pair.brain.handle("agent.events", async function* (_, signal) {
    readySent = true;
    yield ready;
    yield* queue.read(signal);
  });
  pair.brain.handle("agent.create", async () => ({ agentId: "brain-new" }));
  let accept!: () => void;
  const accepted = new Promise<void>((resolve) => { accept = resolve; });
  t.after(accept);
  let waitingForReceipt = false;
  pair.brain.handle("agent.prompt", async () => {
    waitingForReceipt = true;
    await accepted;
    return { type: "turn", turnId: "first" };
  });
  configure({ port: pair.hand, status: "connected" });
  const agentId = "hand-new";
  const status = watch(agentId);
  await status.waitFor(null);
  const connection = await connect();
  await connection.send({ type: "session.open", sessionId: "provider-new", requestId: "new", history: "skip", config: config(agentId) });
  const prompt = connection.send({ type: "session.prompt", sessionId: "provider-new", prompt: {
    clientMessageId: "first", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello" }] },
  } });
  await eventually(() => waitingForReceipt && readySent, "ready sent while prompt receipt is pending");
  assert.deepEqual(status.snapshots.map((snapshot) => snapshot.status), [null]);
  accept();
  await prompt;
  await status.waitFor("connected");
  assert.deepEqual(status.snapshots.map((snapshot) => snapshot.status), [null, "connected"]);
});
