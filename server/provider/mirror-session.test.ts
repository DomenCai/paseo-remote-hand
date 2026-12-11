import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { MIRROR_LIMITS } from "../../shared/mirror.ts";
import { writebacks } from "../../shared/settings.ts";
import type { RemoteAgentPort, RemoteMirrorWork } from "../../shared/remote-agent.ts";
import { createBrainAgentService } from "../brain/index.ts";
import type { BrainSubagentClient } from "../brain/subagents.ts";
import { SelectedPort } from "../direct/selected-port.ts";
import { ProtocolError, RequestNotSent } from "../frames.ts";
import { openBaselineStore } from "../mirror/sync/baseline.ts";
import { createLocalMirrorRegistry, createMirrorRequestHandlers } from "../mirror/sync/index.ts";
import { brainMirrorJournal, createBrainSyncBarrier } from "../mirror/brain-barrier.ts";
import { createHandMirrorSessions } from "../mirror/session.ts";
import { remoteRequest } from "../remote-agent-stream.ts";
import { createHandProvider } from "./index.ts";
import { awaitFile, eventually, fakePaseo, loopback, watchSessionConnection } from "./test-harness.ts";

const never = new AbortController().signal;
type Persistence = Extract<ProviderInput, { type: "session.open" }>["persistence"];

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

