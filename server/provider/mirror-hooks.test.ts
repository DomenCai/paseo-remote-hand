import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { ProviderEventSchema, type ProviderEvent, type ProviderInput } from "@getpaseo/plugin/server/provider";
import { mirrorStreams, type MirrorCreate, type MirrorLease } from "../../shared/mirror.ts";
import { createBrainAgentService } from "../brain/index.ts";
import { Peer, type ConnectionPort } from "../protocol.ts";
import { mirrorError } from "../mirror/errors.ts";
import { legacyAgentCreate, legacyOwner, legacyToolCall } from "../legacy-wire-fixture.ts";
import { noopBrainSyncBarrier, noopHandSyncBarrier, type BrainSyncBarrier, type HandSyncBarrier } from "../mirror/barrier.ts";
import { remoteAgentRequests, type MirrorPromptRejection, type RemoteAgentPort, type RemoteAgentStream, type RemoteTurnEnd } from "../../shared/remote-agent.ts";
import type { ViewCache } from "../brain/view-cache.ts";
import { createHandProvider, type HandBrainDirectory } from "./index.ts";
import { eventually, fakePaseo, loopback, watchSessionConnection } from "./test-harness.ts";

const handAgentId = "hand-host-agent";

// 公共框架的挂载点：镜像会话在真实调用位置依次经过各个钩子；远程会话不经过它们，元数据也不变。

const allTools = ["hand-paseo", "hand-view"];

type WireFilter = (from: "hand" | "brain", frame: { type: string; id?: number; method?: string }) => boolean;
async function wiredPair(capabilities: { hand: string[]; brain: string[] }, forward: WireFilter): Promise<ReturnType<typeof loopback>> {
  const opened: RemoteAgentStream[] = [];
  const send = (from: "hand" | "brain", getPeer: () => Peer) => async (text: string) => {
    if (forward(from, JSON.parse(text))) queueMicrotask(() => getPeer().receive(text));
  };
  const left: Peer = new Peer(send("hand", () => right), () => queueMicrotask(() => right.close()), undefined, capabilities.hand);
  const right: Peer = new Peer(send("brain", () => left), () => queueMicrotask(() => left.close()), undefined, capabilities.brain);
  left.start();
  right.start();
  try {
    await Promise.all([left.ready, right.ready]);
    left.activate("hand");
    right.activate("brain");
    const track = (port: ConnectionPort): RemoteAgentPort => ({
      ...port, open(method, params, signal) { opened.push(method); return port.open(method, params, signal); },
    });
    return { hand: track(left.port!), brain: track(right.port!), opened, disconnect: () => left.close() };
  } catch (error) {
    left.close();
    right.close();
    throw error;
  }
}

async function setup(t: TestContext, options: {
  brainCapabilities: string[]; handCapabilities: string[];
  brainBarrier?: BrainSyncBarrier; handBarrier?: HandSyncBarrier; mode?: "remote" | "mirror";
  acp?: boolean; legacyWire?: boolean; viewCache?: ViewCache; maxConcurrentPerDevice?: number;
  wire?: WireFilter;
}) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "mirror-hooks-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "hand project");
  await mkdir(cwd);
  const fake = fakePaseo([], options.acp ? { "claude-sub": "acp" } : {});
  const service = createBrainAgentService({ paseoHome: path.join(dir, "brain"), cancelAgent: async () => {}, barrier: options.brainBarrier, viewCache: options.viewCache });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);
  const listeners = new Set<() => void>();
  const pairs: ReturnType<typeof loopback>[] = [];
  let port: RemoteAgentPort;
  async function connectPair(brainCapabilities = options.brainCapabilities) {
    const capabilities = { hand: options.handCapabilities, brain: brainCapabilities };
    const pair = options.wire ? await wiredPair(capabilities, options.wire) : loopback(capabilities);
    pairs.push(pair);
    const brain = pair.brain;
    service.attach({
      deviceId: "device-1", paseo: fake.api, port: !options.legacyWire ? brain : {
        ...brain, open(method, params, signal) {
          if (method === "tool.call") legacyToolCall.parse(params);
          return brain.open(method, params, signal);
        },
      },
      access: { providers: ["claude-sub"], allowDeviceModes: false, maxConcurrentPerDevice: options.maxConcurrentPerDevice ?? 2 },
    });
    const hand = pair.hand;
    port = !options.legacyWire ? hand : {
      ...hand, request(method, params, signal, requestOptions) {
        if (method === "agent.create") legacyAgentCreate.parse(params);
        return hand.request(method, params, signal, requestOptions);
      },
    };
    for (const listener of listeners) listener();
    return pair;
  }
  const pair = await connectPair();
  const directory: HandBrainDirectory = {
    listBrains: () => [{ id: "mini", allowedModels: null, port }],
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async readPolicy() { return { mode: "full" }; },
    async authorizeProject() {},
  };
  function buildProvider() {
    const hand = createHandProvider(directory, { barrier: options.handBarrier });
    t.after(hand.dispose);
    return hand;
  }
  const hand = buildProvider();
  t.after(() => { for (const pair of pairs) pair.disconnect(); });
  const registration = hand.registration("mini", "Mac mini", options.mode ?? "remote");
  const connectProvider = (reg = registration) => reg.connect({ versions: [1], capabilities: ["prompt.message", "permission", "session.persistence"] });
  const connection = await connectProvider();
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const get = <K extends ProviderEvent["type"]>(type: K, predicate: (event: Extract<ProviderEvent, { type: K }>) => boolean = () => true) =>
    events.find((event): event is Extract<ProviderEvent, { type: K }> =>
      event.type === type && predicate(event as Extract<ProviderEvent, { type: K }>));
  const open = (target = connection, persistence?: Extract<ProviderInput, { type: "session.open" }>["persistence"]) => target.send({
    type: "session.open", requestId: "open", sessionId: "s1", history: "skip", persistence,
    config: { cwd, model: "claude-sub/claude/sonnet", env: { PASEO_AGENT_ID: handAgentId }, mcpServers: {}, settings: {}, persist: true },
  });
  await open();
  await eventually(() => get("session.ready"), JSON.stringify(events));
  async function prompt(id: string, text: string) {
    await connection.send({ type: "session.prompt", sessionId: "s1", prompt: {
      clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] },
    } });
    return get("session.prompt_result", (event) => event.clientMessageId === id)!.result;
  }
  return { dir, cwd, fake, service, pair, registration, events, get, prompt, hand, open, buildProvider, connectProvider, connectPair };
}

