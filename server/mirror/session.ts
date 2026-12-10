import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  MIRROR_LIMITS, MirrorLeaseSchema, MirrorPathSchema, TurnWritebackSchema, mirrorJsonBytes, mirrorStreams,
  type AppliedWritebackFiles, type MirrorLease, type SyncReport, type TurnWriteback,
} from "../../shared/mirror.ts";
import { remoteAgentEvents, type RemoteAgentPort, type RemoteTurnEnd } from "../../shared/remote-agent.ts";
import { remoteRequest } from "../remote-agent-stream.ts";
import type { HandSessionContext, HandSyncBarrier, MirrorPromptReceipt } from "./barrier.ts";
import { readMirrorJson, writeMirrorJson } from "./sync/baseline.ts";
import { mirrorError, mirrorErrorOf } from "./sync/errors.ts";
import { createMirrorSync, isGitWorktree, mirrorSyncStateSchema } from "./sync/index.ts";

type Context = HandSessionContext & { agentId?: string; turnId?: string };
type ReceiptContext = Parameters<HandSyncBarrier["afterPrompt"]>[0];
type SyncInput = z.output<typeof mirrorStreams["mirror.sync"]["input"]>;
const id = z.string().min(1);
const endingSchema = remoteAgentEvents.refine((e) => e.type === "turn" && e.state !== "started").transform((e) => e as RemoteTurnEnd);
const receiptError = z.strictObject({ message: z.string().max(500) });
const notSentSchema = z.strictObject({ type: z.literal("not_sent"), error: receiptError });
const receiptSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("turn"), turnId: id }), z.strictObject({ type: z.literal("completed") }),
  notSentSchema, z.strictObject({ type: z.literal("rejected"), error: receiptError }),
]);
const recordSchema = mirrorSyncStateSchema.extend({
  cwd: id, tree: id, sessionId: id, agentId: id.optional(),
  waiting: z.boolean().optional(),
});
const logSchema = z.strictObject({
  mirrors: z.array(recordSchema),
  prompts: z.array(z.strictObject({
    sessionId: id, agentId: id, clientMessageId: id, lease: MirrorLeaseSchema,
    intent: z.discriminatedUnion("type", [z.strictObject({ type: z.literal("start") }), z.strictObject({ type: z.literal("append"), turnId: id })]),
    receipt: receiptSchema.optional(),
  })),
  turns: z.array(z.strictObject({
    agentId: id, lease: MirrorLeaseSchema, report: TurnWritebackSchema,
    // 宿主终态与向 hand 交付的终态分开；写回报告与最终事件在同一次原子更新中提交。
    ending: endingSchema.optional(), delivered: endingSchema.optional(), deferred: z.boolean().optional(),
    // 未结束时保留完整集合去重；交付终态时只存有界清单和精确总数。
    applied: z.array(MirrorPathSchema).optional(),
  })),
});
type Log = z.output<typeof logSchema>;
type MirrorRecord = z.output<typeof recordSchema>;
const empty = (status: SyncReport["status"] = "written_back"): SyncReport => ({ status, conflicts: [], notWrittenBack: [] });
const leaseMatches = (a: MirrorLease, b: MirrorLease) => a.mirrorId === b.mirrorId && a.generation === b.generation;
const requestOptions = { timeoutMs: MIRROR_LIMITS.requestTimeoutMs };
const wrapMessage = "Work has ended, but mirror writeback is incomplete. Do not rerun the model; resolve the writeback first.";

function failure(error: NonNullable<SyncReport["error"]>): SyncReport {
  return { ...empty("failed"), error, message: error.detail };
}

function writeback(agentId: string, turnId: string, modelState: TurnWriteback["modelState"], report: SyncReport, at = new Date().toISOString()): TurnWriteback {
  return {
    ...report, agentId, turnId, modelState, at,
    conflicts: report.conflicts.slice(0, MIRROR_LIMITS.reportPaths),
    conflictCount: report.conflictCount ?? report.conflicts.length,
    notWrittenBack: report.notWrittenBack.slice(0, MIRROR_LIMITS.reportPaths),
    notWrittenBackCount: report.notWrittenBackCount ?? report.notWrittenBack.length,
  };
}

