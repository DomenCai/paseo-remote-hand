import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import type { RemoteAgentPort } from "../../shared/remote-agent.ts";
import { createBrainAgentService } from "../brain/index.ts";
import { ProtocolError, RequestNotSent } from "../frames.ts";
import { openBaselineStore } from "../mirror/baseline.ts";
import { brainMirrorJournal, createBrainSyncBarrier } from "../mirror/brain-barrier.ts";
import { createHandMirrorSessions } from "../mirror/session.ts";
import { remoteRequest } from "../remote-agent-stream.ts";
import { createHandProvider } from "./index.ts";
import { awaitFile, eventually, fakePaseo, loopback } from "./test-harness.ts";

const caps = ["mirror-v1", "hand-paseo", "hand-view"];
const never = new AbortController().signal;
type Persistence = Extract<ProviderInput, { type: "session.open" }>["persistence"];

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

async function setup(t: TestContext, options: { handPort?: (port: RemoteAgentPort) => RemoteAgentPort; oldBrain?: boolean } = {}) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "mirror-session-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(dir, "project");
  const brainHome = path.join(dir, "brain");
  const handDir = path.join(dir, "hand");
  await mkdir(cwd);
  function git(...args: string[]) { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  git("init", "-b", "main");
  await writeFile(path.join(cwd, "base"), "committed");
  git("add", "base");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base");
  await writeFile(path.join(cwd, "base"), "uncommitted");
  await mkdir(path.join(cwd, ".claude"));
  await mkdir(path.join(cwd, ".codex"));
  await writeFile(path.join(cwd, ".claude", "settings.json"), '{"hooks":{}}');
  await writeFile(path.join(cwd, ".codex", "config.toml"), '[mcp_servers.fixture]\ncommand="never"');
  await writeFile(path.join(cwd, ".mcp.json"), '{"mcpServers":{}}');
  await writeFile(path.join(cwd, "AGENTS.md"), "fixture context");
  const fake = fakePaseo();
  const listeners = new Set<() => void>();
  const projects = new Set<string>();
  const change = () => { for (const listener of listeners) listener(); };
  let allow = true;
  const access = {
    read: () => ({ allowMirror: allow, projects: [...projects] }),
    async authorizeProject(_brainId: string, root: string) { projects.add(root); change(); },
  };
  function buildBrain() {
    const service = createBrainAgentService({ paseoHome: brainHome, barrier: createBrainSyncBarrier(brainHome), cancelAgent: async (id) => {
      await fake.records.get(id)?.finish("canceled");
    } });
    t.after(service.registerHook(fake.hook));
    t.after(service.close);
    return service;
  }
  let brain = buildBrain();
  let port: RemoteAgentPort;
  function pair(brainCapabilities = caps, transform = options.handPort) {
    const pair = loopback({ hand: caps, brain: brainCapabilities });
    t.after(pair.disconnect);
    brain.attach({ deviceId: "device-1", paseo: fake.api, port: pair.brain, access: {
      allowDeviceModes: false, maxConcurrentPerDevice: 2, providers: ["claude-sub"],
    } });
    port = transform ? transform(pair.hand) : pair.hand;
    change();
    return pair;
  }
  const initial = pair(options.oldBrain ? [] : caps);
  function buildHand(wrap?: (sessions: ReturnType<typeof createHandMirrorSessions>) => void) {
    const mirrors = createHandMirrorSessions(handDir, access);
    wrap?.(mirrors);
    const hand = createHandProvider({
      listBrains: () => [{ id: "brain-1", allowedModels: null, port }],
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      async readPolicy() { return { mode: "full" }; },
      authorizeProject: access.authorizeProject,
    }, { mirrors });
    t.after(hand.dispose);
    async function open(persistence?: Persistence, id = "hand-session", root = cwd, agentId = id) {
      const connection = await hand.registration("brain-1", "test mirror", "mirror").connect({ versions: [1], capabilities: ["session.persistence", "prompt.message", "prompt.steer"] });
      assert.ok(connection.capabilities.includes("prompt.steer"));
      const events: ProviderEvent[] = [];
      connection.onEvent((e) => events.push(e));
      const find = <K extends ProviderEvent["type"]>(type: K) => events.filter((e): e is Extract<ProviderEvent, { type: K }> => e.type === type);
      await connection.send({ type: "session.open", requestId: "open", sessionId: id, history: "skip", config: { cwd: root, model: "claude-sub/claude/sonnet", env: { PASEO_AGENT_ID: agentId } }, persistence });
      await eventually(() => find("session.ready")[0] ?? find("request.failed")[0], "Open ready").then((e) => assert.equal(e.type, "session.ready"));
      return {
        connection, events, find, id,
        async prompt(clientMessageId: string, text = "test", delivery: "auto" | "steer" = "auto") {
          await connection.send({ type: "session.prompt", sessionId: id, prompt: { clientMessageId, delivery, input: { type: "message", content: [{ type: "text", text }] } } });
          return (await eventually(() => find("session.prompt_result").find((e) => e.clientMessageId === clientMessageId), `prompt ${clientMessageId}`)).result;
        },
        persistence: () => find("session.persistence").at(-1)!.persistence,
        started: (id: string) => eventually(() => find("session.turn").find((e) => e.turnId === id && e.state === "started"), `started ${id}`),
        ended: (id: string) => eventually(() => find("session.turn").find((e) => e.turnId === id && e.state !== "started"), `ended ${id}: ${JSON.stringify(events)}`),
      };
    }
    return { hand, open, mirrors };
  }
  const record = () => [...fake.records.values()][0]!;
  function identity() {
    // SAFETY: 此测试只在创建镜像 agent 后读取已验证的会话 owner。
    return (record().opts.metadata?.["remote-hand.session"] as { mirror: { mirrorId: string } }).mirror;
  }
  const brainPath = (relative: string) => path.join(record().snapshot().cwd, relative);
  async function mcp() {
    const config = record().launch!.mcpServers["remote-hand"];
    assert.equal(config.type, "http");
    const authorization = config.headers!.Authorization.replace(/\$\{([^}]+)\}/g, (_, key: string) => record().launch!.env[key]);
    const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: { Authorization: authorization } } });
    const client = new Client({ name: "mirror-test", version: "1" });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  }
  return { initial, pair, dir, cwd, brainHome, handDir, git, buildHand, record, identity, brainPath, mcp, fake, projects,
    revoke() { allow = false; change(); },
    reenable() { allow = true; change(); },
    async restartBrain() { await brain.close(); brain = buildBrain(); },
    port: () => port,
  };
}

