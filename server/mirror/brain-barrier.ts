import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { handTools } from "../../shared/hand-tools.ts";
import { mirrorStreams, type HandSyncInput, type SyncReport } from "../../shared/mirror.ts";
import { classifyPaseoArgs } from "../hand-tools/paseo.ts";
import { toRemoteJson } from "../remote-agent-stream.ts";
import type { BrainCommandContext, BrainSyncBarrier, MirrorPromptKey } from "./barrier.ts";
import { readMirrorJson, writeMirrorJson } from "./sync/baseline.ts";
import { readMirrorInfo } from "./sync/index.ts";
import { mirrorError } from "./sync/errors.ts";
import { pluginStateDir } from "../state.ts";

export const mirrorOutcome = z.enum(["completed", "failed", "canceled"]);
const rejection = z.strictObject({ message: z.string().max(500) });

/** 这些文件只保存身份和证据，不保存提示正文；查询不依赖原来的端口。 */
export function brainMirrorJournal(paseoHome: string) {
  function file(kind: string, ...key: string[]) {
    const hash = createHash("sha256").update(JSON.stringify(key)).digest("hex");
    return path.join(pluginStateDir(paseoHome), "mirror-brain", kind, `${hash}.json`);
  }
  const promptFile = (kind: string, key: MirrorPromptKey) => file(kind, key.deviceId, key.agentId, key.clientMessageId);
  return {
    readPromptRejection: (key: MirrorPromptKey) => readMirrorJson(promptFile("rejected", key), rejection),
    recordPromptRejection: (key: MirrorPromptKey, error: z.infer<typeof rejection>) => writeMirrorJson(promptFile("rejected", key), rejection.parse(error)),
    dispatched: (key: MirrorPromptKey) => readMirrorJson(promptFile("dispatch", key), z.literal(true)),
    dispatch: (key: MirrorPromptKey) => writeMirrorJson(promptFile("dispatch", key), true),
    outcome: (deviceId: string, agentId: string, turnId: string) => readMirrorJson(file("turn", deviceId, agentId, turnId), mirrorOutcome),
    finish: (deviceId: string, agentId: string, turnId: string, outcome: z.infer<typeof mirrorOutcome>) =>
      writeMirrorJson(file("turn", deviceId, agentId, turnId), outcome),
  };
}

function needsSync({ tool, input }: BrainCommandContext, direction: "push" | "pull") {
  if (tool === "hand_bash") return true;
  const parsed = handTools.hand_paseo.input.safeParse(input);
  if (!parsed.success) return false; // 参数错误由工具自身回答，不先修改文件。
  const { sync } = classifyPaseoArgs(parsed.data.args);
  return direction === "push" ? sync.pushBefore : sync.pullAfter;
}

async function sync(context: BrainCommandContext, direction: "push" | "pull"): Promise<SyncReport> {
  const { agentId, mirror, port, signal, turnId } = context;
  const method = mirrorStreams["mirror.sync"];
  const params = direction === "push"
    ? { agentId, ...mirror, direction, reason: "before_command", turnId }
    : { agentId, ...mirror, direction, reason: "after_command" };
  for await (const data of port.open("mirror.sync", toRemoteJson(method.input.parse(params)), signal)) {
    const event = method.event.parse(data);
    if (event.type === "result") return event.report;
  }
  throw new Error("Mirror sync ended without a result.");
}

export async function runHandSync({ agentId, mirror, port, signal, turnId }: Pick<BrainCommandContext, "agentId" | "mirror" | "port" | "signal" | "turnId">, sync: HandSyncInput) {
  const method = mirrorStreams["mirror.sync"];
  const params = method.input.parse({ agentId, ...mirror, reason: "manual", sync, turnId });
  for await (const data of port.open("mirror.sync", toRemoteJson(params), signal)) {
    const event = method.event.parse(data);
    if (event.type === "manual_result") return { text: event.text, isError: event.isError };
  }
  throw new Error("Mirror sync ended without a result.");
}

function describe(report: SyncReport) {
  const conflicts = report.conflicts.slice(0, 10).map((p) => JSON.stringify(p)).join(", ");
  return [report.error && `${report.error.code}: ${report.error.detail}`, report.message,
    conflicts && `Conflicting paths: ${conflicts}. Use hand_sync diff to inspect each file before resolving the conflict.`,
    (report.notWrittenBackCount ?? report.notWrittenBack.length) > 0 && "Some paths could not be synchronized.",
  ].filter(Boolean).join(" ");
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
        "Prefer a native subagent for same-provider exploration. In its task, state the mirror root, the coverage above, and that the parent performs git, builds, tests and Paseo commands on the hand. For another provider use hand_paseo; report unavailable hand models rather than substituting one on the brain.",
      ].filter(Boolean).join("\n");
      return { cwd: layout.root, project, context };
    },
    async currentLease({ deviceId, mirror, signal }) { return (await readMirrorInfo(paseoHome, deviceId, mirror, signal)).lease; },
    readPromptRejection: journal.readPromptRejection,
    recordPromptRejection: journal.recordPromptRejection,
    async beforeHandCommand(context) {
      if (!needsSync(context, "push")) return;
      const report = await sync(context, "push");
      if (report.error || report.status !== "written_back") return { error: `This command did not run because mirror writeback was incomplete. ${describe(report)}` };
    },
    async afterHandCommand(context) {
      if (!needsSync(context, "pull")) return;
      const report = await sync(context, "pull");
      if (report.error || report.status !== "written_back") return { appendText: `This command ran, but the mirror pull was incomplete. Do not retry the command automatically. ${describe(report)}` };
    },
  };
}