async function mcpClient(t: TestContext, launch: PluginSessionOpenRequest) {
  const config = launch.mcpServers["remote-hand"];
  assert.ok(config.type === "http");
  const authorization = config.headers!.Authorization.replace(/\$\{([^}]+)\}/g, (_, key: string) => launch.env[key]);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: { Authorization: authorization } } }));
  t.after(() => client.close());
  return client;
}

function mirrorBrain(cwd: () => string): BrainSyncBarrier {
  const rejected = new Map<string, MirrorPromptRejection>();
  return {
    ...noopBrainSyncBarrier,
    async currentLease({ mirror }) { return { ...mirror, generation: 1 }; },
    async placeMirror() { return { cwd: cwd(), project: "repo", context: "Mirror" }; },
    async recordPromptRejection(key, error) { rejected.set(JSON.stringify(key), error); },
    async readPromptRejection(key) { return rejected.get(JSON.stringify(key)); },
  };
}

const mirrorHand: HandSyncBarrier = {
  ...noopHandSyncBarrier,
  async beforeCreate() { return { mirrorId: randomUUID(), generation: 1, summary }; },
  async beforePrompt({ mirror }) { return { lease: { ...mirror, generation: 1 } }; },
};

const ownerOf = (record: { opts: { metadata?: Record<string, unknown> } }) => record.opts.metadata!["remote-hand.session"] as Record<string, unknown>;

test("远程会话：不宣告新能力时元数据、工具集与旧版相同，钩子一个也不调用", { timeout: 10_000 }, async (t) => {
  const calls: string[] = [];
  const spy = <T extends object>(name: string, target: T) => new Proxy(target, {
    get: (object, key) => (...args: unknown[]) => { calls.push(`${name}.${String(key)}`); return (object as never)[key]?.call(object, ...args); },
  });
  const { fake, prompt, registration } = await setup(t, {
    brainCapabilities: [], handCapabilities: [], legacyWire: true,
    brainBarrier: spy("brain", {} as BrainSyncBarrier), handBarrier: spy("hand", {} as HandSyncBarrier),
  });
  assert.equal(registration.id, "remote-hand-mini");
  assert.equal((await prompt("m1", "hi")).type, "turn");
  const [record] = fake.records.values();
  assert.deepEqual(legacyOwner.parse(ownerOf(record)), ownerOf(record));
  assert.equal(record.opts.config.systemPrompt, remotePrompt(record.snapshot().metadata!, ""));
  const client = await mcpClient(t, record.launch!);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["hand_bash", "hand_edit", "hand_glob", "hand_grep", "hand_read", "hand_write"]);
  const result = await client.callTool({ name: "hand_glob", arguments: { pattern: "*" } });
  assert.equal(result.isError, false);
  assert.deepEqual(calls, []);
});

test("远程会话：hand 宣告新能力时工具集在创建时固定写入元数据和 system prompt", { timeout: 10_000 }, async (t) => {
  const { fake, prompt } = await setup(t, { brainCapabilities: [], handCapabilities: allTools });
  await prompt("m1", "hi");
  const [record] = fake.records.values();
  const expected = ["hand_read", "hand_write", "hand_edit", "hand_glob", "hand_grep", "hand_bash", "hand_paseo", "hand_view"];
  assert.deepEqual(legacyOwner.parse(ownerOf(record)), ownerOf(record));
  assert.deepEqual(record.opts.metadata!["remote-hand.tools"], expected);
  assert.match(record.opts.config.systemPrompt ?? "", /hand_bash, hand_paseo, hand_view\./);
  const client = await mcpClient(t, record.launch!);
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), expected);
});

