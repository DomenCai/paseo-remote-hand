import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { mirrorStreams, type HandSyncInput, type MirrorLease } from "../../shared/mirror.ts";
import type { RemoteAgentPort } from "../../shared/remote-agent.ts";
import { toRemoteJson } from "../remote-agent-stream.ts";
import type { BrainSyncBarrier, MirrorPromptKey } from "./barrier.ts";
import { readMirrorJson, writeMirrorJson } from "./sync/baseline.ts";
import { readMirrorInfo } from "./sync/index.ts";
import { mirrorError } from "./sync/errors.ts";
import { pluginStateDir } from "../state.ts";

export const mirrorOutcome = z.enum(["completed", "failed", "canceled"]);
const turnEvidence = z.strictObject({ turnId: z.string(), state: mirrorOutcome, startedAt: z.number().optional(), endedAt: z.number(), observed: z.literal(true).optional() });
const rejection = z.strictObject({ message: z.string().max(500) });

/** 这些文件只保存身份和证据，不保存提示正文；查询不依赖原来的端口。 */
export function brainMirrorJournal(paseoHome: string) {
  function file(kind: string, ...key: string[]) {
    const hash = createHash("sha256").update(JSON.stringify(key)).digest("hex");
    return path.join(pluginStateDir(paseoHome), "mirror-brain", kind, `${hash}.json`);
  }
  const promptFile = (kind: string, key: MirrorPromptKey) => file(kind, key.deviceId, key.agentId, key.clientMessageId);
  const work = new Map<string, Promise<unknown>>();
  function ordered<T>(key: string, action: () => Promise<T>) {
    const previous = work.get(key);
    const next = previous ? previous.then(action, action) : action();
    work.set(key, next);
    const clear = () => { if (work.get(key) === next) work.delete(key); };
    void next.then(clear, clear);
    return next;
  }
  const workKey = (deviceId: string, agentId: string) => file("latest", deviceId, agentId);
  return {
    readPromptRejection: (key: MirrorPromptKey) => readMirrorJson(promptFile("rejected", key), rejection),
    recordPromptRejection: (key: MirrorPromptKey, error: z.infer<typeof rejection>) => writeMirrorJson(promptFile("rejected", key), rejection.parse(error)),
    dispatched: (key: MirrorPromptKey) => readMirrorJson(promptFile("dispatch", key), z.literal(true)),
    dispatch: (key: MirrorPromptKey) => writeMirrorJson(promptFile("dispatch", key), true),
    outcome: (deviceId: string, agentId: string, turnId: string) => readMirrorJson(file("turn", deviceId, agentId, turnId), mirrorOutcome),
    start(deviceId: string, agentId: string, turnId: string, startedAt = Date.now()) {
      return ordered(workKey(deviceId, agentId), () => writeMirrorJson(file("start", deviceId, agentId, turnId), startedAt));
    },
    async ended(deviceId: string, agentId: string, turnId?: string) {
      const latest = workKey(deviceId, agentId);
      await work.get(latest);
      return readMirrorJson(turnId ? file("evidence", deviceId, agentId, turnId) : latest, turnEvidence);
    },
    finish(deviceId: string, agentId: string, turnId: string, state: z.infer<typeof mirrorOutcome>, endedAt = Date.now(),
      observed?: { startedAt?: number }) {
      const latest = workKey(deviceId, agentId);
      return ordered(latest, async () => {
        const turnFile = file("evidence", deviceId, agentId, turnId);
        const prior = await readMirrorJson(turnFile, turnEvidence);
        if (prior?.observed) return prior;
        const startedAt = observed?.startedAt ?? await readMirrorJson(file("start", deviceId, agentId, turnId), z.number());
        const record = turnEvidence.parse({ turnId, state, startedAt, endedAt, ...(observed && { observed: true }) });
        if (!prior) await writeMirrorJson(file("turn", deviceId, agentId, turnId), state);
        await writeMirrorJson(turnFile, record);
        const previous = await readMirrorJson(latest, turnEvidence);
        if (!previous || previous.turnId === turnId || endedAt >= previous.endedAt) await writeMirrorJson(latest, record);
        return record;
      });
    },
  };
}

export async function runHandSync({ agentId, mirror, port, signal, turnId }: { agentId: string; mirror: MirrorLease; port: RemoteAgentPort; signal: AbortSignal; turnId?: string }, sync: HandSyncInput) {
  const method = mirrorStreams["mirror.sync"];
  const params = method.input.parse({ agentId, ...mirror, reason: "manual", sync, turnId });
  for await (const data of port.open("mirror.sync", toRemoteJson(params), signal)) {
    const event = method.event.parse(data);
    if (event.type === "manual_result") return { text: event.text, isError: event.isError };
  }
  throw new Error("Mirror sync ended without a result.");
}

export function createBrainSyncBarrier(paseoHome: string): BrainSyncBarrier {
  const journal = brainMirrorJournal(paseoHome);
  return {
    async placeMirror({ deviceId, mirror, handCwd, summary }) {
      const { layout, project, metadata } = await readMirrorInfo(paseoHome, deviceId, mirror);
      const stats = metadata?.summary ?? summary;
      const context = [
        `You are in a writable, text-only mirror at ${JSON.stringify(layout.root)}. On the hand the same relative paths are under ${JSON.stringify(handCwd)}.`,
        stats && `Snapshot: ${stats.textFiles} text files (${stats.textBytes} bytes), skipped counts: ${JSON.stringify(stats.skipped)}. Git snapshot (not live): ${JSON.stringify(stats.git)}.`,
        metadata && `Skipped-path details: ${JSON.stringify(metadata.skippedPath)}.`,
        "Binary files exist only on the hand. Use native tools to read and edit the mirror; use hand_bash for git, builds and tests and hand_paseo for project-related Paseo calls. Do not use brain Bash to mutate the project or launch project agents.",
        "Native subagents share this mirror. Give each task its own paths; pass the mirror root, its coverage, and the hand project path. When hand tools are available, a subagent can explicitly push only the files its command needs and pull only its output. For another provider use hand_paseo on the hand.",
      ].filter(Boolean).join("\n");
      return { cwd: layout.root, project, context };
    },
    async currentLease({ deviceId, mirror, signal }) { return (await readMirrorInfo(paseoHome, deviceId, mirror, signal)).lease; },
    readPromptRejection: journal.readPromptRejection,
    recordPromptRejection: journal.recordPromptRejection,
  };
}
