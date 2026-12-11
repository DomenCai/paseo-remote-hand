import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { inflate } from "node:zlib";
import {
  HAND_VIEW_LIMITS as limits, type HandImageMimeType, type HandToolInput, type HandToolOutputs, type HandToolResult,
} from "../../shared/hand-tools.ts";
import { FileTooLarge, readRegular } from "./files.ts";
import { HandPaths, withinCanonicalRoot } from "./paths.ts";

/** 编码器或变换规则变更时更新。 */
export const VIEW_ENCODER_VERSION = "2";

export interface ViewOptions {
  roots: readonly string[] | null;
  ifNoneMatch?: readonly string[];
  signal: AbortSignal;
}

type Kind = "png" | "jpeg" | "gif" | "webp" | "heic" | "avif";
type Size = { width: number; height: number };
type Header = Size & { orientation?: number; animated?: boolean };
type Crop = NonNullable<HandToolInput<"hand_view">["images"][number]["crop"]>;
type Encoder = { program: string; kind: "sips" | "magick" };
type Preview = Size & { data: Buffer; mimeType: HandImageMimeType; firstFrameOnly?: true };

const pngMagic = Buffer.from("89504e470d0a1a0a", "hex");
const jpegMagic = Buffer.from("ffd8ff", "hex");
const run = promisify(execFile);
const unzip = promisify(inflate);
class PreviewError extends Error {}
const invalid = () => new PreviewError("The image is invalid, incomplete, or could not be decoded.");
const unavailable = () => new PreviewError("Preview unavailable: no system image encoder is available (sips or ImageMagick).");

function imageKind(bytes: Buffer): Kind {
  const ascii = (start: number, end: number) => bytes.toString("ascii", start, end);
  if (bytes.subarray(0, 8).equals(pngMagic)) return "png";
  if (bytes.subarray(0, 3).equals(jpegMagic)) return "jpeg";
  if (["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (bytes.length >= 16 && ascii(4, 8) === "ftyp") {
    const brands = [ascii(8, 12)];
    for (let i = 16; i + 4 <= Math.min(bytes.readUInt32BE(0), bytes.length, 256); i += 4) brands.push(ascii(i, i + 4));
    if (brands.some((brand) => ["avif", "avis"].includes(brand))) return "avif";
    if (brands.some((brand) => ["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"].includes(brand))) return "heic";
  }
  throw new PreviewError("Unsupported image format. Expected PNG, JPEG, WebP, GIF, HEIC, or AVIF.");
}

function exifOrientation(exif: Buffer): number | undefined {
  if (exif.subarray(0, 6).equals(Buffer.from("Exif\0\0"))) exif = exif.subarray(6);
  if (exif.length < 8) return;
  const endian = exif.toString("ascii", 0, 2);
  if (endian !== "II" && endian !== "MM") return;
  const short = (i: number) => endian === "II" ? exif.readUInt16LE(i) : exif.readUInt16BE(i);
  const long = (i: number) => endian === "II" ? exif.readUInt32LE(i) : exif.readUInt32BE(i);
  if (short(2) !== 42) return;
  const offset = long(4);
  if (offset + 2 > exif.length) return;
  const count = short(offset);
  for (let i = offset + 2; i < offset + 2 + count * 12 && i + 12 <= exif.length; i += 12) {
    if (short(i) !== 0x0112 || short(i + 2) !== 3 || long(i + 4) !== 1) continue;
    const orientation = short(i + 8);
    if (orientation >= 1 && orientation <= 8) return orientation;
  }
}

function* pngChunks(bytes: Buffer) {
  for (let i = 8; i + 12 <= bytes.length;) {
    const end = i + 12 + bytes.readUInt32BE(i);
    if (end > bytes.length) break;
    const type = bytes.toString("ascii", i + 4, i + 8);
    if ((type === "IHDR" && i !== 8) || (type === "IEND" && (end !== bytes.length || end !== i + 12))) break;
    yield { type, data: bytes.subarray(i + 8, end - 4), chunk: bytes.subarray(i, end) };
    if (type === "IEND") return;
    i = end;
  }
  throw invalid();
}

function pngHeader(bytes: Buffer): Header {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") throw invalid();
  const header: Header = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  let imageData = false;
  for (const { type, data } of pngChunks(bytes)) {
    if (type === "eXIf") header.orientation = exifOrientation(data);
    if (type === "acTL" && data.length === 8) header.animated = data.readUInt32BE(0) > 1;
    if (type === "IDAT" && data.length) imageData = true;
  }
  if (!imageData) throw invalid();
  return header;
}

function jpegHeader(bytes: Buffer): Header {
  let size: Size | undefined;
  let orientation: number | undefined;
  for (let i = 2; i + 4 <= bytes.length;) {
    if (bytes[i++] !== 0xff) break;
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i++];
    if (i + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(i);
    if (length < 2 || i + length > bytes.length) break;
    if (marker === 0xe1 && bytes.toString("ascii", i + 2, i + 8) === "Exif\0\0") {
      orientation ??= exifOrientation(bytes.subarray(i + 2, i + length));
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      if (size) throw invalid();
      size = { width: bytes.readUInt16BE(i + 5), height: bytes.readUInt16BE(i + 3) };
    }
    if (marker === 0xda && size && bytes.lastIndexOf("ffd9", undefined, "hex") > i + length) return { ...size, orientation };
    i += length;
  }
  throw invalid();
}

function gifHeader(bytes: Buffer): Header {
  if (bytes.length < 14) throw invalid();
  const palette = (flags: number) => flags & 0x80 ? 3 << ((flags & 7) + 1) : 0;
  let i = 13 + palette(bytes[10]);
  let frames = 0;
  while (i < bytes.length) {
    const type = bytes[i++];
    if (type === 0x3b && frames && i === bytes.length) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8), animated: frames > 1 };
    }
    if (type === 0x2c && i + 9 <= bytes.length) {
      checkSize({ width: bytes.readUInt16LE(i + 4), height: bytes.readUInt16LE(i + 6) });
      i += 10 + palette(bytes[i + 8]);
      frames++;
    } else if (type === 0x21) i++; // 扩展标签
    else break;
    while (i < bytes.length) {
      const length = bytes[i++];
      if (!length) break;
      i += length;
    }
  }
  throw invalid();
}

