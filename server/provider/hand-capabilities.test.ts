import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolResultSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Peer } from "../protocol.ts";
import { STREAM_WINDOW_BYTES } from "../streams.ts";
import type { RemoteAgentPort } from "../../shared/remote-agent.ts";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { StateStore } from "../state.ts";
import { blockedEndpoint, createCapabilities } from "../hand-capabilities.ts";
import { createBrainAgentService } from "../brain/index.ts";
import { createHandProvider } from "./index.ts";
import { fakePaseo, loopback } from "./test-harness.ts";

test("SDK HTTP ↔ brain ↔ hand ↔ SDK HTTP：大目录、分页、懒连接、helper 轮换及即时撤权", { timeout: 15000 }, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "hand-proxy-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const counter = join(home, "counter"),
    helper = join(home, "helper.cjs");
  await writeFile(counter, "0");
  await writeFile(
    helper,
    `
    const fs=require('node:fs'), file=process.argv[2], n=Number(fs.readFileSync(file))+1;
    fs.writeFileSync(file,String(n));console.error("fixture stderr");console.log(JSON.stringify({"X-Test":"value"+Math.min(n,2)}));
  `,
  );
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZxkAAAAASUVORK5CYII=";
  let inits = 0,
    calls = 0,
    listed = 0;
  const large = "x".repeat(132000);
  const long = "test".repeat(20),
    names = [long + "a", long + "b"];
  const schema = {
    type: "object" as const,
    anyOf: [{ required: ["value"] }, { required: ["other"] }],
    properties: { value: { type: "string", description: large } },
  };
  const upstream = createServer((req, res) => {
    void (async () => {
      if (req.headers["x-test"] !== "value2") {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.method === "initialize") inits++;
      const m = new McpServer({ name: "fixture", version: "1" });
      for (const name of names)
        m.registerTool(name, { inputSchema: z.object({ value: z.string() }) }, async ({ value }) => {
          calls++;
          if (value === "disconnect") pair.disconnect();
          return {
            content: [
              { type: "text", text: value },
              { type: "image", data: png, mimeType: "image/png" },
              { type: "text", text: "end" },
            ],
            structuredContent: { received: value },
          };
        });
      m.server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
        listed++;
        const second = params?.cursor === "two";
        return {
          tools: [{ name: names[second ? 1 : 0], description: "echo", inputSchema: schema }],
          ...(!second && { nextCursor: "two" }),
        };
      });
      const tr = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once("close", () => void m.close());
      await m.connect(tr);
      await tr.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const url = "http://127.0.0.1:" + (upstream.address() as { port: number }).port + "/mcp";
  const codex = join(home, "codex"),
    root = join(home, ".agents/skills/example");
  await mkdir(codex);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "SKILL.md"), "---\nname: demo\ndescription: Fixture skill\n---\nOnly on the hand.");
  await writeFile(join(root, "file.txt"), "fixture attachment");
  await writeFile(
    join(codex, "config.toml"),
    `[mcp_servers.fixture]
url=${JSON.stringify(url)}
[mcp_servers.fixture.http_headers_helper]
command=${JSON.stringify(process.execPath)}
args=${JSON.stringify([helper, counter])}
`,
  );
  const fake = fakePaseo(),
    pair = loopback(),
    service = createBrainAgentService({ paseoHome: join(home, "brain"), cancelAgent: async () => {} });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);
  service.attach({
    deviceId: "demo",
    paseo: fake.api,
    port: pair.brain,
    access: { maxConcurrentPerDevice: 4, allowDeviceModes: false, providers: [] },
  });
  const caps = createCapabilities(new StateStore(join(home, "state")), blockedEndpoint(home, service.handMcpPort), home, codex);
  t.after(caps.close);
  await caps.scan();
  const skill = caps.skills.rows[0].id;
  caps.skills.set([skill]);
  const op = caps.operations;
  await op.importPreview("codex");
  await op.importApply("codex", [{ key: "fixture", onDuplicate: "add" }]);
  const id = (await op.importPreview("codex")).candidates[0].duplicateOf!;
  await op.setEnabled(id, true);
  assert.equal(inits, 1);
  assert.equal(listed, 2);
  assert.equal(await readFile(counter, "utf8"), "2");
  let full = true;
  const hand = createHandProvider(
    {
      listBrains: () => [{ id: "host", allowedModels: null, port: pair.hand }],
      subscribe: () => () => {},
      readPolicy: async () => (full ? { mode: "full" } : { mode: "restricted", projects: [home] }),
      authorizeProject: async () => {},
    },
    { capabilities: caps },
  );
  t.after(async () => {
    pair.disconnect();
    await hand.dispose();
  });
  const conn = await hand
    .registration("host", "fixture")
    .connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
  const open = async (sid: string) => {
    await conn.send({
      type: "session.open",
      requestId: sid,
      sessionId: sid,
      history: "skip",
      config: { cwd: home, model: "claude-sub/claude/sonnet", env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    await conn.send({
      type: "session.prompt",
      sessionId: sid,
      prompt: { clientMessageId: sid, delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hi" }] } },
    });
    const rec = [...fake.records.values()].at(-1)!;
    assert.equal(rec.opts.config.systemPrompt?.includes("Fixture skill"), sid !== "c");
    const launch = rec.launch!,
      config = launch.mcpServers["remote-hand"];
    assert.ok(config.type === "http");
    const c = new Client({ name: "brain-fixture", version: "1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: { Authorization: "Bearer " + launch.env.PASEO_REMOTE_HAND_MCP_TOKEN } },
      }),
    );
    t.after(() => c.close());
    return { c, agentId: rec.handle.id };
  };
  const { c } = await open("a");
  const tools = (await c.listTools()).tools.filter((x) => x.name.startsWith("hm_"));
  assert.equal(tools.length, 2);
  assert.deepEqual(tools[0].inputSchema, schema);
  assert.notEqual(tools[0].name, tools[1].name);
  assert.ok(tools.every((t) => ("mcp__remote-hand__" + t.name).length <= 64));
  assert.equal(inits, 1);
  const use = async () => CallToolResultSchema.parse(await c.callTool({ name: tools[0].name, arguments: { value: "hi" } }));
  const reply = await use();
  assert.deepEqual(reply.content, [
    { type: "text", text: "hi" },
    { type: "image", data: png, mimeType: "image/png" },
    { type: "text", text: "end" },
  ]);
  assert.deepEqual(reply.structuredContent, { received: "hi" });
  assert.equal(inits, 2);
  await use();
  assert.equal(inits, 2);
  await t.test("撤销一个工具不会重建同服务其他工具的上游会话", async () => {
    const before = inits;
    op.setToolEnabled(id, names[0], false);
    assert.equal((await use()).isError, true);
    assert.equal(calls, 2); // 被撤销的调用未到达上游。
    const other = await c.callTool({ name: tools[1].name, arguments: { value: "still connected" } });
    assert.deepEqual(other.structuredContent, { received: "still connected" });
    assert.equal(inits, before);
  });
  full = false;
  const restricted = await open("b");
  assert.equal(
    (await restricted.c.listTools()).tools.some((t) => t.name.startsWith("hm_")),
    false,
  );
  const raw = [];
  for await (const v of pair.brain.open("mcp.catalog", { agentId: restricted.agentId })) raw.push(v);
  assert.deepEqual(raw, []);
  for await (const v of pair.brain.open("mcp.call", {
    agentId: restricted.agentId,
    tool: tools[1].name,
    arguments: { value: "x" },
  }))
    assert.equal((v as { isError: boolean }).isError, true);
  const read = async (path?: string) =>
    CallToolResultSchema.parse(await restricted.c.callTool({ name: "hand_skill", arguments: { id: skill, path } }));
  assert.match(JSON.stringify((await read()).content), /Shell: unavailable/);
  assert.match(JSON.stringify((await read("file.txt")).content), /fixture attachment/);
  assert.equal((await read("../outside")).isError, true);
  caps.skills.set([]);
  assert.equal((await read()).isError, true);
  full = true;
  await op.setEnabled(id, false);
  assert.equal((await c.callTool({ name: tools[1].name, arguments: { value: "x" } })).isError, true);
  assert.equal(calls, 3);
  await op.setEnabled(id, true);
  const late = await open("c");
  const lost = await late.c.callTool({ name: tools[1].name, arguments: { value: "disconnect" } });
  assert.equal(lost.isError, true);
  assert.match(JSON.stringify(lost.content), /unknown.*not automatically retry/i);
  assert.equal(calls, 4);
  assert.ok(pair.opened.includes("mcp.catalog") && pair.opened.includes("mcp.call"));
});

test("200ms RTT 下首发批量取得 65 个工具，并归档创建取消后迟到的 agent", { timeout: 15000 }, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "hand-catalog-rtt-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = new StateStore(join(home, "state"));
  const caps = createCapabilities(state, () => undefined, home, join(home, "codex"));
  t.after(caps.close);
  await caps.operations.add({ name: "example", url: "https://fixture.invalid", headers: {} });
  state.update(s => {
    const server = s.capabilities.servers[0];
    server.enabled = true;
    server.tools = Array.from({ length: 65 }, (_, i) => ({ name: "tool_" + i, inputSchema: { type: "object" } }));
  });

  // 单程投递延迟 100ms；使用真实的流分片、额度和 request.cancel。
  const send = (other: () => Peer) => async (frame: string) => { setTimeout(() => other().receive(frame), 100); };
  const left: Peer = new Peer(send(() => right), () => right.close());
  const right: Peer = new Peer(send(() => left), () => left.close());
  t.after(() => left.close());
  left.start(); right.start();
  await Promise.all([left.ready, right.ready]);
  const handSide = left.activate("hand"), brainSide = right.activate("brain");
  const pages: number[] = [];
  const budgets: (number | undefined)[] = [];
  const cancel = new AbortController();
  let cancelNext = false;
  let notified!: () => void;
  const canceledOnBrain = new Promise<void>(r => { notified = r; });
  const handPort: RemoteAgentPort = {
    ...handSide, request(method, params, signal, options) {
      if (method !== "agent.create") return handSide.request(method, params, signal, options);
      budgets.push(options?.timeoutMs);
      return handSide.request(method, params, AbortSignal.any([signal ?? handSide.signal, cancel.signal]), options);
    },
  };
  const brainPort: RemoteAgentPort = {
    ...brainSide,
    async *open(method, params, signal) {
      for await (const event of brainSide.open(method, params, signal)) {
        if (method === "mcp.catalog") {
          assert.ok(Array.isArray(event));
          assert.ok(Buffer.byteLength(JSON.stringify(event)) <= STREAM_WINDOW_BYTES);
          pages.push(event.length);
        }
        yield event;
      }
    },
    handle(method, handler) {
      return brainSide.handle(method, (params, signal) => {
        if (method === "agent.create" && cancelNext) signal.addEventListener("abort", notified, { once: true });
        return handler(params, signal);
      });
    },
  };
  const fake = fakePaseo();
  let archived!: (id: string) => void;
  const archivedId = new Promise<string>(r => { archived = r; });
  const openWorkspace = fake.api.workspaces.open.bind(fake.api.workspaces);
  t.mock.method(fake.api.workspaces, "open", async (...args: Parameters<typeof openWorkspace>) => {
    const workspace = await openWorkspace(...args);
    const create = workspace.agents.create.bind(workspace.agents);
    workspace.agents.create = async options => {
      const agent = await create(options);
      if (cancelNext) {
        cancel.abort();
        await canceledOnBrain;
        agent.archive = async () => { archived(agent.id); return { archivedAt: new Date().toISOString() }; };
      }
      return agent;
    };
    return workspace;
  });
  const brain = createBrainAgentService({ paseoHome: join(home, "brain"), cancelAgent: async () => {} });
  t.after(brain.registerHook(fake.hook)); t.after(brain.close);
  brain.attach({ deviceId: "test", paseo: fake.api, port: brainPort, access: { providers: [], maxConcurrentPerDevice: 4, allowDeviceModes: false } });
  const hand = createHandProvider({
    listBrains: () => [{ id: "host", allowedModels: null, port: handPort }], subscribe: () => () => {},
    readPolicy: async () => ({ mode: "full" }), authorizeProject: async () => {},
  }, { capabilities: caps });
  t.after(hand.dispose);
  const conn = await hand.registration("host", "test").connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
  const events: ProviderEvent[] = []; conn.onEvent(e => events.push(e));
  async function prompt(id: string) {
    await conn.send({ type: "session.open", sessionId: id, requestId: id, history: "skip",
      config: { cwd: home, model: "claude-sub/claude/sonnet", env: {}, settings: {}, mcpServers: {}, persist: true } });
    await conn.send({ type: "session.prompt", sessionId: id, prompt: { clientMessageId: id, delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hello" }] } } });
  }
  await prompt("first");
  const saved = events.find(e => e.type === "session.persistence" && e.sessionId === "first");
  assert.ok(saved?.type === "session.persistence");
  assert.equal((saved.persistence.data as {agentId:string}).agentId, [...fake.records.keys()][0]);
  assert.ok(events.some(e => e.type === "session.prompt_result" && e.result.type === "turn"));
  assert.deepEqual(pages, [65]); assert.deepEqual(budgets, [60_000]);

  // 总字节超过一页时不能溢出，且取消在最后一个目录事件之后也必须生效。
  state.update(s => { for (const tool of s.capabilities.servers[0].tools!) tool.description = "工".repeat(3000); });
  cancelNext = true;
  await prompt("late");
  assert.equal(await archivedId, [...fake.records.keys()][1]);
  assert.equal(pages.length, 3); assert.equal(pages[1] + pages[2], 65);
  assert.ok(!events.some(e => e.type === "session.persistence" && e.sessionId === "late"));
});

test("加载首个 MCP 目录或已创建但尚未派发时停止，不发送首条提示", { timeout: 10000 }, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "hand-stop-first-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new StateStore(join(home, "state"));
  const caps = createCapabilities(store, () => undefined, home, join(home, "codex"));
  t.after(caps.close);
  await caps.operations.add({ name: "test", url: "https://fixture.invalid/mcp", headers: {} });
  store.update(s => Object.assign(s.capabilities.servers[0], {
    enabled: true, tools: [{ name: "lookup", inputSchema: { type: "object" } }],
  }));
  const pair = loopback(), fake = fakePaseo();
  const brain = createBrainAgentService({ paseoHome: join(home, "brain"), cancelAgent: async () => {} });
  t.after(brain.registerHook(fake.hook)); t.after(brain.close);
  function gate() {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(r => { enter = r; }), wait = new Promise<void>(r => { release = r; });
    return { entered, release, pause() { enter(); return wait; } };
  }
  const catalog = gate(), binding = gate();
  let catalogSignal: AbortSignal | undefined;
  const prompts: string[] = [];
  brain.attach({ deviceId: "fixture", paseo: fake.api, access: { providers: [], maxConcurrentPerDevice: 2, allowDeviceModes: false },
    port: { ...pair.brain, async *open(method, params, signal) {
      if (method === "mcp.catalog" && !catalogSignal) {
        catalogSignal = signal;
        await catalog.pause();
      }
      yield* pair.brain.open(method, params, signal);
    } },
  });
  const handPort: RemoteAgentPort = { ...pair.hand, request(method, params, signal, options) {
    if (method === "agent.prompt") prompts.push((params as { clientMessageId: string }).clientMessageId);
    return pair.hand.request(method, params, signal, options);
  } };
  const hand = createHandProvider({
    listBrains: () => [{ id: "host", allowedModels: null, port: handPort }], subscribe: () => () => {},
    readPolicy: async () => ({ mode: "full" }), authorizeProject: () => binding.pause(),
  }, { capabilities: caps });
  t.after(() => { catalog.release(); binding.release(); pair.disconnect(); return hand.dispose(); });
  const conn = await hand.registration("host", "fixture").connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
  const events: ProviderEvent[] = []; conn.onEvent(e => events.push(e));
  const sessionId = "s";
  await conn.send({ type: "session.open", sessionId, requestId: "open", history: "skip",
    config: { cwd: home, model: "claude-sub/claude/sonnet", env: {}, settings: {}, mcpServers: {}, persist: true } });
  const prompt = (id: string) => conn.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: id, delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: id }] } } });
  for (const [id, stage] of [["catalog", catalog], ["binding", binding]] as const) {
    const pending = prompt(id);
    await stage.entered;
    await conn.send({ type: "session.interrupt", sessionId, requestId: "stop-" + id });
    if (id === "catalog") assert.equal(catalogSignal?.aborted, true);
    stage.release();
    await pending;
    assert.ok(events.some(e => e.type === "request.completed" && e.requestId === "stop-" + id));
    assert.ok(events.some(e => e.type === "session.prompt_result" && e.clientMessageId === id && e.result.type === "failed"));
    assert.deepEqual(prompts, []);
    assert.equal(fake.records.size, id === "catalog" ? 0 : 1);
  }
  // 已经创建成功的绑定可继续使用，但只有用户再次主动发送才会启动轮次。
  const bound = events.find(e => e.type === "session.persistence");
  assert.ok(bound?.type === "session.persistence");
  await new Promise<void>(resolve => setImmediate(resolve));
  await prompt("retry");
  assert.deepEqual(prompts, ["retry"]);
  assert.equal(fake.records.size, 1);
});

