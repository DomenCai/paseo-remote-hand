import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PluginHookPayload, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { RemoteAgentPort } from "../../shared/remote-agent.ts";
import { createBrainAgentService } from "../brain/index.ts";
import { ProtocolError } from "../frames.ts";
import { toRemoteJson } from "../remote-agent-stream.ts";
import { createHandProvider, type HandBrain, type HandBrainDirectory } from "./index.ts";
import { awaitFile, eventually, fakePaseo, loopback } from "./test-harness.ts";

test("brain ↔ hand loopback: prompts, hand tools, permissions, stop, reconnect and device isolation", { timeout: 15_000 }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "remote-agent-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "hand project");
  const paseoHome = path.join(dir, "brain");
  await mkdir(cwd);
  const file = path.join(cwd, "local.txt");
  await writeFile(file, "hand only");
  const fake = fakePaseo();
  const cancelled: string[] = [];
  let releaseCancel!: () => void;
  const allowCancel = new Promise<void>((resolve) => { releaseCancel = resolve; });
  t.after(releaseCancel);
  const service = createBrainAgentService({ paseoHome, async cancelAgent(id) {
    cancelled.push(id);
    await allowCancel;
    const agent = fake.records.get(id)!;
    agent.pendingTool.abort();
    agent.finish("canceled");
  } });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);

  const access = { providers: ["claude-sub", "remote-hand-0123456789ab"], allowDeviceModes: false, maxConcurrentPerDevice: 1 };
  let pair = loopback();
  const attach = () => service.attach({ deviceId: "device-1", paseo: fake.api, access, port: pair.brain });
  attach();
  let current: HandBrain = { id: "mini", allowedModels: null, port: pair.hand };
  const changes = new Set<() => void>();
  const projects = new Set<string>();
  let full = false;
  let grants = 0;
  const directory: HandBrainDirectory = {
    listBrains: () => [current],
    subscribe(listener) { changes.add(listener); return () => { changes.delete(listener); }; },
    async readPolicy() { return full ? { mode: "full" } : { mode: "restricted", projects: [...projects] }; },
    async authorizeProject(brainId, cwd) { assert.equal(brainId, "mini"); grants++; projects.add(cwd); },
  };
  const hand = createHandProvider(directory);
  t.after(async () => { pair.disconnect(); await hand.dispose(); });
  const connection = await hand.registration("mini", "Mac mini").connect({ versions: [1], capabilities: ["prompt.message", "permission", "session.persistence"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const get = <K extends ProviderEvent["type"]>(type: K, predicate: (event: Extract<ProviderEvent, { type: K }>) => boolean) =>
    events.find((event): event is Extract<ProviderEvent, { type: K }> =>
      event.type === type && predicate(event as Extract<ProviderEvent, { type: K }>));
  const seesNotice = (title: string) => get("session.notice", (event) => event.notice.title === title && !event.notice.dismissed);

  await connection.send({ type: "catalog", requestId: "catalog" });
  const model = get("catalog", (event) => event.requestId === "catalog")!.catalog.models;
  assert.deepEqual(model.map(({ id, label }) => ({ id, label })), [{ id: "claude-sub/claude/sonnet", label: "Claude · Sonnet 5.5" }]);
  const config: ProviderSessionConfig = {
    cwd, model: model[0].id, mode: "default", env: { HAND_SECRET: "never forward this" },
    mcpServers: { local: { type: "stdio", command: "never forward this" } }, settings: {}, persist: true,
  };
  await connection.send({ type: "session.open", requestId: "open", sessionId: "local-session", config, history: "skip" });
  const opened = get("session.opened", (event) => event.requestId === "open")!;
  await eventually(() => get("session.ready", (event) => event.requestId === "open"), JSON.stringify(events));
  // Paseo 列命令和选项时也会临时打开会话：发送提示前 brain 上不建 agent，也不授权项目。
  assert.equal(opened.persistence, undefined);
  assert.equal(fake.records.size, 0);
  assert.equal(grants, 0);

  await connection.send({ type: "session.prompt", sessionId: "local-session", prompt: {
    clientMessageId: "message-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello from hand" }] },
  } });
  assert.deepEqual(get("session.prompt_result", (event) => event.clientMessageId === "message-1")?.result, { type: "turn", turnId: "turn-1" });
  const persisted = get("session.persistence", (event) => event.sessionId === "local-session")!.persistence;
  const agentId = (persisted.data as { agentId: string }).agentId;
  const agent = fake.records.get(agentId)!;
  const [workspace] = fake.titles.keys();
  assert.equal(fake.titles.get(workspace), "hand project");
  assert.match(workspace, /plugin-data[/\\]remote-hand[/\\]workspaces[/\\]device-1[/\\]hand-project-[a-f0-9]+$/);
  assert.equal(agent.opts.config.provider, "claude-sub/claude/sonnet");
  assert.equal(agent.opts.config.modeId, "default");
  assert.ok(agent.opts.config.systemPrompt?.includes(JSON.stringify(cwd)));
  assert.ok(agent.opts.config.systemPrompt?.includes(process.platform));
  assert.equal(agent.opts.env, undefined);
  assert.equal(agent.opts.config.mcpServers, undefined);
  assert.equal(grants, 1);
  assert.deepEqual([...projects], [cwd]);
  const prefix = agent.row({ type: "assistant_message", text: "before", messageId: "assistant" });
  const before = await eventually(() => get("timeline.item", ({ item }) => item.type === "assistant_message" && item.text === "before"), "first assistant timeline item");
  await eventually(() => get("session.turn", ({ state }) => state === "started"), "turn started");

  function mcpConfig(launch: PluginSessionOpenRequest) {
    assert.deepEqual(launch.tools, []);
    const config = launch.mcpServers["remote-hand"];
    assert.ok(config.type === "http");
    const authorization = config.headers?.Authorization?.replace(/\$\{([^}]+)\}/g, (_, key: string) => launch.env[key]);
    assert.ok(authorization?.startsWith("Bearer "));
    return { url: new URL(config.url), headers: { Authorization: authorization } };
  }
  const mcp = mcpConfig(agent.launch!);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(mcp.url, { requestInit: { headers: mcp.headers } }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["hand_bash", "hand_edit", "hand_glob", "hand_grep", "hand_read", "hand_write"]);
  assert.match(agent.opts.config.systemPrompt ?? "", /\bhand_read\b/);
  assert.doesNotMatch(agent.opts.config.systemPrompt ?? "", /mcp__/);
  async function tool(name: string, input: object, signal?: AbortSignal) {
    const result = await client.callTool({ name, arguments: input }, undefined, { signal });
    const [content] = result.content as { type: string; text: string }[];
    assert.equal(content.type, "text");
    return { text: content.text, isError: result.isError };
  }
  assert.match((await tool("hand_read", { path: file })).text!, /hand only/);
  const command = process.platform === "win32" ? "Write-Output 'full mode'" : "printf 'full mode'";
  assert.match((await tool("hand_bash", { command })).text!, /Shell execution is disabled/);
  full = true;
  assert.match((await tool("hand_bash", { command })).text!, /full mode/);
  // 会话 env 只在 hand 本机给 shell 用，brain 收不到。
  const printEnv = process.platform === "win32" ? "Write-Output $env:HAND_SECRET" : "printf %s \"$HAND_SECRET\"";
  assert.match((await tool("hand_bash", { command: printEnv })).text!, /never forward this/);
  assert.doesNotMatch(JSON.stringify([...fake.records.values()].map(({ opts }) => opts)), /never forward this/);

  const toolCancel = new AbortController();
  const cancelCommand = process.platform === "win32"
    ? "Add-Content -LiteralPath cancel.txt -Value run; Start-Sleep -Seconds 30"
    : "printf 'run\n' > cancel.txt; /bin/sleep 30";
  const cancelledTool = assert.rejects(tool("hand_bash", { command: cancelCommand, timeout_ms: 5_000 }, toolCancel.signal));
  await awaitFile(path.join(cwd, "cancel.txt"));
  toolCancel.abort();
  await cancelledTool;

  agent.requestPermission();
  await eventually(() => get("session.permission", ({ request }) => request.id === "permission-1"), "permission appears on hand");
  await connection.send({ type: "session.permission", sessionId: "local-session", permissionId: "permission-1",
    response: { behavior: "allow", updatedInput: { answer: "yes" } },
  });
  assert.deepEqual(fake.responses, [{ requestId: "permission-1", response: { behavior: "allow", updatedInput: { answer: "yes" } } }]);
  await eventually(() => get("session.permission_resolved", ({ permissionId }) => permissionId === "permission-1"), "permission resolved");

  const foreign = loopback();
  service.attach({ deviceId: "device-2", paseo: fake.api, access, port: foreign.brain });
  t.after(foreign.disconnect);
  await assert.rejects(foreign.hand.request("agent.prompt", { agentId, text: "undesired", clientMessageId: "foreign" }), /not owned/);
  await assert.rejects(foreign.hand.request("agent.cancel", { agentId }), /not owned/);
  await assert.rejects(foreign.hand.request("agent.permission", { agentId, permissionId: "permission-1", response: { behavior: "deny" } }), /not owned/);
  await assert.rejects(foreign.hand.open("agent.events", { agentId, history: "replay" })[Symbol.asyncIterator]().next(), /not owned/);
  const other = await foreign.hand.request("agent.create", {
    handCwd: cwd, handPlatform: process.platform, provider: "claude-sub", model: "claude/sonnet",
  }) as { agentId: string };
  const otherMcp = mcpConfig(fake.records.get(other.agentId)!.launch!);
  async function post(url: URL, headers?: Record<string, string>) {
    const response = await fetch(url, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    await response.body?.cancel();
    return response.status;
  }
  assert.equal(await post(mcp.url), 401);
  assert.equal(await post(otherMcp.url, mcp.headers), 401);
  assert.equal(await post(otherMcp.url, otherMcp.headers), 200);
  await fake.closeAgent({ id: other.agentId } as PluginHookPayload<"agent.close.after">["agent"]);
  assert.equal(await post(otherMcp.url, otherMcp.headers), 401);


  const started = path.join(cwd, "started.txt");
  const writeAndWait = process.platform === "win32"
    ? "Add-Content -LiteralPath started.txt -Value run; Start-Sleep -Seconds 30"
    : "printf 'run\\n' >> started.txt; /bin/sleep 30";
  const inFlight = tool("hand_bash", { command: writeAndWait, timeout_ms: 5_000 });
  const startedText = await awaitFile(started);
  assert.match(startedText, /run/);
  const previous = pair;
  previous.disconnect();
  assert.match((await inFlight).text!, /result is unknown/);
  assert.equal(seesNotice("等待本机"), undefined);
  assert.ok(seesNotice("执行结果未知"));

  await connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "local-session" });
  assert.equal(get("request.completed", (event) => event.requestId === "stop"), undefined);
  assert.deepEqual(cancelled, []);
  agent.row({ type: "assistant_message", text: "before and after", messageId: "assistant" }, prefix);
  for (let i = 0; i < 105; i++) agent.row({ type: "notification", level: "info", message: `offline ${i}` });

  pair = loopback();
  attach();
  current = { ...current, port: pair.hand };
  for (const change of changes) change();
  const merged = await eventually(() => get("timeline.item", ({ item }) => item.type === "assistant_message" && item.text === "before and after"), "catch-up using stable message identity");
  assert.equal(merged.item.id, before.item.id);
  await eventually(() => get("timeline.item", ({ item }) => item.type === "notification" && item.message === "offline 104"), "next history page");
  assert.equal(seesNotice("本机已重新连接"), undefined);
  assert.equal(seesNotice("等待本机"), undefined);
  await eventually(() => cancelled.length === 1 && true, "queued stop reaches brain");
  assert.equal(get("request.completed", (event) => event.requestId === "stop"), undefined);
  releaseCancel();
  await eventually(() => get("request.completed", (event) => event.requestId === "stop"), "stop acknowledged by brain");
  await eventually(() => get("session.turn", ({ state }) => state === "canceled"), "turn canceled");
  assert.equal(await readFile(started, "utf8"), startedText);
  assert.deepEqual(pair.opened, ["agent.events"]);
  assert.equal(grants, 1);

  const stopMarker = path.join(cwd, "stop-in-flight.txt");
  const stopCommand = process.platform === "win32"
    ? "Add-Content -LiteralPath stop-in-flight.txt -Value run; Start-Sleep -Seconds 30"
    : "printf 'run' > stop-in-flight.txt; /bin/sleep 30";
  // 不用 mock 的 provider signal：真实 Claude 停止时可以留下未取消的 MCP 请求。
  const runningTool = tool("hand_bash", { command: stopCommand, timeout_ms: 5_000 });
  await awaitFile(stopMarker);
  await pair.hand.request("agent.cancel", { agentId });
  assert.match((await runningTool).text!, /Tool execution cancelled/);

  projects.clear();
  full = false;
  await connection.send({ type: "session.close", requestId: "close", sessionId: "local-session" });
  await connection.send({
    type: "session.open", requestId: "restore", sessionId: "restored-session", config,
    persistence: persisted, history: "skip",
  });
  await eventually(() => get("session.ready", (event) => event.requestId === "restore"), "restore from persistence");
  assert.equal(grants, 1, "restoring a session must not reauthorize a revoked project");
  assert.match((await tool("hand_read", { path: file })).text!, /outside the authorized roots/);
  await connection.close();
  await eventually(() => agent.listeners.size === 0 && true, "SDK timeline listeners released");
});

