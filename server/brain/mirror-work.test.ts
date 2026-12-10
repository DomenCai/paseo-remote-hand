import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { PaseoAgentHandle } from "@getpaseo/client";
import { brainMirrorJournal } from "../mirror/brain-barrier.ts";
import { mirrorWorkFor } from "./mirror-work.ts";

const time = (at: number) => new Date(at).toISOString();

test("镜像写回等最后一次回报与父 Claude 收尾，恢复只采用真实轮次证据", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "mirror-work-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = brainMirrorJournal(dir);
  const journalAfterReload = brainMirrorJournal(dir);
  const timeline: { turnId: string; timestamp: string; item: object }[] = [];
  // SAFETY: 只提供查询父轮时间线所需的 Paseo 接口。
  const agent = { id: "parent", timeline: {
    async refetch() { return { entries: timeline, window: { maxSeq: timeline.length }, hasNewer: false }; },
  } } as unknown as PaseoAgentHandle;
  const inspect = mirrorWorkFor(agent, "device", journalAfterReload);
  const signal = new AbortController().signal;
  const task = (status: string, updated: number) => ({ id: "task", toolCallId: "tool-use", status, updatedAt: time(updated) });
  await journal.start("device", agent.id, "foreground-turn-1", 10);
  await journal.finish("device", agent.id, "foreground-turn-1", "completed", 20);
  assert.deepEqual(await inspect([task("running", 18)], undefined, null, signal), { waiting: true });
  assert.deepEqual(await inspect([task("completed", 25)], undefined, null, signal), { waiting: true });
  assert.deepEqual(await inspect([task("completed", 25)], undefined, "autonomous-turn-2", signal), { waiting: true });

  await journal.start("device", agent.id, "autonomous-turn-2", 24);
  await journal.finish("device", agent.id, "autonomous-turn-2", "completed", 40);
  assert.deepEqual(await inspect([task("completed", 25)], undefined, null, signal), { waiting: true });
  timeline.push({ turnId: "autonomous-turn-2", timestamp: time(29), item: {
    type: "tool_call", name: "task_notification", metadata: { source: "claude_task_notification", toolUseId: "another-task" },
  } });
  assert.deepEqual(await inspect([task("completed", 25)], undefined, null, signal), { waiting: true });
  timeline.push({ turnId: "autonomous-turn-2", timestamp: time(31), item: { type: "assistant_message" } });
  assert.deepEqual(await inspect([task("completed", 25)], undefined, null, signal), {
    waiting: false, latest: { turnId: "autonomous-turn-2", state: "completed" },
  });

  await journal.start("device", agent.id, "foreground-turn-3", 50);
  await journal.finish("device", agent.id, "foreground-turn-3", "completed", 70);
  timeline.push({ turnId: "foreground-turn-3", timestamp: time(65), item: {
    type: "tool_call", name: "Agent", callId: "tool-use", status: "completed",
  } });
  assert.deepEqual(await inspect([task("completed", 64)], undefined, null, signal), {
    waiting: false, latest: { turnId: "foreground-turn-3", state: "completed" },
  });
});
