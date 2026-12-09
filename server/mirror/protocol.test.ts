import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import {
  ApplyOpSchema, EntryStateSchema, formatMirrorError, isMirrorPath, ManifestEntrySchema, MIRROR_LIMITS, mirrorRequests,
  mirrorStreams, parseMirrorError, SyncReportSchema,
} from "../../shared/mirror.ts";
import { remoteAgentRequests, remoteAgentStreams } from "../../shared/remote-agent.ts";
import { MethodSchema } from "../frames.ts";
import { MAX_FRAME_BYTES } from "../protocol.ts";
import { noopBrainSyncBarrier, noopHandSyncBarrier } from "./barrier.ts";
import { mirrorError, mirrorErrorOf } from "./errors.ts";
import { MIRROR_CONFLICT_DIR, mirrorLayout } from "./layout.ts";
// 以下桩由 L3 实现；在这里导入，让 typecheck 覆盖它们的签名。
import "./baseline.ts";
import "./brain-service.ts";
import "./reconcile.ts";
import "./source.ts";
import "./store.ts";
import "./transfer.ts";

// 公共框架的镜像协议约定。L3、L4 的行为测试放在各自的测试文件里。

test("镜像路径：相对、正斜杠、不含 . / .. / 空段 / 任何一级 .git", () => {
  for (const ok of ["a.txt", "src/index.ts", ".github/workflows/ci.yml", ".gitignore", "a/.gitkeep", "中文/文件.md", `${MIRROR_CONFLICT_DIR}/x`]) {
    assert.ok(isMirrorPath(ok), ok);
  }
  for (const bad of ["", "/abs", "a//b", "a/", "./a", "a/../b", "..", ".git", ".git/config", "sub/.GIT/HEAD", "a\\b", "a\0b", "x".repeat(4097)]) {
    assert.equal(isMirrorPath(bad), false, JSON.stringify(bad));
  }
});

test("清单条目和批次操作的形状", () => {
  const sha256 = "a".repeat(64);
  assert.ok(ManifestEntrySchema.safeParse({ path: "a.ts", type: "text", sha256, size: 3, executable: false }).success);
  assert.ok(ManifestEntrySchema.safeParse({ path: "img.png", type: "binary", size: 3 }).success);
  assert.ok(ManifestEntrySchema.safeParse({ path: "CLAUDE.md", type: "symlink", target: "AGENTS.md" }).success);
  assert.equal(ManifestEntrySchema.safeParse({ path: "a.ts", type: "absent" }).success, false);
  assert.equal(ManifestEntrySchema.safeParse({ path: "a.ts", type: "text", sha256: "A".repeat(64), size: 3, executable: false }).success, false);
  assert.ok(EntryStateSchema.safeParse({ type: "absent" }).success);
  assert.ok(ApplyOpSchema.safeParse({ path: "a.ts", expect: { type: "absent" }, next: { type: "text", sha256, size: 1, executable: true } }).success);
  // 不能把二进制应用到对方：二进制不进镜像。
  assert.equal(ApplyOpSchema.safeParse({ path: "a.ts", expect: { type: "absent" }, next: { type: "binary", size: 1 } }).success, false);
  assert.ok(SyncReportSchema.safeParse({ status: "written_back", conflicts: [], notWrittenBack: [] }).success);
});

test("镜像错误码放在 failure 的说明里，不新增协议错误码，长度不超过 error 帧上限", () => {
  const message = formatMirrorError("busy", "Another session is writing this worktree.");
  assert.equal(message, "mirror.busy: Another session is writing this worktree.");
  assert.deepEqual(parseMirrorError(message), { code: "busy", detail: "Another session is writing this worktree." });
  assert.equal(parseMirrorError("mirror.unknown_code: x"), undefined);
  assert.equal(parseMirrorError("plain failure"), undefined);
  assert.equal(formatMirrorError("limit", "x".repeat(2000)).length, 500);
  const error = mirrorError("not_git", "Not a git work tree.");
  assert.equal(error.code, "failure");
  assert.deepEqual(mirrorErrorOf(error), { code: "not_git", detail: "Not a git work tree." });
  assert.deepEqual(mirrorErrorOf(new Error(message))?.code, "busy");
});

test("镜像请求并入 remote agent 的方法表，方法名合法，最大的上传请求放得进单帧", () => {
  for (const method of Object.keys(mirrorRequests)) {
    assert.ok(method in remoteAgentRequests);
    assert.ok(MethodSchema.safeParse(method).success);
  }
  for (const method of Object.keys(mirrorStreams)) assert.ok(method in remoteAgentStreams);
  const share = Math.floor(MIRROR_LIMITS.chunkBytes / MIRROR_LIMITS.uploadBlobs);
  const upload = remoteAgentRequests["mirror.upload"].input.parse({
    mirrorId: randomUUID(),
    blobs: Array.from({ length: MIRROR_LIMITS.uploadBlobs }, () => ({
      sha256: "b".repeat(64), size: 1 << 30, offset: 1 << 29, encoding: "identity", data: Buffer.alloc(share).toString("base64"),
    })),
  });
  const frame = JSON.stringify({ type: "request", id: 2 ** 31, method: "mirror.upload", payload: upload });
  assert.ok(Buffer.byteLength(frame) < MAX_FRAME_BYTES, `${Buffer.byteLength(frame)} bytes`);
});

test("目录布局：镜像、元数据、缓存分开，且与远程模式的 workspaces 分开", () => {
  const home = path.resolve("/paseo");
  const mirrorId = randomUUID();
  const layout = mirrorLayout(home, "device-1", mirrorId, "my project");
  const base = path.join(home, "plugin-data", "remote-hand");
  assert.ok(layout.root.startsWith(path.join(base, "mirrors", "device-1", "my-project-")));
  assert.equal(layout.meta, path.join(base, "mirror-meta", "device-1", mirrorId));
  assert.equal(layout.cache, path.join(base, "mirror-cache", "device-1"));
  assert.deepEqual(mirrorLayout(home, "device-1", mirrorId, "my project"), layout);
  assert.throws(() => mirrorLayout(home, "../x", mirrorId, "p"));
  assert.throws(() => mirrorLayout(home, "device-1", "../x", "p"));
});

test("默认钩子：不支持镜像，其余不做事", async () => {
  const signal = new AbortController().signal;
  const port = { signal } as never;
  const mirror = { mirrorId: randomUUID(), generation: 1 };
  const context = { brainId: "b", sessionId: "s", cwd: "/repo", env: {}, port, signal };
  assert.equal(await noopHandSyncBarrier.beforeCreate(context), undefined);
  assert.equal(await noopHandSyncBarrier.beforePrompt({ ...context, agentId: "a", mirror, firstTurn: true, running: false }), undefined);
  assert.equal(await noopHandSyncBarrier.beforeTurnEnd({ ...context, agentId: "a", mirror, turnId: "t", state: "completed" }), undefined);
  assert.equal(await noopBrainSyncBarrier.placeMirror({ deviceId: "d", handCwd: "/repo", handPlatform: "darwin", mirror }), undefined);
  const command = { agentId: "a", deviceId: "d", mirror, tool: "hand_bash" as const, input: {}, port, signal };
  assert.equal(await noopBrainSyncBarrier.beforeHandCommand(command), undefined);
  assert.equal(await noopBrainSyncBarrier.afterHandCommand({ ...command, result: { text: "", isError: false } }), undefined);
});
