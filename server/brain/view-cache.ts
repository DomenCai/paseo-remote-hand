import { createHash } from "node:crypto";
import { HAND_VIEW_LIMITS, type HandToolImage, type HandToolInput } from "../../shared/hand-tools.ts";

// 按设备隔离的内存缓存只省传输。路径索引只是提示，hand 每次仍会检查授权和内容。

export interface ViewCache {
  /** 这次调用要附带给 hand 的 etag（tool.call 的 ifNoneMatch）。返回空数组时不发送该字段。 */
  known(deviceId: string, input: HandToolInput<"hand_view">): string[];
  get(deviceId: string, etag: string): HandToolImage | undefined;
  /** 收齐一张新图后调用。用 input.images[image.index]（原始下标）与 max_edge 记录「路径和参数 → etag」。 */
  put(deviceId: string, input: HandToolInput<"hand_view">, image: HandToolImage): void;
  /** 设备撤销或插件关闭时清掉。 */
  clear(deviceId?: string): void;
}

type ViewInput = HandToolInput<"hand_view">;
const imageKey = (deviceId: string, etag: string) => JSON.stringify([deviceId, etag]);
const requestKey = (deviceId: string, input: ViewInput, index: number) => {
  const item = input.images[index];
  if (!item) return;
  const crop = item.crop && [item.crop.x, item.crop.y, item.crop.width, item.crop.height];
  return createHash("sha256").update(JSON.stringify([deviceId, item.path, crop, input.max_edge ?? HAND_VIEW_LIMITS.defaultMaxEdge])).digest("hex");
};

export function createViewCache(maxBytes = 32 * 1024 * 1024): ViewCache {
  const maxEntries = 512;
  const images = new Map<string, { deviceId: string; image: HandToolImage }>();
  const requests = new Map<string, string>();
  let bytes = 0;
  function evict(key: string) {
    const entry = images.get(key);
    if (!entry) return;
    bytes -= entry.image.data.byteLength;
    images.delete(key);
    for (const [request, target] of requests) if (target === key) requests.delete(request);
  }
  return {
    known(deviceId, input) {
      const tags = new Set<string>();
      for (let index = 0; index < input.images.length; index++) {
        const request = requestKey(deviceId, input, index);
        const key = request && requests.get(request);
        if (!key) continue;
        const entry = images.get(key);
        if (entry) tags.add(entry.image.etag);
      }
      return [...tags];
    },
    get(deviceId, etag) {
      const key = imageKey(deviceId, etag);
      const entry = images.get(key);
      if (!entry) return;
      images.delete(key);
      images.set(key, entry);
      return entry.image;
    },
    put(deviceId, input, image) {
      const request = requestKey(deviceId, input, image.index);
      if (!request || !image.data.byteLength || image.data.byteLength > maxBytes) return;
      const key = imageKey(deviceId, image.etag);
      bytes += image.data.byteLength - (images.get(key)?.image.data.byteLength ?? 0);
      images.delete(key);
      images.set(key, { deviceId, image });
      requests.delete(request);
      requests.set(request, key);
      // 同一张图可有多个路径别名；分别限制路径索引与图片条数，避免小图或别名绕过字节预算。
      while (bytes > maxBytes || images.size > maxEntries) evict(images.keys().next().value!);
      if (requests.size > maxEntries) requests.delete(requests.keys().next().value!);
    },
    clear(deviceId) {
      if (deviceId === undefined) {
        images.clear();
        requests.clear();
        bytes = 0;
        return;
      }
      for (const [key, entry] of images) if (entry.deviceId === deviceId) evict(key);
    },
  };
}
