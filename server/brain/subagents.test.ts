import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { listOwnedSubagents, observeSubagentChanges, readSubagentTimeline, type BrainSubagentClient } from "./subagents.ts";

const child = {
  id: "child", parentAgentId: "mine", parentSubagentId: null, toolCallId: "launch",
  title: "Frontend", description: null, status: "running", provider: "claude",
  createdAt: "2026-12-10T09:00:00Z", updatedAt: "2026-12-10T09:00:00Z",
} as const;

test("the daemon's device-wide feed only invalidates the authorized parent", async () => {
  const changed: (string | undefined)[] = [];
  let handle!: (message: SessionOutboundMessage) => void;
  let released = false;
  const client = {
    observeEvents(_events, _options) {
      return {
        ready: Promise.resolve({ subscriptionId: "sub" }),
        subscribe({ update }: { update: typeof handle }) { handle = update; return () => {}; },
        async release() { released = true; },
      } as ReturnType<BrainSubagentClient["observeEvents"]>;
    },
    async listProviderSubagents(parentAgentId) {
      return { parentAgentId, subagents: [child], requestId: "request", error: null };
    },
  } satisfies Partial<BrainSubagentClient>;
  // timeline read is exercised separately.
  const daemon = client as BrainSubagentClient;
  const feed = observeSubagentChanges(daemon, "mine", new AbortController().signal, (id) => changed.push(id), (error) => { throw error; });
  await feed.ready;
  handle({ type: "agent.provider_subagents.update", payload: { kind: "upsert", subagent: { ...child, parentAgentId: "someone-else" } } });
  handle({ type: "agent.provider_subagents.update", payload: { kind: "timeline", parentAgentId: "mine", subagentId: "child", provider: "claude",
    item: { type: "assistant_message", text: "live" }, timestamp: child.createdAt, seq: 1, epoch: "child-epoch" } });
  assert.deepEqual(changed, ["child"]);
  assert.equal((await listOwnedSubagents(daemon, "mine"))[0].toolCallId, "launch");
  await assert.rejects(listOwnedSubagents(daemon, "someone-else"), /different parent/);
  feed.close();
  assert.equal(released, true);
});

test("child history follows its own cursor across pages, including a revised projected text row", async () => {
  const calls: unknown[] = [];
  const client = {
    async fetchProviderSubagentTimeline(parentAgentId, subagentId, options) {
      assert.equal(parentAgentId, "mine");
      assert.equal(subagentId, "child");
      calls.push(options?.cursor?.seq);
      const seq = calls.length === 1 ? 3 : 5;
      return {
        parentAgentId, subagentId, provider: "claude", requestId: "request", direction: "after", epoch: "e",
        endCursor: { epoch: "e", seq }, hasNewer: seq < 5, hasOlder: false, reset: false, staleCursor: false, gap: false, error: null,
        window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
        rows: [{ seq, seqStart: 1, seqEnd: seq, timestamp: child.createdAt, item: { type: "assistant_message", text: seq === 3 ? "first" : "first second" } }],
      };
    },
  } satisfies Partial<BrainSubagentClient>;
  const rows = [];
  for await (const event of readSubagentTimeline(client as BrainSubagentClient, "mine", child, { epoch: "e", seq: 2 }, new AbortController().signal)) rows.push(event);
  assert.deepEqual(calls, [2, 3]);
  assert.deepEqual(rows.map((event) => event.type === "subagent_checkpoint" ? event.cursor.seq :
    event.type === "subagent_timeline" ? [event.item.id, event.revision, event.item.text] : event.type),
  [["e:1", 3, "first"], 3, ["e:1", 5, "first second"], 5]);
});

test("the authoritative child snapshot precedes parent ready and terminal events", async () => {
  const { agentEvents } = await import("./timeline.ts");
  let status: "running" | "completed" = "running";
  let parentEvent!: (event: { event: { type: "turn_completed"; turnId: string } }) => void;
  const agent = {
    id: "mine",
    timeline: {
      subscribe(listener: typeof parentEvent) {
        parentEvent = listener;
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
      async refetch() { return { error: null, epoch: "parent", entries: [], hasNewer: false, window: { maxSeq: 0 } }; },
    },
    async refresh() { return { agent: { activeTurn: null, pendingPermissions: [] } }; },
  } as unknown as Parameters<typeof agentEvents>[0];
  const daemon = {
    observeEvents() {
      return { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} } as ReturnType<BrainSubagentClient["observeEvents"]>;
    },
    async listProviderSubagents(parentAgentId) {
      return { parentAgentId, subagents: [{ ...child, status }], requestId: "request", error: null };
    },
  } satisfies Partial<BrainSubagentClient>;
  const stream = agentEvents(agent, { history: "replay" }, new AbortController().signal, false, daemon as BrainSubagentClient);
  async function next() {
    const result = await stream.next();
    assert.ok(!result.done);
    return result.value;
  }
  try {
    const first = [await next(), await next(), await next(), await next()];
    assert.deepEqual(first.map((event) => event.type), ["checkpoint", "permissions", "subagents", "ready"]);
    assert.equal(first[2].type, "subagents");
    assert.equal(first[2].children[0].status, "running");
    status = "completed";
    parentEvent({ event: { type: "turn_completed", turnId: "parent-turn" } });
    const snapshot = await next();
    assert.equal(snapshot.type, "subagents");
    assert.equal(snapshot.children[0].status, "completed");
    assert.equal((await next()).type, "turn");
  } finally {
    await stream.return(undefined);
  }
});