const remotePrompt = (metadata: Record<string, unknown>, suffix: string) => {
  const { handPlatform, handCwd } = legacyOwner.parse(metadata["remote-hand.session"]);
  return `The project is on the user's hand computer (${handPlatform}). The absolute project path is ${JSON.stringify(handCwd)}.\n` +
    "Your current working directory on the brain is an empty placeholder. It does not contain the project.\n" +
    "Use only these tools from the remote-hand MCP server for project file and command operations: hand_read, hand_write, hand_edit, hand_glob, hand_grep, hand_bash. " +
    "Match these tool names even if your provider adds a server prefix or exposes them through a tool runner. Use the hand computer's absolute paths and shell syntax. If the hand disconnects or a tool result is unknown, do not retry a write, edit or command automatically." + suffix;
};

const summary = {
  textFiles: 1, textBytes: 1, skipped: {},
  git: { branch: "main", head: "a".repeat(40), changedPaths: 0, at: "2026-12-09T00:00:00.000Z" },
};

test("镜像会话：各钩子在真实位置按顺序调用，工具集去掉写工具，写回出错时这一轮报失败", { timeout: 10_000 }, async (t) => {
  const calls: string[] = [];
  const mirror: MirrorCreate = { mirrorId: randomUUID(), generation: 3, summary };
  let mirrorRoot = "";
  const brainBarrier: BrainSyncBarrier = {
    ...noopBrainSyncBarrier,
    async currentLease({ mirror: identity }) { return { ...identity, generation: mirror.generation }; },
    async placeMirror(owner) {
      calls.push(`brain.placeMirror:${owner.summary ? "summary" : "-"}`);
      return { cwd: mirrorRoot, project: "hand project", context: "MIRROR CONTEXT" };
    },
    async beforeHandCommand({ tool }) { calls.push(`brain.beforeHandCommand:${tool}`); return undefined; },
    async afterHandCommand({ tool, result }) { calls.push(`brain.afterHandCommand:${tool}:${result.isError}`); return { appendText: "pulled 0 files" }; },
  };
  const handBarrier: HandSyncBarrier = {
    ...noopHandSyncBarrier,
    async beforeCreate({ cwd }) { calls.push(`hand.beforeCreate:${path.basename(cwd)}`); return mirror; },
    async beforePrompt({ mirror: identity, clientMessageId, firstTurn, intent }) {
      calls.push(`hand.beforePrompt:${clientMessageId}:${firstTurn}:${intent.type}`);
      return { lease: { ...identity, generation: mirror.generation }, prependText: "NOTE" };
    },
    async afterPrompt({ clientMessageId, receipt }) { calls.push(`hand.afterPrompt:${clientMessageId}:${receipt.type === "turn" ? receipt.turnId : "-"}`); },
    async beforeTurnEnd({ ending: { turnId, state } }) {
      calls.push(`hand.beforeTurnEnd:${turnId}:${state}`);
      return { error: { message: "模型已经完成，不要重跑，先处理写回。", code: "mirror.conflict" } };
    },
  };
  const ctx = await setup(t, {
    brainCapabilities: ["mirror-v1"], handCapabilities: allTools, brainBarrier, handBarrier, mode: "mirror",
  });
  mirrorRoot = path.join(ctx.dir, "mirror-root");
  assert.equal(ctx.registration.id, "remote-hand-mini-mirror");
  assert.equal((await ctx.prompt("m1", "hello")).type, "turn");
  const [record] = ctx.fake.records.values();
  assert.deepEqual(ownerOf(record).mode, "mirror");
  assert.deepEqual(ownerOf(record).mirror, { mirrorId: mirror.mirrorId });
  const prompt = record.opts.config.systemPrompt ?? "";
  assert.match(prompt, /^MIRROR CONTEXT\nUse native tools such as Read, Edit, and Grep/);
  assert.match(prompt, /hand_read, hand_glob, hand_grep, hand_bash, hand_paseo, hand_view\./);
  assert.doesNotMatch(prompt, /Use only these tools/);
  const row = (record.handle.timeline as unknown as { refetch: () => Promise<{ entries: { item: { type: string; text?: string } }[] }> });
  const [message] = (await row.refetch()).entries;
  assert.equal(message.item.text, "NOTE\n\nhello");
  const persisted = ctx.get("session.persistence")!.persistence.data as Record<string, unknown>;
  assert.equal(persisted.mode, "mirror");
  assert.deepEqual(persisted.mirror, { mirrorId: mirror.mirrorId });

  const client = await mcpClient(t, record.launch!);
  const names = (await client.listTools()).tools.map(({ name }) => name);
  assert.deepEqual(names, ["hand_read", "hand_glob", "hand_grep", "hand_bash", "hand_paseo", "hand_view"]);
  const bash = await client.callTool({ name: "hand_bash", arguments: { command: process.platform === "win32" ? "Write-Output ran" : "printf ran" } });
  assert.match((bash.content as { text: string }[])[0].text, /ran[\s\S]*\n\npulled 0 files$/);
  await client.callTool({ name: "hand_glob", arguments: { pattern: "*" } });
  // 即使 brain 绕过 MCP 直接发起，hand 也拒绝镜像会话里的写工具。
  const rejected = [];
  for await (const event of ctx.pair.brain.open("tool.call", {
    agentId: record.handle.id, name: "hand_write", input: { path: path.join(ctx.cwd, "x"), content: "x" },
  })) rejected.push(event);
  assert.deepEqual(rejected, [{ type: "result", text: "hand_write is not available in this hand session.", isError: true }]);

  record.finish("completed");
  const ended = await eventually(() => ctx.get("session.turn", ({ state }) => state !== "started"), JSON.stringify(ctx.events));
  assert.equal(ended.state, "failed");
  assert.match(ended.error?.message ?? "", /不要重跑/);
  assert.deepEqual(calls, [
    "hand.beforeCreate:hand project",
    "brain.placeMirror:summary",
    "brain.placeMirror:-", // 创建 agent 时 openHook 核对工作目录
    "hand.beforePrompt:m1:true:start",
    "hand.afterPrompt:m1:turn-1",
    "brain.beforeHandCommand:hand_bash",
    "brain.afterHandCommand:hand_bash:false",
    "hand.beforeTurnEnd:turn-1:completed",
  ]);
});

