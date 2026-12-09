import type { HandToolInput, HandToolResult } from "../../shared/hand-tools.ts";
import { NotImplementedError } from "../not-implemented.ts";
import type { HandPaths } from "./paths.ts";

// hand_view：在 hand 上识别、缩放图片并返回。L2 实现。

/** 编码器版本，参与 etag 计算。缩放工具或参数变化时改它，让 brain 的旧缓存失效。 */
export const VIEW_ENCODER_VERSION = "0";

export interface ViewOptions {
  /** brain 已缓存的结果标识。算出的 etag 在其中时只回 HandToolImageRef（notModified），不传图片字节。 */
  ifNoneMatch?: readonly string[];
  signal: AbortSignal;
}

/**
 * 每个路径单独经 paths.authorize 检查授权（受限档也可用）。按文件头识别图片、实际解码确认；
 * 在 hand 上缩放并重新编码（macOS 用 sips，Linux、Windows 找系统已有的工具，不引入原生 npm 依赖），
 * 应用 EXIF 方向后去掉元数据，动图只取第一帧。限制像素数、处理时间和输出字节（HAND_VIEW_LIMITS）。
 * 找不到缩放工具时，原图的字节和尺寸都在上限内就直接返回，否则这张报「预览不可用」。
 * 结果的 images 与输入顺序一一对应；单张失败不影响其他张，失败的写在 structured.images 和正文里。
 */
export async function viewImages(input: HandToolInput<"hand_view">, paths: HandPaths, options: ViewOptions): Promise<HandToolResult<"hand_view">> {
  void input; void paths; void options;
  throw new NotImplementedError("hand_view");
}