test("brain ↔ hand loopback: ACP prefixes only the first prompt and uses authenticated stdio MCP", { timeout: 10_000 }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "remote-agent-acp-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "hand 🧪");
  await mkdir(cwd);
  const file = path.join(cwd, "local.txt");
  await writeFile(file, "read from the hand over stdio MCP");
  const fake = fakePaseo([
    {
      provider: "acp-future", label: "Custom ACP", status: "ready", enabled: true,
      models: [{ provider: "acp-future", id: "test", label: "Test ACP" }], modes: [],
    },
    {
      provider: "codex-sub", label: "Codex", status: "ready", enabled: true,
      models: [{ provider: "codex-sub", id: "gpt-6.2", label: "GPT-6.2" }],
      modes: [{ id: "auto", label: "Auto" }, { id: "full-access", label: "Full Access" }], defaultModeId: "auto",
    },
    {
      provider: "disabled", status: "ready", enabled: false,
      models: [{ provider: "disabled", id: "disabled", label: "Disabled" }],
    },
  ], { "acp-future": "acp", "codex-sub": "codex" });
  const service = createBrainAgentService({ paseoHome: path.join(dir, "brain"), async cancelAgent() {} });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);
  const access = { providers: [] as string[], allowDeviceModes: false, maxConcurrentPerDevice: 1 };
  const pair = loopback();
  service.attach({ deviceId: "device-1", paseo: fake.api, access, port: pair.brain });
  const hand = createHandProvider({
    listBrains: () => [{ id: "mini", allowedModels: null, port: pair.hand }],
    subscribe: () => () => {},
    async readPolicy() { return { mode: "restricted", projects: [cwd] }; },
    async authorizeProject() {},
  });
  t.after(async () => { pair.disconnect(); await hand.dispose(); });
  const connection = await hand.registration("mini", "Mac mini").connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));

  await connection.send({ type: "catalog", requestId: "catalog" });
  const catalog = events.find((event) => event.type === "catalog" && event.requestId === "catalog")!;
  assert.deepEqual(catalog.catalog.models.map(({ label }) => label), [
    "Claude · Sonnet 5.5", "Custom ACP · Test ACP", "Codex · GPT-6.2",
  ]);
  assert.equal(catalog.catalog.defaultMode, "remote-hand:brain-default");
  // 未开放 mode 选择时，每个 provider 只提供 brain 的默认 mode。
  assert.deepEqual(catalog.catalog.modes.map(({ id }) => id), ["remote-hand:brain-default", "default", "auto"]);

  const create = { provider: "codex-sub", model: "gpt-6.2", handCwd: cwd, handPlatform: process.platform };
  async function createWith(modeId?: string) {
    const reply = await pair.hand.request("agent.create", toRemoteJson({ ...create, modeId })) as { agentId: string; modeId: string };
    const agent = fake.records.get(reply.agentId)!;
    assert.equal(reply.modeId, agent.opts.config.modeId);
    assert.match(agent.opts.config.systemPrompt ?? "", /\bhand_read\b/);
    return agent.opts.config.modeId;
  }
  assert.equal(await createWith(), "auto");
  assert.equal(await createWith("auto"), "auto");
  await assert.rejects(pair.hand.request("agent.create", { ...create, modeId: "full-access" }), /only lets paired devices use its default mode/);
  access.allowDeviceModes = true;
  assert.equal(await createWith("full-access"), "full-access");
  assert.equal(await createWith(), "auto");
  await assert.rejects(pair.hand.request("agent.create", { ...create, modeId: "unknown" }), /not available on this brain/);
  access.providers = ["acp-future"];
  await assert.rejects(pair.hand.request("agent.create", create), /not available/);

  const sessionId = "local-acp";
  const config: ProviderSessionConfig = {
    cwd, model: "acp-future/test", mode: catalog.catalog.defaultMode, env: {}, mcpServers: {}, settings: {}, persist: true,
  };
  await connection.send({ type: "session.open", requestId: "open", sessionId, history: "skip", config });
  await eventually(() => events.some((event) => event.type === "session.ready" && event.sessionId === sessionId), JSON.stringify(events));

  const original = "User request:\nread the file";
  // 模拟 Paseo 先读 agent 快照、后读包含新用户消息的时间线页。
  fake.useStaleSnapshotForNewAgents(true);
  await connection.send({ type: "session.prompt", sessionId, prompt: {
    clientMessageId: "first", delivery: "auto", input: { type: "message", content: [{ type: "text", text: original }] },
  } });
  fake.useStaleSnapshotForNewAgents(false);
  const persisted = events.find((event): event is Extract<ProviderEvent, { type: "session.persistence" }> =>
    event.type === "session.persistence" && event.sessionId === sessionId)!.persistence;
  const { agentId, modeId } = persisted.data as { agentId: string; modeId?: string };
  const agent = fake.records.get(agentId)!;
  assert.equal(modeId, undefined);
  assert.equal(agent.opts.config.modeId, undefined);
  assert.equal(agent.opts.config.systemPrompt, undefined);

  const mcp = agent.launch?.mcpServers["remote-hand"];
  assert.ok(mcp?.type === "stdio");
  const client = new Client({ name: "test", version: "0.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport(mcp));
  const first = (await agent.handle.timeline.refetch({ direction: "tail", limit: 1 })).entries[0].item;
  assert.ok(first.type === "user_message");
  assert.ok(first.text.includes(JSON.stringify(cwd)));
  assert.match(first.text, /\bhand_read\b/);
  assert.doesNotMatch(first.text, /mcp__/);
  assert.ok(first.text.endsWith(`User request:\n${original}`));
  async function userText(session: string, messageId: string) {
    const event = await eventually(() => events.find((event) => event.type === "timeline.item" &&
      event.sessionId === session && event.item.type === "user_message" && event.item.clientMessageId === messageId),
    `user message ${messageId} in ${session}`);
    return event.item.text;
  }
  assert.equal(await userText(sessionId, "first"), original);
  agent.useStaleTimelineSnapshot(false);
  const result = await client.callTool({ name: "hand_read", arguments: { path: file } });
  assert.notEqual(result.isError, true);
  const [content] = result.content as { type: string; text: string }[];
  assert.equal(content.type, "text");
  assert.match(content.text, /read from the hand over stdio MCP$/);
  agent.finish("completed");

  await connection.send({ type: "session.prompt", sessionId, prompt: {
    clientMessageId: "next", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "follow up" }] },
  } });
  const next = (await agent.handle.timeline.refetch({ direction: "tail", limit: 1 })).entries[0].item;
  assert.ok(next.type === "user_message");
  assert.equal(next.text, "follow up");
  assert.equal(await userText(sessionId, "next"), next.text);

  await connection.send({ type: "session.close", sessionId, requestId: "close" });
  await connection.send({ type: "session.open", requestId: "restore", sessionId: "replay-acp", history: "replay", config,
    persistence: persisted });
  assert.equal(await userText("replay-acp", "first"), original);
  assert.equal(await userText("replay-acp", "next"), next.text);
});

