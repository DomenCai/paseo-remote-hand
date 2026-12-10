import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { RemoteAgentEvent, RemoteSubagent } from "../../shared/remote-agent.ts";
import { createSubsessionProjection } from "./subsessions.ts";

test("native child identity is stable on restart, with only missing text delivered after catch-up", () => {
  const child: RemoteSubagent = {
    id: "front", parentSubagentId: null, title: "Frontend", description: null, provider: "claude",
    status: "running", updatedAt: "2026-12-10T10:00:00Z", toolCallId: "call-front",
  };
  const nested: RemoteSubagent = { ...child, id: "review", parentSubagentId: child.id, title: "Reviewer" };
  const events: ProviderEvent[] = [];
  const options = {
    brainId: "mini", agentId: "brain-conversation", brainLabel: () => "mm-xxt",
    sessionId: "parent", cwd: process.cwd(), emit: (event: ProviderEvent) => events.push(ProviderEventSchema.parse(event)),
  };
  const row = (revision: number, text: string): Extract<RemoteAgentEvent, { type: "subagent_timeline" }> => ({
    type: "subagent_timeline", childId: child.id, epoch: "child-epoch", revision, timestamp: child.updatedAt,
    item: { id: "child-epoch:1", type: "assistant_message", text },
  });
  const first = createSubsessionProjection(options);
  first.publishChildren([nested, child]);
  const [opened, nestedOpen] = events.filter(({ type }) => type === "session.opened");
  assert.equal(opened.title, "Frontend · Claude · mm-xxt");
  assert.equal(opened.parentSessionId, "parent");
  assert.equal(opened.toolCallId, child.toolCallId);
  assert.equal(nestedOpen.parentSessionId, opened.sessionId);
  assert.equal(nestedOpen.restoration, "parent");
  // A partial page can be repeated on the same provider handle after a transport reconnect.
  first.publishItem(row(2, "first"));
  first.publishItem(row(2, "first"));
  assert.equal(events.filter(({ type }) => type === "timeline.item").length, 1);
  assert.ok(first.checkpoint({ type: "subagent_checkpoint", childId: child.id, cursor: { epoch: "child-epoch", seq: 2 } }));
  const saved = JSON.parse(JSON.stringify(first.saved()));
  events.length = 0;
  const reopened = createSubsessionProjection({ ...options, sessionId: "reopened", saved });
  assert.deepEqual(reopened.cursors(), { front: { epoch: "child-epoch", seq: 2 } });
  reopened.publishChildren([{ ...child, status: "completed" }]);
  const remapped = events.find(({ type }) => type === "session.opened");
  assert.equal(remapped?.sessionId, opened.sessionId);
  assert.equal(remapped?.parentSessionId, "reopened");
  reopened.publishItem(row(2, "first"));
  reopened.publishItem(row(5, "first second"));
  const output = events.filter(({ type }) => type === "timeline.item");
  assert.equal(output.length, 1);
  assert.ok(output[0].item.type === "assistant_message");
  assert.equal(output[0].item.text, " second");
  assert.equal(output[0].item.messageId, "child-epoch:1");
  assert.equal(events.findLast(({ type }) => type === "session.turn")?.state, "completed");
  const other = createSubsessionProjection({ ...options, agentId: "another-conversation", saved });
  assert.deepEqual(other.cursors(), {});
  events.length = 0;
  other.publishChildren([child]);
  assert.notEqual(events.find(({ type }) => type === "session.opened")?.sessionId, opened.sessionId);
});
