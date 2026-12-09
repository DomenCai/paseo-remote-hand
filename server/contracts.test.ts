import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ANNOUNCED_CAPABILITIES, CAPABILITIES, peerSupports } from "../shared/capabilities.ts";
import { HAND_COMMAND_TOOLS, HAND_TOOL_CAPABILITY, handTools, handToolSet, LEGACY_HAND_TOOLS } from "../shared/hand-tools.ts";
import { remoteAgentRequests, remoteAgentStreams, remoteToolEvents } from "../shared/remote-agent.ts";
import { BrainSchema, brains, handProviderId, isHandProviderId, mirrorProviderId } from "../shared/settings.ts";
import { HandService } from "./hand.ts";
import { newDeviceKey } from "./identity.ts";
import { StateStore } from "./state.ts";

// 公共框架的约定：工具集、新工具的输入、provider ID、agent.create 的模式字段、镜像设置的存取。

const all = ["hand-paseo", "hand-view", "mirror-v1"];

test("工具集：远程模式无新能力时就是旧的 6 个，顺序不变", () => {
  assert.deepEqual(handToolSet("remote", []), [...LEGACY_HAND_TOOLS]);
  assert.deepEqual(LEGACY_HAND_TOOLS, ["hand_read", "hand_write", "hand_edit", "hand_glob", "hand_grep", "hand_bash"]);
});

test("工具集：新工具只在对端宣告了对应能力时提供；镜像模式去掉 hand_write、hand_edit", () => {
  assert.deepEqual(handToolSet("remote", all), [...LEGACY_HAND_TOOLS, "hand_paseo", "hand_view"]);
  assert.deepEqual(handToolSet("remote", new Set(["hand-view", "future-x"])), [...LEGACY_HAND_TOOLS, "hand_view"]);
  assert.deepEqual(handToolSet("mirror", []), ["hand_read", "hand_glob", "hand_grep", "hand_bash"]);
  assert.deepEqual(handToolSet("mirror", all), ["hand_read", "hand_glob", "hand_grep", "hand_bash", "hand_paseo", "hand_view"]);
  // 每个要求能力的工具都对应一个已定义的能力名。
  for (const capability of Object.values(HAND_TOOL_CAPABILITY)) assert.ok(CAPABILITIES.includes(capability!));
  assert.deepEqual([...HAND_COMMAND_TOOLS].sort(), ["hand_bash", "hand_paseo"]);
});

test("能力查询：旧版对端和测试替身没有 peerCapabilities 时一律不支持", () => {
  assert.equal(peerSupports(undefined, "mirror-v1"), false);
  assert.equal(peerSupports({}, "mirror-v1"), false);
  assert.equal(peerSupports({ peerCapabilities: new Set(["mirror-v1"]) }, "mirror-v1"), true);
  assert.ok(ANNOUNCED_CAPABILITIES.every((name) => CAPABILITIES.includes(name)));
});

test("hand_paseo、hand_view 的输入是严格的", () => {
  const paseo = handTools.hand_paseo.input;
  assert.ok(paseo.safeParse({ args: ["run", "--provider", "codex", "Review"] }).success);
  assert.ok(paseo.safeParse({ args: ["wait", "abc"], cwd: "/repo", timeout_ms: 60_000 }).success);
  assert.equal(paseo.safeParse({ args: [] }).success, false);
  assert.equal(paseo.safeParse({ args: "run x" }).success, false);
  assert.equal(paseo.safeParse({ args: ["ls"], timeout_ms: 600_000 }).success, false);
  assert.equal(paseo.safeParse({ args: ["ls"], shell: true }).success, false);

  const view = handTools.hand_view.input;
  assert.ok(view.safeParse({ images: [{ path: "/a.png" }] }).success);
  assert.ok(view.safeParse({ images: [{ path: "/a.png", crop: { x: 0, y: 0, width: 10, height: 10 } }], max_edge: 512 }).success);
  assert.equal(view.safeParse({ images: [] }).success, false);
  assert.equal(view.safeParse({ images: Array.from({ length: 9 }, () => ({ path: "/a.png" })) }).success, false);
  assert.equal(view.safeParse({ images: [{ path: "/a.png" }], max_edge: 10 }).success, false);
});