async function setup(t: TestContext, options: { handPort?: (port: RemoteAgentPort) => RemoteAgentPort; deviceId?: string; archiveInventory?: boolean } = {}) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "mirror-session-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(dir, "project");
  const brainHome = path.join(dir, "brain");
  const handDir = path.join(dir, "hand");
  const cli = path.join(dir, "bin");
  await mkdir(cli);
  await writeFile(path.join(cli, "paseo"), "#!/bin/sh\nprintf 'fixture Paseo CLI: %s\\n' \"$*\"\n", { mode: 0o755 });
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
    const native = {
      observeEvents() {
        return { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} } as ReturnType<BrainSubagentClient["observeEvents"]>;
      },
      async listProviderSubagents(parentAgentId) { return { parentAgentId, subagents: [], requestId: "fixture", error: null }; },
    } satisfies Partial<BrainSubagentClient>;
    const service = createBrainAgentService({ paseoHome: brainHome, barrier: createBrainSyncBarrier(brainHome),
      subagents: options.archiveInventory ? async () => native as BrainSubagentClient : undefined, cancelAgent: async (id) => {
      await fake.records.get(id)?.finish("canceled");
    } });
    t.after(service.registerHook(fake.hook));
    t.after(service.close);
    return service;
  }
  let brain = buildBrain();
  let port: RemoteAgentPort;
  function pair(transform = options.handPort) {
    const pair = loopback();
    t.after(pair.disconnect);
    brain.attach({ deviceId: options.deviceId ?? "device-1", paseo: fake.api, port: pair.brain, access: {
      allowDeviceModes: false, maxConcurrentPerDevice: 2, providers: ["claude-sub"],
    } });
    port = transform ? transform(pair.hand) : pair.hand;
    change();
    return pair;
  }
  const initial = pair();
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
      await connection.send({ type: "session.open", requestId: "open", sessionId: id, history: "skip", config: { cwd: root, model: "claude-sub/claude/sonnet", env: { PASEO_AGENT_ID: agentId, PATH: [cli, process.env.PATH].join(path.delimiter) } }, persistence });
      await eventually(() => find("session.ready")[0] ?? find("request.failed")[0], "Open ready").then((e) => assert.equal(e.type, "session.ready"));
      const status = watchSessionConnection(hand, fake.api, agentId);
      t.after(status.close);
      return {
        connection, events, find, id, status,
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
  async function mcp(launch = record().launch!) {
    const config = launch.mcpServers["remote-hand"];
    assert.equal(config.type, "http");
    const authorization = config.headers!.Authorization.replace(/\$\{([^}]+)\}/g, (_, key: string) => launch.env[key]);
    const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: { Authorization: authorization } } });
    const client = new Client({ name: "mirror-test", version: "1" });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  }
  return { initial, pair, dir, cwd, brainHome, handDir, git, buildHand, record, identity, brainPath, mcp, fake, projects,
    assertMirrorIdle: (deviceId: string, lease: ReturnType<typeof identity> & { generation: number }, root: string) =>
      brain.assertMirrorIdle(fake.api, deviceId, lease, root),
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

test("清单和事件流同时失去直连时，relay 补读清单，原提示只发送一次", { timeout: 10000 }, async (t) => {
  const lost = new AbortController();
  let drop = false;
  const calls: string[] = [];
  const c = await setup(t, { handPort(port) {
    const route = new SelectedPort({ ...port, async request(method, ...args) {
      if (drop) calls.push(`relay:${method}`);
      return port.request(method, ...args);
    } });
    const direct: RemoteAgentPort = {
      signal: lost.signal, handle: () => () => {},
      async *open(method, params, signal) {
        const live = AbortSignal.any(signal ? [signal, lost.signal] : [lost.signal]);
        yield* port.open(method, params, live);
        live.throwIfAborted();
      },
      async request(method, ...args) {
        if (drop) calls.push(`direct:${method}`);
        if (drop && method === "mirror.manifest") {
          lost.abort(new ProtocolError("disconnected"));
          // 事件流先观察到断线，随后清单请求才报告失败。
          await new Promise<void>((resolve) => setImmediate(resolve));
          throw lost.signal.reason;
        }
        return port.request(method, ...args);
      },
    };
    route.setDirect(direct);
    route.preferDirect(direct);
    return route;
  } });
  const session = await c.buildHand().open();
  const first = turnId(await session.prompt("first"));
  await session.started(first);
  await c.record().finish("completed");
  await session.ended(first);
  drop = true;
  const second = turnId(await session.prompt("after-drop"));
  await session.started(second);
  assert.deepEqual(calls.filter((call) => /:mirror\.(manifest|prompt)$/.test(call)),
    ["direct:mirror.manifest", "relay:mirror.manifest", "relay:mirror.prompt"]);
});

test("首次拉取、显式按路径同步与正常轮末写回；命令不推拉别的文件", { timeout: 12000 }, async (t) => {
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
  await mkdir(c.brainPath("frontend"));
  await mkdir(c.brainPath("backend"));
  await writeFile(c.brainPath("frontend/input"), "frontend source");
  await writeFile(c.brainPath("backend/private"), "backend draft");
  const client = await c.mcp();
  assert.equal((await handSync(client, "push", ["frontend/"])).isError, false);
  const opened = c.initial.opened.filter((method) => method === "mirror.sync").length;
  const bash = await client.callTool({ name: "hand_bash", arguments: { command: "test -f frontend/input && test ! -e backend/private && printf from-command > frontend/generated" } });
  assert.ok(!bash.isError, JSON.stringify(bash));
  assert.equal((await client.callTool({ name: "hand_paseo", arguments: { args: ["wait", "fixture-child"] } })).isError, false);
  assert.equal(c.initial.opened.filter((method) => method === "mirror.sync").length, opened);
  await assert.rejects(readFile(c.brainPath("frontend/generated")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(c.cwd, "backend/private")), { code: "ENOENT" });
  assert.equal((await handSync(client, "pull", ["frontend/generated"])).isError, false);
  assert.equal(await readFile(c.brainPath("frontend/generated"), "utf8"), "from-command");
  await writeFile(c.brainPath("base"), "brain changed twice");
  await writeFile(c.brainPath("manual"), "manual push");
  assert.equal((await handSync(client, "push")).isError, false);
  assert.deepEqual((await hand.mirrors.list(session.id)).turns[0].appliedFiles,
    { paths: ["frontend/input", "backend/private", "base", "manual"], total: 4 });
  await writeFile(c.brainPath("tail"), "brain final");
  await c.record().finish("completed");
  assert.equal((await session.ended(first)).state, "completed");
  assert.equal(await awaitFile(path.join(c.cwd, "tail")), "brain final");
  assert.equal(c.git("diff", "--cached"), "");
  assert.deepEqual((await hand.mirrors.list(session.id)).turns.map(({ status, modelState }) => [status, modelState]), [["written_back", "ended"]]);
  const page = writebacks.list.output.parse(await hand.mirrors.list(session.id));
  assert.deepEqual(page.turns[0].appliedFiles, { paths: ["frontend/input", "backend/private", "base", "manual", "tail"], total: 5 });
  const second = turnId(await session.prompt("two"));
  const results = [];
  for await (const event of c.initial.brain.open("mirror.sync", { agentId: c.record().handle.id, ...c.identity(), generation: 1, reason: "manual", sync: { op: "status" } })) results.push(event);
  assert.equal((results[0] as { isError?: boolean }).isError, false);
  await c.record().finish("completed");
  await session.ended(second);
});

test("同工作树并行会话各有基线：批次冲突不覆盖另一会话，也不写入同批其他路径", { timeout: 15000 }, async (t) => {
  const c = await setup(t);
  const h = c.buildHand();
  const a = await h.open(undefined, "frontend", c.cwd, "owner-a");
  const first = turnId(await a.prompt("a-start"));
  await a.started(first);
  const aRecord = c.record();
  await writeFile(c.brainPath("base"), "A edits the shared path");
  await writeFile(c.brainPath("a-only"), "A draft");

  const b = await h.open(undefined, "backend", c.cwd, "owner-b");
  const second = turnId(await b.prompt("b-start"));
  await b.started(second);
  const bRecord = [...c.fake.records.values()].find((record) => record !== aRecord)!;
  const bPath = (relative: string) => path.join(bRecord.snapshot().cwd, relative);
  assert.notEqual(aRecord.snapshot().cwd, bRecord.snapshot().cwd);
  assert.equal(await readFile(bPath("base"), "utf8"), "uncommitted");
  await assert.rejects(readFile(bPath("a-only")), { code: "ENOENT" });
  await writeFile(bPath("base"), "B edits the shared path");
  await writeFile(bPath("b-only"), "B output");

  const [aTools, bTools] = await Promise.all([c.mcp(aRecord.launch), c.mcp(bRecord.launch)]);
  const forged = [];
  for await (const event of c.initial.brain.open("mirror.sync", { agentId: bRecord.handle.id, ...c.identity(), generation: 1, reason: "manual", sync: { op: "push" } })) forged.push(event);
  assert.match(JSON.stringify(forged), /No matching hand mirror session/);
  assert.equal((await handSync(aTools, "push", ["base"])).isError, false);
  assert.match((await handSync(bTools, "push", ["base", "b-only"])).text, /Conflicts.*base/);
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "A edits the shared path");
  assert.equal(await readFile(bPath("base"), "utf8"), "B edits the shared path");
  await assert.rejects(readFile(path.join(c.cwd, "b-only")), { code: "ENOENT" });
  const [pushA, pushB] = await Promise.all([handSync(aTools, "push", ["a-only"]), handSync(bTools, "push", ["b-only"])]);
  assert.equal(pushA.isError, false);
  assert.equal(pushB.isError, false);
  assert.equal(await readFile(path.join(c.cwd, "a-only"), "utf8"), "A draft");
  assert.equal(await readFile(path.join(c.cwd, "b-only"), "utf8"), "B output");
  await writeFile(c.brainPath("still-private"), "A remembers");
  await a.connection.send({ type: "session.close", requestId: "close-a-handle", sessionId: a.id });
  const reopened = await h.open(a.persistence(), "frontend-reopened", c.cwd, "owner-a");
  assert.equal(c.fake.records.size, 2);
  assert.equal(await readFile(c.brainPath("still-private"), "utf8"), "A remembers");
  assert.equal((await handSync(await c.mcp(aRecord.launch), "status")).isError, false);
  await aRecord.finish("completed");
  await bRecord.finish("completed");
  assert.equal((await reopened.ended(first)).state, "completed");
  assert.equal((await b.ended(second)).state, "failed");
});