test("镜像会话：brain 没宣告 mirror-v1 时在同步之前就报错，不降级成远程模式", { timeout: 10_000 }, async (t) => {
  let created = false;
  const ctx = await setup(t, {
    brainCapabilities: [], handCapabilities: [], mode: "mirror",
    handBarrier: { ...noopHandSyncBarrier, async beforeCreate() { created = true; return undefined; } },
  });
  const result = await ctx.prompt("m1", "hello");
  assert.equal(result.type, "failed");
  assert.match(result.type === "failed" ? result.error.message : "", /^mirror\.unsupported: /);
  assert.equal(created, false);
  assert.equal(ctx.fake.records.size, 0);
});

test("镜像会话：默认钩子下 hand 报不支持；brain 默认拒绝 mirror 的 agent.create", { timeout: 10_000 }, async (t) => {
  const ctx = await setup(t, { brainCapabilities: ["mirror-v1"], handCapabilities: [], mode: "mirror" });
  const result = await ctx.prompt("m1", "hello");
  assert.match(result.type === "failed" ? result.error.message : "", /^mirror\.unsupported: Mirror sessions are not available/);
  await assert.rejects(ctx.pair.hand.request("agent.create", {
    provider: "claude-sub", model: "claude/sonnet", handCwd: ctx.cwd, handPlatform: process.platform,
    mode: "mirror", mirror: { mirrorId: randomUUID(), generation: 1, summary },
  }), /mirror\.unsupported/);
  assert.equal(ctx.fake.records.size, 0);
});