function turnId(result: { type: string; turnId?: string }) {
  assert.equal(result.type, "turn", JSON.stringify(result));
  return result.turnId!;
}

function failed(result: { type: string; error?: { message: string } }, pattern: RegExp) {
  assert.equal(result.type, "failed", JSON.stringify(result));
  assert.match(result.error!.message, pattern);
}

test("真实镜像回环：首次拉取、命令前写回/后拉取、轮末写回、释放后拒绝旧代次", { timeout: 12000 }, async (t) => {
  const c = await setup(t);
  const hand = c.buildHand();
  const session = await hand.open();
  assert.equal(c.fake.records.size, 0);
  const first = turnId(await session.prompt("one"));
  await session.started(first);
  assert.equal(c.record().opts.background, true);
  assert.equal(c.record().launch?.background, true);
  assert.ok(c.projects.has(c.cwd));
  assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
  assert.equal(await awaitFile(c.brainPath("AGENTS.md")), "fixture context");
  for (const p of [".git", ".claude/settings.json", ".codex/config.toml", ".mcp.json"]) await assert.rejects(readFile(c.brainPath(p)), { code: "ENOENT" });
  assert.match(c.record().opts.config.systemPrompt!, /exec_config.*3/);
  const busy = await hand.open(undefined, "rival", path.join(c.cwd, ".claude"));
  failed(await busy.prompt("cannot-start"), /mirror\.busy/);
  await writeFile(c.brainPath("base"), "brain edited");
  const client = await c.mcp();
  const bash = await client.callTool({ name: "hand_bash", arguments: { command: "test \"$(cat base)\" = 'brain edited' && printf from-command > hand-generated" } });
  assert.ok(!bash.isError, JSON.stringify(bash));
  assert.equal(await awaitFile(c.brainPath("hand-generated")), "from-command");
  await writeFile(c.brainPath("tail"), "brain final");
  await c.record().finish("completed");
  assert.equal((await session.ended(first)).state, "completed");
  assert.equal(await awaitFile(path.join(c.cwd, "tail")), "brain final");
  assert.equal(c.git("diff", "--cached"), "");
  assert.deepEqual((await hand.mirrors.list(session.id)).turns.map(({ status, modelState }) => [status, modelState]), [["written_back", "ended"]]);
  const second = turnId(await session.prompt("two"));
  const results = [];
  for await (const event of c.initial.brain.open("mirror.sync", { agentId: c.record().handle.id, ...c.identity(), generation: 1, reason: "before_command", direction: "push" })) results.push(event);
  assert.match(JSON.stringify(results), /stale_generation/);
  await assert.rejects(remoteRequest(c.port(), "mirror.release", { ...c.identity(), generation: 1 }, never), /stale_generation/);
  await c.record().finish("completed");
  await session.ended(second);
});

