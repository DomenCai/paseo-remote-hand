import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { remoteAgentStreams, type RemoteAgentJson } from "../../shared/remote-agent.ts";
import { RemoteEventQueue } from "../remote-agent-stream.ts";
import { createHandProvider, type HandBrain } from "./index.ts";
import { eventually, fakePaseo, loopback, watchSessionConnection } from "./test-harness.ts";

test("按 hand agent 订阅：快照、掉线、逐会话 ready、终止与关闭", { timeout: 10_000 }, async (t) => {
  const cwd = process.cwd();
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
  const connection = await hand.registration("mini", "Provider label").connect({ versions: [1], capabilities: ["session.persistence"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const watch = (agentId: string) => {
    const status = watchSessionConnection(hand, fake.api, agentId);
    t.after(status.close);
    return status;
  };
  const a = watch("hand-a");
  const b = watch("hand-b");
  const wrongIds = [watch("provider-a"), watch("brain-a")];
  assert.deepEqual(a.snapshots, [{ agentId: "hand-a", brainName: null, status: null }]);
  async function restore(suffix: string) {
    await connection.send({
      type: "session.open", sessionId: `provider-${suffix}`, requestId: `open-${suffix}`, history: "skip",
      config: { cwd, env: { PASEO_AGENT_ID: `hand-${suffix}` }, mcpServers: {}, settings: {}, persist: true },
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
    brain = { ...brain, status: "connected", port: pair.hand };
    changed();
    return { pair, a: queues.get("brain-a")!, b: queues.get("brain-b")! };
  }
  const first = bringOnline();
  const ready = { type: "ready", activeTurnId: null } as const;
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

  brain = { ...brain, status: "revoked", port: undefined };
  second.pair.disconnect();
  assert.equal(b.latest()?.status, "disconnected", "a revoked brain is not retried");
  await connection.send({ type: "session.close", requestId: "close-a", sessionId: "provider-a" });
  assert.deepEqual(a.latest(), { agentId: "hand-a", brainName: null, status: null });
  await hand.dispose();
  assert.deepEqual(b.latest(), { agentId: "hand-b", brainName: null, status: null });
});
