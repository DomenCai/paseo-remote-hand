import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import {
  ApplyOpSchema, EntryStateSchema, formatMirrorError, isMirrorPath, ManifestEntrySchema, MIRROR_LIMITS, mirrorRequests,
  mirrorStreams, parseMirrorError, sameEntryState, SyncReportSchema, TurnWritebackSchema, type SyncReport,
} from "../../shared/mirror.ts";
import { remoteAgentRequests, remoteAgentStreams, type RemoteAgentPort } from "../../shared/remote-agent.ts";
import { MethodSchema } from "../frames.ts";
import { MAX_FRAME_BYTES } from "../protocol.ts";
import { remoteRequest } from "../remote-agent-stream.ts";
import { STREAM_WINDOW_BYTES } from "../streams.ts";
import { noopBrainSyncBarrier, noopHandSyncBarrier } from "./barrier.ts";
import { boundedSyncReport, mirrorError, mirrorErrorOf } from "./sync/errors.ts";
import { MIRROR_CONFLICT_DIR, mirrorLayout } from "./sync/layout.ts";
// 以下桩由 L3 实现；在这里导入，让 typecheck 覆盖它们的签名。
import "./sync/baseline.ts";
import "./sync/brain-service.ts";
import "./sync/reconcile.ts";
import "./sync/source.ts";
import "./sync/store.ts";
import "./sync/transfer.ts";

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

test("可执行位变化可被对账和 CAS 识别；跳过的目录不等于 absent", () => {
  const text = { type: "text" as const, sha256: "f".repeat(64), size: 5, executable: false };
  assert.equal(sameEntryState(text, { ...text, executable: true }), false);
  assert.equal(sameEntryState(text, { ...text }), true);
  const page = mirrorRequests["mirror.manifest"].output.parse({
    scanId: "s", entries: [], skipped: [{ path: "private", reason: "unreadable" }],
  });
  assert.deepEqual(page.skipped, [{ path: "private", reason: "unreadable" }]);
  const lease = { mirrorId: randomUUID(), generation: 2 };
  assert.ok(mirrorRequests["mirror.archive"].input.safeParse({ ...lease, sessionId: "hand-id", agentId: "brain-id", baseline: "a".repeat(64) }).success);
  assert.equal(mirrorRequests["mirror.archive"].input.safeParse({ mirrorId: lease.mirrorId }).success, false);
});

test("批次按序列化字节分批，最大明细的 apply/batch 响应仍放得进单帧", () => {
  const batchId = randomUUID();
  const request = mirrorRequests["mirror.apply"].input;
  const ops = Array.from({ length: MIRROR_LIMITS.applyOps }, (_, i) => ({
    path: i + "😃\n".repeat(1300), expect: { type: "absent" }, next: { type: "absent" },
  }));
  const batch = { mirrorId: randomUUID(), generation: 2, batchId, ops };
  assert.ok(request.safeParse({ ...batch, ops: ops.slice(0, 1) }).success);
  assert.equal(request.safeParse(batch).success, false);
  const result = mirrorRequests["mirror.apply"].output.parse({ batchId, results: ops.map(() => "missing_blob") });
  const queried = mirrorRequests["mirror.batch"].output.parse({ state: "done", result });
  for (const payload of [result, queried]) {
    assert.ok(Buffer.byteLength(JSON.stringify({ type: "response", id: 2 ** 31, payload })) < MAX_FRAME_BYTES);
  }
});

test("同步业务错误和真实计数随 result 返回，超限明细按 UTF-8/JSON 字节截断", () => {
  const names = Array.from({ length: 1100 }, (_, i) => i + "中\n".repeat(1500));
  const input: SyncReport = {
    status: "conflict", conflicts: names,
    notWrittenBack: names.map((path) => ({ path, reason: "unobserved" })), notWrittenBackCount: 1200,
    error: { code: "conflict", detail: "Resolve before running the command." },
  };
  assert.equal(SyncReportSchema.safeParse({ ...input, conflicts: names.slice(0, 100), notWrittenBack: [] }).success, false);
  const report = boundedSyncReport(input);
  const event = mirrorStreams["mirror.sync"].event.parse({ type: "result", report });
  assert.ok(Buffer.byteLength(JSON.stringify(event)) <= STREAM_WINDOW_BYTES);
  assert.deepEqual(report.error, input.error);
  assert.equal(report.conflictCount, 1100);
  assert.equal(report.notWrittenBackCount, 1200);
  assert.ok(report.conflicts.length > 0 && report.conflicts.length < input.conflicts.length);
  assert.ok(report.notWrittenBack.length > 0 && report.notWrittenBack.length < input.notWrittenBack.length);
});

