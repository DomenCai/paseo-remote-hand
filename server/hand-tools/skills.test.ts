import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCapabilities } from "../hand-capabilities.ts";
import { StateStore } from "../state.ts";

test("skill 副本拆分时保留代表 ID；重启、撤权和链接改指不扩大授权", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "hand-skills-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const codex = join(home, "alternate-codex"),
    data = join(home, "state");
  const a = join(home, ".agents/skills/one"),
    b = join(home, ".claude/skills/two");
  const doc = "---\nname: sample\ndescription: >-\n  A multiline\n  description\n---\nUse the attachment.";
  for (const p of [a, b]) {
    await mkdir(join(p, "scripts"), { recursive: true });
    await writeFile(join(p, "SKILL.md"), doc);
    await writeFile(join(p, "scripts/run"), "v1");
  }
  await writeFile(join(b, ".paseo-managed-files.json"), "{}");
  await mkdir(join(codex, "skills"), { recursive: true });
  await symlink(a, join(codex, "skills/alias"), "dir");
  await symlink(join(home, "missing"), join(codex, "skills/broken"), "dir");
  await mkdir(join(codex, "skills/invalid"));
  await writeFile(join(codex, "skills/invalid/SKILL.md"), "---\nname: empty\n---\n");
  const create = () => createCapabilities(new StateStore(data), () => undefined, home, codex);
  const c = create();
  t.after(c.close);
  await c.scan();
  assert.equal(c.skills.rows.length, 1);
  const [one] = c.skills.rows;
  assert.equal(one.realPath, a);
  assert.equal(one.sources.length, 3);
  assert.equal(one.selected, false);
  assert.equal(one.description, "A multiline description");
  assert.ok(one.paseoManaged && one.hasScripts);
  assert.deepEqual(c.skills.issues.map((i) => i.reason).sort(), ["broken-link", "missing-fields"]);
  c.skills.set([one.id]);
  const again = create();
  t.after(again.close);
  const { skills } = await again.capture(false);
  assert.equal(skills[0].id, one.id);
  const seen = new Map(),
    signal = new AbortController().signal;
  const read = (path?: string) => again.skills.read(skills, seen, { id: one.id, path }, false, signal);
  assert.match((await read()).text, /Shell: unavailable[\s\S]*Use the attachment/);
  await writeFile(join(b, "scripts/run"), "different");
  await again.scan();
  assert.deepEqual(
    again.skills.rows.map((r) => [r.conflict, r.selected, r.differingFiles]),
    [
      [true, true, ["scripts/run"]],
      [true, false, ["scripts/run"]],
    ],
  );
  assert.throws(() => again.skills.set(again.skills.rows.map((r) => r.id)), /conflict/);
  await writeFile(join(a, "scripts/run"), "new");
  assert.match((await read("scripts/run")).text, /已更新[\s\S]*new/);
  await assert.rejects(read("../two/SKILL.md"));
  await symlink(join(b, "SKILL.md"), join(a, "external"));
  await assert.rejects(read("external"));
  again.skills.set([]);
  await assert.rejects(read(), /authorized/);
  // 代表入口可以是软链；取消勾选不是唯一一道边界。
  const alias = join(codex, "skills/alias");
  const outside = join(home, "original");
  await mkdir(outside);
  await writeFile(join(outside, "SKILL.md"), doc.replace("sample", "linked"));
  await unlink(alias);
  await symlink(outside, alias, "dir");
  await again.scan();
  const linked = again.skills.rows.find((r) => r.name === "linked")!;
  again.skills.set([linked.id]);
  const fixed = await again.capture(false);
  await unlink(alias);
  await symlink(b, alias, "dir");
  await assert.rejects(again.skills.read(fixed.skills, seen, { id: linked.id }, false, signal), /authorized/);
});

test("skill 索引超过上限时拒绝勾选；勾选后描述变长则截短描述，保证首条消息能创建会话", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "hand-skill-index-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (description: string) => {
    for (let i = 0; i < 100; i++) {
      const dir = join(home, ".agents/skills", "s" + i);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: skill-${i}\ndescription: ${description}\n---\nBody.`);
    }
  };
  const c = createCapabilities(new StateStore(join(home, "state")), () => undefined, home, join(home, "codex"));
  t.after(c.close);
  await write("x".repeat(1500)); // 每条截到 1024 字符后，100 条约 100 KiB。
  await c.scan();
  const all = c.skills.rows.map((s) => s.id);
  assert.throws(() => c.skills.set(all), /exceed 64 KiB/);
  await write("short");
  await c.scan();
  c.skills.set(all);
  await write("y".repeat(1500)); // 勾选后描述变长，超过上限。
  await c.scan();
  const index = c.skills.index();
  assert.equal(index.length, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(index.map(({ id, name, description }) => ({ id, name, description })))) <= 64 * 1024);
  assert.ok(index.every((s) => s.description.startsWith("y") && s.description.length < 1024));
});

test("skill 索引按最终字节数截短；截到最短仍超限时明确报错，不发送超限请求", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "hand-skill-index-bytes-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (count: number, name: (i: number) => string, description: string) => {
    for (let i = 0; i < count; i++) {
      const dir = join(home, ".agents/skills", "s" + i);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${name(i)}\ndescription: ${description}\n---\nBody.`);
    }
  };
  const c = createCapabilities(new StateStore(join(home, "state")), () => undefined, home, join(home, "codex"));
  t.after(c.close);
  await write(550, (i) => `s-${i}`, "short");
  await c.scan();
  c.skills.set(c.skills.rows.map((s) => s.id));
  await write(550, (i) => `s-${i}`, "中文描述".repeat(300)); // 中文每字 3 字节。
  await c.scan();
  const index = c.skills.index();
  assert.equal(index.length, 550);
  assert.ok(Buffer.byteLength(JSON.stringify(index.map(({ id, name, description }) => ({ id, name, description })))) <= 64 * 1024);
  // 名称变长后，描述截到最短仍超限：报错而不是发送超限的索引。
  await write(550, (i) => `s-${i}-` + "n".repeat(60), "short");
  await c.scan();
  assert.throws(() => c.skills.index(), /even with shortened descriptions/);
});