test("provider ID：两种模式都被识别为 hand provider，brain 不会再导出它们", () => {
  const brainId = "0123456789abcdef0123";
  assert.equal(handProviderId(brainId), "remote-hand-0123456789ab");
  assert.equal(mirrorProviderId(brainId), "remote-hand-0123456789ab-mirror");
  assert.ok(isHandProviderId(handProviderId(brainId)));
  assert.ok(isHandProviderId(mirrorProviderId(brainId)));
  assert.equal(isHandProviderId("remote-hand-0123456789ab-mirror2"), false);
  assert.equal(isHandProviderId("remote-hand"), false);
  assert.equal(isHandProviderId("claude"), false);
});

const summary = {
  textFiles: 3, textBytes: 120, skipped: { binary: 1 },
  git: { branch: "main", head: "a".repeat(40), changedPaths: 0, at: "2026-12-09T00:00:00.000Z" },
};
const mirrorCreate = { mirrorId: "6f1c2a52-6c58-4a48-9a3c-2b8f0c3f9e11", generation: 1, summary };

test("agent.create：远程模式不带 mode 与旧版相同；mode 和 mirror 必须一起出现", () => {
  const input = remoteAgentRequests["agent.create"].input;
  const base = { provider: "claude", model: "sonnet", handCwd: "/repo", handPlatform: "darwin" };
  assert.deepEqual(input.parse(base), base);
  assert.ok(input.safeParse({ ...base, mode: "mirror", mirror: mirrorCreate }).success);
  assert.equal(input.safeParse({ ...base, mode: "mirror" }).success, false);
  assert.equal(input.safeParse({ ...base, mirror: mirrorCreate }).success, false);
  assert.equal(input.safeParse({ ...base, mode: "other" }).success, false);
});

test("tool.call 的 ifNoneMatch 可选；图片事件要求合法的 base64 和 etag", () => {
  const call = remoteAgentStreams["tool.call"].input;
  assert.ok(call.safeParse({ agentId: "a", name: "hand_view", input: {}, ifNoneMatch: ["e".repeat(64)] }).success);
  assert.equal(call.safeParse({ agentId: "a", name: "hand_view", input: {}, ifNoneMatch: [] }).success, false);
  assert.ok(remoteToolEvents.safeParse({ type: "image_chunk", index: 0, data: "AAAA" }).success);
  assert.equal(remoteToolEvents.safeParse({ type: "image_chunk", index: 0, data: "not base64!" }).success, false);
  assert.equal(remoteToolEvents.safeParse({ type: "image_not_modified", index: 0, etag: "x" }).success, false);
});

test("镜像设置：旧状态文件读出默认值且不被改写，设置后才写入", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "remote-hand-contracts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const brain = {
    relay: "relay.example:443", serverId: "6f1c2a52-6c58-4a48-9a3c-2b8f0c3f9e11", publicKeyB64: "A".repeat(43) + "=",
    name: "Mini", os: "darwin", policy: "restricted", projects: [], key: newDeviceKey(), revoked: false,
  };
  const legacy = {
    version: 1,
    endpoint: { relay: "relay.example:443", serverId: brain.serverId, publicKeyB64: brain.publicKeyB64, secretKeyB64: brain.publicKeyB64 },
    devices: {}, invites: {}, access: { providers: [], allowDeviceModes: false, maxConcurrentPerDevice: 1 },
    brains: { "brain-a": brain, "brain-b": brain },
  };
  const file = path.join(dir, "state.json");
  await writeFile(file, JSON.stringify(legacy));
  const hand = new HandService(new StateStore(dir));
  const [a] = hand.brains();
  assert.equal(a.allowMirror, false);
  assert.equal(a.mirrorDefaultStart, "current");
  assert.ok(BrainSchema.safeParse(a).success);

  assert.equal(hand.setMirror("brain-a", true, "new-worktree"), true);
  assert.equal(hand.setMirror("brain-a", true, "current"), false);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.brains["brain-a"].allowMirror, true);
  assert.equal(saved.brains["brain-a"].mirrorDefaultStart, "current");
  assert.equal("allowMirror" in saved.brains["brain-b"], false);
  assert.equal("mirrorDefaultStart" in saved.brains["brain-b"], false);
  assert.ok(brains.setMirror.input.safeParse({ brainId: "brain-a", allowMirror: false, mirrorDefaultStart: "current" }).success);
});