test("后台等待和断线错过末次自主轮：只在最终主轮结束后写回", { timeout: 15000 }, async (t) => {
  let waiting = true;
  let latest: RemoteMirrorWork["latest"];
  const c = await setup(t, { handPort: (port) => ({ ...port, async *open(method, params, signal) {
    for await (const raw of port.open(method, params, signal)) {
      const event = raw as { type: string; state?: string };
      if (method === "agent.events" && (event.type === "ready" || (event.type === "turn" && event.state !== "started"))) {
        yield { ...raw as object, mirrorWork: { waiting, ...(latest && { latest }) } } as typeof raw;
      } else yield raw;
    }
  } }) });
  const h = c.buildHand();
  const s = await h.open();
  const parent = turnId(await s.prompt("delegate"));
  await s.started(parent);
  await writeFile(c.brainPath("base"), "parent draft");
  await c.record().finish("completed");
  assert.equal((await s.ended(parent)).state, "completed");
  const client = await c.mcp();
  assert.equal((await handSync(client, "status")).isError, false);
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "uncommitted");
  const intermediate = await c.record().startAutonomous();
  await s.started(intermediate);
  await writeFile(c.brainPath("explicit"), "written while handling the first child");
  assert.equal((await handSync(client, "push", ["explicit"])).isError, false);
  await writeFile(c.brainPath("base"), "intermediate handback");
  // 故意让 hand 错过一次已记录有推送的自主轮；重连只能按 turnId 补查。
  await c.record().finish("completed", { silent: true });
  c.initial.disconnect();
  c.pair();
  await s.status.waitFor("connected"); // 末个子任务已结束、父 Claude 尚未完成，ready 仍不写回。
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "uncommitted");
  c.port().signal.throwIfAborted();
  const final = await c.record().startAutonomous();
  await s.started(final);
  await writeFile(c.brainPath("base"), "final handback");
  latest = { turnId: final, state: "completed" };
  waiting = false;
  await c.record().finish("completed", { silent: true });
  // 错过真实事件也能从重连快照中的持久父轮结果收尾，不需要补发用户提示。
  const reopened = await h.open(s.persistence(), "recovered", c.cwd, s.id);
  assert.equal((await reopened.ended(final)).state, "completed");
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "final handback");
  const reports = (await h.mirrors.list(s.id)).turns;
  assert.equal(reports[0].turnId, final);
  assert.deepEqual(reports[0].appliedFiles, { paths: ["explicit", "base"], total: 2 });
  assert.equal(reports.length, 1);
});

