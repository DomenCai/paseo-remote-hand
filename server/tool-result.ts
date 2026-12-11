import {
  HAND_VIEW_LIMITS, type HandToolImage, type HandToolImageRef, type HandToolResult,
} from "../shared/hand-tools.ts";
import { TOOL_IMAGE_CHUNK_BYTES, type RemoteToolEvent } from "../shared/remote-agent.ts";

// 工具结果在 tool.call 流上的编解码。单个流事件解码后的 JSON 最多 512 KiB，几张图放在一个 result 里会超，
// 所以每张图单独发：image 头 + 若干 image_chunk，或者 image_not_modified；最后才是 result。
// 没有图片时只有一个 result 事件，与旧版完全一致。

const isRef = (image: HandToolImage | HandToolImageRef): image is HandToolImageRef => "notModified" in image;

/** hand 端：把执行结果拆成流事件，按顺序发送。 */
export function toolResultEvents(result: Omit<HandToolResult, "structured"> & { structured?: unknown }): RemoteToolEvent[] {
  const { images, ...rest } = result;
  const events: RemoteToolEvent[] = [];
  images?.forEach((image) => {
    const { index } = image;
    const caption = image.caption === undefined ? {} : { caption: image.caption };
    if (isRef(image)) {
      events.push({ type: "image_not_modified", index, etag: image.etag, ...caption });
      return;
    }
    const { etag, mimeType, width, height, data } = image;
    if (!data.byteLength) throw new Error("Hand tool produced an empty image.");
    events.push({ type: "image", index, etag, mimeType, width, height, byteLength: data.byteLength, ...caption });
    for (let offset = 0; offset < data.byteLength; offset += TOOL_IMAGE_CHUNK_BYTES) {
      const end = Math.min(offset + TOOL_IMAGE_CHUNK_BYTES, data.byteLength);
      events.push({ type: "image_chunk", index, data: Buffer.from(data.buffer, data.byteOffset + offset, end - offset).toString("base64") });
    }
  });
  events.push({ type: "result", ...rest } as RemoteToolEvent);
  return events;
}

type Pending = { header: Extract<RemoteToolEvent, { type: "image" }>; parts: Buffer[]; received: number };

/**
 * brain 端：逐个事件喂进来，收到 result 时返回完整结果。image_not_modified 用 resolve 从缓存取图；
 * 取不到时（缓存刚好被淘汰）在正文后面附一句说明，让模型重新调用。
 * output 事件不在这里处理。超过 HAND_VIEW_LIMITS 或顺序不对都抛错，调用方按「结果未知」处理。
 */
export class ToolResultAssembler {
  #images: HandToolImage[] = [];
  #missing: number[] = [];
  #pending?: Pending;
  #last = -1;
  readonly #inputCount: number;
  #total = 0;
  readonly #resolve: (etag: string) => HandToolImage | undefined;
  readonly #onImage?: (image: HandToolImage) => void;

  constructor(options: {
    resolve?: (etag: string) => HandToolImage | undefined;
    /** 当前 hand_view 输入的张数；供校验返回的原始下标。 */
    inputCount?: number;
    /** 每收齐一张新图调用一次，例如写进 brain 的缓存。 */
    onImage?: (image: HandToolImage) => void;
  } = {}) {
    this.#resolve = options.resolve ?? (() => undefined);
    this.#onImage = options.onImage;
    this.#inputCount = Math.min(options.inputCount ?? HAND_VIEW_LIMITS.maxImages, HAND_VIEW_LIMITS.maxImages);
  }

  push(event: RemoteToolEvent): HandToolResult | undefined {
    switch (event.type) {
      case "output":
        return;
      case "image":
        this.#start(event.index);
        if (event.byteLength > HAND_VIEW_LIMITS.maxImageBytes) throw new Error("A hand image exceeds the size limit.");
        this.#count(event.byteLength);
        this.#pending = { header: event, parts: [], received: 0 };
        return;
      case "image_chunk": {
        const pending = this.#pending;
        if (!pending || pending.header.index !== event.index) throw new Error("Unexpected hand image chunk.");
        const part = Buffer.from(event.data, "base64");
        if (!part.byteLength || part.byteLength > TOOL_IMAGE_CHUNK_BYTES || pending.received + part.byteLength > pending.header.byteLength)
          throw new Error("Invalid hand image chunk.");
        pending.parts.push(part);
        pending.received += part.byteLength;
        if (pending.received === pending.header.byteLength) {
          const { index, etag, mimeType, width, height, caption } = pending.header;
          const image: HandToolImage = {
            index, etag, mimeType, width, height, data: Buffer.concat(pending.parts), ...(caption !== undefined && { caption }),
          };
          this.#pending = undefined;
          this.#images.push(image);
          this.#onImage?.(image);
        }
        return;
      }
      case "image_not_modified": {
        this.#start(event.index);
        const cached = this.#resolve(event.etag);
        if (!cached) {
          this.#missing.push(event.index);
          return;
        }
        this.#count(cached.data.byteLength);
        // 同一个 etag 可能出现在别的输入位置，甚至路径不同，不沿用上一次位置和说明。
        const { caption: _previousCaption, ...image } = cached;
        this.#images.push({ ...image, index: event.index, ...(event.caption !== undefined && { caption: event.caption }) });
        return;
      }
      case "result": {
        if (this.#pending) throw new Error("The hand ended an image before sending all of it.");
        const { type: _, ...result } = event;
        const missing = this.#missing.map((index) => `Image ${index + 1} is no longer cached on the brain; call hand_view again for it.`);
        return {
          ...result,
          ...(missing.length && { text: [result.text, ...missing].filter(Boolean).join("\n") }),
          ...(this.#images.length && { images: this.#images }),
        } as HandToolResult;
      }
    }
  }

  #start(index: number) {
    if (this.#pending) throw new Error("The hand started an image before finishing the previous one.");
    if (index <= this.#last) throw new Error("Hand images arrived out of order.");
    if (index >= this.#inputCount) throw new Error("Hand image index is outside the input.");
    this.#last = index;
  }

  #count(bytes: number) {
    this.#total += bytes;
    if (this.#total > HAND_VIEW_LIMITS.maxTotalBytes) throw new Error("Hand images exceed the total size limit.");
  }
}

export type McpToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** 组装 MCP 的 content：先正文，再按顺序放图片（有说明时说明在前）。没有图片时与旧版相同，只有一个文本块。 */
export function mcpContent(result: HandToolResult): McpToolContent[] {
  const content: McpToolContent[] = [{ type: "text", text: result.text }];
  for (const image of result.images ?? []) {
    // 引用应在 brain 端换成图片；漏网的不发给模型。
    if (isRef(image)) continue;
    if (image.caption) content.push({ type: "text", text: image.caption });
    content.push({ type: "image", data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString("base64"), mimeType: image.mimeType });
  }
  return content;
}
