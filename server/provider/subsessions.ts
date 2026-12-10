import { createHash, randomUUID } from "node:crypto";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { remoteAgentCursor, type RemoteAgentEvent, type RemoteSubagent } from "../../shared/remote-agent.ts";

export const subagentProgressKey = "remote-hand.subagent-progress";
const progressSchema = z.object({
  cursor: remoteAgentCursor.optional(),
  // Paseo 保存的是正文增量。一行 projected transcript 延长时只送新后缀，跨 runtime 也一样。
  textLengths: z.record(z.string(), z.int().nonnegative()),
});
const savedSchema = z.object({
  brainId: z.string(),
  agentId: z.string(),
  children: z.record(z.string(), progressSchema),
});
type Progress = z.infer<typeof progressSchema>;
type Child = {
  sessionId: string;
  status: RemoteSubagent["status"];
  turnId: string;
};

export function createSubsessionProjection(options: {
  brainId: string;
  agentId: string;
  brainLabel: () => string;
  sessionId: string;
  cwd: string;
  emit: (event: ProviderEvent) => void;
  saved?: unknown;
}) {
  const { brainId, agentId, sessionId, cwd, emit } = options;
  const saved = savedSchema.safeParse(options.saved).data;
  const progress = new Map<string, Progress>(Object.entries(
    saved?.brainId === brainId && saved.agentId === agentId ? saved.children : {},
  ));
  const opened = new Map<string, Child>();
  const revisions = new Map<string, Map<string, number>>();
  const childSessionId = (id: string) => "remote-hand-child-" + createHash("sha256")
    .update(JSON.stringify([brainId, agentId, id])).digest("hex");
  const turnState = (child: Child, state: "started" | Exclude<RemoteSubagent["status"], "running">) => {
    emit({ type: "session.turn", sessionId: child.sessionId, turnId: child.turnId, state });
  };

  function publishChildren(children: readonly RemoteSubagent[]) {
    const pending = new Map(children.map((child) => [child.id, child]));
    for (const [id, child] of opened) {
      if (pending.has(id) || child.status !== "running") continue;
      turnState(child, "canceled");
      child.status = "canceled";
    }
    // 先登记直接父级，否则宿主不能接收子任务的嵌套子任务。
    for (let previousSize = -1; pending.size && pending.size !== previousSize;) {
      previousSize = pending.size;
      for (const [id, child] of pending) {
        const parent = child.parentSubagentId ? opened.get(child.parentSubagentId)?.sessionId : sessionId;
        if (!parent) continue;
        pending.delete(id);
        const current = opened.get(id);
        if (!current) {
          const provider = child.provider === "claude" ? "Claude" : child.provider;
          const label = child.title && child.title !== provider ? `${child.title} · ${provider}` : provider;
          const next = { sessionId: childSessionId(id), status: child.status, turnId: randomUUID() };
          emit({
            type: "session.opened", sessionId: next.sessionId, parentSessionId: parent,
            restoration: "parent", capabilities: ["session.subsession"], cwd,
            title: `${label} · ${options.brainLabel()}`, description: child.description ?? undefined,
            toolCallId: child.toolCallId ?? undefined,
          });
          emit({ type: "session.ready", sessionId: next.sessionId });
          opened.set(id, next);
          turnState(next, "started");
          if (child.status !== "running") turnState(next, child.status);
        } else if (child.status !== current.status) {
          if (child.status === "running") {
            current.turnId = randomUUID();
            turnState(current, "started");
          } else {
            turnState(current, child.status);
          }
          current.status = child.status;
        }
      }
    }
  }

  function publishItem(event: Extract<RemoteAgentEvent, { type: "subagent_timeline" }>) {
    const child = opened.get(event.childId);
    if (!child) return;
    const { item } = event;
    const { id } = item;
    if (typeof id !== "string") throw new Error("Remote subagent timeline item has no identity.");
    const checkpoint = progress.get(event.childId);
    if (checkpoint?.cursor?.epoch === event.epoch && checkpoint.cursor.seq >= event.revision) return;
    let seen = revisions.get(event.childId);
    if (!seen) revisions.set(event.childId, seen = new Map());
    if ((seen.get(id) ?? -1) >= event.revision) return;
    const isText = (item.type === "assistant_message" || item.type === "reasoning") && typeof item.text === "string";
    if (isText) {
      const text = item.text as string;
      const lengths = (checkpoint ?? { textLengths: {} }).textLengths;
      const delta = text.slice(lengths[id] ?? 0);
      lengths[id] = text.length;
      progress.set(event.childId, { ...checkpoint, textLengths: lengths });
      if (delta) {
        // 给新补的后缀独立事件 ID，messageId 保持一致由 Paseo 合并。
        emit(ProviderEventSchema.parse({
          type: "timeline.item", sessionId: child.sessionId, timestamp: event.timestamp,
          item: { ...item, id: `${id}:${event.revision}`, text: delta,
            ...(item.type === "assistant_message" && { messageId: item.messageId ?? id }) },
        }));
      }
    } else {
      emit(ProviderEventSchema.parse({ type: "timeline.item", sessionId: child.sessionId, timestamp: event.timestamp, item }));
    }
    seen.set(id, event.revision);
  }

  function checkpoint(event: Extract<RemoteAgentEvent, { type: "subagent_checkpoint" }>) {
    if (!opened.has(event.childId)) return false;
    const previous = progress.get(event.childId);
    if (previous?.cursor?.epoch === event.cursor.epoch && previous.cursor.seq >= event.cursor.seq) return false;
    const textLengths = Object.fromEntries(Object.entries(previous?.textLengths ?? {})
      .filter(([id]) => id.startsWith(`${event.cursor.epoch}:`)));
    progress.set(event.childId, { cursor: event.cursor, textLengths });
    // 已在完整检查点下覆盖的行不再需要单独去重。未覆盖的跨页投影先保留。
    const seen = revisions.get(event.childId);
    if (seen) for (const [id, revision] of seen) {
      if (revision <= event.cursor.seq) seen.delete(id);
    }
    return true;
  }

  return {
    publishChildren, publishItem, checkpoint,
    cursors: () => Object.fromEntries([...progress].flatMap(([id, value]) => value.cursor ? [[id, value.cursor]] : [])),
    saved: () => ({ brainId, agentId, children: Object.fromEntries(progress) }),
  };
}