test("命令可在同步冲突时运行；轮末冲突保留 hand，下一轮注入差异说明", { timeout: 10000 }, async (t) => {
  const c = await setup(t);
  const hand = c.buildHand();
  const s = await hand.open();
  const first = turnId(await s.prompt("one"));
  await writeFile(c.brainPath("base"), "brain differs");
  await writeFile(path.join(c.cwd, "base"), "user differs");
  const client = await c.mcp();
  assert.equal((await handSync(client, "push", ["base"])).isError, true);
  const bash = await client.callTool({ name: "hand_bash", arguments: { command: "printf ran > hand-command" } });
  assert.equal(bash.isError, false);
  assert.equal(await readFile(path.join(c.cwd, "hand-command"), "utf8"), "ran");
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

test("断线错过终态、两端重启：从提示和终态证据补推，不依赖事件重放", { timeout: 15000 }, async (t) => {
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
  hand = c.buildHand();
  const stableAgentId = s.id;
  s = await hand.open(persisted, "new-provider-handle", c.cwd, stableAgentId);
  assert.equal((await hand.mirrors.list(stableAgentId)).turns[0].status, "pending");
  assert.deepEqual(await hand.mirrors.list(s.id), { turns: [] });
  failed(await s.prompt("offline"), /连接恢复/);
  c.pair();
  assert.equal((await s.ended(id)).state, "completed");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "brain final while disconnected");
  assert.equal((await hand.mirrors.list(stableAgentId)).turns[0].status, "written_back");
  assert.deepEqual((await hand.mirrors.list(stableAgentId)).turns[0].appliedFiles, { paths: ["base"], total: 1 });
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
  await s.status.waitFor("connected");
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
  const state = JSON.parse(await readFile(path.join(c.handDir, "mirrors-v3.json"), "utf8"));
  assert.equal(state.prompts[0].receipt.type, "not_sent");
  assert.equal(state.mirrors[0].writer, undefined);
  assert.equal(attempts, 1);
  c.pair();
  await s.status.waitFor("connected");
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
      const file = path.join(c.handDir, "mirrors-v3.json");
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
  const stored = JSON.parse(await readFile(path.join(c.handDir, "mirrors-v3.json"), "utf8"));
  assert.equal(stored.prompts[0].receipt.type, "not_sent");
  assert.equal(stored.mirrors[0].writer, undefined);
  assert.equal(statusQueries, 0);
});

test("首次同步可以在 brain agent 建立前停止；其他会话可以独立创建", { timeout: 10000 }, async (t) => {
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
  test(`首次同步在 ${methodToCancel} 发出前取消：关闭未发送的批次`, { timeout: 10000 }, async (t) => {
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
    const logPath = path.join(c.handDir, "mirrors-v3.json");
    assert.ok(JSON.parse(await readFile(logPath, "utf8")).mirrors[0].upload);
    await s.connection.send({ type: "session.interrupt", sessionId: s.id, requestId: "interrupt" });
    failed(await prompt, /取消|cancel/i);
    const [row] = JSON.parse(await readFile(logPath, "utf8")).mirrors;
    assert.equal(row.upload, undefined);
    assert.equal(row.agentId, undefined);
    assert.equal(sent, 0);
    assert.equal(c.fake.records.size, 0);
    stopBeforeSend = false;
    turnId(await (await h.open(undefined, "replacement")).prompt("no-reconnect"));
    assert.equal(sent, 1);
  });
}

test("首次同步取消时若 apply 已完成，在线查询原批次", { timeout: 10000 }, async (t) => {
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
  turnId(await s.prompt("no-reconnect"));
  assert.equal(sent, 1, "同一会话的已应用批次不应重交");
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
  await s.status.waitFor("connected");
  failed(await s.prompt("new"), /confirmed writeback/);
  const [pending] = (await h.mirrors.list(s.id)).turns;
  assert.equal(pending.turnId, id);
  assert.equal(pending.status, "pending");
  assert.equal(pending.modelState, "unknown");
  assert.equal(await awaitFile(path.join(c.cwd, "base")), "uncommitted");
  assert.ok(!s.find("session.turn").some((e) => e.state !== "started"));
});

test("离线撤销后，只清理原代次的已写回镜像", { timeout: 12000 }, async (t) => {
  const c = await setup(t, { archiveInventory: true });
  const h = c.buildHand();
  const s = await h.open();
  const id = turnId(await s.prompt("completed"));
  await c.record().finish("completed");
  await s.ended(id);
  c.initial.disconnect();
  c.revoke();
  assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
  let release: { mirrorId?: string; generation?: number } | undefined;
  c.pair((port) => ({ ...port, async request(method, params, signal, options) {
    const result = await port.request(method, params, signal, options);
    if (method === "mirror.archive") release = params as typeof release;
    return result;
  } }));
  const request = await eventually(() => release, "released saved generation on reconnect");
  assert.equal(request.mirrorId, c.identity().mirrorId);
  assert.equal(request.generation, 1);
  await assert.rejects(readFile(c.brainPath("base")), { code: "ENOENT" });
  assert.equal((await h.mirrors.list(s.id)).turns[0].status, "written_back");
});

test("在 brain 按来源管理本机镜像：阻止活跃会话和租约，移除时不影响 hand 或其他副本", { timeout: 15000 }, async (t) => {
  const deviceId = "1".repeat(64), otherDevice = "2".repeat(64);
  const entered = latch(), resume = latch();
  let holdDownload = false;
  const c = await setup(t, { deviceId, handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    if (method === "mirror.download" && holdDownload) { entered.resolve(); await resume.promise; }
    return port.request(method, params, signal, options);
  } }) });
  const h = c.buildHand();
  const s = await h.open();
  const first = turnId(await s.prompt("prepare"));
  await s.started(first);
  const registry = createLocalMirrorRegistry(c.brainHome);
  const [target] = await registry.list();
  const { mirrorId, generation } = target;
  const key = { deviceId, mirrorId, generation };
  const lease = { mirrorId, generation };
  assert.equal(target.deviceId, deviceId);
  assert.equal(await registry.folder(key), c.brainPath(""));
  await assert.rejects(registry.remove({ ...key, generation: generation + 1 }, async () => {}), /since the list was loaded/);
  const remove = () => registry.remove(key, (root) => c.assertMirrorIdle(deviceId, lease, root));

  c.initial.disconnect();
  await assert.rejects(remove(), /still running in this mirror/);
  await s.status.waitFor("reconnecting");
  const attached = c.pair();
  await s.status.waitFor("connected");
  await writeFile(c.brainPath("base"), "changed before writeback");
  holdDownload = true;
  await c.record().finish("completed");
  await entered.promise;
  try { await assert.rejects(remove(), /active mirror work or pending writeback/); }
  finally { resume.resolve(); }
  assert.equal((await s.ended(first)).state, "completed");
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "changed before writeback");

  // 本机点确认期间，不让同一镜像开始新的操作，其他设备的相同镜像 ID 无影响。
  const guard = latch(), stopRemoval = latch();
  const pending = registry.remove(key, async () => {
    guard.resolve();
    await stopRemoval.promise;
    throw new Error("Cancel this removal in the test");
  });
  await guard.promise;
  try { await assert.rejects(remoteRequest(c.port(), "mirror.manifest", lease), /being removed/); }
  finally { stopRemoval.resolve(); }
  await assert.rejects(pending, /Cancel this removal/);
  const other = createMirrorRequestHandlers({ paseoHome: c.brainHome, deviceId: otherDevice });
  await other["mirror.open"]({ ...lease, project: target.project, worktree: c.cwd, sessionId: "another-device-session" }, never);
  assert.equal((await registry.list()).length, 2);

  attached.disconnect();
  await remove();
  await assert.rejects(realpath(target.path), { code: "ENOENT" });
  assert.deepEqual((await registry.list()).map((row) => row.deviceId), [otherDevice]);
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "changed before writeback");
  c.pair();
  await s.status.waitFor("connected");
  const second = turnId(await s.prompt("rebuild"));
  assert.equal(await readFile(c.brainPath("base"), "utf8"), "changed before writeback");
  await c.record().finish("completed");
  assert.equal((await s.ended(second)).state, "completed");
});