test("命令前冲突不执行；轮末冲突保留 hand，下一轮注入差异说明", { timeout: 10000 }, async (t) => {
  const c = await setup(t);
  const hand = c.buildHand();
  const s = await hand.open();
  const first = turnId(await s.prompt("one"));
  await writeFile(c.brainPath("base"), "brain differs");
  await writeFile(path.join(c.cwd, "base"), "user differs");
  const client = await c.mcp();
  const bash = await client.callTool({ name: "hand_bash", arguments: { command: "touch should-not-run" } });
  assert.ok(bash.isError);
  assert.match(JSON.stringify(bash), /Conflicting paths/);
  await assert.rejects(readFile(path.join(c.cwd, "should-not-run")), { code: "ENOENT" });
  await c.record().finish("completed");
  const ended = await s.ended(first);
  assert.equal(ended.state, "failed");
  assert.match(ended.error!.message, /Do not rerun/);
  assert.equal((await hand.mirrors.list(s.id)).turns[0].status, "conflict");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "user differs");
  const next = turnId(await s.prompt("two"));
  assert.match(JSON.stringify((await c.record().handle.timeline.refetch({ direction: "tail", limit: 1 })).entries), /Conflicts/);
  await writeFile(c.brainPath("base"), "user differs"); // 手动合并为同一版本，允许基线推进。
  await c.record().finish("completed");
  assert.equal((await s.ended(next)).state, "completed");
});

test("轮末写回进行中才等待；运行中 steer，最后一轮保持完整并用 CAS 保护 hand", { timeout: 12000 }, async (t) => {
  const entered = latch(), release = latch();
  let hold = false, sends = 0;
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    if (method === "mirror.prompt") sends++;
    if (method === "mirror.download" && hold) { entered.resolve(); await release.promise; }
    return port.request(method, params, signal, options);
  } }) });
  const hand = c.buildHand();
  const s = await hand.open();
  const first = turnId(await s.prompt("one"));
  await s.started(first);
  assert.equal(turnId(await s.prompt("steer")), first);
  await writeFile(c.brainPath("base"), "B first");
  await writeFile(c.brainPath("new"), "some change");
  hold = true;
  await c.record().finish("completed");
  await entered.promise;
  const second = s.prompt("next");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sends, 2, "still waiting for actual writeback");
  await writeFile(path.join(c.cwd, "base"), "user during download");
  release.resolve();
  const next = turnId(await second);
  assert.equal((await s.ended(first)).state, "failed");
  assert.notEqual(next, first);
  await writeFile(c.brainPath("base"), "user during download");
  await writeFile(c.brainPath("new"), "final content");
  await c.record().finish("completed");
  assert.equal((await s.ended(next)).state, "completed");
  assert.equal(await awaitFile(path.join(c.cwd, "new")), "final content");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "user during download");
});