test("明确的 JSON-RPC 错误转交脱敏后的说明、不带 data，并保留上游会话，传输断开才重建", async t => {
  let inits = 0;
  const upstream = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const m = JSON.parse(Buffer.concat(chunks).toString());
    if (m.id === undefined) { res.writeHead(202).end(); return; }
    const sid = req.headers["mcp-session-id"];
    let result;
    if (m.method === "initialize") {
      res.setHeader("mcp-session-id", "fixture-" + ++inits);
      result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    } else if (m.method === "tools/list") {
      result = { tools: [{ name: "query", inputSchema: { type: "object" } }] };
    } else {
      if (m.params.arguments.drop) { res.destroy(); return; }
      if (m.params.arguments.code) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id,
          error: { code: m.params.arguments.code, message: `private fixture message ${req.url} ${req.headers.authorization}`, data: "private fixture detail" } }));
        return;
      }
      result = { content: [{ type: "text", text: sid }] };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
  await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const home = await mkdtemp(join(tmpdir(), "hand-upstream-error-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const caps = createCapabilities(new StateStore(join(home, "state")), () => undefined, home, join(home, "codex"));
  t.after(caps.close);
  const url = "http://127.0.0.1:" + (upstream.address() as { port:number }).port;
  const { id } = await caps.operations.add({ name: "test", url: url + "/?key=querysecret99", headers: { authorization: "Bearer headersecret99" } });
  await caps.operations.setEnabled(id, true);
  const grants = await caps.capture(true), signal = new AbortController().signal;
  const call = (args: Record<string, unknown>) => caps.call(grants, grants.routes[0].tool.name, args, signal, signal, async () => true);
  const first = await call({});
  assert.match(JSON.stringify(first), /fixture-2/);
  for (const code of [-32602, -32000]) {
    const rejected = await call({ code });
    assert.match(JSON.stringify(rejected), new RegExp("JSON-RPC " + code));
    assert.match(JSON.stringify(rejected), /"isError":true/);
    assert.match(JSON.stringify(rejected), /private fixture message/);
    assert.doesNotMatch(JSON.stringify(rejected), /unknown|private fixture detail|querysecret99|headersecret99/i);
    assert.match(JSON.stringify(rejected), /\[redacted\]/);
    assert.deepEqual(await call({}), first);
    assert.equal(inits, 2);
  }
  const lost = await call({ drop: true });
  assert.match(JSON.stringify(lost), /unknown.*not automatically retry/i);
  assert.equal(inits, 2);
  assert.match(JSON.stringify(await call({})), /fixture-3/);
});

