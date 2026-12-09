import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import { HAND_VIEW_LIMITS, type HandToolInput } from "../../shared/hand-tools.ts";
import { executeHandTool } from "./index.ts";

function chunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  data.copy(bytes, 8);
  let crc = -1;
  for (const byte of bytes.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  bytes.writeUInt32BE((~crc) >>> 0, bytes.length - 4);
  return bytes;
}

function png(width: number, height: number, reverse = false, broken = false) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const rows = Buffer.alloc((1 + width * 3) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const index = y * (1 + width * 3) + 1 + x * 3;
    rows[index + ((x < width / 2) !== reverse ? 0 : 2)] = 255;
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("tEXt", Buffer.from("Comment\0private metadata")), chunk("IDAT", broken ? Buffer.from("not zlib") : deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

async function workspace(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "hand-view-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "authorized");
  await mkdir(root);
  const signal = new AbortController().signal;
  return { dir, root, view: (input: HandToolInput<"hand_view">, ifNoneMatch?: string[], caller = signal) =>
    executeHandTool("hand_view", input, { roots: [root], allowShell: false, signal: caller, ifNoneMatch }) };
}

function firstPixel(data: Uint8Array) {
  const png = Buffer.from(data);
  const parts: Buffer[] = [];
  for (let i = 8; i < png.length;) {
    const length = png.readUInt32BE(i);
    if (png.toString("ascii", i + 4, i + 8) === "IDAT") parts.push(png.subarray(i + 8, i + 8 + length));
    i += 12 + length;
  }
  return [...inflateSync(Buffer.concat(parts)).subarray(1, 4)];
}

test("hand_view 在受限档按内容识别，逐张授权，保留失败项的原始位置", async (t) => {
  const { view, dir, root } = await workspace(t);
  const picture = path.join(root, "a [1].txt");
  const unknown = path.join(root, "not-really.png");
  const outside = path.join(dir, "private.png");
  const broken = path.join(root, "broken.png");
  await Promise.all([writeFile(picture, png(14, 10)), writeFile(unknown, "plain text"), writeFile(outside, png(14, 10)), writeFile(broken, png(14, 10, false, true))]);
  const result = await view({ images: [unknown, picture, outside, broken].map((file) => ({ path: file })) });
  assert.equal(result.isError, false);
  assert.deepEqual(result.images?.map(({ index }) => index), [1]);
  assert.equal(result.structured?.images.length, 4);
  assert.match(result.text, /Unsupported image format/);
  assert.match(result.text, /outside the authorized roots/);
  assert.match(result.text, /could not be decoded/);
  const image = result.images?.[0];
  assert.ok(image && "data" in image);
  assert.equal(image.mimeType, "image/png");
  assert.deepEqual([image.width, image.height], [14, 10]);
  assert.match(image.caption!, /a \[1\]\.txt \(14 × 10\)/);
  if (process.platform === "darwin") assert.equal(Buffer.from(image.data).includes("private metadata"), false);

  const cancelled = await view({ images: [{ path: picture }] }, [], AbortSignal.abort());
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.text, /cancelled/);
});

test("hand_view 的 etag 随内容变化，命中只回引用而且不能跳过授权", async (t) => {
  const { view, dir, root } = await workspace(t);
  const file = path.join(root, "image.png");
  const input = { images: [{ path: file }] };
  await writeFile(file, png(16, 16));
  const first = await view(input);
  const etag = first.images?.[0]?.etag;
  assert.match(etag!, /^[A-Za-z0-9_-]{16,128}$/);
  const second = await view(input, [etag!]);
  assert.deepEqual(second.images, [{ index: 0, etag, notModified: true, caption: first.images?.[0].caption }]);

  const modified = png(16, 16, true);
  await writeFile(file, modified);
  const third = await view(input, [etag!]);
  const changed = third.images?.[0];
  assert.ok(changed && "data" in changed);
  assert.notEqual(changed.etag, etag);
  if (process.platform !== "win32") {
    const outside = path.join(dir, "outside.png");
    await writeFile(outside, modified);
    await rm(file);
    await symlink(outside, file);
    const denied = await view(input, [changed.etag]);
    assert.equal(denied.isError, true);
    assert.equal(denied.images, undefined);
    assert.match(denied.text, /outside the authorized roots/);
  }
});

function viewWithLinuxPath(roots: string[], files: string[], searchPath = ""): { original: string; text: string } {
  // 隔离编码器查找环境，不改变其他测试的 PATH，也不依赖 macOS 的 sips。
  const script = `
    import { executeHandTool } from './server/hand-tools/index.ts';
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const [roots, ...files] = process.argv.slice(1);
    const result = await executeHandTool('hand_view', { images: files.map(path => ({path})), max_edge:64 },
      { roots:JSON.parse(roots), allowShell:false, signal:new AbortController().signal });
    console.log(JSON.stringify({ original: Buffer.from(result.images?.[0].data ?? []).toString('base64'), text:result.text }));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script, JSON.stringify(roots), ...files],
    { env: { ...process.env, PATH: searchPath }, encoding: "utf8" }));
}

test("没有系统编码器时只回传符合上限的原图", { skip: process.platform === "win32" }, async (t) => {
  const { root } = await workspace(t);
  const small = path.join(root, "small.png");
  const large = path.join(root, "needs-resize.png");
  const original = png(14, 10);
  await Promise.all([writeFile(small, original), writeFile(large, png(160, 100))]);
  const reply = viewWithLinuxPath([root], [small, large]);
  assert.equal(reply.original, original.toString("base64"));
  assert.match(reply.text, /Preview unavailable/);
});

test("hand_view 不使用解析后位于任一授权根的 PATH 编码器", { skip: process.platform === "win32" }, async (t) => {
  const { dir, root } = await workspace(t);
  const anotherRoot = path.join(dir, "another-project");
  const bin = path.join(dir, "outside-projects");
  await Promise.all([mkdir(anotherRoot), mkdir(bin)]);
  const program = path.join(anotherRoot, "magick");
  await writeFile(program, "#!/bin/sh\nexit 42\n", { mode: 0o700 });
  await symlink(program, path.join(bin, "magick"));
  const input = path.join(root, "image.png");
  const original = png(14, 10);
  await writeFile(input, original);
  for (const searchPath of [anotherRoot, bin]) {
    const reply = viewWithLinuxPath([root, anotherRoot], [input], searchPath);
    assert.equal(reply.original, original.toString("base64"), reply.text);
  }
});

test("hand_view 先移除长 PNG 注释，再检查预览字节上限", { skip: process.platform === "win32" }, async (t) => {
  const { dir, root } = await workspace(t);
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  // 模拟 ImageMagick 编码后仍保留长注释的产物，不依赖系统安装了 ImageMagick。
  await writeFile(path.join(bin, "magick"), "#!/bin/sh\nexec /bin/cp source.png preview.png\n", { mode: 0o700 });
  const original = png(12, 12);
  const longComment = chunk("tEXt", Buffer.concat([Buffer.from("LongComment\0"), Buffer.alloc(HAND_VIEW_LIMITS.maxImageBytes, 0x61)]));
  const input = path.join(root, "long-comment.png");
  const annotated = Buffer.concat([original.subarray(0, 33), longComment, original.subarray(33)]);
  assert.ok(annotated.length > HAND_VIEW_LIMITS.maxImageBytes);
  await writeFile(input, annotated);

  const reply = viewWithLinuxPath([root], [input], bin);
  assert.match(reply.text, /1 of 1 image/);
  const data = Buffer.from(reply.original, "base64");
  assert.ok(data.length > 0 && data.length <= HAND_VIEW_LIMITS.maxImageBytes);
  assert.equal(data.includes("LongComment"), false);
  assert.deepEqual([data.readUInt32BE(16), data.readUInt32BE(20)], [12, 12]);
  assert.deepEqual(firstPixel(data), [255, 0, 0]);
});

test("hand_view 限制解码前的源图像素数与文件字节", async (t) => {
  const { view, root } = await workspace(t);
  const oversized = path.join(root, "pixels.png");
  const bytes = png(1, 1);
  const header = Buffer.from(bytes.subarray(16, 29));
  header.writeUInt32BE(HAND_VIEW_LIMITS.maxSourceEdge);
  header.writeUInt32BE(HAND_VIEW_LIMITS.maxSourceEdge, 4);
  await writeFile(oversized, Buffer.concat([bytes.subarray(0, 8), chunk("IHDR", header), bytes.subarray(33)]));
  const large = path.join(root, "large.png");
  await writeFile(large, Buffer.alloc(HAND_VIEW_LIMITS.maxSourceBytes + 1));
  const result = await view({ images: [{ path: oversized }, { path: large }] });
  assert.equal(result.isError, true);
  assert.match(result.text, /pixel limit/);
  assert.match(result.text, /input byte limit/);
});

test("hand_view 缩放长边、按原图像素裁剪并核对区域", async (t) => {
  const { view, root } = await workspace(t);
  const file = path.join(root, "screenshot.png");
  await writeFile(file, png(160, 100));
  const result = await view({ images: [{ path: file }, { path: file, crop: { x: 80, y: 0, width: 80, height: 60 } },
    { path: file, crop: { x: 140, y: 0, width: 30, height: 10 } }], max_edge: 64 });
  if (process.platform !== "darwin" && result.text.includes("no system image encoder")) return t.skip("no system image encoder");
  assert.match(result.text, /Crop is outside/);
  assert.equal(result.images?.length, 2);
  const [whole, cropped] = result.images!;
  assert.ok("data" in whole && "data" in cropped);
  assert.deepEqual([whole.width, whole.height, cropped.width, cropped.height], [64, 40, 64, 48]);
  assert.ok(firstPixel(whole.data)[0] > 200);
  assert.ok(firstPixel(cropped.data)[2] > 200);
  assert.notEqual(whole.etag, cropped.etag);
});

test("macOS sips 应用 JPEG EXIF 方向后裁剪缩放，保留色彩描述但去掉 EXIF", { skip: process.platform !== "darwin" }, async (t) => {
  const { view, root } = await workspace(t);
  const source = path.join(root, "source.png");
  const encoded = path.join(root, "encoded.jpg");
  const oriented = path.join(root, "oriented.jpg");
  await writeFile(source, png(160, 100));
  execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", source, "--out", encoded]);
  const jpeg = await readFile(encoded);
  // APP1/Exif 的 IFD0 方向 6：顺时针旋转 90°。
  const exif = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010006000000000000", "hex");
  await writeFile(oriented, Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]));
  const viewResult = await view({ images: [{ path: oriented }, { path: oriented, crop: { x: 8, y: 92, width: 80, height: 60 } }], max_edge: 64 });
  assert.equal(viewResult.images?.length, 2, viewResult.text);
  const [image, region] = viewResult.images!;
  assert.ok("data" in image && "data" in region);
  assert.deepEqual([image.width, image.height, region.width, region.height], [40, 64, 64, 48]);
  const [r,, b] = firstPixel(region.data);
  assert.ok(b > 200 && r < 50, `expected blue, got ${firstPixel(region.data)}`);
  const encodedRegion = Buffer.from(region.data);
  assert.ok(["iCCP", "cICP", "sRGB", "gAMA", "cHRM"].some((type) => encodedRegion.includes(type)));
  assert.equal(encodedRegion.includes("eXIf"), false);
});

test("hand_view 的 GIF / WebP 动画只发第一帧", async (t) => {
  const { view, root } = await workspace(t);
  const gif = path.join(root, "animated.gif");
  const webp = path.join(root, "animated.webp");
  // GIF 色表为红/蓝；两个 1×1 帧各使用一个索引。WebP 两帧也是红、蓝。
  await writeFile(gif, Buffer.from("47494638396101000100800000ff00000000ff2c00000000010001000002024401002c00000000010001000002024c01003b", "hex"));
  await writeFile(webp, Buffer.from("UklGRpAAAABXRUJQVlA4WAoAAAACAAAABwAABwAAQU5JTQYAAAAAbPz/AABBTk1GLgAAAAAAAAAAAAcAAAcAAOgDAAJWUDhMFgAAAC8HwAEADxDn5o/5j4FAIIVtcET/A2FBTk1GLgAAAAAAAAAAAAcAAAcAAOgDAABWUDhMFgAAAC8HwAEADxDx1f/5j4FAIIVtcET/Iww=", "base64"));
  const result = await view({ images: [{ path: gif }, { path: webp }] });
  if (process.platform !== "darwin" && result.text.includes("no system image encoder")) return t.skip("no system image encoder");
  assert.equal(result.images?.length, 2, result.text);
  for (const [index, image] of result.images!.entries()) {
    assert.ok("data" in image);
    assert.match(image.caption!, /first frame only/);
    const details = result.structured!.images[index];
    assert.ok("firstFrameOnly" in details && details.firstFrameOnly);
  }
});