test("断线错过终态、两端重启与降级：从提示和终态证据补推，不依赖事件重放", { timeout: 15000 }, async (t) => {
  const c = await setup(t);
  let hand = c.buildHand();
  let s = await hand.open();
  const id = turnId(await s.prompt("lost-end"));
  const persisted = s.persistence();
  await writeFile(c.brainPath("base"), "brain final while disconnected");
  c.initial.disconnect();
  await c.record().finish("completed", { silent: true });
  await hand.hand.dispose();
  await c.restartBrain();
  const old = c.pair([]);
  hand = c.buildHand();
  const stableAgentId = s.id;
  s = await hand.open(persisted, "new-provider-handle", c.cwd, stableAgentId);
  assert.equal((await hand.mirrors.list(stableAgentId)).turns[0].status, "pending");
  assert.deepEqual(await hand.mirrors.list(s.id), { turns: [] });
  assert.ok(!old.opened.includes("agent.events"));
  failed(await s.prompt("unsupported"), /mirror\.unsupported/);
  old.disconnect();
  c.pair();
  assert.equal((await s.ended(id)).state, "completed");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "brain final while disconnected");
  assert.equal((await hand.mirrors.list(stableAgentId)).turns[0].status, "written_back");
});

test("在同一连接上丢失写回数据，自动重新订阅并续接本地意图", { timeout: 12000 }, async (t) => {
  let dropped = false, downloads = 0;
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    if (method === "mirror.download") {
      downloads++;
      if (!dropped) { dropped = true; throw new ProtocolError("failure", "synthetic missing response"); }
    }
    return port.request(method, params, signal, options);
  } }) });
  const hand = c.buildHand();
  const s = await hand.open();
  const id = turnId(await s.prompt("one"));
  await writeFile(c.brainPath("base"), "writeback after retry");
  await c.record().finish("completed");
  assert.equal((await s.ended(id)).state, "completed");
  assert.equal(c.initial.opened.filter((method) => method === "agent.events").length, 2);
  assert.equal(downloads, 2);
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "writeback after retry");
});

test("分支漂移保留待写回数据；同分支 HEAD 推进不阻止 CAS", { timeout: 12000 }, async (t) => {
  const c = await setup(t);
  const hand = c.buildHand();
  const s = await hand.open();
  const id = turnId(await s.prompt("one"));
  await writeFile(c.brainPath("base"), "brain final");
  c.git("switch", "-c", "other");
  await c.record().finish("completed");
  assert.match((await s.ended(id)).error!.message, /switched branches/);
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "uncommitted");
  failed(await s.prompt("blocked"), /mirror\.branch_drift/);
  c.git("switch", "main");
  c.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "advance HEAD");
  const id2 = turnId(await s.prompt("after-return"));
  await c.record().finish("completed");
  assert.equal((await s.ended(id2)).state, "completed");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "brain final");
});

