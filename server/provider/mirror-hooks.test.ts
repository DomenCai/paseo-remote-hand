import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { MirrorCreate } from "../../shared/mirror.ts";
import { createBrainAgentService } from "../brain/index.ts";
import type { BrainSyncBarrier, HandSyncBarrier } from "../mirror/barrier.ts";
import { createHandProvider, type HandBrainDirectory } from "./index.ts";
import { eventually, fakePaseo, loopback } from "./test-harness.ts";

// 公共框架的挂载点：镜像会话在真实调用位置依次经过各个钩子；远程会话不经过它们，元数据也不变。

const allTools = ["hand-paseo", "hand-view"];

async function setup(t: TestContext, options: {
  brainCapabilities: string[]; handCapabilities: string[];
  brainBarrier?: BrainSyncBarrier; handBarrier?: HandSyncBarrier; mode?: "remote" | "mirror";
}) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "mirror-hooks-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "hand project");
  await mkdir(cwd);
  const fake = fakePaseo();
  const service = createBrainAgentService({ paseoHome: path.join(dir, "brain"), cancelAgent: async () => {}, barrier: options.brainBarrier });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);
  const pair = loopback({ hand: options.handCapabilities, brain: options.brainCapabilities });
  service.attach({
    deviceId: "device-1", paseo: fake.api, port: pair.brain,
    access: { providers: ["claude-sub"], allowDeviceModes: false, maxConcurrentPerDevice: 2 },
  });
  const directory: HandBrainDirectory = {
    listBrains: () => [{ id: "mini", allowedModels: null, port: pair.hand }],
    subscribe: () => () => {},
    async readPolicy() { return { mode: "full" }; },
    async authorizeProject() {},
  };
  const hand = createHandProvider(directory, { barrier: options.handBarrier });
  t.after(async () => { pair.disconnect(); await hand.dispose(); });
  const registration = hand.registration("mini", "Mac mini", options.mode ?? "remote");
  const connection = await registration.connect({ versions: [1], capabilities: ["prompt.message", "permission", "session.persistence"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const get = <K extends ProviderEvent["type"]>(type: K, predicate: (event: Extract<ProviderEvent, { type: K }>) => boolean = () => true) =>
    events.find((event): event is Extract<ProviderEvent, { type: K }> =>
      event.type === type && predicate(event as Extract<ProviderEvent, { type: K }>));
  await connection.send({
    type: "session.open", requestId: "open", sessionId: "s1", history: "skip",
    config: { cwd, model: "claude-sub/claude/sonnet", env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  await eventually(() => get("session.ready"), JSON.stringify(events));
  async function prompt(id: string, text: string) {
    await connection.send({ type: "session.prompt", sessionId: "s1", prompt: {
      clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] },
    } });
    return get("session.prompt_result", (event) => event.clientMessageId === id)!.result;
  }
  return { dir, cwd, fake, pair, registration, events, get, prompt };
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

const ownerOf = (record: { opts: { metadata?: Record<string, unknown> } }) => record.opts.metadata!["remote-hand.session"] as Record<string, unknown>;

test("远程会话：不宣告新能力时元数据、工具集与旧版相同，钩子一个也不调用", { timeout: 10_000 }, async (t) => {
  const calls: string[] = [];
  const spy = <T extends object>(name: string, target: T) => new Proxy(target, {
    get: (object, key) => (...args: unknown[]) => { calls.push(`${name}.${String(key)}`); return (object as never)[key]?.call(object, ...args); },
  });
  const { fake, prompt, registration } = await setup(t, {
    brainCapabilities: [], handCapabilities: [],
    brainBarrier: spy("brain", {} as BrainSyncBarrier), handBarrier: spy("hand", {} as HandSyncBarrier),
  });
  assert.equal(registration.id, "remote-hand-mini");
  assert.equal((await prompt("m1", "hi")).type, "turn");
  const [record] = fake.records.values();
  assert.deepEqual(Object.keys(ownerOf(record)).sort(), ["deviceId", "handCwd", "handPlatform"]);
  const client = await mcpClient(t, record.launch!);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["hand_bash", "hand_edit", "hand_glob", "hand_grep", "hand_read", "hand_write"]);
  await client.callTool({ name: "hand_bash", arguments: { command: "true" } });
  assert.deepEqual(calls, []);
});

test("远程会话：hand 宣告新能力时工具集在创建时固定写入元数据和 system prompt", { timeout: 10_000 }, async (t) => {
  const { fake, prompt } = await setup(t, { brainCapabilities: [], handCapabilities: allTools });
  await prompt("m1", "hi");
  const [record] = fake.records.values();
  const expected = ["hand_read", "hand_write", "hand_edit", "hand_glob", "hand_grep", "hand_bash", "hand_paseo", "hand_view"];
  assert.deepEqual(ownerOf(record).tools, expected);
  assert.match(record.opts.config.systemPrompt ?? "", /hand_bash, hand_paseo, hand_view\./);
  const client = await mcpClient(t, record.launch!);
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), expected);
});

const summary = {
  textFiles: 1, textBytes: 1, skipped: {},
  git: { branch: "main", head: "a".repeat(40), changedPaths: 0, at: "2026-12-09T00:00:00.000Z" },
};

test("镜像会话：各钩子在真实位置按顺序调用，工具集去掉写工具，写回出错时这一轮报失败", { timeout: 10_000 }, async (t) => {
  const calls: string[] = [];
  const mirror: MirrorCreate = { mirrorId: randomUUID(), generation: 3, summary };
  let mirrorRoot = "";
  const brainBarrier: BrainSyncBarrier = {
    async placeMirror(owner) {
      calls.push(`brain.placeMirror:${owner.mirror.generation}:${owner.summary ? "summary" : "-"}`);
      return { cwd: mirrorRoot, project: "hand project", context: "MIRROR CONTEXT" };
    },
    async beforeHandCommand({ tool }) { calls.push(`brain.beforeHandCommand:${tool}`); return undefined; },
    async afterHandCommand({ tool, result }) { calls.push(`brain.afterHandCommand:${tool}:${result.isError}`); return { appendText: "pulled 0 files" }; },
  };
  const handBarrier: HandSyncBarrier = {
    async beforeCreate({ cwd }) { calls.push(`hand.beforeCreate:${path.basename(cwd)}`); return mirror; },
    async beforePrompt({ firstTurn, running }) { calls.push(`hand.beforePrompt:${firstTurn}:${running}`); return { prependText: "NOTE" }; },
    async beforeTurnEnd({ turnId, state }) {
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
  assert.deepEqual(ownerOf(record).mirror, { mirrorId: mirror.mirrorId, generation: 3 });
  assert.match(record.opts.config.systemPrompt ?? "", /^MIRROR CONTEXT\n.*hand_read, hand_glob, hand_grep, hand_bash, hand_paseo, hand_view\./);
  const row = (record.handle.timeline as unknown as { refetch: () => Promise<{ entries: { item: { type: string; text?: string } }[] }> });
  const [message] = (await row.refetch()).entries;
  assert.equal(message.item.text, "NOTE\n\nhello");
  const persisted = ctx.get("session.persistence")!.persistence.data as Record<string, unknown>;
  assert.equal(persisted.mode, "mirror");
  assert.deepEqual(persisted.mirror, { mirrorId: mirror.mirrorId, generation: 3 });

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
    "brain.placeMirror:3:summary",
    "brain.placeMirror:3:-", // 创建 agent 时 openHook 核对工作目录
    "hand.beforePrompt:true:false",
    "brain.beforeHandCommand:hand_bash",
    "brain.afterHandCommand:hand_bash:false",
    "hand.beforeTurnEnd:turn-1:completed",
  ]);
});

test("镜像会话：brain 没宣告 mirror-v1 时在同步之前就报错，不降级成远程模式", { timeout: 10_000 }, async (t) => {
  let created = false;
  const ctx = await setup(t, {
    brainCapabilities: [], handCapabilities: [], mode: "mirror",
    handBarrier: { async beforeCreate() { created = true; return undefined; }, async beforePrompt() { return undefined; }, async beforeTurnEnd() { return undefined; } },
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