for (const replace of [false, true]) {
  test(`登记中的 brain 镜像目录${replace ? "被替换成空目录" : "丢失"}时保护 hand 未提交文件`, { timeout: 12000 }, async (t) => {
    const c = await setup(t);
    const h = c.buildHand();
    const s = await h.open();
    const first = turnId(await s.prompt("prepare"));
    await c.record().finish("completed");
    await s.ended(first);
    const root = c.brainPath("");
    await rm(root, { recursive: true });
    if (replace) await mkdir(root);
    failed(await s.prompt("after-root-loss"), /mirror directory is missing or was replaced/);
    assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "uncommitted");
    if (!replace) await assert.rejects(realpath(root), { code: "ENOENT" });
  });
}

test("旧版 v2 brain 不能参与新镜像同步，已有租约也不会发旧 open 或扫描", { timeout: 12000 }, async (t) => {
  const c = await setup(t);
  const h = c.buildHand();
  const s = await h.open();
  const first = turnId(await s.prompt("prepare"));
  await s.started(first);
  c.initial.disconnect();
  const methods: string[] = [];
  c.pair((port) => ({ ...port, async request(method, params, signal, options) {
    methods.push(method);
    if (method === "mirror.verify") throw new ProtocolError("invalid");
    return port.request(method, params, signal, options);
  } }));
  await s.status.waitFor("connected");
  await c.record().finish("completed");
  assert.match((await s.ended(first)).error!.message, /Update Remote Hand on the brain/);
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "uncommitted");
  assert.ok(!methods.includes("mirror.open") && !methods.includes("mirror.manifest"));
  const fresh = await h.open(undefined, "second", path.join(c.cwd, ".claude"));
  failed(await fresh.prompt("new-mirror"), /Update Remote Hand on the brain/);
  assert.ok(!methods.includes("mirror.open"));
});

for (const deletedOnBrain of [false, true]) {
  test(`撤销清理无回执（brain ${deletedOnBrain ? "已删除" : "未收到"}）：重启后只在确认新建时重置基线`, { timeout: 12000 }, async (t) => {
    const cleanup = latch();
    let releases = 0, opens = 0;
    const c = await setup(t, { archiveInventory: true, handPort: (port) => ({ ...port, async request(method, params, signal, options) {
      if (method === "mirror.archive" && !(params as { probe?: boolean }).probe) {
        releases++;
        if (deletedOnBrain) await port.request(method, params, signal, options);
        cleanup.resolve();
        throw new ProtocolError("failure", "cleanup response not delivered");
      }
      const reply = await port.request(method, params, signal, options);
      if (method === "mirror.open" && (reply as { created: boolean }).created) opens++;
      return reply;
    } }) });
    const old = c.buildHand();
    const s = await old.open();
    const id = turnId(await s.prompt("before-revoke"));
    await writeFile(path.join(c.cwd, ".gitignore"), "local-only.txt\n");
    await writeFile(path.join(c.cwd, "local-only.txt"), "approved only in the current mirror");
    assert.equal((await handSync(await c.mcp(), "pull", ["local-only.txt"])).isError, false);
    assert.equal(await readFile(c.brainPath("local-only.txt"), "utf8"), "approved only in the current mirror");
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
    assert.equal(opens, deletedOnBrain ? 2 : 1);
    assert.equal(releases, 1, "重新授权不能补删旧镜像");
    await c.record().finish("completed");
    assert.equal((await reopened.ended(turn)).state, "completed");
    const [row] = JSON.parse(await readFile(path.join(c.handDir, "mirrors-v3.json"), "utf8")).mirrors;
    if (deletedOnBrain) {
      assert.equal(await awaitFile(path.join(c.cwd, "base")), "uncommitted");
      assert.equal(await awaitFile(c.brainPath("base")), "uncommitted");
      await assert.rejects(readFile(c.brainPath("local-only.txt")), { code: "ENOENT" });
      assert.equal((await baseline.load(mirrorId))!.included, undefined);
      assert.equal(row.archivePending, undefined);
      assert.equal(row.lease.generation, 2);
    } else {
      assert.equal(await readFile(c.brainPath("local-only.txt"), "utf8"), "approved only in the current mirror");
      await assert.rejects(readFile(path.join(c.cwd, "base")), { code: "ENOENT" });
      await assert.rejects(readFile(c.brainPath("base")), { code: "ENOENT" });
      assert.equal(row.archivePending, undefined);
      assert.equal(row.lease.generation, 1);
    }
  });
}