function summarizeApplied(applied: readonly string[]): AppliedWritebackFiles {
  const paths: string[] = [];
  let bytes = 2; // JSON 数组的括号
  for (const p of applied) {
    const cost = mirrorJsonBytes(p) + (paths.length ? 1 : 0);
    if (paths.length === MIRROR_LIMITS.writebackPaths || bytes + cost > MIRROR_LIMITS.writebackPathBytes) break;
    paths.push(p);
    bytes += cost;
  }
  return { paths, total: applied.length };
}

function statusText(report: SyncReport) {
  const paths = report.conflicts.slice(0, 8).map((p) => JSON.stringify(p)).join(", ");
  return [wrapMessage, report.message, paths && `Conflicts: ${paths}. Use hand_sync diff to compare the two versions.`,
    report.notWrittenBack.length && "Some paths were not written back."].filter(Boolean).join(" ").slice(0, 1900);
}

const locks = new Map<string, Promise<unknown>>();
function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (locks.get(key) ?? Promise.resolve()).then(work, work);
  locks.set(key, run);
  const clear = () => { if (locks.get(key) === run) locks.delete(key); };
  void run.then(clear, clear);
  return run;
}

function resultOf(log: Log, sessionId: string, turnId: string) {
  return log.turns.find(({ report }) => report.agentId === sessionId && report.turnId === turnId);
}