test("取消一次 MCP 调用只结束这次调用，同服务并发调用照常返回并复用连接", async t => {
  let inits = 0;
  const held: (() => void)[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const m = JSON.parse(Buffer.concat(chunks).toString());
    if (m.id === undefined) { res.writeHead(202).end(); return; }
    const reply = (result: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    if (m.method === "initialize") {
      res.setHeader("mcp-session-id", "fixture-" + ++inits);
      reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    } else if (m.method === "tools/list") {
      reply({ tools: [{ name: "query", inputSchema: { type: "object" } }] });
    } else if (m.params.arguments.hold) {
      // 挂起到测试放行；被取消的请求由客户端断开。
      held.push(() => { if (!res.writableEnded && !res.destroyed) reply({ content: [{ type: "text", text: String(req.headers["mcp-session-id"]) }] }); });
    } else {
      reply({ content: [{ type: "text", text: String(req.headers["mcp-session-id"]) }] });
    }
  });
  await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const home = await mkdtemp(join(tmpdir(), "hand-upstream-cancel-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const caps = createCapabilities(new StateStore(join(home, "state")), () => undefined, home, join(home, "codex"));
  t.after(caps.close);
  const url = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;
  const { id } = await caps.operations.add({ name: "test", url, headers: {} });
  await caps.operations.setEnabled(id, true);
  const grants = await caps.capture(true), life = new AbortController().signal;
  const call = (args: Record<string, unknown>, signal: AbortSignal) =>
    caps.call(grants, grants.routes[0].tool.name, args, life, signal, async () => true);
  const first = JSON.stringify(await call({}, life));
  const initsBefore = inits;
  const a = new AbortController();
  const callA = call({ hold: true }, a.signal);
  const callB = call({ hold: true }, life);
  await new Promise<void>(r => { const wait = () => held.length >= 2 ? r() : setTimeout(wait, 5); wait(); });
  a.abort();
  assert.match(JSON.stringify(await callA), /unknown/i);
  for (const release of held) release();
  assert.equal(JSON.stringify(await callB), first);
  assert.equal(JSON.stringify(await call({}, life)), first);
  assert.equal(inits, initsBefore);
});