test("重复请求返回原受理轮次、未知不重发、拒绝记录跨重启", { timeout: 12000 }, async (t) => {
  const c = await setup(t);
  const hand = c.buildHand();
  const s = await hand.open();
  const turn = turnId(await s.prompt("accepted", "do not persist my text"));
  const p = { agentId: c.record().handle.id, clientMessageId: "accepted", text: "duplicate", intent: { type: "start" as const }, lease: { ...c.identity(), generation: 1 } };
  const call = (id: string, generation: number) => remoteRequest(c.port(), "mirror.prompt", { ...p, clientMessageId: id, lease: { ...p.lease, generation } }, never);
  assert.deepEqual(await call("accepted", 1), { type: "turn", turnId: turn });
  const journal = brainMirrorJournal(c.brainHome);
  await journal.dispatch({ deviceId: "device-1", agentId: p.agentId, clientMessageId: "unknown" });
  await assert.rejects(call("unknown", 99), /Do not resend/);
  const refused = await call("rejected", 99);
  assert.equal(refused.type, "rejected");
  const size = (await c.record().handle.timeline.refetch({ direction: "tail", limit: 10 })).entries.length;
  c.initial.disconnect();
  await c.restartBrain();
  c.pair();
  await eventually(() => s.find("session.notice").find((e) => e.notice.id === "remote-hand.reconnected"), "recovered duplicate fixture");
  assert.deepEqual(await call("accepted", 1), { type: "turn", turnId: turn });
  const check = (clientMessageId: string) => remoteRequest(c.port(), "mirror.turn-status", { agentId: p.agentId, clientMessageId }, never);
  assert.deepEqual(await check("accepted"), { state: "active", turnId: turn });
  assert.deepEqual(await check("unknown"), { state: "unobserved" });
  assert.deepEqual(await check("rejected"), refused.type === "rejected" ? { state: "rejected", error: refused.error } : null);
  assert.equal((await c.record().handle.timeline.refetch({ direction: "tail", limit: 10 })).entries.length, size);
});

test("not_sent 收尾落盘失败，断线仍重试，不查远端或重发该请求", { timeout: 10000 }, async (t) => {
  let attempts = 0, failLocal = false, disconnect = () => {};
  const c = await setup(t, { handPort: (port) => ({ ...port, request(method, params, signal, options) {
    if (method === "mirror.prompt" && JSON.stringify(params).includes("oversized")) {
      attempts++;
      disconnect();
      throw new RequestNotSent(new ProtocolError("limit", "too large"));
    }
    return port.request(method, params, signal, options);
  } }) });
  disconnect = c.initial.disconnect;
  const settled = latch();
  const hand = c.buildHand(({ barrier }) => {
    const original = barrier.afterPrompt;
    barrier.afterPrompt = async (context) => {
      if (!failLocal) { failLocal = true; throw new Error("temporary disk write failure"); }
      await original(context);
      if (context.receipt.type === "not_sent") settled.resolve();
    };
  });
  const s = await hand.open();
  failed(await s.prompt("oversized"), /未发送/);
  await settled.promise;
  const state = JSON.parse(await readFile(path.join(c.handDir, "mirrors.json"), "utf8"));
  assert.equal(state.prompts[0].receipt.type, "not_sent");
  assert.equal(state.mirrors[0].writer, undefined);
  assert.equal(attempts, 1);
  c.pair();
  await eventually(() => s.find("session.notice").find((e) => e.notice.id === "remote-hand.reconnected"), "reconnect");
  turnId(await s.prompt("next"));
});

test("主日志收尾失败后重载，独立 not_sent 证据关闭意图而不查询 brain", { timeout: 10000 }, async (t) => {
  let disconnect = () => {}, statusQueries = 0;
  const c = await setup(t, { handPort: (port) => ({ ...port, request(method, params, signal, options) {
    if (method === "mirror.turn-status") statusQueries++;
    if (method === "mirror.prompt" && JSON.stringify(params).includes("not-sent")) {
      disconnect();
      throw new RequestNotSent(new ProtocolError("limit"));
    }
    return port.request(method, params, signal, options);
  } }) });
  disconnect = c.initial.disconnect;
  let first = true;
  const stopped = latch();
  const old = c.buildHand(({ barrier }) => {
    const after = barrier.afterPrompt;
    barrier.afterPrompt = async (ctx) => {
      if (!first) { await stopped.promise; throw new Error("old plugin stopped"); }
      first = false;
      const file = path.join(c.handDir, "mirrors.json");
      const saved = await readFile(file);
      await writeFile(file, "broken during finalization");
      try { await after(ctx); }
      finally { await writeFile(file, saved); }
    };
  });
  const s = await old.open();
  failed(await s.prompt("not-sent"), /未发送/);
  await old.hand.dispose();
  stopped.resolve();
  c.pair();
  const fresh = c.buildHand();
  await fresh.open(s.persistence());
  const stored = JSON.parse(await readFile(path.join(c.handDir, "mirrors.json"), "utf8"));
  assert.equal(stored.prompts[0].receipt.type, "not_sent");
  assert.equal(stored.mirrors[0].writer, undefined);
  assert.equal(statusQueries, 0);
});

