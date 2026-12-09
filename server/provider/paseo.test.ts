import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createBrainAgentService } from "../brain/index.ts";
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

  const pair = loopback({ hand: ["hand-paseo"] });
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
    type: "text", text: `${JSON.stringify({ args, cwd, parent: "hand-session" })}\n\nExit code: 0`,
  }]);
});