async function handSync(client: Client, op: "pull" | "push" | "status" | "diff", paths?: string[], force?: true) {
  const result = await client.callTool({ name: "hand_sync", arguments: { op, ...(paths && { paths }), ...(force && { force }) } });
  const [first] = result.content as { type: string; text: string }[];
  assert.equal(first.type, "text");
  return { text: first.text, isError: !!result.isError };
}

test("用 MCP 检查差异后只覆盖选中的 brain 文件，普通同步遇到冲突先停", { timeout: 15000 }, async (t) => {
  const file = "base";
  let race = false;
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    if (method === "mirror.apply" && race) {
      race = false;
      await writeFile(c.brainPath(file), "brain changed during force pull\n");
    }
    return port.request(method, params, signal, options);
  } }) });
  const s = await c.buildHand().open();
  const first = turnId(await s.prompt("compare"));
  await s.started(first);
  const handPath = path.join(c.cwd, file);
  await writeFile(handPath, "alpha\nhand edit\nomega\n");
  await writeFile(c.brainPath(file), "alpha\nbrain edit\nomega\n");
  await writeFile(path.join(c.cwd, "new-hand"), "");
  await writeFile(c.brainPath("new-brain"), "new brain text\n");
  await writeFile(c.brainPath("bin"), Buffer.from([0]));
  const client = await c.mcp();
  const spec = (await client.listTools()).tools.find(({ name }) => name === "hand_sync")!;
  assert.ok(JSON.stringify(spec.inputSchema).includes('"force"') && JSON.stringify(spec.inputSchema).includes('"diff"'));
  const before = await openBaselineStore(c.handDir).load(c.identity().mirrorId);
  const { text: status } = await handSync(client, "status");
  assert.match(status, /"base" \[hand: modified, brain: modified\]/);
  assert.match(status, /"new-brain" \[added\]/);
  const diff = await handSync(client, "diff", [file]);
  assert.equal(diff.isError, false, diff.text);
  assert.match(diff.text, /--- "hand\/base"\n\+\+\+ "brain\/base"\n@@ -1,3 \+1,3 @@\n alpha\n-hand edit\n\+brain edit\n omega/);
  assert.match((await handSync(client, "diff", ["new-brain"])).text, /--- \/dev\/null\n\+\+\+ "brain\/new-brain"[\s\S]+\+new brain text/);
  assert.match((await handSync(client, "diff", ["new-hand"])).text, /--- "hand\/new-hand"\n\+\+\+ \/dev\/null/);
  assert.equal((await handSync(client, "diff", ["bin"])).isError, true);
  assert.equal((await handSync(client, "diff", [file, "new-hand"])).isError, true);
  assert.deepEqual(await openBaselineStore(c.handDir).load(c.identity().mirrorId), before);
  assert.equal((await handSync(client, "pull")).isError, true);
  assert.equal((await handSync(client, "push")).isError, true);
  await assert.rejects(readFile(c.brainPath("new-hand")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(c.cwd, "new-brain")), { code: "ENOENT" });
  assert.equal((await handSync(client, "push", [file], true)).isError, true);
  assert.equal((await handSync(client, "pull", undefined, true)).isError, true);
  assert.equal((await handSync(client, "pull", ["new-hand"], true)).isError, true);

  race = true;
  assert.equal((await handSync(client, "pull", [file], true)).isError, true);
  assert.match(await readFile(c.brainPath(file), "utf8"), /changed during force pull/);
  const forced = await handSync(client, "pull", [file], true);
  assert.equal(forced.isError, false, forced.text);
  assert.match(forced.text, /Applied on brain \(1\): "base"/);
  assert.equal(await readFile(c.brainPath(file), "utf8"), await readFile(handPath, "utf8"));
  await assert.rejects(readFile(c.brainPath("new-hand")), { code: "ENOENT" });
  await rm(c.brainPath("bin"));
  await writeFile(c.brainPath(file), "merged by agent\n");
  assert.equal((await handSync(client, "push", [file])).isError, false);
  assert.equal(await readFile(handPath, "utf8"), "merged by agent\n");
  await c.record().finish("completed");
  await s.ended(first);
});