export function createHandMirrorSessions(dir: string, access: {
  read(brainId: string): { allowMirror: boolean; projects: readonly string[] } | undefined;
  authorizeProject(brainId: string, cwd: string): Promise<void>;
}) {
  const file = path.join(dir, "mirrors-v3.json");
  const notSentFile = ({ brainId, sessionId, agentId, clientMessageId, mirror }: Omit<ReceiptContext, "receipt">) => {
    const key = createHash("sha256").update(JSON.stringify([brainId, sessionId, agentId, clientMessageId, mirror.mirrorId])).digest("hex");
    return path.join(dir, "mirror-not-sent", `${key}.json`);
  };
  const readLog = async (): Promise<Log> => await readMirrorJson(file, logSchema) ?? { mirrors: [], prompts: [], turns: [] };
  const update = <T>(change: (log: Log) => T) => serial(file, async () => {
    const log = await readLog();
    const value = change(log);
    await writeMirrorJson(file, log);
    return value;
  });
  const treeSerial = <T>(tree: string, task: () => Promise<T>) => serial(`${file}\0${tree}`, task);
  const unauthorized = () => mirrorError("not_authorized", "Mirror access is disabled or this hand workspace is no longer authorized.");
  const allowed = (brainId: string, cwd: string) => {
    const policy = access.read(brainId);
    return policy?.allowMirror && policy.projects.includes(cwd);
  };
  const initializing = new Set<string>();
  const active = new Set<{ brainId: string; cwd: string; stop: AbortController }>();

  async function authorized<T>(context: Context, task: (context: Context) => Promise<T>) {
    if (!allowed(context.brainId, context.cwd)) throw unauthorized();
    const operation = { brainId: context.brainId, cwd: context.cwd, stop: new AbortController() };
    active.add(operation);
    const signal = AbortSignal.any([operation.stop.signal, context.signal, context.port.signal]);
    try { signal.throwIfAborted(); return await task({ ...context, signal }); }
    finally { active.delete(operation); }
  }

  function find(log: Log, context: Pick<Context, "brainId" | "cwd">, mirrorId: string) {
    const record = log.mirrors.find((r) => r.lease.mirrorId === mirrorId && r.brainId === context.brainId && r.cwd === context.cwd);
    if (!record) throw mirrorError("not_found", "Mirror session is not registered on the hand.");
    return record;
  }

  function current(log: Log, context: Pick<Context, "brainId" | "cwd" | "sessionId" | "agentId">, lease: MirrorLease) {
    const record = find(log, context, lease.mirrorId);
    if (!leaseMatches(record.lease, lease) || record.sessionId !== context.sessionId ||
        (record.agentId && record.agentId !== context.agentId)) {
      throw mirrorError("stale_generation", "The mirror binding or generation does not match this conversation.");
    }
    return record;
  }

  async function take(context: Context, tree: string, mirrorId?: string) {
    return update((log) => {
      context.signal.throwIfAborted();
      if (!allowed(context.brainId, context.cwd)) throw unauthorized();
      let record = mirrorId ? find(log, context, mirrorId) : log.mirrors.find((r) => r.sessionId === context.sessionId);
      if (!record) {
        record = { brainId: context.brainId, cwd: context.cwd, tree, sessionId: context.sessionId,
          project: (path.basename(tree) || "workspace").slice(0, 255),
          lease: { mirrorId: randomUUID(), generation: 1 }, opened: false, dirty: false, released: false };
        log.mirrors.push(record);
      }
      current(log, context, record.lease);
      if (record.tree !== tree) throw mirrorError("invalid", "The hand worktree binding changed.");
      if (record.archivePending) throw mirrorError("busy", "Mirror archive was not confirmed. Restore the brain connection to check its result before continuing.");
      if (context.agentId) record.agentId = context.agentId;
      return record;
    });
  }

  const engine = createMirrorSync<Context>(dir, {
    read: async (context, lease) => current(await readLog(), context, lease),
    update: (context, lease, change) => update((log) => { change(current(log, context, lease)); }),
    noteApplied: (context, lease, turnId, paths) => update((log) => {
      current(log, context, lease);
      noteApplied(log, context, lease, turnId, paths);
    }),
  });

  function noteApplied(log: Log, context: Context, lease: MirrorLease, turnId: string, paths: readonly string[]) {
    if (!context.agentId || !paths.length) return;
    let turn = resultOf(log, context.sessionId, turnId);
    // 显式推送可早于提示回执，也可来自后台回报唤醒的自主轮次；此处已核对绑定。
    if (!turn) {
      turn = { agentId: context.agentId, lease, report: writeback(context.sessionId, turnId, "active", empty("pending")) };
      log.turns.push(turn);
    }
    if (turn && !turn.delivered && turn.agentId === context.agentId && leaseMatches(turn.lease, lease))
      turn.applied = [...new Set([...(turn.applied ?? []), ...paths])];
  }

  async function abandonCreate(context: Pick<Context, "brainId" | "sessionId" | "cwd">, port?: RemoteAgentPort) {
    if (!port || port.signal.aborted) return;
    const item = (await readLog()).mirrors.find((r) => r.brainId === context.brainId && r.cwd === context.cwd &&
      r.sessionId === context.sessionId && !r.agentId && r.upload);
    if (!item) return;
    await treeSerial(item.tree, async () => {
      const record = (await readLog()).mirrors.find((r) => leaseMatches(r.lease, item.lease));
      if (!record || record.agentId || !record.upload) return;
      await engine.settleCanceledUpload({ ...context, port, env: {}, signal: port.signal }, record.lease);
    });
  }

  function noteReceipt(log: Log, context: ReceiptContext) {
    const prompt = log.prompts.find((p) => p.sessionId === context.sessionId && p.agentId === context.agentId &&
      p.clientMessageId === context.clientMessageId && p.lease.mirrorId === context.mirror.mirrorId);
    if (!prompt || prompt.receipt) return;
    prompt.receipt = context.receipt;
    if (context.receipt.type === "turn") {
      const { turnId } = context.receipt;
      if (!resultOf(log, context.sessionId, turnId)) log.turns.push({ agentId: context.agentId, lease: prompt.lease,
        report: writeback(context.sessionId, turnId, "active", empty("pending")) });
    }
  }

  async function finish(context: Context & { agentId: string }, lease: MirrorLease, ending: RemoteTurnEnd, defer = false) {
    const { sessionId, agentId } = context;
    const saved = await update((log) => {
      let turn = resultOf(log, sessionId, ending.turnId);
      if (turn?.delivered) return turn;
      const record = current(log, context, lease);
      if (record.released || record.archivePending) return undefined;
      if (!turn) {
        turn = { agentId, lease, report: writeback(sessionId, ending.turnId, "ended", empty("pending")) };
        log.turns.push(turn);
      }
      turn.ending ??= ending;
      turn.report = { ...turn.report, modelState: "ended" };
      if (defer) {
        record.waiting = true;
        turn.deferred = true;
        turn.delivered = ending;
      }
      return turn;
    });
    if (!saved) return ending;
    if (saved.delivered) return saved.delivered;
    let report: SyncReport;
    try { ({ report } = await authorized(context, (live) => engine.sync({ ...live, turnId: ending.turnId }, lease, "push"))); }
    catch (error) {
      const known = mirrorErrorOf(error);
      if (!known || known.code === "busy") throw error; // 断线、I/O 或在途批次：重新订阅后续接。
      report = failure(known);
    }
    if (report.status !== "written_back") report.message = statusText(report);
    const delivered: RemoteTurnEnd = report.status === "written_back" ? ending : {
      ...ending, state: "failed", error: { message: report.message!, code: report.error?.code ?? (report.status === "conflict" ? "mirror.conflict" : "mirror.writeback") },
    };
    await update((log) => {
      const record = current(log, context, lease);
      const turn = resultOf(log, sessionId, ending.turnId)!;
      const applied = new Set<string>();
      for (const earlier of log.turns) {
        if (!earlier.deferred || earlier.report.agentId !== sessionId || !leaseMatches(earlier.lease, lease)) continue;
        for (const name of earlier.applied ?? []) applied.add(name);
        delete earlier.applied;
      }
      for (const name of turn.applied ?? []) applied.add(name);
      turn.report = { ...writeback(sessionId, ending.turnId, "ended", report, turn.report.at), appliedFiles: summarizeApplied([...applied]) };
      delete turn.applied;
      turn.delivered = delivered;
      if (report.status !== "written_back") record.dirty = true;
      delete record.waiting;
    });
    return delivered;
  }

  const barrier: HandSyncBarrier = {
    async beforeCreate(context) {
      if (!access.read(context.brainId)?.allowMirror) throw unauthorized();
      if (!await isGitWorktree(context.cwd, context.signal)) throw mirrorError("not_git", "Mirror sessions require a Git worktree. Use the remote provider for this workspace.");
      const { stdout } = await promisify(execFile)("git", ["rev-parse", "--show-toplevel"], { cwd: context.cwd, signal: context.signal });
      const tree = await realpath(stdout.replace(/\r?\n$/, ""));
      await engine.requirePeer(context.port, context.signal);
      context.signal.throwIfAborted();
      initializing.add(context.sessionId);
      try {
        await access.authorizeProject(context.brainId, context.cwd);
        return await treeSerial(tree, () => authorized(context, async (live) => {
          const { lease } = await take(live, tree);
          const { report, summary, dirty } = await engine.sync(live, lease, "pull");
          if (report.status !== "written_back" || dirty) throw mirrorError("conflict", "The initial mirror could not be made consistent. Resolve the existing mirror changes first.");
          return { ...lease, summary };
        }));
      } catch (error) {
        await abandonCreate(context, context.port);
        throw error;
      } finally {
        initializing.delete(context.sessionId);
      }
    },
    async beforePrompt(context) {
      const old = find(await readLog(), context, context.mirror.mirrorId);
      return treeSerial(old.tree, () => authorized(context, async (live) => {
        const record = await take(live, old.tree, context.mirror.mirrorId);
        let { lease } = record;
        await engine.requirePeer(live.port, live.signal);
        const log = await readLog();
        const prompts = log.prompts.filter((p) => p.sessionId === context.sessionId && leaseMatches(p.lease, lease));
        if (log.prompts.some((p) => p.sessionId === context.sessionId && p.clientMessageId === context.clientMessageId))
          throw mirrorError("busy", "This message ID is already recorded. Check its result instead of resending.");
        if (prompts.some((p) => !p.receipt)) throw mirrorError("busy", "A previous prompt has no confirmed result. Check the timeline before sending again.");
        const pending = log.turns.filter((t) => t.report.agentId === context.sessionId && leaseMatches(t.lease, lease) && !t.delivered);
        if (pending.some((t) => t.report.modelState !== "active")) throw mirrorError("busy", "A previous turn is still waiting for confirmed writeback.");
        const previous = log.turns.filter((t) => t.report.agentId === context.sessionId && t.delivered && !t.deferred).at(-1);
        let prependText = previous && previous.report.status !== "written_back" ? previous.report.message ?? statusText(previous.report) : undefined;
        // hand 仍看到活跃轮时直接提交；宿主在实际接收时决定归属。轮末同步与此操作串行。
        if (record.released || (!context.firstTurn && context.intent.type === "start" && !pending.length && !record.waiting)) {
          const { report } = await engine.sync(live, lease, "pull").catch(async (error: unknown) => {
            const code = mirrorErrorOf(error)?.code;
            // 只有 brain 登记确认过安全清理，才重建被手动移除的镜像。
            if (code !== "not_found" && code !== "stale_generation") throw error;
            if (!await settleArchive({ ...live, agentId: context.agentId }, lease, { probe: true }).catch(() => false)) throw error;
            lease = current(await readLog(), live, { ...lease, generation: lease.generation + 1 }).lease;
            return engine.sync(live, lease, "pull");
          });
          if (report.status !== "written_back") prependText = statusText(report);
        }
        live.signal.throwIfAborted();
        await update((fresh) => {
          current(fresh, live, lease);
          fresh.prompts.push({ sessionId: context.sessionId, agentId: context.agentId, clientMessageId: context.clientMessageId, intent: context.intent, lease });
        });
        return { lease, prependText };
      }));
    },
    async afterPrompt(context) {
      // 明确未发出的证据独立落盘：若主日志收尾失败后插件重载，恢复仍知道不用查或重发提示。
      const local = context.receipt.type === "not_sent" ? notSentFile(context) : undefined;
      if (local) await writeMirrorJson(local, notSentSchema.parse(context.receipt));
      await update((log) => noteReceipt(log, context));
      if (local) await rm(local, { force: true });
    },
    async beforeTurnEnd(context) {
      const old = find(await readLog(), context, context.mirror.mirrorId);
      const known = resultOf(await readLog(), context.sessionId, context.ending.turnId);
      current(await readLog(), context, old.lease);
      const event = await treeSerial(old.tree, () => finish(context, known?.lease ?? old.lease, context.ending, context.ending.mirrorWork?.waiting));
      return event.state === "failed" && event.error ? { error: event.error } : undefined;
    },
    async recover(context) {
      const old = find(await readLog(), context, context.mirror.mirrorId);
      return treeSerial(old.tree, async () => {
        const log = await readLog();
        const owned = find(log, context, context.mirror.mirrorId);
        current(log, context, owned.lease);
        if (owned.archivePending) await settleArchive(context, owned.lease, { probe: true });
        const afterArchive = find(await readLog(), context, context.mirror.mirrorId);
        if (!afterArchive.released && !afterArchive.archivePending && allowed(context.brainId, context.cwd)) {
          if (owned.upload || owned.local) await authorized(context, (live) => engine.recover(live, owned.lease)).catch((error: unknown) => { if (!mirrorErrorOf(error)) throw error; });
          const statuses = new Map<string, { state: "active" | "ended"; outcome?: "completed" | "failed" | "canceled" }>();
          for (const p of log.prompts.filter((p) => p.sessionId === context.sessionId && p.agentId === context.agentId && leaseMatches(p.lease, owned.lease))) {
            const turn = p.receipt?.type === "turn" ? resultOf(log, context.sessionId, p.receipt.turnId) : undefined;
            if ((p.receipt && !turn) || turn?.ending || (turn && statuses.has(turn.report.turnId))) continue;
            const key = { ...context, clientMessageId: p.clientMessageId };
            const local = !p.receipt && await readMirrorJson(notSentFile(key), notSentSchema);
            if (local) {
              await update((fresh) => noteReceipt(fresh, { ...key, receipt: local }));
              await rm(notSentFile(key), { force: true });
              continue;
            }
            const status = await remoteRequest(context.port, "mirror.turn-status", { agentId: context.agentId, clientMessageId: p.clientMessageId }, context.signal, requestOptions);
            if (status.state === "unobserved") continue;
            const receipt: MirrorPromptReceipt = status.state === "rejected" ? { type: "rejected", error: status.error }
              : status.state === "no_turn" ? { type: "completed" } : { type: "turn", turnId: status.turnId };
            await update((fresh) => noteReceipt(fresh, { ...context, clientMessageId: p.clientMessageId, receipt }));
            if (status.state === "active" || status.state === "ended") statuses.set(status.turnId, status);
          }
          // 自主轮没有 clientMessageId；显式推送留下的轮次只能按真实 turnId 补查。
          const promptTurns = new Set(log.prompts.flatMap((p) => p.sessionId === context.sessionId &&
            p.receipt?.type === "turn" ? [p.receipt.turnId] : []));
          for (const turn of log.turns) {
            const { turnId } = turn.report;
            if (turn.report.agentId !== context.sessionId || turn.agentId !== context.agentId || !leaseMatches(turn.lease, owned.lease) ||
                turn.ending || promptTurns.has(turnId) || statuses.has(turnId)) continue;
            const status = await remoteRequest(context.port, "mirror.turn-status", { agentId: context.agentId, turnId }, context.signal, requestOptions);
            if (status.state === "active" || status.state === "ended") statuses.set(turnId, status);
          }
          await update((fresh) => {
            for (const turn of fresh.turns) {
              if (turn.report.agentId !== context.sessionId || !leaseMatches(turn.lease, owned.lease) || turn.ending) continue;
              const status = statuses.get(turn.report.turnId);
              if (status?.outcome) turn.ending = { type: "turn", turnId: turn.report.turnId, state: status.outcome };
              turn.report.modelState = status?.outcome ? "ended" :
                status?.state === "active" || (!status && context.activeTurnId === turn.report.turnId) ? "active" : "unknown";
            }
          });
        }
        const { mirrorWork } = context;
        const latest = mirrorWork?.latest;
        const fresh = await readLog();
        if (latest) {
          const remembered = resultOf(fresh, context.sessionId, latest.turnId);
          if (remembered && !remembered.ending) remembered.ending = { type: "turn", ...latest };
        }
        const turns = fresh.turns.filter((t) => t.report.agentId === context.sessionId && t.agentId === context.agentId && t.lease.mirrorId === context.mirror.mirrorId);
        const completed: RemoteTurnEnd[] = [];
        for (const turn of turns) {
          if (turn.delivered) completed.push(turn.delivered);
          else if (turn.ending) {
            // ready 快照里的活动轮可能在补查时刚结束。它的实时终态还在队列，不能用旧快照决定延期。
            if (mirrorWork?.waiting && turn.ending.turnId === context.activeTurnId) continue;
            completed.push(await finish(context, turn.lease, turn.ending,
              !!(mirrorWork?.waiting || (latest && turn.ending.turnId !== latest.turnId))));
          }
        }
        // 后台唤醒轮不带用户 prompt。掉线期间结束时，用 brain 持久化的真实轮次终态落账。
        if (!afterArchive.released && latest && !mirrorWork?.waiting && !turns.some((t) => t.report.turnId === latest.turnId) &&
            (turns.some((t) => leaseMatches(t.lease, afterArchive.lease)) || afterArchive.waiting)) {
          completed.push(await finish(context, afterArchive.lease, { type: "turn", ...latest }));
        }
        return completed;
      });
    },
  };

  function canArchive(log: Log, record: MirrorRecord, lease: MirrorLease) {
    return leaseMatches(record.lease, lease) && !record.waiting && !record.dirty && !record.upload && !record.local &&
      !log.prompts.some((p) => p.sessionId === record.sessionId && leaseMatches(p.lease, lease) && !p.receipt) &&
      !log.turns.some((t) => t.report.agentId === record.sessionId && leaseMatches(t.lease, lease) && !t.delivered);
  }

  async function settleArchive(context: Context & { agentId: string }, lease: MirrorLease, options?: { probe?: true }) {
    if (!options?.probe) await update((log) => { current(log, context, lease).archivePending = true; });
    const released = await engine.archive(context, lease, context.agentId, options);
    await update((log) => {
      const row = current(log, context, lease);
      delete row.archivePending;
      if (released) {
        row.released = true;
        row.opened = false;
        row.lease.generation++;
      }
    });
    return released;
  }

  return {
    barrier, abandonCreate,
    async promptReceipt(context: Omit<ReceiptContext, "receipt">): Promise<MirrorPromptReceipt | undefined> {
      return (await readLog()).prompts.find((p) => p.sessionId === context.sessionId && p.agentId === context.agentId &&
        p.clientMessageId === context.clientMessageId && p.lease.mirrorId === context.mirror.mirrorId)?.receipt;
    },
    async needsRecovery(context: Pick<Context, "sessionId" | "agentId">, activeTurnId: string | undefined) {
      const log = await readLog();
      return log.prompts.some((p) => p.sessionId === context.sessionId && p.agentId === context.agentId && !p.receipt) ||
        log.turns.some((t) => t.report.agentId === context.sessionId && t.agentId === context.agentId && !t.delivered && t.report.turnId !== activeTurnId);
    },
    async syncManual(context: HandSessionContext & { agentId: string }, input: SyncInput) {
      const lease = { mirrorId: input.mirrorId, generation: input.generation };
      try {
        const record = current(await readLog(), context, lease);
        return await treeSerial(record.tree, () => authorized(context, async (live) => {
          const fresh = current(await readLog(), live, lease);
          if (fresh.released || fresh.archivePending) throw mirrorError("stale_generation", "The conversation mirror was archived or is being archived.");
          return engine.manualSync(live, lease, input.sync);
        }));
      } catch (error) {
        const known = mirrorErrorOf(error);
        if (!known) throw error;
        return { isError: true, text: `${known.code}: ${known.detail}` };
      }
    },
    allowed,
    async assertCanRemove(brainId: string, lease: MirrorLease) {
      const log = await readLog();
      const record = log.mirrors.find((row) => row.brainId === brainId && row.lease.mirrorId === lease.mirrorId);
      if (record && (record.archivePending || !canArchive(log, record, lease)))
        throw mirrorError("busy", "The hand still has active mirror work or pending writeback.");
    },
    async archive(sessionId: string, portFor: (brainId: string) => RemoteAgentPort | undefined, signal: AbortSignal, isArchived: () => Promise<boolean>) {
      const old = (await readLog()).mirrors.find((r) => r.sessionId === sessionId);
      if (!old) return;
      await treeSerial(old.tree, async () => {
        const log = await readLog();
        const row = log.mirrors.find((r) => r.sessionId === sessionId);
        if (!row?.agentId || row.released || !canArchive(log, row, row.lease)) return;
        const port = portFor(row.brainId);
        if (!port || port.signal.aborted || !await isArchived()) return;
        const { lease } = row;
        signal.throwIfAborted();
        const context = { brainId: row.brainId, cwd: row.cwd, sessionId, agentId: row.agentId,
          port, signal: AbortSignal.any([signal, port.signal]), env: {} };
        await settleArchive(context, lease);
      });
    },
    /** 撤销授权立即取消在途同步；只有已经确认干净且闲置的镜像可清理。 */
    async reconcile(ports: ReadonlyMap<string, RemoteAgentPort>, lifetime: AbortSignal) {
      lifetime.throwIfAborted();
      for (const operation of active) if (!allowed(operation.brainId, operation.cwd)) operation.stop.abort(unauthorized());
      for (const old of (await readLog()).mirrors) {
        const port = ports.get(old.brainId);
        if (!port || port.signal.aborted || old.released) continue;
        const signal = AbortSignal.any([port.signal, lifetime]);
        const context = { brainId: old.brainId, cwd: old.cwd, sessionId: old.sessionId, port, signal, env: {} };
        if (allowed(old.brainId, old.cwd)) {
          if (old.upload && !old.agentId && !initializing.has(old.sessionId)) await abandonCreate(context, port);
          continue;
        }
        if (!old.agentId) continue;
        const agentId = old.agentId;
        await treeSerial(old.tree, async () => {
          signal.throwIfAborted();
          if (allowed(old.brainId, old.cwd)) return;
          const log = await readLog();
          const row = find(log, context, old.lease.mirrorId);
          if (row.agentId === agentId && !row.released && canArchive(log, row, old.lease)) await settleArchive({ ...context, agentId }, old.lease);
        });
      }
    },
    async list(agentId: string, cursor?: string) {
      const log = await readLog();
      const waiting = log.mirrors.some((row) => row.sessionId === agentId && row.waiting);
      const all = log.turns.filter((t) => t.report.agentId === agentId && (!t.deferred || waiting && (!t.delivered || !!t.applied)));
      const offset = cursor === undefined ? all.length : all.findIndex((t) => t.report.turnId === cursor);
      if (offset < 0) return { turns: [] };
      const turns = all.slice(Math.max(0, offset - 50), offset).reverse().map(({ applied, report }) => {
        const { agentId, turnId, at, modelState, status, message } = report;
        const appliedFiles = applied ? summarizeApplied(applied) : report.appliedFiles;
        return { agentId, turnId, at, modelState, status, message, ...(appliedFiles && { appliedFiles }) };
      });
      return { turns, ...(offset > 50 && { nextCursor: turns.at(-1)?.turnId }) };
    },
  };
}

export type HandMirrorSessions = ReturnType<typeof createHandMirrorSessions>;
