import type { HandToolImage, HandToolInput } from "../../shared/hand-tools.ts";

// brain 端 hand_view 结果的缓存。L2 实现；框架默认不缓存，行为等同于每次都传完整图片。
// 缓存键是 hand 算出的 etag（原图哈希、尺寸、裁剪、格式和编码器版本）。按设备隔离，限制总字节，LRU 淘汰。
// 这省的是传输，省不了发给模型的成本。

export interface ViewCache {
  /** 这次调用要附带给 hand 的 etag（tool.call 的 ifNoneMatch）。返回空数组时不发送该字段。 */
  known(deviceId: string, input: HandToolInput<"hand_view">): string[];
  get(deviceId: string, etag: string): HandToolImage | undefined;
  /** 收齐一张新图后调用。用 input.images[image.index]（原始下标）与 max_edge 记录「路径和参数 → etag」。 */
  put(deviceId: string, input: HandToolInput<"hand_view">, image: HandToolImage): void;
  /** 设备撤销或插件关闭时清掉。 */
  clear(deviceId?: string): void;
}

export function createViewCache(): ViewCache {
  return {
    known: () => [],
    get: () => undefined,
    put: () => {},
    clear: () => {},
  };
}