test("镜像会话：第二轮重拿锁后，同一个 MCP 使用新代次，迟到请求被拒", { timeout: 10_000 }, async (t) => {
  const mirrorId = randomUUID();
  let generation = 0;
  let held = false;
  let firstLease: { mirrorId: string; generation: number } | undefined;
  let mirrorRoot = "";
  const handBarrier: HandSyncBarrier = {
    ...noopHandSyncBarrier,
    async beforeCreate() { held = true; return { mirrorId, generation: ++generation, summary }; },
    async beforePrompt({ firstTurn, mirror }) {
      if (!firstTurn) { assert.equal(held, false); held = true; generation++; }
      return { lease: { ...mirror, generation } };
    },
    async beforeTurnEnd() { held = false; return undefined; },
  };
  const brainBarrier: BrainSyncBarrier = {
    ...noopBrainSyncBarrier,
    async placeMirror() { return { cwd: mirrorRoot, project: "repo", context: "Mirror" }; },
    async currentLease({ mirror }) { return { ...mirror, generation }; },
    async beforeHandCommand({ agentId, mirror, port, signal }) {
      firstLease ??= mirror;
      const params = mirrorStreams["mirror.sync"].input.parse({ ...mirror, agentId, reason: "before_command", direction: "push" });
      for await (const raw of port.open("mirror.sync", params, signal)) {
        const event = mirrorStreams["mirror.sync"].event.parse(raw);
        if (event.type === "result" && event.report.error) return { error: event.report.error.detail };
      }
      return undefined;
    },
  };
  const ctx = await setup(t, { mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"], handBarrier, brainBarrier });
  mirrorRoot = path.join(ctx.dir, "mirror");
  t.after(ctx.pair.hand.handle("mirror.sync", async function* (params) {
    const lease = mirrorStreams["mirror.sync"].input.parse(params);
    const current = held && lease.mirrorId === mirrorId && lease.generation === generation;
    yield { type: "result", report: {
      status: current ? "written_back" : "failed", conflicts: [], notWrittenBack: [],
      ...(!current && { error: { code: "stale_generation", detail: "Lease is no longer current." } }),
    } };
  }));
  assert.equal((await ctx.prompt("m1", "one")).type, "turn");
  const [record] = ctx.fake.records.values();
  const client = await mcpClient(t, record.launch!);
  const run = () => client.callTool({ name: "hand_bash", arguments: { command: process.platform === "win32" ? "Write-Output ran" : "printf ran" } });
  assert.equal((await run()).isError, false);
  assert.equal(firstLease?.generation, 1);
  record.finish("completed");
  await eventually(() => ctx.get("session.turn", ({ state }) => state === "completed"), "first turn settled");
  assert.equal(held, false);
  assert.equal((await ctx.prompt("m2", "two")).type, "turn");
  assert.equal(generation, 2);
  const delayed = ctx.pair.brain.open("mirror.sync", { ...firstLease!, agentId: record.handle.id, reason: "before_command", direction: "push" });
  let delayedCode: string | undefined;
  for await (const raw of delayed) {
    const event = mirrorStreams["mirror.sync"].event.parse(raw);
    if (event.type === "result") delayedCode = event.report.error?.code;
  }
  assert.equal(delayedCode, "stale_generation");
  assert.equal((await run()).isError, false);
});

test("镜像会话：在线写回失败后重订阅，从待写回记录补推而不等结束事件重放", { timeout: 10_000 }, async (t) => {
  let pending: RemoteTurnEnd | undefined;
  let recovering = false;
  let releaseRecovery!: () => void;
  const allowRecovery = new Promise<void>((resolve) => { releaseRecovery = resolve; });
  t.after(releaseRecovery);
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"],
    brainBarrier: mirrorBrain(() => ctx.dir),
    handBarrier: {
      ...mirrorHand,
      async beforeTurnEnd({ ending }) { pending = ending; throw new Error("retry on this relay"); },
      async recover() {
        if (!pending) return [];
        const saved = pending;
        recovering = true;
        await allowRecovery;
        pending = undefined;
        return [saved];
      },
    },
  });
  const status = watchSessionConnection(ctx.hand, ctx.fake.api, handAgentId);
  t.after(status.close);
  assert.equal((await ctx.prompt("m1", "hi")).type, "turn");
  const [record] = ctx.fake.records.values();
  await status.waitFor("connected");
  record.finish("completed");
  await status.waitFor("reconnecting");
  await eventually(() => recovering, "ready received, writeback recovery still in progress");
  assert.equal(status.latest()?.status, "reconnecting");
  assert.equal(ctx.get("session.turn", (event) => event.state === "completed"), undefined);
  releaseRecovery();
  await status.waitFor("connected");
  assert.ok(ctx.get("session.turn", (event) => event.state === "completed"));
  assert.equal(ctx.pair.hand.signal.aborted, false);
  assert.equal(ctx.pair.opened.filter((method) => method === "agent.events").length, 2);
});

test("镜像会话：重启后遇到降级端不订阅；支持镜像的端口回来才从磁盘续接", { timeout: 10_000 }, async (t) => {
  let calls = 0;
  let wrotePending = false;
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"],
    brainBarrier: mirrorBrain(() => ctx.dir),
    handBarrier: {
      ...mirrorHand,
      async beforeTurnEnd({ ending }) {
        await writeFile(path.join(ctx.dir, "pending.json"), JSON.stringify(ending));
        wrotePending = true;
        throw new Error("writeback interrupted");
      },
      async recover() {
        calls++;
        const pending = await readFile(path.join(ctx.dir, "pending.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!pending) return [];
        await rm(path.join(ctx.dir, "pending.json"));
        return [JSON.parse(pending) as RemoteTurnEnd];
      },
    },
  });
  assert.equal((await ctx.prompt("m1", "hi")).type, "turn");
  const [record] = ctx.fake.records.values();
  await eventually(() => ctx.get("session.turn", (event) => event.state === "started"), "turn started");
  const persistence = ctx.get("session.persistence")!.persistence;
  record.finish("completed");
  await eventually(() => wrotePending, "pending ending persisted");
  await ctx.hand.dispose(); // 丢掉 activeTurn、游标和内存中的结束记录。
  const downgrade = await ctx.connectPair([]);
  const restarted = ctx.buildProvider();
  const connection = await ctx.connectProvider(restarted.registration("mini", "Mini", "mirror"));
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const before = calls;
  await ctx.open(connection, persistence);
  const status = watchSessionConnection(restarted, ctx.fake.api, handAgentId);
  t.after(status.close);
  assert.equal(status.latest()?.status, "disconnected");
  assert.equal(downgrade.opened.length, 0);
  const warnings = () => events.flatMap((event) => event.type === "session.notice" ? [event.notice] : []);
  assert.deepEqual(warnings().map(({ id }) => id), ["mirror.unsupported"]);
  assert.match(warnings()[0].description!, /升级 Brain.*待写回内容仍保留/);
  const stillUnsupported = await ctx.connectPair([]);
  assert.equal(stillUnsupported.opened.length, 0);
  assert.deepEqual(warnings().map(({ id }) => id), ["mirror.unsupported"]);
  assert.equal(calls, before);
  await readFile(path.join(ctx.dir, "pending.json"));
  const upgraded = await ctx.connectPair();
  await status.waitFor("connected");
  assert.ok(events.some((event) => event.type === "session.turn" && event.turnId === "turn-1" && event.state === "completed"));
  assert.deepEqual(upgraded.opened, ["agent.events"]);
  assert.equal(calls, before + 1);
  const laterDowngrade = await ctx.connectPair([]);
  assert.equal(laterDowngrade.opened.length, 0);
  assert.equal(status.latest()?.status, "disconnected");
  assert.deepEqual(warnings().map(({ id }) => id), ["mirror.unsupported", "mirror.unsupported"]);
});

