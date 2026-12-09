import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { remoteAgentStreams, remoteToolEvents, type RemoteAgentPort, type RemoteToolEvent } from "../../shared/remote-agent.ts";
import { createBrainAgentService } from "../brain/index.ts";
import { createHandProvider } from "./index.ts";
import { fakePaseo, loopback } from "./test-harness.ts";

// 生成不可高度压缩的 PNG，确保每张图都会产生多个流事件，而不依赖系统图像工具。
function largePng(seed: number) {
  const side = 384;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side);
  header.writeUInt32BE(side, 4);
  header.set([8, 2], 8);
  const rows = Buffer.alloc((side * 3 + 1) * side);
  for (let i = 0; i < rows.length; i++) {
    if (i % (side * 3 + 1) === 0) continue;
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    rows[i] = seed >>> 24;
  }
  const chunk = (type: string, data: Buffer) => {
    const field = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    field.writeUInt32BE(data.length);
    let crc = -1;
    for (const byte of field.subarray(4, -4)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    field.writeUInt32BE((~crc) >>> 0, field.length - 4);
    return field;
  };
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

test("hand_view 回环：MCP 图片、原始下标、逐图分块、复用缓存", { timeout: 20_000 }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "remote-hand-view-loop-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "hand");
  await mkdir(cwd);
  const first = path.join(cwd, "first.png");
  const last = path.join(cwd, "last.png");
  await Promise.all([writeFile(first, largePng(1)), writeFile(last, largePng(2))]);

  const fake = fakePaseo();
  const service = createBrainAgentService({ paseoHome: path.join(dir, "brain"), async cancelAgent() {} });
  t.after(service.registerHook(fake.hook));
  t.after(service.close);
  const pair = loopback({ hand: ["hand-view"] });
  const batches: Array<{ request: ReturnType<typeof remoteAgentStreams["tool.call"]["input"]["parse"]>; events: RemoteToolEvent[] }> = [];
  const brain: RemoteAgentPort = { ...pair.brain, async *open(method, params, signal) {
    const batch = method === "tool.call" ? { request: remoteAgentStreams["tool.call"].input.parse(params), events: [] as RemoteToolEvent[] } : undefined;
    if (batch) batches.push(batch);
    for await (const event of pair.brain.open(method, params, signal)) {
      if (batch) {
        assert.ok(Buffer.byteLength(JSON.stringify(event)) <= 512 * 1024);
        batch.events.push(remoteToolEvents.parse(event));
      }
      yield event;
    }
  } };
  service.attach({ deviceId: "test-device", paseo: fake.api, port: brain,
    access: { providers: ["claude-sub"], allowDeviceModes: false, maxConcurrentPerDevice: 1 } });
  const projects: string[] = [];
  const hand = createHandProvider({
    listBrains: () => [{ id: "brain", allowedModels: null, port: pair.hand }],
    subscribe: () => () => {},
    async readPolicy() { return { mode: "restricted", projects }; },
    async authorizeProject(_id, project) { projects.push(project); },
  });
  t.after(async () => { pair.disconnect(); await hand.dispose(); });
  const connection = await hand.registration("brain", "Brain").connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
  await connection.send({ type: "session.open", requestId: "open", sessionId: "view", history: "skip", config: {
    cwd, model: "claude-sub/claude/sonnet", mode: "default", env: {}, mcpServers: {}, settings: {}, persist: true,
  } });
  await connection.send({ type: "session.prompt", sessionId: "view", prompt: {
    clientMessageId: "message", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "view test" }] },
  } });
  assert.equal(fake.records.size, 1);
  const launch = fake.records.values().next().value?.launch;
  const mcp = launch?.mcpServers["remote-hand"];
  assert.ok(mcp?.type === "http");
  const authorization = mcp.headers?.Authorization?.replace(/\$\{([^}]+)\}/g, (_, key: string) => launch.env[key]);
  assert.ok(authorization);
  const client = new Client({ name: "view-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: authorization } } }));
  t.after(() => client.close());
  assert.ok((await client.listTools()).tools.some(({ name }) => name === "hand_view"));

  const call = { name: "hand_view", arguments: { images: [first, path.join(dir, "missing.png"), last].map((file) => ({ path: file })) } };
  const original = await client.callTool(call);
  assert.equal(original.isError, false);
  assert.ok(Array.isArray(original.content));
  const images = original.content.filter((block) => block.type === "image");
  assert.equal(images.length, 2);
  assert.ok(images.every(({ data, mimeType }) => mimeType === "image/png" && Buffer.from(data, "base64").length > 256 * 1024));
  assert.equal(batches[0].request.ifNoneMatch, undefined);
  const headers = batches[0].events.filter((event) => event.type === "image");
  assert.deepEqual(headers.map(({ index }) => index), [0, 2]);
  assert.ok(batches[0].events.filter((event) => event.type === "image_chunk").length >= 4);
  assert.equal(batches[0].events.at(-1)?.type, "result");

  const cached = await client.callTool(call);
  assert.equal(cached.isError, false);
  assert.deepEqual(cached.content, original.content);
  assert.deepEqual(batches[1].request.ifNoneMatch, headers.map(({ etag }) => etag));
  assert.deepEqual(batches[1].events.map(({ type }) => type), ["image_not_modified", "image_not_modified", "result"]);
});