function webpHeader(bytes: Buffer): Header {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) throw invalid();
  let header: Header | undefined;
  let orientation: number | undefined;
  let imageData = false;
  for (let i = 12; i < bytes.length;) {
    if (i + 8 > bytes.length) throw invalid();
    const type = bytes.toString("ascii", i, i + 4);
    const length = bytes.readUInt32LE(i + 4);
    const start = i + 8;
    i = start + length + (length & 1);
    if (i > bytes.length) throw invalid();
    if (type === "EXIF") orientation = exifOrientation(bytes.subarray(start, start + length));
    if (type === "VP8X" && length === 10) {
      header = { width: bytes.readUIntLE(start + 4, 3) + 1, height: bytes.readUIntLE(start + 7, 3) + 1, animated: Boolean(bytes[start] & 2) };
    }
    if (type === "VP8 " && length > 10 && bytes.toString("hex", start + 3, start + 6) === "9d012a") {
      const size = { width: bytes.readUInt16LE(start + 6) & 0x3fff, height: bytes.readUInt16LE(start + 8) & 0x3fff };
      checkSize(size);
      header ??= size;
      imageData = true;
    }
    if (type === "VP8L" && length > 5 && bytes[start] === 0x2f) {
      const packed = bytes.readUInt32LE(start + 1);
      const size = { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
      checkSize(size);
      header ??= size;
      imageData = true;
    }
    if (type === "ANMF" && length > 16) {
      checkSize({ width: bytes.readUIntLE(start + 6, 3) + 1, height: bytes.readUIntLE(start + 9, 3) + 1 });
      imageData = true;
    }
  }
  if (!header || !imageData) throw invalid();
  return { ...header, orientation };
}

export function imageInfo(data: Buffer, mime: string) {
  const kind = imageKind(data);
  if (kind === "avif" || kind === "heic" || mime !== "image/" + kind) throw invalid();
  const { width, height } = ({ png: pngHeader, jpeg: jpegHeader, gif: gifHeader, webp: webpHeader })[kind](data);
  checkSize({ width, height });
  return { width, height, mimeType: mime as HandImageMimeType };
}

function checkSize({ width, height }: Size) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw invalid();
  if (width > limits.maxSourceEdge || height > limits.maxSourceEdge || width * height > limits.maxPixels) {
    throw new PreviewError("The source image exceeds the pixel limit.");
  }
}