test("ACP 首条提示按模式生成，远程前缀逐字不变", { timeout: 10_000 }, async (t) => {
  for (const mode of ["remote", "mirror"] as const) {
    const ctx = await setup(t, {
      acp: true, mode, brainCapabilities: ["mirror-v1"], handCapabilities: [],
      brainBarrier: mirrorBrain(() => ctx.dir),
      handBarrier: mirrorHand,
    });
    assert.equal((await ctx.prompt("m1", "hi")).type, "turn");
    const [record] = ctx.fake.records.values();
    assert.equal(record.opts.config.systemPrompt, undefined);
    const row = (await record.handle.timeline.refetch({ direction: "tail", limit: 1 })).entries[0].item;
    assert.equal(row.type, "user_message");
    if (mode === "remote") assert.equal(row.text, remotePrompt(record.snapshot().metadata!, "\n\nUser request:\nhi"));
    else {
      assert.match(row.text, /^Mirror\nUse native tools such as Read, Edit, and Grep/);
      assert.doesNotMatch(row.text, /Use only these tools/);
      assert.match(row.text, /\n\nUser request:\nhi$/);
    }
  }
});

test("建镜像 agent 前核对代次，旧租约不会触及 workspace", { timeout: 10_000 }, async (t) => {
  let placements = 0;
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"],
    brainBarrier: {
      ...mirrorBrain(() => ctx.dir),
      async currentLease({ mirror, deviceId }) { assert.equal(deviceId, "device-1"); return { ...mirror, generation: 2 }; },
      async placeMirror() { placements++; return { cwd: ctx.dir, project: "repo", context: "Mirror" }; },
    },
  });
  const create = {
    provider: "claude-sub", model: "claude/sonnet", handCwd: ctx.cwd, handPlatform: process.platform, mode: "mirror",
    mirror: { mirrorId: randomUUID(), generation: 1, summary },
  };
  await assert.rejects(ctx.pair.hand.request("agent.create", create), /mirror\.stale_generation/);
  assert.equal(placements, 0);
  assert.equal(ctx.fake.titles.size, 0);
  assert.equal(ctx.fake.records.size, 0);
  await ctx.pair.hand.request("agent.create", { ...create, mirror: { ...create.mirror, generation: 2 } });
  assert.deepEqual(ownerOf([...ctx.fake.records.values()][0]).mirror, { mirrorId: create.mirror.mirrorId });
});

test("镜像追加使用 steer，跨过轮界时按实际受理的轮次记录",  { timeout: 10_000 }, async (t) => {
  const intents: unknown[] = [];
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"], brainBarrier: mirrorBrain(() => ctx.dir),
    handBarrier: {
      ...mirrorHand,
      async beforePrompt(context) { intents.push(context.intent); return mirrorHand.beforePrompt(context); },
    },
  });
  assert.equal((await ctx.prompt("m1", "one")).type, "turn");
  const [record] = ctx.fake.records.values();
  await eventually(() => ctx.get("session.turn", ({ state }) => state === "started"), "turn started");
  const params = { agentId: record.handle.id, clientMessageId: "outside", text: "must not send" };
  await assert.rejects(ctx.pair.hand.request("agent.prompt", params), /does not match the session mode/);
  assert.deepEqual(await ctx.prompt("m2", "still running"), { type: "turn", turnId: "turn-1" });
  await record.finish("completed", { silent: true }); // 宿主已空闲，hand 还没收到终态。
  assert.deepEqual(await ctx.prompt("m3", "arrived across the boundary"), { type: "turn", turnId: "turn-2" });
  assert.deepEqual(intents, [{ type: "start" }, { type: "append", turnId: "turn-1" }, { type: "append", turnId: "turn-1" }]);
  assert.equal(record.snapshot().activeTurn?.turnId, "turn-2");
  assert.equal((await record.handle.timeline.refetch({ direction: "tail", limit: 10 })).entries.length, 3);
});