test("brain limits running sessions per device, including simultaneous requests", { timeout: 10_000 }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "remote-agent-limit-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = fakePaseo();
  const service = createBrainAgentService({ paseoHome: path.join(dir, "brain"), async cancelAgent() {} });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);
  const access = { providers: [] as string[], allowDeviceModes: false, maxConcurrentPerDevice: 1 };
  const devices = ["device-1", "device-2"].map((deviceId) => {
    const pair = loopback();
    t.after(pair.disconnect);
    service.attach({ deviceId, paseo: fake.api, access, port: pair.brain });
    return pair.hand;
  });
  const [hand, other] = devices;
  const create = (port: RemoteAgentPort) => port.request("agent.create", toRemoteJson({
    provider: "claude-sub", model: "claude/sonnet", handCwd: dir, handPlatform: process.platform,
  })) as Promise<{ agentId: string }>;
  const prompt = (port: RemoteAgentPort, agentId: string, id: string) =>
    port.request("agent.prompt", { agentId, clientMessageId: id, text: id });

  // 空闲会话不占名额。
  const [a, b] = await Promise.all([create(hand), create(hand)]);
  const results = await Promise.allSettled([prompt(hand, a.agentId, "a"), prompt(hand, b.agentId, "b")]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected")!;
  assert.match(String(rejected.reason), /already has 1 running session/);
  const running = results[0].status === "fulfilled" ? a : b;
  const idle = running === a ? b : a;
  assert.equal(service.activeSessions("device-1"), 1);

  await assert.rejects(create(hand), /already has 1 running session/);
  // 给运行中的会话追加消息不受限制；其他设备有自己的名额。
  await prompt(hand, running.agentId, "follow-up");
  const foreign = await create(other);
  await prompt(other, foreign.agentId, "foreign");
  assert.equal(service.activeSessions("device-2"), 1);

  fake.records.get(running.agentId)!.finish("completed");
  assert.equal(service.activeSessions("device-1"), 0);
  await prompt(hand, idle.agentId, "after");
  access.maxConcurrentPerDevice = 2;
  await prompt(hand, running.agentId, "second slot");
  assert.equal(service.activeSessions("device-1"), 2);

  // 插件重启后没有收到之前的 turn 钩子，设备连上时从 agent 列表补齐。
  const restarted = createBrainAgentService({ paseoHome: path.join(dir, "brain"), async cancelAgent() {} });
  t.after(restarted.close);
  const pair = loopback();
  t.after(pair.disconnect);
  restarted.attach({ deviceId: "device-1", paseo: fake.api, access, port: pair.brain });
  await eventually(() => restarted.activeSessions("device-1") === 2, "running sessions recounted on attach");
  assert.equal(restarted.activeSessions("device-2"), 1);
});

