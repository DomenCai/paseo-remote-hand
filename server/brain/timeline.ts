import type { PaseoAgentHandle, PaseoAgentTimelineEvent } from "@getpaseo/client";
import { z } from "zod";
import { remoteAgentObject, type RemoteAgentCursor, type RemoteAgentEvent, type RemoteSubagent, type RemoteTurnEnd } from "../../shared/remote-agent.ts";
import { RemoteEventQueue, toRemoteJson } from "../remote-agent-stream.ts";
import { listOwnedSubagents, observeSubagentChanges, readSubagentTimeline, type BrainSubagentClient } from "./subagents.ts";

type Page = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>;
export const promptPrefixKey = "remote-hand.prompt-prefix";
const promptPrefixSchema = z.object({ clientMessageId: z.string().min(1), length: z.int().positive() });

export async function fetchPage(agent: PaseoAgentHandle, options: Parameters<PaseoAgentHandle["timeline"]["refetch"]>[0]) {
  const page = await agent.timeline.refetch(options);
  if (page.error) throw new Error(page.error);
  return page;
}

/** 查已落盘的用户消息；没有证据与找到无 turnId 的消息是不同结果。 */
export async function findPrompt(agent: PaseoAgentHandle, clientMessageId: string, signal: AbortSignal, cursor?: RemoteAgentCursor) {
  for (;;) {
    signal.throwIfAborted();
    const page = await fetchPage(agent, { direction: "after", cursor, limit: 100 });
    signal.throwIfAborted();
    const row = page.entries.find(({ item }) => item.type === "user_message" && item.clientMessageId === clientMessageId);
    if (row) return row;
    if (page.reset && cursor) { cursor = undefined; continue; }
    if (!page.hasNewer || !page.endCursor || (cursor && page.endCursor.seq <= cursor.seq)) return;
    cursor = page.endCursor;
  }
}

function project(page: Page, prefix: z.infer<typeof promptPrefixSchema> | undefined): RemoteAgentEvent[] {
  return page.entries.map(({ item, timestamp, seqStart, seqEnd }) => ({
    type: "timeline", timestamp, revision: seqEnd,
    // 锚定提交 ID，只从这一行移除已记录的前缀。保留内容及稳定 ID 供 hand 合并增量。
    item: remoteAgentObject.parse(toRemoteJson({
      ...item, id: `${page.epoch}:${seqStart}`,
      ...(prefix && item.type === "user_message" && item.clientMessageId === prefix.clientMessageId && {
        text: item.text.slice(prefix.length),
      }),
    })),
  }));
}

type ObservedTurn = Extract<RemoteAgentEvent, { type: "turn" }> & { at?: number };
type Change = "timeline" | "permissions" | "restored" | "subagents" | ObservedTurn;

export type MirrorWorkEvidence = (
  children: readonly RemoteSubagent[] | undefined, ending: RemoteTurnEnd | undefined, activeTurnId: string | null, signal: AbortSignal,
  timing?: { startedAt?: number; endedAt: number },
) => Promise<Extract<RemoteAgentEvent, { type: "ready" }>["mirrorWork"]>;