test("首次同步可以在 brain agent 建立前停止；后续会话仍可拿锁", { timeout: 10000 }, async (t) => {
  const entered = latch();
  let cancel = true;
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    if (method === "mirror.manifest" && cancel) {
      entered.resolve();
      await new Promise<void>((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    }
    return port.request(method, params, signal, options);
  } }) });
  const h = c.buildHand();
  const s = await h.open();
  const first = s.prompt("cancel-me");
  await entered.promise;
  await s.connection.send({ type: "session.interrupt", sessionId: s.id, requestId: "stop-before-create" });
  failed(await first, /首次同步已取消/);
  assert.equal(s.find("request.completed").at(-1)?.requestId, "stop-before-create");
  assert.equal(c.fake.records.size, 0);
  cancel = false;
  turnId(await (await h.open(undefined, "another")).prompt("after-cancel"));
});

for (const methodToCancel of ["mirror.batch", "mirror.apply"] as const) {
  test(`首次同步在 ${methodToCancel} 发出前取消：关闭未发送的批次并在原连接释放锁`, { timeout: 10000 }, async (t) => {
    const entered = latch();
    let stopBeforeSend = true, sent = 0;
    const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
      if (stopBeforeSend && method === methodToCancel) {
        entered.resolve();
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        if (method === "mirror.apply") throw new RequestNotSent(new ProtocolError("canceled"));
        signal!.throwIfAborted();
      }
      if (method === "mirror.apply") sent++;
      return port.request(method, params, signal, options);
    } }) });
    const h = c.buildHand();
    const s = await h.open();
    const prompt = s.prompt("cancel-with-batch");
    await entered.promise;
    const logPath = path.join(c.handDir, "mirrors.json");
    assert.ok(JSON.parse(await readFile(logPath, "utf8")).mirrors[0].upload);
    await s.connection.send({ type: "session.interrupt", sessionId: s.id, requestId: "interrupt" });
    failed(await prompt, /取消|cancel/i);
    const [row] = JSON.parse(await readFile(logPath, "utf8")).mirrors;
    assert.equal(row.upload, undefined);
    assert.equal(row.writer, undefined);
    assert.equal(sent, 0);
    assert.equal(c.fake.records.size, 0);
    stopBeforeSend = false;
    turnId(await (await h.open(undefined, "replacement")).prompt("no-reconnect"));
    assert.equal(sent, 1);
  });
}

test("首次同步取消时若 apply 已完成，在线查询原批次并释放锁", { timeout: 10000 }, async (t) => {
  const applied = latch();
  let holdReceipt = true, sent = 0, confirmations = 0;
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    const result = await port.request(method, params, signal, options);
    if (method === "mirror.apply") {
      sent++;
      if (holdReceipt) {
        applied.resolve();
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        signal!.throwIfAborted();
      }
    }
    if (method === "mirror.batch" && JSON.stringify(result).includes('"done"')) confirmations++;
    return result;
  } }) });
  const h = c.buildHand();
  const s = await h.open();
  const prompt = s.prompt("lost-apply-reply");
  await applied.promise;
  await s.connection.send({ type: "session.interrupt", sessionId: s.id, requestId: "interrupt-after-apply" });
  failed(await prompt, /首次同步已取消/);
  assert.equal(confirmations, 1);
  assert.equal(c.fake.records.size, 0);
  holdReceipt = false;
  turnId(await (await h.open(undefined, "replacement")).prompt("no-reconnect"));
  assert.equal(sent, 1, "已应用批次不应重交");
  assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
});