async function resolveExecutable(candidate: string): Promise<string | undefined> {
  try {
    const program = await realpath(candidate);
    if (!(await stat(program)).isFile()) return;
    await access(program, constants.X_OK);
    return program;
  } catch {
    return;
  }
}

async function findEncoder(): Promise<Encoder | undefined> {
  if (process.platform === "darwin") {
    const program = await resolveExecutable("/usr/bin/sips");
    if (program) return { program, kind: "sips" };
  }
  // 只在插件进程的绝对 PATH 目录中查找，不使用工作区或会话传入的 PATH。
  for (const name of process.platform === "win32" ? ["magick.exe"] : ["magick", "convert"]) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(dir)) continue;
      const program = await resolveExecutable(path.join(dir, name));
      if (program) return { program, kind: "magick" };
    }
  }
}

async function trustedEncoder(roots: ViewOptions["roots"]): Promise<Encoder | undefined> {
  const encoder = await findEncoder();
  if (!encoder) return;
  // 授权项目里的可执行文件仍可能被文件工具改写；用解析后的路径检查所有授权根。
  for (const root of roots ?? []) {
    const canonical = await realpath(root).catch(() => root);
    if (await withinCanonicalRoot(canonical, encoder.program).catch(() => true)) return;
  }
  return encoder;
}

// 将原始像素坐标变换到显示方向；crop 使用纠正方向后的原图坐标。
const orientationMatrix = (orientation: number, { width: w, height: h }: Size) => [
  [1, 0, 0, 1, 0, 0], [-1, 0, 0, 1, w, 0], [-1, 0, 0, -1, w, h], [1, 0, 0, -1, 0, h],
  [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, h, 0], [0, -1, -1, 0, h, w], [0, -1, 1, 0, 0, w],
][orientation - 1];
const magickOrientation = [[], ["-flop"], ["-rotate", "180"], ["-flip"], ["-transpose"], ["-rotate", "90"], ["-transverse"], ["-rotate", "270"]];

function cropRegion(header: Header, crop?: Crop): Crop {
  const swap = (header.orientation ?? 1) >= 5;
  const width = swap ? header.height : header.width;
  const height = swap ? header.width : header.height;
  if (!crop) return { x: 0, y: 0, width, height };
  if (crop.x > width - crop.width || crop.y > height - crop.height) {
    throw new PreviewError(`Crop is outside the ${width} × ${height} image.`);
  }
  return crop;
}

