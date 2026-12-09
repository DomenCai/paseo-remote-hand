import assert from "node:assert/strict";
import { test } from "node:test";
import { createViewCache } from "./view-cache.ts";

// 框架默认的缓存什么都不记，hand_view 每次都传完整图片。L2 实现缓存后替换这条测试。
test("默认的 hand_view 缓存不缓存任何结果", () => {
  const cache = createViewCache();
  const input = { images: [{ path: "/a.png" }] };
  cache.put("device-1", input, { index: 0, etag: "e".repeat(64), mimeType: "image/png", width: 1, height: 1, data: new Uint8Array([1]) });
  assert.deepEqual(cache.known("device-1", input), []);
  assert.equal(cache.get("device-1", "e".repeat(64)), undefined);
});