test("初次拉取已应用但回执丢失：新端口查询原批次，不重复应用", { timeout: 12000 }, async (t) => {
  let attempts = 0, received = 0, disconnect = () => {};
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    const reply = await port.request(method, params, signal, options);
    if (method === "mirror.apply" && ++attempts === 1) {
      disconnect();
      throw new ProtocolError("disconnected");
    }
    if (method === "mirror.batch" && JSON.stringify(reply).includes('"done"')) received++;
    return reply;
  } }) });
  disconnect = c.initial.disconnect;
  const h = c.buildHand();
  const s = await h.open();
  failed(await s.prompt("lost-apply"), /connection closed/i);
  assert.equal(c.fake.records.size, 0);
  c.pair();
  await eventually(() => received, "confirmed saved batch on new link");
  turnId(await s.prompt("retry-create"));
  assert.equal(attempts, 1);
  assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
});

test("跨轮 steer 回执不触发宿主重交；写回日志记录实际新轮", { timeout: 10000 }, async (t) => {
  const c = await setup(t);
  const h = c.buildHand();
  const s = await h.open();
  const first = turnId(await s.prompt("one"));
  await s.started(first);
  assert.deepEqual(await s.prompt("during", "keep running", "steer"), { type: "steer", turnId: first });
  await c.record().finish("completed", { silent: true });
  assert.deepEqual(await s.prompt("cross", "starts a new turn", "steer"), { type: "steer", turnId: first });
  const realTurn = c.record().snapshot().activeTurn!.turnId;
  assert.notEqual(first, realTurn);
  assert.equal((await h.mirrors.list(s.id)).turns[0].turnId, realTurn);
  await writeFile(c.brainPath("base"), "latest complete version");
  await c.record().finish("completed");
  assert.equal((await s.ended(realTurn)).state, "completed");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "latest complete version");
});

test("宿主不支持 steer、中断并重开时，canceled 的旧轮在新轮结束前已写回", { timeout: 10000 }, async (t) => {
  const c = await setup(t);
  const h = c.buildHand();
  const s = await h.open();
  const first = turnId(await s.prompt("one"));
  await s.started(first);
  const record = c.record();
  const send = record.handle.send;
  record.handle.send = async (...args) => {
    assert.equal(args[1]?.activeTurnBehavior, "steer");
    await record.finish("canceled");
    await send(...args);
  };
  await writeFile(c.brainPath("canceled-change"), "before interrupt");
  assert.deepEqual(await s.prompt("native-fallback", "interrupt and restart", "steer"), { type: "steer", turnId: first });
  const next = record.snapshot().activeTurn!.turnId;
  assert.notEqual(next, first);
  assert.equal((await s.ended(first)).state, "canceled");
  assert.equal(await awaitFile(path.join(c.cwd, "canceled-change")), "before interrupt");
  const statuses = new Map((await h.mirrors.list(s.id)).turns.map((turn) => [turn.turnId, turn.status]));
  assert.equal(statuses.get(first), "written_back");
  assert.equal(statuses.get(next), "pending");
  await record.finish("completed");
  await s.ended(next);
});

test("宿主未提供轮次终态时保留 pending，不覆盖 hand 或重发提示", { timeout: 10000 }, async (t) => {
  const c = await setup(t);
  const h = c.buildHand();
  const s = await h.open();
  const id = turnId(await s.prompt("accepted"));
  c.initial.disconnect();
  await writeFile(c.brainPath("base"), "unconfirmed final change");
  await c.record().finish("completed", { silent: true, notify: false });
  c.pair();
  await eventually(() => s.find("session.notice").find((e) => e.notice.id === "remote-hand.reconnected"), "snapshot without terminal outcome");
  failed(await s.prompt("new"), /confirmed writeback/);
  const [pending] = (await h.mirrors.list(s.id)).turns;
  assert.equal(pending.turnId, id);
  assert.equal(pending.status, "pending");
  assert.equal(pending.modelState, "unknown");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "uncommitted");
  assert.ok(!s.find("session.turn").some((e) => e.state !== "started"));
});