function resized({ width, height }: Size, maxEdge: number): Size {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function isSequence(bytes: Buffer) {
  return ["avis", "msf1", "hevc", "hevx", "hevm", "hevs"].some((brand) => bytes.subarray(8, Math.min(bytes.readUInt32BE(0), 256)).includes(brand));
}

// 中间文件包含稍后会删除的元数据，读取预算独立于传输预算。
const MAX_INTERMEDIATE_PNG_BYTES = 32 * 1024 * 1024;
const outputPaths = new HandPaths(null); // 只读取编码器私有临时目录中的产物。
const previewChunks = new Set(["IHDR", "PLTE", "tRNS", "iCCP", "cICP", "sRGB", "gAMA", "cHRM", "IDAT", "IEND"]);

async function readPreviewPng(file: string, { width, height }: Size, signal: AbortSignal): Promise<Buffer | undefined> {
  let png: Buffer;
  try {
    ({ bytes: png } = await readRegular(outputPaths, file, signal, MAX_INTERMEDIATE_PNG_BYTES));
  } catch (error) {
    if (error instanceof FileTooLarge) return; // 与传输超限一样，可以缩小后重试。
    throw error;
  }
  const actual = pngHeader(png);
  if (actual.width !== width || actual.height !== height || actual.animated) throw invalid();
  const kept: Buffer[] = [pngMagic];
  let size = pngMagic.length;
  // 保留编码器为输出像素写入的色彩描述；其余元数据不计入传输上限。
  for (const { type, chunk } of pngChunks(png)) {
    if (!previewChunks.has(type)) continue;
    size += chunk.length;
    if (size > limits.maxImageBytes) return;
    kept.push(chunk);
  }
  return Buffer.concat(kept, size);
}

async function render(bytes: Buffer, kind: Kind, header: Header | undefined, encoder: Encoder, maxEdge: number, crop: Crop | undefined, signal: AbortSignal): Promise<Preview> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "remote-hand-view-")));
  const input = `source.${kind}`;
  const output = "preview.png";
  const magickInput = `${kind === "avif" ? "heic" : kind}:${input}[0]`;
  const magickLimits = ["-limit", "width", String(limits.maxSourceEdge), "-limit", "height", String(limits.maxSourceEdge),
    "-limit", "area", String(limits.maxPixels), "-limit", "memory", "256MiB", "-limit", "map", "0", "-limit", "disk", "0", "-limit", "thread", "1"];
  async function command(args: string[]) {
    signal.throwIfAborted();
    const { stdout, stderr } = await run(encoder.program, args, { cwd: dir, signal, killSignal: "SIGKILL", maxBuffer: 16 * 1024, windowsHide: true });
    if (stderr.trim()) throw invalid();
    return stdout;
  }
  try {
    // 解码器只读授权后取得的快照，且看不到用户提供的文件名、扩展名或会话参数。
    await writeFile(path.join(dir, input), bytes, { signal, mode: 0o600 });
    if (!header) {
      const [width, height] = encoder.kind === "sips"
        ? [...(await command(["-g", "pixelWidth", "-g", "pixelHeight", input])).matchAll(/pixel(?:Width|Height): (\d+)/g)].map((m) => Number(m[1]))
        : (await command([...magickLimits, "-ping", magickInput, "-format", "%w %h", "info:"])).trim().split(/\s+/).map(Number);
      header = { width, height, animated: isSequence(bytes) };
      checkSize(header);
    }
    const region = cropRegion(header, crop);
    const orientation = header.orientation ?? 1;
    const decoded = "decoded.png";
    if (encoder.kind === "sips") {
      // sips Canvas 遇到解码错误可能画出空白图却成功退出；先走普通解码路径确认首帧可读。
      await command(["-s", "format", "png", input, "--out", decoded]);
    }
    let edge = maxEdge;
    for (;;) {
      const { width, height } = resized(region, edge);
      const out = path.join(dir, output);
      await rm(out, { force: true });
      if (encoder.kind === "sips") {
        // 用新画布同时处理方向、裁剪和缩放，不沿用原图元数据，也不会写回原图。
        const script = `
          var image = sips.images[0];
          if (image.size.width !== ${header.width} || image.size.height !== ${header.height}) throw Error('Unexpected source size');
          var canvas = new Canvas(${width}, ${height});
          var ctx = canvas.getContext('2d');
          ctx.scale(${width / region.width}, ${height / region.height});
          ctx.translate(${-region.x}, ${-region.y});
          ctx.transform(${orientationMatrix(orientation, header).join(",")});
          ctx.drawImage(image, 0, 0);
          new Output(ctx, '${output}', 'png').addToQueue();`;
        await writeFile(path.join(dir, "render.js"), script, { signal });
        await command(["--js", "render.js", decoded]);
      } else {
        await command([...magickLimits, magickInput, ...(kind === "gif" ? ["-coalesce"] : []), "+repage", ...magickOrientation[orientation - 1],
          "-crop", `${region.width}x${region.height}+${region.x}+${region.y}`, "+repage", "-resize", `${width}x${height}!`,
          "-depth", "8", `PNG32:${output}`]);
      }
      const data = await readPreviewPng(out, { width, height }, signal);
      if (data) return { data, mimeType: "image/png", width, height, ...(header.animated && { firstFrameOnly: true }) };
      // 对高熵图缩小一档再试；保留透明度，不为压缩丢弃 alpha。
      const longest = Math.max(width, height);
      if (longest <= limits.minEdge) throw new PreviewError("The preview exceeds the image byte limit.");
      edge = Math.max(limits.minEdge, Math.floor(longest * 0.7));
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function originalPreview(bytes: Buffer, kind: Kind, header: Header | undefined, maxEdge: number, crop?: Crop): Promise<Preview> {
  if (!header || crop || header.animated || (header.orientation ?? 1) !== 1 ||
      Math.max(header.width, header.height) > maxEdge || bytes.length > limits.maxImageBytes) throw unavailable();
  // 没有系统解码器时保留原图；PNG 另外解压像素流，避免把只有文件头的文件当作预览。
  if (kind === "png") {
    const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]).get(bytes[25]);
    const depth = bytes[24];
    if (!channels || ![1, 2, 4, 8, 16].includes(depth) || bytes[26] || bytes[27]) throw invalid();
    const passes = bytes[28] === 0 ? [[0, 0, 1, 1]] : bytes[28] === 1
      ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [];
    const rows: Array<{ count: number; bytes: number }> = [];
    for (const [x, y, dx, dy] of passes) {
      if (x >= header.width || y >= header.height) continue;
      rows.push({ count: Math.ceil((header.height - y) / dy), bytes: 1 + Math.ceil(Math.ceil((header.width - x) / dx) * depth * channels / 8) });
    }
    const length = rows.reduce((sum, row) => sum + row.count * row.bytes, 0);
    if (!length) throw invalid();
    const pixels = await unzip(Buffer.concat(Array.from(pngChunks(bytes)).filter(({ type }) => type === "IDAT").map(({ data }) => data)), { maxOutputLength: length });
    if (pixels.length !== length) throw invalid();
    let offset = 0;
    for (const row of rows) for (let i = 0; i < row.count; i++, offset += row.bytes) if (pixels[offset] > 4) throw invalid();
  } else if (kind === "jpeg" && bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) throw invalid();
  return { width: header.width, height: header.height, data: bytes, mimeType: `image/${kind}` as HandImageMimeType };
}