test("ready 没有轮次终态证据时不启动写回，也不报告已完成", { timeout: 10_000 }, async (t) => {
  let recoveryEvidence: RemoteTurnEnd | undefined;
  const observations: Array<string | null> = [];
  let writebacks = 0;
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"], brainBarrier: mirrorBrain(() => ctx.dir),
    handBarrier: {
      ...mirrorHand,
      async recover({ activeTurnId }) { observations.push(activeTurnId); return recoveryEvidence ? [recoveryEvidence] : []; },
      async beforeTurnEnd() { writebacks++; return undefined; },
    },
  });
  assert.equal((await ctx.prompt("m1", "hi")).type, "turn");
  const [record] = ctx.fake.records.values();
  await eventually(() => ctx.get("session.turn", ({ state }) => state === "started"), "turn started");
  ctx.pair.disconnect();
  record.finish("completed", { silent: true });
  const resume = await ctx.connectPair();
  const status = watchSessionConnection(ctx.hand, ctx.fake.api, handAgentId);
  t.after(status.close);
  await status.waitFor("connected");
  assert.equal(observations.at(-1), null);
  assert.equal(ctx.get("session.turn", ({ state }) => state !== "started"), undefined);
  assert.equal(writebacks, 0);
  recoveryEvidence = { type: "turn", turnId: "turn-1", state: "canceled" };
  resume.disconnect();
  await ctx.connectPair();
  const ended = await eventually(() => ctx.get("session.turn", ({ state }) => state !== "started"), "confirmed terminal event");
  assert.equal(ended.state, "canceled");
  assert.equal(writebacks, 0);
});

test("并发上限拒绝送达日志；真正调用宿主后没拿到回执才走未知恢复", { timeout: 10_000 }, async (t) => {
  const journal = new Set<string>();
  const receipts = new Map<string, string>();
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"], maxConcurrentPerDevice: 1,
    brainBarrier: mirrorBrain(() => ctx.dir),
    handBarrier: {
      ...mirrorHand,
      async beforePrompt(context) { journal.add(context.clientMessageId); return mirrorHand.beforePrompt(context); },
      async afterPrompt({ clientMessageId, receipt }) { journal.delete(clientMessageId); receipts.set(clientMessageId, receipt.type); },
    },
  });
  assert.equal((await ctx.prompt("m1", "normal")).type, "turn");
  const [record] = ctx.fake.records.values();
  record.finish("completed");
  await eventually(() => ctx.get("session.turn", ({ state }) => state === "completed"), "first turn ended");
  const other = await ctx.pair.hand.request("agent.create", { provider: "claude-sub", model: "claude/sonnet", handCwd: ctx.cwd, handPlatform: process.platform });
  assert.ok(other && typeof other === "object" && !Array.isArray(other) && typeof other.agentId === "string");
  await ctx.pair.hand.request("agent.prompt", { agentId: other.agentId, clientMessageId: "other", text: "occupy one slot" });
  const refused = await ctx.prompt("m2", "refused");
  assert.equal(refused.type, "failed");
  assert.match(refused.error.message, /already has 1 running session/);
  assert.equal(receipts.get("m2"), "rejected");
  assert.equal(journal.has("m2"), false);
  assert.equal(ctx.pair.opened.filter((method) => method === "agent.events").length, 1);
  ctx.fake.records.get(other.agentId)!.finish("completed");
  const send = record.handle.send;
  record.handle.send = async (...args) => { await send(...args); throw new Error("lost SDK receipt"); };
  const uncertain = await ctx.prompt("m3", "accepted but no receipt");
  assert.equal(uncertain.type, "failed");
  assert.match(uncertain.error.message, /结果未知/);
  assert.equal(receipts.has("m3"), false);
  assert.equal(journal.has("m3"), true);
  await eventually(() => ctx.pair.opened.filter((method) => method === "agent.events").length === 2, "resubscribed without resending");
  assert.equal((await record.handle.timeline.refetch({ direction: "tail", limit: 10 })).entries.length, 2);
});

test("开新轮核对会话绑定和当前租约：串镜像、过期或释放均不能调用宿主", { timeout: 10_000 }, async (t) => {
  let generation = 1;
  let released = false;
  let prepared: MirrorLease | undefined;
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"],
    brainBarrier: {
      ...mirrorBrain(() => ctx.dir),
      async currentLease({ mirror }) {
        if (released) throw mirrorError("not_found", "The mirror was released.");
        return { ...mirror, generation };
      },
    },
    handBarrier: { ...mirrorHand, async beforePrompt({ mirror }) { return { lease: prepared ?? { ...mirror, generation } }; } },
  });
  assert.equal((await ctx.prompt("m1", "normal")).type, "turn");
  const [record] = ctx.fake.records.values();
  const identity = ownerOf(record).mirror as { mirrorId: string };
  record.finish("completed");
  await eventually(() => ctx.get("session.turn", ({ state }) => state === "completed"), "first turn ended");
  prepared = { mirrorId: randomUUID(), generation: 1 };
  const wrong = await ctx.prompt("m2", "foreign mirror");
  assert.equal(wrong.type, "failed");
  assert.match(wrong.error.message, /does not belong to this mirror session/);
  generation = 2;
  prepared = { ...identity, generation: 1 };
  const stale = await ctx.prompt("m3", "old lease");
  assert.equal(stale.type, "failed");
  assert.match(stale.error.message, /^mirror\.stale_generation:/);
  released = true;
  prepared = { ...identity, generation: 2 };
  const missing = await ctx.prompt("m4", "released mirror");
  assert.equal(missing.type, "failed");
  assert.match(missing.error.message, /^mirror\.not_found:/);
  assert.equal((await record.handle.timeline.refetch({ direction: "tail", limit: 10 })).entries.length, 1);
  released = false;
  generation = 3;
  prepared = undefined;
  assert.equal((await ctx.prompt("m5", "new lease")).type, "turn");
});

