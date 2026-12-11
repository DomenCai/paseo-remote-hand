import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { remoteToolEvents } from "../../shared/remote-agent.ts";
import { createBrainAgentService } from "../brain/index.ts";
import { executeHandTool } from "../hand-tools/index.ts";
import { Peer } from "../protocol.ts";
import { toRemoteJson } from "../remote-agent-stream.ts";
import { STREAM_WINDOW_BYTES } from "../streams.ts";
import { toolResultEvents } from "../tool-result.ts";
import { createHandProvider } from "./index.ts";
import { eventually, fakePaseo, loopback } from "./test-harness.ts";

// 从 brain 的 MCP 走完整的 tool.call，CLI 只在 hand 会话的 PATH 中存在。
test("negotiated hand_paseo is listed and executes on the hand via MCP", { skip: process.platform === "win32" }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "hand-paseo-loopback-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "hand-workspace");
  const bin = path.join(dir, "hand-bin");
  await mkdir(cwd);
  await mkdir(bin);
  await writeFile(path.join(bin, "paseo"), '#!/usr/bin/env node\nconsole.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), parent: process.env.PASEO_AGENT_ID }));\n', { mode: 0o755 });

  const pair = loopback();
  t.after(pair.disconnect);
  const fake = fakePaseo();
  const brain = createBrainAgentService({ paseoHome: path.join(dir, "brain"), cancelAgent: async () => {} });
  t.after(brain.registerHook(fake.hook));
  t.after(brain.close);
  brain.attach({ deviceId: "device-1", paseo: fake.api, port: pair.brain,
    access: { providers: ["claude-sub"], allowDeviceModes: false, maxConcurrentPerDevice: 2 },
  });
  const hand = createHandProvider({
    listBrains: () => [{ id: "mini", allowedModels: null, port: pair.hand }],
    subscribe: () => () => {},
    async readPolicy() { return { mode: "full" }; },
    async authorizeProject() {},
  });
  t.after(hand.dispose);
  const connection = await hand.registration("mini", "Mac mini").connect({ versions: [1], capabilities: ["prompt.message"] });
  let ready = false;
  connection.onEvent((event) => { if (event.type === "session.ready") ready = true; });
  await connection.send({ type: "session.open", requestId: "open", sessionId: "hand-session", history: "skip", config: {
    cwd, model: "claude-sub/claude/sonnet", env: { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter), PASEO_AGENT_ID: "hand-session" },
    mcpServers: {}, settings: {}, persist: true,
  } });
  await eventually(() => ready, "hand session ready");
  await connection.send({ type: "session.prompt", sessionId: "hand-session", prompt: {
    clientMessageId: "message-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Start test." }] },
  } });
  const launch = await eventually(() => [...fake.records.values()][0]?.launch, "brain MCP launch");
  const config = launch.mcpServers["remote-hand"];
  assert.equal(config.type, "http");
  const authorization = config.headers!.Authorization.replace(/\$\{([^}]+)\}/g, (_, key: string) => launch.env[key]);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: { Authorization: authorization } } }));
  t.after(() => client.close());
  assert.ok((await client.listTools()).tools.some(({ name }) => name === "hand_paseo"));
  const args = ["run", "--no-wait", "--provider", "codex", "review on the hand"];
  const result = await client.callTool({ name: "hand_paseo", arguments: { args } });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.deepEqual(result.content, [{
    // 未写 --mode 时，hand 为 codex 补 auto-review。
    type: "text", text: `No --mode given; started with --mode auto-review.\n${JSON.stringify({ args: ["run", "--mode", "auto-review", ...args.slice(1)], cwd, parent: "hand-session" })}\n\nExit code: 0`,
  }]);
});

test("escaped hand_paseo output fits a real protocol stream result", { skip: process.platform === "win32" }, async (t) => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "hand-paseo-wire-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "paseo"), '#!/usr/bin/env node\nprocess.stdout.write(Buffer.alloc(65537));\nprocess.exitCode = 7;\n', { mode: 0o755 });
  const hand: Peer = new Peer(async (text) => { queueMicrotask(() => brain.receive(text)); }, () => {});
  const brain: Peer = new Peer(async (text) => { queueMicrotask(() => hand.receive(text)); }, () => {});
  t.after(() => { hand.close(); brain.close(); });
  hand.start();
  brain.start();
  await Promise.all([hand.ready, brain.ready]);
  hand.activate("hand");
  brain.activate("brain");
  hand.port!.handle("tool.call", async function* (_params, signal) {
    const result = await executeHandTool("hand_paseo", { args: ["logs", "id"] }, {
      cwd, roots: null, allowShell: true, signal, env: { PATH: [cwd, path.dirname(process.execPath)].join(path.delimiter) },
    });
    for (const event of toolResultEvents(result)) yield toRemoteJson(event);
  });

  const results = [];
  for await (const event of brain.port!.open("tool.call", {})) results.push(remoteToolEvents.parse(event));
  assert.equal(results.length, 1);
  const result = results[0];
  assert.ok(result.type === "result");
  assert.equal(result.isError, true);
  assert.equal(result.text, `${"\0".repeat(65536)}\n[Output truncated at 65536 bytes.]\nExit code: 7`);
  assert.deepEqual(result.structured, {
    output: "", outputInText: true, subcommand: "logs", exitCode: 7, signal: null, truncated: true, cancelled: false, timedOut: false,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= STREAM_WINDOW_BYTES);
});
