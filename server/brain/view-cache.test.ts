import assert from "node:assert/strict";
import { test } from "node:test";
import { HAND_VIEW_LIMITS, type HandToolImage } from "../../shared/hand-tools.ts";
import { createViewCache } from "./view-cache.ts";

const image = (etag: string, index = 0, byteLength = 3): HandToolImage => ({
  index, etag, mimeType: "image/png", width: 1, height: 1, data: new Uint8Array(byteLength),
});
const input = (path: string) => ({ images: [{ path }] });

test("hand_view 缓存按设备与请求参数查找，用原始位置（允许前面的图失败）", () => {
  const cache = createViewCache();
  const crop = { x: 1, y: 2, width: 3, height: 4 };
  const request = { images: [{ path: "/failed.png" }, { path: "/a.png", crop }] };
  const result = image("a", 1);
  cache.put("a", request, result);
  assert.deepEqual(cache.known("a", request), ["a"]);
  assert.deepEqual(cache.known("a", { images: [{ path: "/a.png", crop }], max_edge: HAND_VIEW_LIMITS.defaultMaxEdge }), ["a"]);
  assert.deepEqual(cache.known("a", input("/a.png")), []);
  assert.deepEqual(cache.known("a", { ...request, max_edge: 64 }), []);
  assert.deepEqual(cache.known("a", { images: [{ path: "/a.png", crop: { ...crop, x: 2 } }] }), []);
  assert.deepEqual(cache.known("b", request), []);
  assert.equal(cache.get("b", "a"), undefined);
  assert.equal(cache.get("a", "a"), result);
});

test("hand_view 字节预算跨设备，按 LRU 淘汰并移除过期提示", () => {
  const cache = createViewCache(6);
  cache.put("a", input("/a"), image("a"));
  cache.put("a", input("/b"), image("b"));
  cache.put("a", input("/alias"), image("a")); // 相同 etag 的多个别名只占一份字节。
  assert.ok(cache.get("a", "b"));
  cache.put("b", input("/c"), image("c"));
  assert.equal(cache.get("a", "a"), undefined);
  assert.deepEqual(cache.known("a", input("/a")), []);
  assert.deepEqual(cache.known("a", input("/alias")), []);
  assert.ok(cache.get("a", "b"));
  assert.ok(cache.get("b", "c"));

  cache.put("a", input("/oversize"), image("too-big", 0, 7));
  assert.equal(cache.get("a", "too-big"), undefined);
  assert.ok(cache.get("a", "b"));
  cache.clear("a");
  assert.deepEqual(cache.known("a", input("/b")), []);
  assert.equal(cache.get("a", "b"), undefined);
  assert.ok(cache.get("b", "c"));
  cache.clear();
  assert.deepEqual(cache.known("b", input("/c")), []);
  assert.equal(cache.get("b", "c"), undefined);
});