test("真实协议：超限镜像提示未发帧，关闭本地意图而不重订阅", { timeout: 10_000 }, async (t) => {
  let requests = 0;
  const journal = new Set<string>();
  const cleared = new Map<string, string>();
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"],
    brainBarrier: mirrorBrain(() => ctx.dir),
    handBarrier: {
      ...mirrorHand,
      async beforePrompt(context) { journal.add(context.clientMessageId); return mirrorHand.beforePrompt(context); },
      async afterPrompt({ clientMessageId, receipt }) { journal.delete(clientMessageId); cleared.set(clientMessageId, receipt.type); },
    },
    wire(from, frame) { if (from === "hand" && frame.method === "mirror.prompt") requests++; return true; },
  });
  const refused = await ctx.prompt("oversized", "中".repeat(60_000));
  assert.equal(refused.type, "failed");
  assert.match(refused.error.message, /单帧上限，未发送/);
  assert.equal(cleared.get("oversized"), "not_sent");
  assert.equal(journal.size, 0);
  assert.equal(requests, 0);
  await eventually(() => ctx.pair.opened.includes("agent.events"), "initial event subscription");
  assert.equal(ctx.pair.opened.filter((method) => method === "agent.events").length, 1);
});

test("真实协议：拒绝回执丢失后按 clientMessageId 查回原错误，不重新发送", { timeout: 10_000 }, async (t) => {
  let dropNext = false;
  let responseId: number | undefined;
  let sent = 0;
  let rejected: MirrorPromptRejection | undefined;
  const pending = new Set<string>();
  const ctx = await setup(t, {
    mode: "mirror", brainCapabilities: ["mirror-v1"], handCapabilities: ["mirror-v1"],
    brainBarrier: {
      ...mirrorBrain(() => ctx.dir),
      async recordPromptRejection(key, error) {
        await writeFile(path.join(ctx.dir, "rejection.json"), JSON.stringify({ key, error }));
      },
      async readPromptRejection(key) {
        const saved = await readFile(path.join(ctx.dir, "rejection.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!saved) return undefined;
        const receipt = JSON.parse(saved);
        return JSON.stringify(receipt.key) === JSON.stringify(key) ? receipt.error : undefined;
      },
    },
    handBarrier: {
      ...mirrorHand,
      async beforePrompt({ mirror, clientMessageId }) {
        pending.add(clientMessageId);
        return { lease: { ...mirror, generation: clientMessageId === "lost" ? 2 : 1 } };
      },
      async afterPrompt({ clientMessageId }) { pending.delete(clientMessageId); },
      async recover(context) {
        if (!pending.has("lost")) return [];
        const status = await context.port.request("mirror.turn-status", { agentId: context.agentId, clientMessageId: "lost" });
        const result = remoteAgentRequests["mirror.turn-status"].output.parse(status);
        if (result.state === "rejected") { rejected = result.error; pending.delete("lost"); }
        return [];
      },
    },
    wire(from, frame) {
      if (from === "hand" && frame.method === "mirror.prompt") {
        sent++;
        if (dropNext) responseId = frame.id;
      }
      if (dropNext && from === "brain" && frame.id === responseId && frame.type === "response") {
        dropNext = false;
        queueMicrotask(ctx.pair.disconnect);
        return false;
      }
      return true;
    },
  });
  assert.equal((await ctx.prompt("first", "ok")).type, "turn");
  const [record] = ctx.fake.records.values();
  record.finish("completed");
  await eventually(() => ctx.get("session.turn", ({ state }) => state === "completed"), "first turn ended");
  dropNext = true;
  const lost = await ctx.prompt("lost", "stale lease");
  assert.equal(lost.type, "failed");
  assert.match(lost.error.message, /结果未知/);
  assert.equal(pending.has("lost"), true);
  await ctx.connectPair();
  await eventually(() => rejected, "rejection recovered on new link");
  assert.match(rejected!.message, /^mirror\.stale_generation:/);
  assert.equal(pending.size, 0);
  assert.equal(sent, 2);
  assert.equal((await record.handle.timeline.refetch({ direction: "tail", limit: 10 })).entries.length, 1);
});

test("设备撤销只清理该设备的图片缓存，不因普通换线清理", { timeout: 10_000 }, async (t) => {
  const cleared: Array<string | undefined> = [];
  const ctx = await setup(t, {
    brainCapabilities: [], handCapabilities: [],
    viewCache: { known: () => [], get: () => undefined, put() {}, clear(deviceId) { cleared.push(deviceId); } },
  });
  await ctx.connectPair();
  assert.deepEqual(cleared, []);
  ctx.service.revokeDevice("device-1");
  assert.deepEqual(cleared, ["device-1"]);
});
