import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { remoteAgentObject, type RemoteAgentCursor, type RemoteAgentEvent, type RemoteSubagent } from "../../shared/remote-agent.ts";
import { toRemoteJson } from "../remote-agent-stream.ts";

export type BrainSubagentClient = Pick<DaemonClient, "listProviderSubagents" | "fetchProviderSubagentTimeline" | "observeEvents">;

/** 只在已校验 owner 的父会话上调用。daemon 的 update 订阅是整台机器范围。 */
export async function listOwnedSubagents(client: BrainSubagentClient, agentId: string): Promise<RemoteSubagent[]> {
  const { parentAgentId, subagents, error } = await client.listProviderSubagents(agentId);
  if (error) throw new Error(error);
  if (parentAgentId !== agentId || subagents.some((child) => child.parentAgentId !== agentId)) {
    throw new Error("Brain returned subagents for a different parent.");
  }
  return subagents.map(({ id, parentSubagentId, title, description, status, toolCallId, provider, updatedAt }) => ({
    id, parentSubagentId: parentSubagentId ?? null, title, description, status, toolCallId, provider, updatedAt,
  }));
}

export function observeSubagentChanges(client: BrainSubagentClient, agentId: string, signal: AbortSignal, changed: (id?: string, all?: boolean) => void, failed: (error: unknown) => void) {
  const subscription = client.observeEvents(["agent.provider_subagents.update"], { signal });
  const unsubscribe = subscription.subscribe({
    snapshot: () => changed(undefined, true),
    update(message) {
      if (message.type !== "agent.provider_subagents.update") return;
      const { payload } = message;
      const parent = payload.kind === "upsert" ? payload.subagent.parentAgentId : payload.parentAgentId;
      if (parent === agentId) changed(payload.kind === "timeline" ? payload.subagentId : undefined);
    },
    error: failed,
  });
  return { ready: subscription.ready, close: () => { unsubscribe(); void subscription.release().catch(() => {}); } };
}

export async function* readSubagentTimeline(
  client: BrainSubagentClient, parentAgentId: string, child: RemoteSubagent, cursor: RemoteAgentCursor | undefined, signal: AbortSignal,
): AsyncGenerator<RemoteAgentEvent> {
  let through: number | undefined;
  for (;;) {
    signal.throwIfAborted();
    const page = await client.fetchProviderSubagentTimeline(parentAgentId, child.id, { direction: "after", cursor, limit: 100 });
    signal.throwIfAborted();
    if (page.error) throw new Error(page.error);
    if (page.parentAgentId !== parentAgentId || page.subagentId !== child.id || page.provider !== child.provider) {
      throw new Error("Brain returned a timeline for a different subagent.");
    }
    if (page.reset && cursor) {
      yield { type: "history_gap" };
      cursor = undefined;
      through = undefined;
      continue;
    }
    through ??= page.window.maxSeq;
    for (const { item, timestamp, seq, seqStart, seqEnd } of page.rows) {
      const revision = seqEnd ?? seq;
      if (cursor && cursor.epoch === page.epoch && revision <= cursor.seq) continue;
      yield {
        type: "subagent_timeline", childId: child.id, epoch: page.epoch, revision, timestamp,
        item: remoteAgentObject.parse(toRemoteJson({ ...item, id: `${page.epoch}:${seqStart ?? seq}` })),
      };
    }
    const seq = page.hasNewer ? page.endCursor?.seq : page.window.maxSeq;
    if (seq === undefined || (page.hasNewer && cursor && seq <= cursor.seq)) {
      throw new Error("Brain returned a subagent timeline page without progress.");
    }
    if (cursor?.epoch !== page.epoch || cursor.seq !== seq) {
      cursor = { epoch: page.epoch, seq };
      yield { type: "subagent_checkpoint", childId: child.id, cursor };
    }
    if (!page.hasNewer || seq >= through) return;
  }
}
