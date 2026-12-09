import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { HAND_VIEW_LIMITS, type HandToolImage } from "../shared/hand-tools.ts";
import { remoteToolEvents, TOOL_IMAGE_CHUNK_BYTES } from "../shared/remote-agent.ts";
import { STREAM_WINDOW_BYTES } from "./streams.ts";
import { mcpContent, ToolResultAssembler, toolResultEvents } from "./tool-result.ts";

const etag = (n: number) => String(n).repeat(16);
const image = (bytes: number, n = 1): HandToolImage => ({
  index: n - 1, etag: etag(n), mimeType: "image/png", width: 10, height: 20, data: randomBytes(bytes), caption: `/img/${n}.png (10x20)`,
});

test("没有图片时只有一个 result 事件，与旧版相同", () => {
  const events = toolResultEvents({ text: "ok", isError: false, structured: { path: "/a", sha256: "x" } });
  assert.deepEqual(events, [{ type: "result", text: "ok", isError: false, structured: { path: "/a", sha256: "x" } }]);
  const result = new ToolResultAssembler().push(remoteToolEvents.parse(events[0]));
  assert.deepEqual(result, { text: "ok", isError: false, structured: { path: "/a", sha256: "x" } });
  assert.deepEqual(mcpContent(result!), [{ type: "text", text: "ok" }]);
});

test("图片逐张分块传输，每个事件都在流的单事件上限内，brain 端按缓存补齐 not_modified", () => {
  const big = image(TOOL_IMAGE_CHUNK_BYTES * 2 + 5, 1);
  const cached = image(100, 2);
  const events = toolResultEvents({
    text: "2 images", isError: false,
    images: [big, { index: 1, etag: cached.etag, notModified: true, caption: "cached caption" }],
  });
  assert.deepEqual(events.map(({ type }) => type), ["image", "image_chunk", "image_chunk", "image_chunk", "image_not_modified", "result"]);
  for (const event of events) {
    assert.ok(remoteToolEvents.safeParse(event).success);
    assert.ok(Buffer.byteLength(JSON.stringify(event)) <= STREAM_WINDOW_BYTES);
  }
  const stored: HandToolImage[] = [];
  const assembler = new ToolResultAssembler({
    resolve: (tag) => tag === cached.etag ? cached : undefined, onImage: (value) => stored.push(value),
  });
  let result;
  for (const event of events) result = assembler.push(remoteToolEvents.parse(event)) ?? result;
  assert.ok(result?.images);
  assert.equal(result.images.length, 2);
  const [first, second] = result.images as HandToolImage[];
  assert.ok(Buffer.from(first.data).equals(Buffer.from(big.data)));
  assert.equal(second.caption, "cached caption");
  assert.deepEqual(stored.map(({ etag }) => etag), [big.etag]);
  const content = mcpContent(result);
  assert.deepEqual(content.map(({ type }) => type), ["text", "text", "image", "text", "image"]);
  assert.equal(content[2].type === "image" && content[2].data, Buffer.from(big.data).toString("base64"));
});

test("缓存里已没有的图片不中断调用，正文提示模型重新查看", () => {
  const assembler = new ToolResultAssembler();
  assembler.push({ type: "image_not_modified", index: 0, etag: etag(3) });
  const result = assembler.push({ type: "result", text: "done", isError: false });
  assert.equal(result?.images, undefined);
  assert.match(result!.text, /^done\nImage 1 is no longer cached/);
});

test("原始下标跳过第一张失败的图，缓存记录的是第二张而不是第一张的裁切", () => {
  const second = image(5, 2);
  const input = [{ path: "/same.png", crop: { x: 0 } }, { path: "/same.png", crop: { x: 10 } }];
  const saved: unknown[] = [];
  const assembler = new ToolResultAssembler({ inputCount: input.length, onImage: ({ index, etag }) => saved.push([input[index], etag]) });
  for (const event of toolResultEvents({ text: "first failed", isError: false, images: [second] })) {
    assembler.push(remoteToolEvents.parse(event));
  }
  assert.deepEqual(saved, [[input[1], second.etag]]);
  const hit = new ToolResultAssembler({ inputCount: 1, resolve: () => second });
  hit.push({ type: "image_not_modified", index: 0, etag: second.etag });
  assert.equal(hit.push({ type: "result", text: "", isError: false })?.images?.[0].index, 0);
});

test("顺序错乱、超出限额或缺块时抛错，由调用方按结果未知处理", () => {
  const order = new ToolResultAssembler();
  order.push({ type: "image_not_modified", index: 1, etag: etag(1) });
  assert.throws(() => order.push({ type: "image_not_modified", index: 1, etag: etag(1) }), /out of order/);
  assert.throws(() => new ToolResultAssembler({ inputCount: 1 }).push({ type: "image_not_modified", index: 1, etag: etag(1) }), /outside the input/);
  assert.throws(() => new ToolResultAssembler().push({
    type: "image", index: 0, etag: etag(1), mimeType: "image/png", width: 1, height: 1, byteLength: HAND_VIEW_LIMITS.maxImageBytes + 1,
  }), /size limit/);
  const truncated = new ToolResultAssembler();
  truncated.push({ type: "image", index: 0, etag: etag(1), mimeType: "image/png", width: 1, height: 1, byteLength: 4 });
  truncated.push({ type: "image_chunk", index: 0, data: Buffer.from("ab").toString("base64") });
  assert.throws(() => truncated.push({ type: "result", text: "", isError: false }), /before sending all/);
  const overflow = new ToolResultAssembler();
  overflow.push({ type: "image", index: 0, etag: etag(1), mimeType: "image/png", width: 1, height: 1, byteLength: 1 });
  assert.throws(() => overflow.push({ type: "image_chunk", index: 0, data: Buffer.from("ab").toString("base64") }), /Invalid/);
});