test("离线撤销后，只清理原代次的已写回镜像", { timeout: 12000 }, async (t) => {
  const c = await setup(t);
  const h = c.buildHand();
  const s = await h.open();
  const id = turnId(await s.prompt("completed"));
  await c.record().finish("completed");
  await s.ended(id);
  c.initial.disconnect();
  c.revoke();
  assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
  let release: unknown;
  c.pair(caps, (port) => ({ ...port, async request(method, params, signal, options) {
    const result = await port.request(method, params, signal, options);
    if (method === "mirror.release") release = params;
    return result;
  } }));
  assert.deepEqual(await eventually(() => release, "released saved generation on reconnect"), { ...c.identity(), generation: 1 });
  await assert.rejects(readFile(c.brainPath("base")), { code: "ENOENT" });
  assert.equal((await h.mirrors.list(s.id)).turns[0].status, "written_back");
});

for (const deletedOnBrain of [false, true]) {
  test(`撤销清理无回执（brain ${deletedOnBrain ? "已删除" : "未收到"}）：重启后只在确认新建时重置基线`, { timeout: 12000 }, async (t) => {
    const cleanup = latch();
    let releases = 0, created: boolean | undefined;
    const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
      if (method === "mirror.release") {
        releases++;
        if (deletedOnBrain) await port.request(method, params, signal, options);
        cleanup.resolve();
        throw new ProtocolError("failure", "cleanup response not delivered");
      }
      const reply = await port.request(method, params, signal, options);
      if (method === "mirror.open") created = (reply as { created: boolean }).created;
      return reply;
    } }) });
    const old = c.buildHand();
    const s = await old.open();
    const id = turnId(await s.prompt("before-revoke"));
    await c.record().finish("completed");
    await s.ended(id);
    const { mirrorId } = c.identity();
    const baseline = openBaselineStore(c.handDir);
    const adopted = (await baseline.load(mirrorId))!.entries.get("base");
    assert.ok(adopted);
    c.revoke();
    await cleanup.promise;
    assert.deepEqual((await baseline.load(mirrorId))!.entries.get("base"), adopted);
    if (deletedOnBrain) await assert.rejects(readFile(c.brainPath("base")), { code: "ENOENT" });
    else {
      assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
      await rm(path.join(c.cwd, "base"));
    }

    const persistence = s.persistence();
    await old.hand.dispose();
    c.reenable();
    const h = c.buildHand();
    const reopened = await h.open(persistence);
    const turn = turnId(await reopened.prompt("after-revoke"));
    assert.equal(created, deletedOnBrain);
    assert.equal(releases, 1, "重新授权不能补删旧镜像");
    await c.record().finish("completed");
    assert.equal((await reopened.ended(turn)).state, "completed");
    const [row] = JSON.parse(await readFile(path.join(c.handDir, "mirrors.json"), "utf8")).mirrors;
    if (deletedOnBrain) {
      assert.equal(await awaitFile(path.join(c.cwd, "base")), "uncommitted");
      assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
      assert.equal(row.release, false);
    } else {
      await assert.rejects(readFile(path.join(c.cwd, "base")), { code: "ENOENT" });
      await assert.rejects(readFile(c.brainPath("base")), { code: "ENOENT" });
      assert.equal(row.release, true);
      assert.equal(row.releaseGeneration, 1);
    }
  });
}

test("brain 降级时不尝试授权、写锁或文件传输", { timeout: 8000 }, async (t) => {
  const methods: string[] = [];
  const c = await setup(t, { oldBrain: true, handPort: (port) => ({ ...port, request(method, params, signal, options) {
    methods.push(method);
    return port.request(method, params, signal, options);
  } }) });
  const s = await c.buildHand().open();
  failed(await s.prompt("unsupported"), /mirror\.unsupported/);
  assert.equal(c.projects.size, 0);
  assert.deepEqual(methods, []);
});