export async function* agentEvents(
  agent: PaseoAgentHandle,
  input: { cursor?: RemoteAgentCursor; history: "replay" | "skip"; childCursors?: Record<string, RemoteAgentCursor> },
  signal: AbortSignal,
  prefixesPrompts: boolean,
  subagents?: BrainSubagentClient,
  mirrorWork?: MirrorWorkEvidence,
): AsyncGenerator<RemoteAgentEvent> {
  const queue = new RemoteEventQueue<Change>(1024);
  let cursor = input.cursor;
  let dirty = false;
  let permissionDirty = false;
  let restored = false;
  let children: RemoteSubagent[] | undefined;
  let childrenDirty = false;
  let childWorkQueued = false;
  const dirtyChildren = new Set<string>();
  const childCursors = input.childCursors && new Map(Object.entries(input.childCursors));
  const childSubscription = subagents && observeSubagentChanges(subagents, agent.id, signal, (id, all) => {
    if (id) {
      if (!childCursors) return;
      dirtyChildren.add(id);
    } else {
      childrenDirty = true;
      if (all) for (const child of children ?? []) dirtyChildren.add(child.id);
    }
    if (!childWorkQueued) queue.push("subagents");
    childWorkQueued = true;
  }, (error) => queue.end(error instanceof Error ? error : new Error(String(error))));
  const seenStarts = new Map<string, number>();
  const subscription = agent.timeline.subscribe((message: PaseoAgentTimelineEvent) => {
    const { event } = message;
    switch (event.type) {
      case "error":
        queue.end(new Error(event.error));
        break;
      case "replacement":
      case "subscription_restored":
        if (!restored) queue.push("restored");
        restored = true;
        break;
      case "timeline":
        if (!dirty) queue.push("timeline");
        dirty = true;
        break;
      case "permission_requested":
      case "permission_resolved":
        if (!permissionDirty) queue.push("permissions");
        permissionDirty = true;
        break;
      case "turn_started":
      case "turn_completed":
      case "turn_failed":
      case "turn_canceled":
        if (!event.turnId) break;
        const at = "timestamp" in message ? Date.parse(message.timestamp) : NaN;
        queue.push({
          type: "turn", turnId: event.turnId, ...(Number.isFinite(at) && { at }),
          state: event.type === "turn_started" ? "started" : event.type === "turn_completed" ? "completed" :
            event.type === "turn_failed" ? "failed" : "canceled",
          ...(event.type === "turn_failed" && { error: { message: event.error, code: event.code, diagnostic: event.diagnostic } }),
          ...(event.type === "turn_completed" && { usage: event.usage, metrics: event.metrics }),
        });
        break;
    }
  });

  async function* syncTimeline(): AsyncGenerator<RemoteAgentEvent> {
    let through: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const page = await fetchPage(agent, { direction: "after", cursor, limit: 100 });
      signal.throwIfAborted();
      if (page.reset && cursor) {
        yield { type: "history_gap" };
        cursor = undefined;
        through = undefined;
        continue;
      }
      through ??= page.window.maxSeq;
      let prefix = promptPrefixSchema.safeParse(page.agent?.metadata?.[promptPrefixKey]).data;
      if (prefixesPrompts && (!prefix || !page.agent?.lastUserMessageAt) && page.entries.some(({ item }) => item.type === "user_message")) {
        // 0.17.3 先取 agent 快照再取行；并发的首条消息可能刚好落在两次读取之间。
        const result = await agent.refresh();
        signal.throwIfAborted();
        if (!result) throw new Error("Remote agent is no longer available.");
        prefix = promptPrefixSchema.safeParse(result.agent.metadata?.[promptPrefixKey]).data;
      }
      for (const event of project(page, prefix)) yield event;
      const seq = page.hasNewer ? page.endCursor?.seq : page.window.maxSeq;
      if (seq === undefined || (page.hasNewer && cursor && seq <= cursor.seq)) {
        throw new Error("Brain returned a timeline page without progress.");
      }
      const next = { epoch: page.epoch, seq };
      if (cursor?.epoch !== next.epoch || cursor.seq !== next.seq) {
        cursor = next;
        yield { type: "checkpoint", cursor };
      }
      if (!page.hasNewer || seq >= through) return;
    }
  }

  async function* snapshot(ready: boolean): AsyncGenerator<RemoteAgentEvent> {
    signal.throwIfAborted();
    const result = await agent.refresh();
    if (!result) throw new Error("Remote agent is no longer available.");
    signal.throwIfAborted();
    const { agent: state } = result;
    yield { type: "permissions", requests: state.pendingPermissions.map((request) => {
      const { provider: _provider, ...rest } = request;
      return remoteAgentObject.parse(toRemoteJson(rest));
    }) };
    if (ready) {
      yield* syncChildren();
      const activeTurnId = state.activeTurn?.turnId ?? null;
      yield {
        type: "ready", activeTurnId,
        ...(mirrorWork && { mirrorWork: await mirrorWork(children, undefined, activeTurnId, signal) }),
        ...(state.status === "error" && state.lastError && { error: { message: state.lastError } }),
        ...(state.lastUsage && { usage: state.lastUsage }),
      };
    }
  }

  async function* syncChildren(): AsyncGenerator<RemoteAgentEvent> {
    if (!subagents) return;
    signal.throwIfAborted();
    childrenDirty = false;
    const next = await listOwnedSubagents(subagents, agent.id);
    signal.throwIfAborted();
    const known = new Set(children?.map(({ id }) => id));
    for (const { id } of next) if (!known.has(id)) dirtyChildren.add(id);
    children = next;
    yield { type: "subagents", children };
  }

  async function* syncChildHistory(): AsyncGenerator<RemoteAgentEvent> {
    const selected = new Set(dirtyChildren);
    dirtyChildren.clear();
    if (!subagents || !childCursors) return;
    for (const child of children ?? []) {
      if (!selected.has(child.id)) continue;
      for await (const event of readSubagentTimeline(subagents, agent.id, child, childCursors.get(child.id), signal)) {
        if (event.type === "subagent_checkpoint") childCursors.set(event.childId, event.cursor);
        yield event;
      }
    }
  }

  signal.addEventListener("abort", subscription, { once: true });
  try {
    signal.throwIfAborted();
    await subscription.ready;
    await childSubscription?.ready;
    signal.throwIfAborted();
    if (!cursor && input.history === "skip") {
      const page = await fetchPage(agent, { direction: "tail", limit: 1 });
      cursor = { epoch: page.epoch, seq: page.window.maxSeq };
      yield { type: "checkpoint", cursor };
    } else {
      yield* syncTimeline();
    }
    yield* snapshot(true);
    yield* syncChildHistory();
    for await (const change of queue.read(signal)) {
      if (change === "timeline") {
        dirty = false;
        yield* syncTimeline();
      } else if (change === "permissions") {
        permissionDirty = false;
        yield* snapshot(false);
      } else if (change === "restored") {
        restored = false;
        yield* syncTimeline();
        yield* snapshot(true);
        for (const { id } of children ?? []) dirtyChildren.add(id);
        yield* syncChildHistory();
      } else if (change === "subagents") {
        childWorkQueued = false;
        if (childrenDirty) yield* syncChildren();
        yield* syncChildHistory();
      } else {
        // 先补齐本轮输出，再宣布本轮结束；turn_started 保持在本轮输出之前。
        const { at, ...event } = change;
        if (event.state === "started") {
          if (at !== undefined) {
            seenStarts.clear();
            seenStarts.set(event.turnId, at);
          }
        } else {
          yield* syncTimeline();
          yield* syncChildren();
          if (mirrorWork) {
            const current = await agent.refresh();
            const startedAt = seenStarts.get(event.turnId);
            seenStarts.delete(event.turnId);
            const evidence = await mirrorWork(children, { ...event, state: event.state }, current?.agent.activeTurn?.turnId ?? null, signal,
              at === undefined ? undefined : { startedAt, endedAt: at });
            yield { ...event, mirrorWork: evidence };
            continue;
          }
        }
        yield event;
      }
    }
  } finally {
    signal.removeEventListener("abort", subscription);
    subscription();
    childSubscription?.close();
    queue.end();
  }
}
