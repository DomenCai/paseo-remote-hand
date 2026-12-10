import type { PaseoAgentHandle } from "@getpaseo/client";
import type { RemoteAgentCursor, RemoteMirrorWork, RemoteTurnEnd } from "../../shared/remote-agent.ts";
import type { brainMirrorJournal } from "../mirror/brain-barrier.ts";
import { fetchPage } from "./timeline.ts";

interface NativeTask { id: string; status: string; toolCallId: string | null; updatedAt: string }

export function mirrorWorkFor(agent: PaseoAgentHandle, deviceId: string, journal: ReturnType<typeof brainMirrorJournal>) {
  return async (children: readonly NativeTask[] | undefined, ending: RemoteTurnEnd | undefined,
    activeTurnId: string | null, signal: AbortSignal, timing?: { startedAt?: number; endedAt: number }): Promise<RemoteMirrorWork> => {
    // 使用 daemon 本身的轮次时间；它异步投递的 hook 可能比流里的终态晚到。
    const evidence = ending && timing ? await journal.finish(deviceId, agent.id, ending.turnId, ending.state, timing.endedAt, timing)
      : await journal.ended(deviceId, agent.id, ending?.turnId);
    // 另一个父轮还在写镜像，或子任务未结束时，任何旧轮的终态均不可触发自动推送。
    if (activeTurnId && activeTurnId !== ending?.turnId || !children || children.some((c) => c.status === "running"))
      return { waiting: true };
    const latest = ending ? { turnId: ending.turnId, state: ending.state } : evidence && { turnId: evidence.turnId, state: evidence.state };
    if (!children.length) return { waiting: false, latest };
    if (!evidence || !latest) return { waiting: true };

    const relevant = children.map((task) => ({ ...task, at: Date.parse(task.updatedAt) }));
    // 子任务先成为终态，主 Claude 可能尚未收到回报。ready 不能用早于该终态的父轮写回。
    if (relevant.some(({ at }) => !Number.isFinite(at) || at > evidence.endedAt)) return { waiting: true };
    if (latest.state === "canceled") return { waiting: false, latest };
    const handbacks = relevant.filter(({ at }) => evidence.startedAt === undefined || at >= evidence.startedAt);
    if (!handbacks.length) return { waiting: false, latest };

    // 能看到带身份的 handback 时用对应行。Paseo 对部分 Claude 原生任务只导出描述符；
    // 此时等父轮在子任务终态后确有活动（如自主回复），或等同步工具调用交回结果。
    const handled = new Set<string>();
    let through: number | undefined;
    let cursor: RemoteAgentCursor | undefined;
    for (;;) {
      signal.throwIfAborted();
      const page = await fetchPage(agent, { direction: "after", cursor, limit: 100, projection: "canonical" });
      through ??= page.window.maxSeq;
      for (const row of page.entries) {
        if (row.turnId !== latest.turnId) continue;
        const { item } = row;
        const at = Date.parse(row.timestamp);
        for (const task of handbacks) {
          if (item.type === "tool_call" && item.name === "task_notification" && item.metadata?.source === "claude_task_notification" &&
              (item.metadata.toolUseId === task.toolCallId || item.metadata.taskId === task.id)) handled.add(task.id);
          if ((at > task.at && item.type === "assistant_message") ||
              (at >= task.at && item.type === "tool_call" && item.callId === task.toolCallId && item.status !== "running")) handled.add(task.id);
        }
      }
      if (handled.size === handbacks.length) return { waiting: false, latest };
      const next = page.endCursor;
      if (!page.hasNewer || !next || next.seq >= through || (cursor && next.seq <= cursor.seq)) return { waiting: true };
      cursor = next;
    }
  };
}