test("新建会话可选 brain 提供的思考档位，旧版 brain 的模型不带档位", { timeout: 10_000 }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "remote-agent-thinking-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "hand");
  await mkdir(cwd);
  const fake = fakePaseo([{
    provider: "codex-sub", label: "Codex", status: "ready", enabled: true, defaultModeId: "auto",
    models: [{
      provider: "codex-sub", id: "gpt-6.2", label: "GPT-6.2", defaultThinkingOptionId: "high",
      thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High", description: "Think longer" }],
    }],
    modes: [{ id: "auto", label: "Auto" }],
  }], { "codex-sub": "codex" });
  const service = createBrainAgentService({ paseoHome: path.join(dir, "brain"), async cancelAgent() {} });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);
  const pair = loopback();
  service.attach({ deviceId: "device-1", paseo: fake.api, port: pair.brain,
    access: { providers: [], allowDeviceModes: false, maxConcurrentPerDevice: 2 } });
  // 旧版 brain：没有 agent.thinking，真实协议对未知方法回 invalid。
  const old = loopback();
  const oldCreates: unknown[] = [];
  old.brain.handle("agent.catalog", async () => ({ providers: [{
    id: "claude", label: "Claude", models: [{ id: "opus", label: "Opus" }], modes: [], defaultMode: undefined,
  }] }));
  old.brain.handle("agent.thinking", async () => { throw new ProtocolError("invalid"); });
  old.brain.handle("agent.create", async (params) => { oldCreates.push(params); throw new ProtocolError("failure"); });
  let allowedModels: string[] | null = null;
  const hand = createHandProvider({
    listBrains: () => [{ id: "new", allowedModels, port: pair.hand }, { id: "old", allowedModels: null, port: old.hand }],
    subscribe: () => () => {},
    async readPolicy() { return { mode: "restricted", projects: [cwd] }; },
    async authorizeProject() {},
  });
  t.after(async () => { pair.disconnect(); old.disconnect(); await hand.dispose(); });
  const events: ProviderEvent[] = [];
  async function connect(brainId: string, name: string) {
    const connection = await hand.registration(brainId, name).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
    return connection;
  }
  const connection = await connect("new", "VPS");
  const oldConnection = await connect("old", "Old");
  async function catalogOf(target: typeof connection, requestId: string) {
    await target.send({ type: "catalog", requestId });
    const event = events.find((candidate) => candidate.type === "catalog" && candidate.requestId === requestId);
    return event?.type === "catalog" ? event.catalog : assert.fail(requestId);
  }

  // 每个 brain 一个 provider，目录只含自己的模型。
  const catalog = await catalogOf(connection, "catalog");
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.deepEqual(byId.get("codex-sub/gpt-6.2")?.thinkingOptions?.map(({ id }) => id), ["low", "high"]);
  assert.equal(byId.get("codex-sub/gpt-6.2")?.defaultThinkingOptionId, "high");
  assert.equal(byId.get("claude-sub/claude/sonnet")?.thinkingOptions, undefined);
  assert.deepEqual((await catalogOf(oldConnection, "catalog-old")).models.map(({ id, thinkingOptions }) => ({ id, thinkingOptions })),
    [{ id: "claude/opus", thinkingOptions: undefined }]);
  // hand 端只勾选部分模型时，目录只给这些模型。
  allowedModels = ["codex-sub/gpt-6.2"];
  assert.deepEqual((await catalogOf(connection, "catalog-allowed")).models.map(({ id }) => id), ["codex-sub/gpt-6.2"]);

  const config = (model: string, thinkingOption: string): ProviderSessionConfig => ({
    cwd, model, mode: catalog.defaultMode, thinkingOption, env: {}, mcpServers: {}, settings: {}, persist: true,
  });
  await connection.send({ type: "session.open", requestId: "open", sessionId: "s1", history: "skip", config: config("codex-sub/gpt-6.2", "low") });
  const configured = await eventually(() => events.find((event) => event.type === "session.config" && event.sessionId === "s1"), JSON.stringify(events));
  assert.equal(configured.type === "session.config" && configured.config.thinkingOption, "low");
  const prompt = (clientMessageId: string) => ({
    clientMessageId, delivery: "auto" as const, input: { type: "message" as const, content: [{ type: "text" as const, text: "hi" }] },
  });
  await connection.send({ type: "session.prompt", sessionId: "s1", prompt: prompt("s1-first") });
  const persisted = events.find((event): event is Extract<ProviderEvent, { type: "session.persistence" }> =>
    event.type === "session.persistence" && event.sessionId === "s1")!.persistence;
  const { agentId, thinkingOptionId } = persisted.data as { agentId: string; thinkingOptionId?: string };
  assert.equal(thinkingOptionId, "low");
  assert.equal(fake.records.get(agentId)!.opts.config.thinkingOptionId, "low");

  // 模型没有提供的档位不发送，旧版 brain 不会因为多出的字段拒绝新建。
  await oldConnection.send({ type: "session.open", requestId: "open-old", sessionId: "s2", history: "skip", config: config("claude/opus", "low") });
  await eventually(() => events.some((event) => event.type === "session.ready" && event.requestId === "open-old"), JSON.stringify(events));
  await oldConnection.send({ type: "session.prompt", sessionId: "s2", prompt: prompt("s2-first") });
  assert.ok(events.some((event) => event.type === "session.prompt_result" && event.clientMessageId === "s2-first" && event.result.type === "failed"));
  assert.equal(oldCreates.length, 1);
  assert.equal((oldCreates[0] as { thinkingOptionId?: string }).thinkingOptionId, undefined);

  await assert.rejects(pair.hand.request("agent.create", toRemoteJson({
    provider: "codex-sub", model: "gpt-6.2", thinkingOptionId: "max", handCwd: cwd, handPlatform: process.platform,
  })), /thinking level is not available/);
});