test("hand_sync 保留旧工具快照；显式纳入在 hand 重启后继续双向对账和 CAS", { timeout: 15000 }, async (t) => {
  const c = await setup(t);
  await writeFile(path.join(c.cwd, ".gitignore"), "generated/\n");
  await mkdir(path.join(c.cwd, "generated"));
  const generated = "generated/schema.ts";
  const handPath = (p: string) => path.join(c.cwd, p);
  await writeFile(handPath(generated), "generated by hand");
  await writeFile(handPath("generated/later.ts"), "outside explicit request");
  const initial = c.buildHand();
  const s = await initial.open();
  const first = turnId(await s.prompt("one"));
  const client = await c.mcp();
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === "hand_sync"));
  assert.match(c.record().opts.config.systemPrompt!, /Commands do not synchronize files/);
  assert.equal((await handSync(client, "pull")).isError, false);
  await assert.rejects(readFile(c.brainPath(generated)), { code: "ENOENT" });
  assert.equal((await handSync(client, "pull", [generated])).isError, false);
  assert.equal(await readFile(c.brainPath(generated), "utf8"), "generated by hand");
  await assert.rejects(readFile(c.brainPath("generated/later.ts")), { code: "ENOENT" });

  await c.record().finish("completed");
  await s.ended(first);
  const persistence = s.persistence();
  await initial.hand.dispose();
  const restarted = c.buildHand();
  const restored = await restarted.open(persistence);
  const second = turnId(await restored.prompt("two"));
  await writeFile(handPath(generated), "hand after restart");
  await writeFile(c.brainPath("base"), "brain scoped push");
  await writeFile(c.brainPath("other"), "brain pending");
  const status = await handSync(client, "status");
  assert.match(status.text, /Brain changes pending writeback \(2\): "base" \[modified\], "other" \[added\]/);
  assert.match(status.text, /Hand changes pending pull \(1\): "generated\/schema.ts" \[modified\]/);
  assert.match(status.text, /Additional included paths \(1\): "generated\/schema.ts"/);
  assert.equal((await handSync(client, "push", ["base"])).isError, false);
  assert.equal(await readFile(handPath("base"), "utf8"), "brain scoped push");
  await assert.rejects(readFile(handPath("other")), { code: "ENOENT" });
  assert.equal((await handSync(client, "pull")).isError, false);
  assert.equal(await readFile(c.brainPath(generated), "utf8"), "hand after restart");
  await writeFile(handPath(generated), "new hand version");
  await writeFile(c.brainPath(generated), "new brain version");
  const conflict = await handSync(client, "push", ["generated"]);
  assert.equal(conflict.isError, true);
  assert.match(conflict.text, /Conflicts \(1\): "generated\/schema.ts"/);
  assert.equal(await readFile(handPath(generated), "utf8"), "new hand version");
  assert.match((await handSync(client, "status")).text, /Conflicts \(1\)/);
  await writeFile(c.brainPath(generated), "new hand version");
  assert.equal((await handSync(client, "pull")).isError, false);
  // 删除并重新创建也使用这份纳入集；新建时还要过 hand 的 CAS。
  await rm(c.brainPath(generated));
  assert.equal((await handSync(client, "push", [generated])).isError, false);
  await assert.rejects(readFile(handPath(generated)), { code: "ENOENT" });
  await writeFile(c.brainPath(generated), "recreated by brain");
  assert.equal((await handSync(client, "push", [generated])).isError, false);
  assert.equal(await readFile(handPath(generated), "utf8"), "recreated by brain");
  await rm(handPath(generated));
  assert.equal((await handSync(client, "pull", ["generated"])).isError, false);
  await assert.rejects(readFile(c.brainPath(generated)), { code: "ENOENT" });
  await c.record().finish("completed");
  assert.equal((await restored.ended(second)).state, "completed");
  assert.equal(await readFile(handPath("other"), "utf8"), "brain pending");

  // 模拟老镜像保存的工具快照，重新挂 MCP 时不能加 hand_sync。
  const record = c.record();
  const tools = ["hand_read", "hand_glob", "hand_grep", "hand_bash", "hand_paseo", "hand_view"];
  const launch = await c.fake.openAgent(record.snapshot().cwd, {
    ...record.opts, metadata: { ...record.opts.metadata, "remote-hand.tools": tools },
  }, "resume");
  assert.ok(launch);
  assert.deepEqual((await (await c.mcp(launch)).listTools()).tools.map(({ name }) => name), tools);
});