test("恰好达到流字节上限的同步报告仍能附加轮次字段落盘", () => {
  const report: SyncReport = { status: "conflict", conflicts: [], notWrittenBack: [] };
  const budget = MIRROR_LIMITS.syncReportBytes;
  const bytes = () => Buffer.byteLength(JSON.stringify(report));
  while (budget - bytes() > 4000 + 3) report.conflicts.push("x".repeat(4000));
  const remainder = budget - bytes() - 3; // 已有元素时，分隔逗号和两侧引号共 3 字节。
  if (remainder > 0) report.conflicts.push("x".repeat(remainder));
  assert.equal(bytes(), budget);
  SyncReportSchema.parse(report);
  const record = { ...report, agentId: "hand-a", turnId: "turn-1", at: "2026-12-09T00:00:00.000Z", modelState: "ended" };
  assert.deepEqual(TurnWritebackSchema.parse(record), record);
  report.conflicts[0] += "x";
  assert.equal(SyncReportSchema.safeParse(report).success, false);
  assert.equal(TurnWritebackSchema.safeParse({ ...record, conflictCount: 0 }).success, false);
});

test("remoteRequest 将镜像超时和 signal 传到端口，旧调用不传选项", async () => {
  const calls: Parameters<RemoteAgentPort["request"]>[] = [];
  const signal = new AbortController().signal;
  const port: RemoteAgentPort = {
    signal, async request(...args) { calls.push(args); return { created: true }; },
    async *open() {}, handle() { return () => {}; },
  };
  const input = { mirrorId: randomUUID(), generation: 1, project: "repo", worktree: "/repo", sessionId: "hand-session" };
  await remoteRequest(port, "mirror.open", input, signal, { timeoutMs: MIRROR_LIMITS.requestTimeoutMs });
  await remoteRequest(port, "mirror.open", input, signal);
  assert.deepEqual(calls, [["mirror.open", input, signal, { timeoutMs: 60_000 }], ["mirror.open", input, signal]]);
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
  const layout = mirrorLayout(home, "device-1", mirrorId, ["laptop-device-1", "my-project", "2c456834"]);
  const base = path.join(home, "plugin-data", "remote-hand");
  assert.equal(layout.root, path.join(base, "mirrors", "laptop-device-1", "my-project", "2c456834"));
  assert.equal(layout.meta, path.join(base, "mirror-meta-v3", "device-1", mirrorId));
  assert.equal(layout.cache, path.join(base, "mirror-cache", "device-1"));
  assert.deepEqual(mirrorLayout(home, "device-1", mirrorId, ["laptop-device-1", "my-project", "2c456834"]), layout);
  assert.throws(() => mirrorLayout(home, "../x", mirrorId, ["laptop-device-1", "p", "2c456834"]));
  assert.throws(() => mirrorLayout(home, "device-1", "../x", ["laptop-device-1", "p", "2c456834"]));
});

test("空钩子：不处理镜像同步", async () => {
  const signal = new AbortController().signal;
  const port = { signal } as never;
  const mirror = { mirrorId: randomUUID(), generation: 1 };
  const context = { brainId: "b", sessionId: "s", cwd: "/repo", env: {}, port, signal };
  assert.equal(await noopHandSyncBarrier.beforeCreate(context), undefined);
  const session = { ...context, agentId: "a", mirror: { mirrorId: mirror.mirrorId } };
  assert.equal(await noopHandSyncBarrier.beforePrompt({ ...session, clientMessageId: "m", firstTurn: true, intent: { type: "start" } }), undefined);
  assert.equal(await noopHandSyncBarrier.afterPrompt({ ...session, clientMessageId: "m", receipt: { type: "turn", turnId: "t" } }), undefined);
  const prompt = { agentId: "a", clientMessageId: "m", intent: { type: "start" }, text: "hi" };
  assert.equal(remoteAgentRequests["mirror.prompt"].input.safeParse(prompt).success, false);
  assert.ok(remoteAgentRequests["mirror.prompt"].input.safeParse({ ...prompt, lease: mirror }).success);
  assert.deepEqual(await noopHandSyncBarrier.recover({ ...session, activeTurnId: null }), []);
  assert.equal(await noopHandSyncBarrier.beforeTurnEnd({ ...session, ending: { type: "turn", turnId: "t", state: "completed" } }), undefined);
  assert.equal(await noopBrainSyncBarrier.placeMirror({ deviceId: "d", handCwd: "/repo", handPlatform: "darwin", mirror }), undefined);
  const command = { agentId: "a", deviceId: "d", mirror, tool: "hand_bash" as const, input: {}, port, signal };
  assert.equal(await noopBrainSyncBarrier.beforeHandCommand(command), undefined);
  assert.equal(await noopBrainSyncBarrier.afterHandCommand({ ...command, result: { text: "", isError: false } }), undefined);
});