async function preview(bytes: Buffer, encoder: Encoder | undefined, maxEdge: number, crop: Crop | undefined, signal: AbortSignal) {
  const kind = imageKind(bytes);
  const header = ({ png: pngHeader, jpeg: jpegHeader, gif: gifHeader, webp: webpHeader, heic: undefined, avif: undefined })[kind]?.(bytes);
  if (header) checkSize(header);
  return encoder ? render(bytes, kind, header, encoder, maxEdge, crop, signal) : originalPreview(bytes, kind, header, maxEdge, crop);
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export async function viewImages(input: HandToolInput<"hand_view">, paths: HandPaths, options: ViewOptions): Promise<HandToolResult<"hand_view">> {
  const timeout = AbortSignal.timeout(limits.processingMs);
  const signal = AbortSignal.any([options.signal, timeout]);
  const encoder = await trustedEncoder(options.roots);
  const known = new Set(options.ifNoneMatch);
  const images: NonNullable<HandToolResult<"hand_view">["images"]> = [];
  const details: HandToolOutputs["hand_view"]["images"] = [];
  const lines: string[] = [];
  let total = 0;
  for (const [index, item] of input.images.entries()) {
    const label = item.path.length <= 850 ? item.path : `…${item.path.slice(-849)}`;
    try {
      signal.throwIfAborted();
      let target: string;
      try {
        target = await paths.authorize(item.path);
      } catch {
        throw new PreviewError("The file was not found or is outside the authorized roots. Use an authorized absolute path on the hand.");
      }
      let bytes: Buffer;
      try {
        ({ bytes } = await readRegular(paths, target, signal, limits.maxSourceBytes));
      } catch (error) {
        throw new PreviewError(error instanceof FileTooLarge ? "The source image exceeds the input byte limit." : "Could not read an authorized, stable regular file.");
      }
      const { data, firstFrameOnly, width, height, mimeType } = await preview(bytes, encoder, input.max_edge ?? limits.defaultMaxEdge, item.crop, signal);
      signal.throwIfAborted();
      if (total + data.byteLength > limits.maxTotalBytes) throw new PreviewError("The previews exceed the total byte limit; request fewer or smaller images.");
      total += data.byteLength; // 引用在 brain 恢复后也占用同样的字节预算。
      const crop = item.crop && [item.crop.x, item.crop.y, item.crop.width, item.crop.height];
      const etag = sha256(JSON.stringify([VIEW_ENCODER_VERSION, sha256(bytes), width, height, crop, mimeType, sha256(data)]));
      const caption = `${label} (${width} × ${height}${firstFrameOnly ? ", first frame only" : ""})`;
      const notModified = known.has(etag);
      images.push(notModified ? { index, etag, notModified: true, caption } : { index, etag, width, height, mimeType, data, caption });
      details.push({ path: item.path, etag, width, height, mimeType, ...(notModified && { notModified: true }), ...(firstFrameOnly && { firstFrameOnly }) });
    } catch (error) {
      options.signal.throwIfAborted();
      const message = timeout.aborted ? "Image preview timed out." : error instanceof PreviewError ? error.message : invalid().message;
      details.push({ path: item.path, error: message });
      lines.push(`${label}: ${message}`);
    }
  }
  return { text: [`${images.length} of ${input.images.length} image(s) available.`, ...lines].join("\n"), isError: !images.length,
    structured: { images: details }, ...(images.length && { images }) };
}