test("hand_sync 显式目录只纳入有界的安全文本，报告未拉取项", { timeout: 15000 }, async (t) => {
  const c = await setup(t);
  await writeFile(path.join(c.cwd, ".gitignore"), "generated/\n");
  await mkdir(path.join(c.cwd, "generated", "nested", ".git"), { recursive: true });
  await writeFile(path.join(c.cwd, "generated", "nested", "secret"), "nested repo");
  await writeFile(path.join(c.cwd, "generated", "a.ts"), "safe");
  await writeFile(path.join(c.cwd, "generated", "binary"), Buffer.from([0]));
  await writeFile(path.join(c.cwd, "generated", "invalid"), Buffer.from([0x80]));
  await writeFile(path.join(c.cwd, "generated", "oversize"), "");
  await truncate(path.join(c.cwd, "generated", "oversize"), MIRROR_LIMITS.defaultTotalBytes + 1);
  if (process.platform !== "win32") await symlink("../../outside", path.join(c.cwd, "generated", "escape"));
  const s = await c.buildHand().open();
  const turn = turnId(await s.prompt("one"));
  const client = await c.mcp();
  const result = await handSync(client, "pull", ["generated", ".codex/config.toml"]);
  assert.equal(result.isError, true);
  for (const reason of ["binary", "exec_config", "size_limit", "submodule"]) assert.match(result.text, new RegExp(reason));
  assert.equal(await readFile(c.brainPath("generated/a.ts"), "utf8"), "safe");
  for (const p of ["generated/binary", "generated/invalid", "generated/oversize", "generated/nested", "generated/escape", ".codex/config.toml"])
    await assert.rejects(readFile(c.brainPath(p)), { code: "ENOENT" });
  const traversal = await handSync(client, "pull", ["../outside"]);
  assert.equal(traversal.isError, true);
  const gitConfig = await handSync(client, "pull", [".git/config"]);
  assert.equal(gitConfig.isError, true);
  assert.match((await handSync(client, "status")).text, /Additional included paths \(1\): "generated\/a.ts"/);
  await mkdir(path.join(c.cwd, "generated", "many"));
  for (let i = 0; i <= MIRROR_LIMITS.requestedEntries; i += 64) {
    await Promise.all(Array.from({ length: Math.min(64, MIRROR_LIMITS.requestedEntries + 1 - i) },
      (_, j) => writeFile(path.join(c.cwd, "generated", "many", String(i + j)), "")));
  }
  assert.match((await handSync(client, "pull", ["generated/many"])).text, /generated\/many.*entry_limit/);
  await assert.rejects(readFile(c.brainPath("generated/many/0")), { code: "ENOENT" });
  await c.record().finish("completed");
  await s.ended(turn);
});

test("hand_sync 串行等候轮末写回，父轮结束不会使同一会话失去权限", { timeout: 15000 }, async (t) => {
  const downloading = latch(), resume = latch();
  t.after(resume.resolve);
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    if (method === "mirror.download") { downloading.resolve(); await resume.promise; }
    return port.request(method, params, signal, options);
  } }) });
  const s = await c.buildHand().open();
  const turn = turnId(await s.prompt("one"));
  const client = await c.mcp();
  await writeFile(c.brainPath("base"), "last edit");
  await c.record().finish("completed");
  await downloading.promise;
  let answered = false;
  const status = handSync(client, "status").then((result) => { answered = true; return result; });
  await eventually(() => c.initial.opened.includes("mirror.sync"), "manual sync requested");
  assert.equal(answered, false);
  resume.resolve();
  assert.equal((await s.ended(turn)).state, "completed");
  assert.equal((await status).isError, false);
  assert.equal(await readFile(path.join(c.cwd, "base"), "utf8"), "last edit");
});

test("hand_sync 的拉取回执丢失时，查询原批次后才持久纳入忽略文件", { timeout: 15000 }, async (t) => {
  let loseReceipt = false, applied = 0;
  const c = await setup(t, { handPort: (port) => ({ ...port, async request(method, params, signal, options) {
    const reply = await port.request(method, params, signal, options);
    if (method === "mirror.apply") {
      applied++;
      if (loseReceipt) throw new ProtocolError("failure", "synthetic missing receipt");
    }
    return reply;
  } }) });
  const relative = "ignored.ts";
  await writeFile(path.join(c.cwd, ".gitignore"), relative + "\n");
  await writeFile(path.join(c.cwd, relative), "from hand");
  const s = await c.buildHand().open();
  const turn = turnId(await s.prompt("one"));
  const client = await c.mcp();
  const baseline = () => openBaselineStore(c.handDir).load(c.identity().mirrorId);
  const initial = applied;
  loseReceipt = true;
  assert.equal((await handSync(client, "pull", [relative])).isError, true);
  assert.equal(await readFile(c.brainPath(relative), "utf8"), "from hand");
  assert.equal((await baseline())!.included, undefined);
  const status = await handSync(client, "status");
  assert.match(status.text, /unconfirmed batch/);
  assert.match(status.text, /Additional included paths \(0\)/);
  loseReceipt = false;
  assert.equal((await handSync(client, "pull")).isError, false);
  assert.equal(applied, initial + 1);
  assert.deepEqual((await baseline())!.included, [relative]);
  await c.record().finish("completed");
  await s.ended(turn);
});

test("轮次写回清单截断展示，保留总数，下一轮不重复记账", { timeout: 12000 }, async (t) => {
  const c = await setup(t);
  const hand = c.buildHand();
  const s = await hand.open();
  const first = turnId(await s.prompt("one"));
  const count = MIRROR_LIMITS.writebackPaths + 3;
  const names = Array.from({ length: count }, (_, i) => `extra-${String(i).padStart(3, "0")}`);
  await Promise.all(names.map((name) => writeFile(c.brainPath(name), "mirror edit")));
  await c.record().finish("completed");
  assert.equal((await s.ended(first)).state, "completed");
  const page = writebacks.list.output.parse(await hand.mirrors.list(s.id));
  assert.deepEqual(page.turns[0].appliedFiles, { paths: names.slice(0, MIRROR_LIMITS.writebackPaths), total: count });
  assert.equal(await readFile(path.join(c.cwd, names.at(-1)!), "utf8"), "mirror edit");
  const second = turnId(await s.prompt("two"));
  await c.record().finish("completed");
  assert.equal((await s.ended(second)).state, "completed");
  assert.deepEqual((await hand.mirrors.list(s.id)).turns[0].appliedFiles, { paths: [], total: 0 });
});
