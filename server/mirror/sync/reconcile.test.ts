import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { EntryState } from "../../../shared/mirror.ts";
import { openBaselineStore } from "./baseline.ts";
import { observedSide, reconcile } from "./reconcile.ts";

const text = (letter: string, executable = false): EntryState => ({ type: "text", sha256: letter.repeat(64), size: 1, executable });
const a = text("a"), b = text("b"), c = text("c"), exec = text("a", true);
const absent = { type: "absent" } as const, binary = { type: "binary", size: 2 } as const;
const link = { type: "symlink", target: "AGENTS.md" } as const;
const side = (entry?: EntryState) => new Map(entry ? [["f", entry]] : []);

for (const [name, base, brain, hand, expected] of [
  ["无变化", a, a, a, undefined],
  ["仅 hand 改动", a, a, b, { kind: "pull", base: a, next: b }],
  ["仅 brain 改动", a, b, a, { kind: "push", base: a, next: b }],
  ["双方同改", a, b, b, { kind: "advance", next: b }],
  ["双方不同改", a, b, c, { kind: "conflict", base: a, brain: b, hand: c }],
  ["hand 文本变二进制", a, a, binary, { kind: "pull", base: a, next: binary }],
  ["hand 二进制化且 brain 改过", a, b, binary, { kind: "conflict", base: a, brain: b, hand: binary }],
  ["hand 二进制变文本", binary, absent, b, { kind: "pull", base: absent, next: b }],
  ["brain 文本变二进制", a, binary, a, { kind: "not_written_back", reason: "binary_on_brain", brain: binary }],
  ["brain 二进制变文本而 hand 仍是文本", a, b, a, { kind: "push", base: a, next: b }],
  ["brain 在 hand 二进制路径新建", binary, b, binary, { kind: "conflict", base: binary, brain: b, hand: binary }],
  ["镜像没有二进制副本不是删除", binary, absent, binary, undefined],
  ["brain 确认删除", a, absent, a, { kind: "push", base: a, next: absent }],
  ["hand 确认删除", a, a, absent, { kind: "pull", base: a, next: absent }],
  ["双方删除", a, absent, absent, { kind: "advance", next: absent }],
  ["无基线时不删除 hand", undefined, absent, a, { kind: "pull", base: absent, next: a }],
  ["brain 新建", undefined, a, absent, { kind: "push", base: absent, next: a }],
  ["只改可执行位", a, exec, a, { kind: "push", base: a, next: exec }],
  ["hand 链接", undefined, absent, link, { kind: "pull", base: absent, next: link }],
  ["brain 替换基线链接", link, a, link, { kind: "not_written_back", reason: "symlink", brain: a }],
  ["brain 删除基线链接", link, absent, link, { kind: "not_written_back", reason: "symlink", brain: absent }],
  ["brain 新建链接", undefined, link, absent, { kind: "not_written_back", reason: "symlink", brain: link }],
  ["未观察路径", a, undefined, a, { kind: "not_written_back", reason: "unobserved" }],
] as const) {
  test(`三方对账：${name}`, () => {
    assert.deepEqual(reconcile(side(base), side(brain), side(hand)), expected ? [{ path: "f", ...expected }] : []);
  });
}

test("只在有范围及不存在证据时填 absent；跳过项会遮住后代", () => {
  const paths = ["missing", "unreadable/child", "alias/child", "linked/child", "outside", "skipped", "bin", "deleted"];
  const scan = { entries: [{ path: "linked", ...link }, { path: "bin", ...binary }], skipped: [
    { path: "unreadable", reason: "unreadable" }, { path: "Alias", reason: "case_conflict" },
    { path: "skipped", reason: "unreadable" }, { path: "bin", reason: "binary" },
  ] } as const;
  const selected = observedSide({ entries: [...scan.entries], skipped: [...scan.skipped] }, paths,
    (name) => !["missing", "outside"].includes(name));
  assert.deepEqual([...selected], [["bin", binary], ["deleted", absent]]);
  const baseline = new Map(paths.map((name) => [name, a]));
  const actions = reconcile(baseline, selected, baseline);
  assert.deepEqual(actions.filter(({ kind }) => kind === "push" || kind === "advance").map(({ path }) => path), ["deleted"]);
  assert.equal(actions.filter(({ kind }) => kind === "not_written_back").length, 7);
});

test("基线持久化只推进确认项，absent 移除记录，独立 store 并发不丢更新", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mirror-baseline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = openBaselineStore(dir), again = openBaselineStore(dir);
  const mirrorId = randomUUID();
  assert.equal(await first.load(mirrorId), undefined);
  await first.save({ identity: { mirrorId }, root: dir, brainId: "brain", git: { branch: "main", head: null, changedPaths: 0, at: new Date().toISOString() },
    entries: new Map([["old", a], ["keep", a]]) });
  await Promise.all([
    first.advance(mirrorId, [{ path: "old", state: absent }, { path: "new", state: b }]),
    again.advance(mirrorId, [{ path: "mode", state: exec }]),
  ]);
  assert.deepEqual((await again.load(mirrorId))?.entries, new Map([["keep", a], ["new", b], ["mode", exec]]));
  await again.remove(mirrorId);
  assert.equal(await first.load(mirrorId), undefined);
  await assert.rejects(first.load("../state"), /mirror.invalid/);
});
