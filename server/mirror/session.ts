import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import {
  ApplyOpSchema, EntryStateSchema, MIRROR_LIMITS, MirrorBatchSchema, MirrorLeaseSchema, MirrorPathSchema, TurnWritebackSchema,
  mirrorJsonBytes, mirrorStreams, sameEntryState, type ApplyOp, type ApplyResult, type BatchResult, type EntryState, type MirrorBatch,
  type AppliedWritebackFiles, type HandSyncInput, type MirrorLease, type SyncReport, type TurnWriteback,
} from "../../shared/mirror.ts";
import { remoteAgentEvents, type RemoteAgentPort, type RemoteTurnEnd } from "../../shared/remote-agent.ts";
import { RequestNotSent } from "../frames.ts";
import { remoteRequest } from "../remote-agent-stream.ts";
import type { HandSessionContext, HandSyncBarrier, MirrorPromptReceipt } from "./barrier.ts";
import { openBaselineStore, readMirrorJson, writeMirrorJson } from "./baseline.ts";
import { boundedSyncReport, mirrorError, mirrorErrorOf } from "./errors.ts";
import { observedSide, reconcile } from "./reconcile.ts";
import { applyToHand, checkIgnored, confirmHandAbsent, gitState, inspectLeaf, isGitWorktree, mirrorLeaf, readHandBlob, selectFiles, selectRequested, statIfPresent, statKey } from "./source.ts";
import { applyOnBrain, downloadFromBrain, fetchBrainManifest, sendMetadata, uploadBlobs } from "./transfer.ts";

type Context = HandSessionContext & { agentId?: string; turnId?: string };
type ReceiptContext = Parameters<HandSyncBarrier["afterPrompt"]>[0];
type SyncInput = z.output<typeof mirrorStreams["mirror.sync"]["input"]>;
type CommandSync = Exclude<SyncInput, { reason: "manual" }>;
const id = z.string().min(1);
const writerSchema = z.strictObject({ sessionId: id, agentId: id.optional() });
const endingSchema = remoteAgentEvents.refine((e) => e.type === "turn" && e.state !== "started").transform((e) => e as RemoteTurnEnd);
const receiptError = z.strictObject({ message: z.string().max(500) });
const notSentSchema = z.strictObject({ type: z.literal("not_sent"), error: receiptError });
const receiptSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("turn"), turnId: id }), z.strictObject({ type: z.literal("completed") }),
  notSentSchema, z.strictObject({ type: z.literal("rejected"), error: receiptError }),
]);
const localOpSchema = z.strictObject({ op: ApplyOpSchema, before: z.string().nullable() });
const recordSchema = z.strictObject({
  brainId: id, cwd: id, tree: id, project: id, lease: MirrorLeaseSchema, writer: writerSchema.optional(),
  // 只有 open 应答和新建基线都已落实才设置 opened。未知时可以按原代次重复 open。
  opened: z.boolean(), dirty: z.boolean(), release: z.boolean(), released: z.boolean().default(false),
  releaseGeneration: z.int().positive().optional(),
  // 清理结果未知时若 open 的回执也丢失，不能把它视为旧镜像延续或新建空镜像。
  reopening: z.boolean().optional(),
  upload: z.strictObject({ batch: MirrorBatchSchema, next: z.array(EntryStateSchema),
    include: z.array(MirrorPathSchema).max(MIRROR_LIMITS.applyOps).optional() }).optional(),
  local: z.array(localOpSchema).min(1).max(MIRROR_LIMITS.applyOps).optional(),
  localTurnId: id.optional(),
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
    ending: endingSchema.optional(), delivered: endingSchema.optional(),
    // 未结束时保留完整集合去重；交付终态时只存有界清单和精确总数。
    applied: z.array(MirrorPathSchema).optional(),
  })),
});
type Log = z.output<typeof logSchema>;
type MirrorRecord = z.output<typeof recordSchema>;
const empty = (status: SyncReport["status"] = "written_back"): SyncReport => ({ status, conflicts: [], notWrittenBack: [] });
const leaseMatches = (a: MirrorLease, b: MirrorLease) => a.mirrorId === b.mirrorId && a.generation === b.generation;
const absent = { type: "absent" } as const;
const requestOptions = { timeoutMs: MIRROR_LIMITS.requestTimeoutMs };
const wrapMessage = "The model has finished. Do not rerun it; resolve the mirror writeback first.";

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
  return [wrapMessage, report.message, paths && `Conflicts: ${paths}. Compare the hand version with hand_read.`,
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
  const file = path.join(dir, "mirrors.json");
  const notSentFile = ({ brainId, sessionId, agentId, clientMessageId, mirror }: Omit<ReceiptContext, "receipt">) => {
    const key = createHash("sha256").update(JSON.stringify([brainId, sessionId, agentId, clientMessageId, mirror.mirrorId])).digest("hex");
    return path.join(dir, "mirror-not-sent", `${key}.json`);
  };
  const baselines = openBaselineStore(dir);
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
  const active = new Set<{ brainId: string; cwd: string; stop: AbortController }>();
  const creating = new Set<string>();
  const reservation = ({ brainId, cwd, sessionId }: Pick<Context, "brainId" | "sessionId" | "cwd">) => JSON.stringify([brainId, cwd, sessionId]);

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
    if (!leaseMatches(record.lease, lease) || record.writer?.sessionId !== context.sessionId ||
        (record.writer.agentId && record.writer.agentId !== context.agentId)) {
      throw mirrorError("stale_generation", "The mirror write lease or session is no longer current; the turn may have finished.");
    }
    return record;
  }

  function releaseWriter(log: Log, record: MirrorRecord) {
    const session = record.writer?.sessionId;
    if (!session || record.dirty || record.upload || record.local ||
        log.prompts.some((p) => p.sessionId === session && leaseMatches(p.lease, record.lease) && !p.receipt) ||
        log.turns.some((t) => t.report.agentId === session && leaseMatches(t.lease, record.lease) && !t.delivered)) return;
    delete record.writer;
  }

  async function take(context: Context, tree: string, mirrorId?: string) {
    return update((log) => {
      context.signal.throwIfAborted();
      if (!allowed(context.brainId, context.cwd)) throw unauthorized();
      const busy = log.mirrors.find((r) => r.tree === tree && r.writer);
      let record = mirrorId ? find(log, context, mirrorId) : log.mirrors.find((r) => r.brainId === context.brainId && r.cwd === context.cwd && r.tree === tree);
      if (busy && (busy !== record || busy.writer?.sessionId !== context.sessionId)) {
        throw mirrorError("busy", "This worktree already has a mirror writer or pending writeback.");
      }
      if (record && record.tree !== tree) throw mirrorError("invalid", "The hand worktree binding changed.");
      if (!record) {
        record = { brainId: context.brainId, cwd: context.cwd, tree, project: (path.basename(tree) || "workspace").slice(0, 255),
          lease: { mirrorId: randomUUID(), generation: 0 }, opened: false, dirty: false, release: false, released: false };
        log.mirrors.push(record);
      }
      if (!record.writer) {
        if (record.release) record.releaseGeneration ??= record.lease.generation;
        record.lease.generation++;
        record.opened = false;
        record.writer = { sessionId: context.sessionId, agentId: context.agentId };
      } else if (context.agentId) {
        if (record.writer.agentId && record.writer.agentId !== context.agentId) throw mirrorError("invalid", "Mirror agent binding changed.");
        record.writer.agentId = context.agentId;
      }
      // 重新授权不证明旧镜像已删除；保留待清理的原代次，迟到的清理不能换用新租约。
      record.released = false;
      return record;
    });
  }

  async function open(context: Context, record: MirrorRecord) {
    const { lease, project } = record;
    if (record.opened) return;
    const old = await baselines.load(lease.mirrorId);
    if (record.release && !record.reopening) await update((log) => { current(log, context, lease).reopening = true; });
    let created: boolean;
    try {
      ({ created } = await remoteRequest(context.port, "mirror.open", { ...lease, project }, context.signal, requestOptions));
    } catch (error) {
      if (error instanceof RequestNotSent && record.release && !record.reopening) {
        await update((log) => { delete current(log, context, lease).reopening; });
      }
      throw error;
    }
    if (!created && old && record.reopening) {
      // 之前的 open 可能已创建空目录。没有原回执，不能从空基线开始，也不能把缺项当 brain 删除。
      throw mirrorError("conflict", "The mirror reopen result is unknown. The baseline and cleanup intent were kept.");
    }
    if (!old && !created) {
      // 首次 open 的应答可丢；只在新登记的镜像仍为空时补建基线。
      const scan = await fetchBrainManifest(context.port, lease, context.signal);
      if (scan.entries.length || scan.skipped.length) throw mirrorError("conflict", "The mirror has files but no confirmed baseline.");
    }
    if (!old || created) await baselines.save({ identity: { mirrorId: lease.mirrorId }, brainId: record.brainId,
      root: context.cwd, git: await gitState(context.cwd, context.signal), entries: new Map(), included: old?.included });
    await update((log) => {
      const currentRecord = current(log, context, lease);
      currentRecord.opened = true;
      delete currentRecord.reopening;
      if (created) {
        currentRecord.release = false;
        delete currentRecord.releaseGeneration;
      }
    });
  }

  type Upload = NonNullable<MirrorRecord["upload"]>;
  async function clearUpload(context: Context, lease: MirrorLease, upload: Upload, dirty = false) {
    await update((log) => {
      const record = current(log, context, lease);
      if (record.upload?.batch.batchId !== upload.batch.batchId) return;
      if (dirty) record.dirty = true;
      delete record.upload;
    });
  }

  async function confirmUpload(context: Context, lease: MirrorLease, upload: Upload, receipt: BatchResult) {
    const { batch, next } = upload;
    const include = new Set(upload.include);
    if (receipt.batchId !== batch.batchId || receipt.results.length !== batch.ops.length || next.length !== batch.ops.length)
      throw mirrorError("invalid", "Mirror batch receipt does not match its journal.");
    const results = receipt.results.map((status, i) => ({ path: batch.ops[i].path, status }));
    await baselines.advance(lease.mirrorId, results.flatMap(({ path, status }, i) => status === "applied" ? [{ path, state: next[i], include: include.has(path) }] : []));
    await clearUpload(context, lease, upload, results.some(({ status }) => status !== "applied"));
    return results;
  }

  async function uploadReceipt(context: Context, lease: MirrorLease, upload: Upload, submission: "fresh" | "resume" = "resume") {
    const { batch } = upload;
    const fresh = submission === "fresh";
    // 日志正常不会在有未确认批次时换代。若恢复时已经换代，只查旧回执，不重交旧意图。
    const old = !leaseMatches(lease, batch) && await remoteRequest(context.port, "mirror.batch",
      { mirrorId: batch.mirrorId, batchId: batch.batchId }, context.signal, requestOptions);
    if (old && old.state !== "done") {
      if (old.state === "in_progress") throw mirrorError("busy", "An older mirror batch is still running.");
      await clearUpload(context, lease, upload);
      return [];
    }
    let sent = false;
    const port = context.port;
    const tracked: RemoteAgentPort = !fresh ? port : {
      ...port,
      async request(method, params, signal, options) {
        if (method !== "mirror.apply") return port.request(method, params, signal, options);
        signal?.throwIfAborted();
        sent = true;
        try { return await port.request(method, params, signal, options); }
        catch (error) {
          if (error instanceof RequestNotSent) sent = false;
          throw error;
        }
      },
    };
    let receipt: BatchResult;
    try { receipt = old ? old.result : await applyOnBrain(tracked, batch, context.signal); }
    catch (error) {
      // 仅新建批次有本次发送证据；旧意图不能因为本次未发送就清理。
      if (fresh && !sent) await clearUpload(context, lease, upload);
      throw error;
    }
    return confirmUpload(context, lease, upload, receipt);
  }

  const branchChanged = (base: Awaited<ReturnType<typeof gitState>>, now: typeof base) =>
    base.branch !== now.branch || (base.branch === null && base.head !== now.head);
  const drift = () => mirrorError("branch_drift", "The hand switched branches while brain changes were pending. Return to the original branch before writeback.");

  function noteApplied(log: Log, context: Context, lease: MirrorLease, turnId: string, paths: readonly string[]) {
    if (!context.agentId || !paths.length) return;
    let turn = resultOf(log, context.sessionId, turnId);
    // 工具可能早于提示回执。只有当前会话已有待确认的提示，才接受 brain 观察到的新轮次。
    if (!turn && log.prompts.some((p) => p.sessionId === context.sessionId && p.agentId === context.agentId &&
        !p.receipt && leaseMatches(p.lease, lease))) {
      turn = { agentId: context.agentId, lease, report: writeback(context.sessionId, turnId, "active", empty("pending")) };
      log.turns.push(turn);
    }
    if (turn && !turn.delivered && turn.agentId === context.agentId && leaseMatches(turn.lease, lease))
      turn.applied = [...new Set([...(turn.applied ?? []), ...paths])];
  }

  async function localReceipt(context: Context, lease: MirrorLease, ops: NonNullable<MirrorRecord["local"]>, turnId?: string, fresh = false): Promise<ApplyResult[]> {
    const { cwd, port, signal } = context;
    const baseline = await baselines.load(lease.mirrorId);
    if (!baseline || branchChanged(baseline.git, await gitState(cwd, signal))) throw drift();
    const results = new Map<string, ApplyResult>();
    const applied: string[] = [];
    const pending: { op: ApplyOp; before: string | null; leaf: string }[] = [];
    for (const { op, before } of ops) {
      signal.throwIfAborted();
      const leaf = await mirrorLeaf(cwd, op.path);
      const info = await statIfPresent(leaf);
      const actual = await inspectLeaf(cwd, leaf, info, signal);
      if (typeof actual !== "string" && sameEntryState(actual, op.next)) {
        // 中断恰在本地原子改名之后；只补确认，不反复发布。
        results.set(op.path, { path: op.path, status: "applied" });
        if (!fresh) applied.push(op.path);
      } else if (typeof actual !== "string" && sameEntryState(actual, op.expect) && (info ? statKey(info) : null) === before) {
        pending.push({ op, before, leaf });
      } else results.set(op.path, { path: op.path, status: "conflict" });
    }
    const staged = await downloadFromBrain(port, lease, pending.flatMap(({ op }) => op.next.type === "text" ? [{ ...op.next, path: op.path }] : []),
      path.join(dir, "mirror-stage"), signal);
    try {
      if (branchChanged(baseline.git, await gitState(cwd, signal))) throw drift();
      const safe: Parameters<typeof applyToHand>[1][number][] = [];
      for (const { op, before, leaf } of pending) {
        const info = await statIfPresent(leaf);
        if ((info ? statKey(info) : null) === before) safe.push({ ...op, staged: staged.get(op.path) });
        else results.set(op.path, { path: op.path, status: "conflict" });
      }
      if (safe.length) for (const result of await applyToHand(cwd, safe, signal, new Set(baseline.included))) {
        results.set(result.path, result);
        if (result.status === "applied") applied.push(result.path);
      }
    } finally {
      const first = staged.values().next().value;
      if (first) await rm(path.dirname(first), { recursive: true, force: true });
    }
    // 先保存已应用的路径，再推进基线、清除意图；重做时按路径去重。
    if (turnId && applied.length) await update((log) => {
      current(log, context, lease);
      noteApplied(log, context, lease, turnId, applied);
    });
    await baselines.advance(lease.mirrorId, ops.flatMap(({ op }) => results.get(op.path)?.status === "applied" ? [{ path: op.path, state: op.next }] : []));
    await update((log) => {
      const record = current(log, context, lease);
      delete record.local;
      delete record.localTurnId;
    });
    return ops.map(({ op }) => results.get(op.path)!);
  }

  function account(report: SyncReport, result: ApplyResult) {
    if (result.status === "conflict") report.conflicts.push(result.path);
    else if (result.status !== "applied") report.notWrittenBack.push({ path: result.path, reason: "unobserved" });
  }

  const inScope = (relative: string, paths?: readonly string[]) =>
    !paths || paths.some((p) => relative === p || relative.startsWith(p + "/"));
  const pathList = (label: string, paths: readonly string[], count = paths.length) => {
    const shown = paths.slice(0, 8).map((p) => JSON.stringify(p).slice(0, 180)).join(", ");
    return `${label} (${count}): ${shown || "—"}${count > Math.min(paths.length, 8) ? ", …" : ""}`;
  };

  async function compare(context: Context, lease: MirrorLease, requestedPull?: readonly string[]) {
    const { cwd, port, signal } = context;
    const base = await baselines.load(lease.mirrorId);
    if (!base || base.root !== cwd || base.brainId !== context.brainId) throw mirrorError("invalid", "Mirror baseline binding is unavailable.");
    const included = new Set(base.included);
    const normal = await selectFiles(cwd, { signal, maxTotalBytes: MIRROR_LIMITS.defaultTotalBytes, included });
    const requested = requestedPull && await selectRequested(normal, requestedPull, included, signal);
    const hand = requested ? requested.selection : normal;
    const brain = await fetchBrainManifest(port, lease, signal);
    const candidates = new Set([...base.entries.keys(), ...hand.entries.map((e) => e.path), ...brain.entries.map((e) => e.path)]);
    const confirmed = await confirmHandAbsent(hand, candidates, signal, included);
    if (requested) {
      // 指定路径已删除时，只删除基线中可确认不存在的文本，不把遍历跳过的项当删除。
      const blocked = new Set(requested.skipped.filter(({ reason }) => reason !== "not_found").map(({ path }) => path));
      const removed = new Set<string>();
      for (const p of confirmed) {
        if (base.entries.get(p)?.type !== "text" || !inScope(p, requestedPull)) continue;
        const parts = p.split("/");
        if (parts.some((_, i) => blocked.has(parts.slice(0, i + 1).join("/")))) continue;
        if (requested.paths.size === MIRROR_LIMITS.requestedEntries) {
          requested.skipped.push({ path: p, reason: "entry_limit" });
          break;
        }
        requested.paths.add(p);
        for (let i = 1; i <= parts.length; i++) removed.add(parts.slice(0, i).join("/"));
      }
      requested.skipped = requested.skipped.filter(({ path, reason }) => reason !== "not_found" || !removed.has(path));
    }
    const handSide = observedSide(hand, candidates, (p) => confirmed.has(p));
    const brainSide = observedSide(brain, candidates, () => true);
    const actions = reconcile(base.entries, brainSide, handSide);
    return { hand, handSide, brainSide, base, included, requested, actions };
  }

  /** 调用方持工作树操作权。每次对账前先补上一批的确认，之后才允许推进新基线。 */
  async function sync(context: Context, lease: MirrorLease, direction: "push" | "pull", paths?: readonly string[]) {
    const { cwd, port, signal } = context;
    const record = current(await readLog(), context, lease);
    await open(context, record);
    const report = empty();
    const seen = new Set<string>();
    if (record.upload) for (const result of await uploadReceipt(context, lease, record.upload)) {
      account(report, result);
      if (result.status !== "applied") seen.add(result.path);
    }
    if (record.local) for (const result of await localReceipt(context, lease, record.local, record.localTurnId)) {
      account(report, result);
      if (result.status !== "applied") seen.add(result.path);
    }
    const { base, hand, handSide, brainSide, included, requested, actions } = await compare(context, lease, direction === "pull" ? paths : undefined);
    const selected = (p: string) => requested ? requested.paths.has(p) : inScope(p, paths);
    if (paths) {
      report.conflicts = report.conflicts.filter((p) => inScope(p, paths));
      report.notWrittenBack = report.notWrittenBack.filter(({ path }) => inScope(path, paths));
    }
    const brainMayBeDirty = actions.some((a) => a.kind === "push" || a.kind === "conflict" || a.kind === "not_written_back");
    if (branchChanged(base.git, hand.summary.git) && (brainMayBeDirty || seen.size)) throw drift();
    if (branchChanged(hand.summary.git, await gitState(cwd, signal))) throw drift();
    const ignored = await checkIgnored(cwd, actions.flatMap((a) =>
      selected(a.path) && !included.has(a.path) && a.kind === "not_written_back" && a.brain?.type === "text" ? [a.path] : []), signal);
    let dirty = seen.size > 0;
    const changes = new Map<string, { path: string; state: EntryState; include?: boolean }>();
    const pulls: { op: ApplyOp; next: EntryState }[] = [];
    const pushes: ApplyOp[] = [];
    for (const action of actions) {
      signal.throwIfAborted();
      if (seen.has(action.path)) continue;
      if (!selected(action.path)) {
        dirty ||= action.kind === "push" || action.kind === "conflict" || action.kind === "not_written_back";
        continue;
      }
      if (action.kind === "advance") changes.set(action.path, { path: action.path, state: action.next });
      else if (action.kind === "conflict") { report.conflicts.push(action.path); dirty = true; }
      else if (action.kind === "not_written_back") {
        report.notWrittenBack.push({ path: action.path, reason: ignored.has(action.path) ? "ignored_on_hand" : action.reason });
        dirty = true;
      } else if (action.kind === "pull" && direction === "pull") {
        pulls.push({ op: { path: action.path, expect: action.base, next: action.next.type === "binary" ? absent : action.next }, next: action.next });
      } else if (action.kind === "push") {
        if (direction !== "push") { dirty = true; continue; }
        if (action.next.type !== "text" && action.next.type !== "absent") continue;
        pushes.push({ path: action.path, expect: action.base, next: action.next });
      }
    }
    // 已有同字节的副本也算确认；不同的版本仍走对账和 CAS。
    for (const p of requested ? requested.extra : []) {
      const handState = handSide.get(p), brainState = brainSide.get(p);
      if (handState?.type === "text" && brainState && sameEntryState(handState, brainState))
        changes.set(p, { path: p, state: handState, include: true });
    }
    if (changes.size) await baselines.advance(lease.mirrorId, [...changes.values()]);
    for (let i = 0; i < pushes.length; i += MIRROR_LIMITS.applyOps) {
      const local: NonNullable<MirrorRecord["local"]> = [];
      for (const op of pushes.slice(i, i + MIRROR_LIMITS.applyOps)) {
        const info = await statIfPresent(await mirrorLeaf(cwd, op.path));
        local.push({ op, before: info ? statKey(info) : null });
      }
      await update((log) => {
        const record = current(log, context, lease);
        record.local = local;
        record.localTurnId = context.turnId;
      });
      for (const result of await localReceipt(context, lease, local, context.turnId, true)) {
        account(report, result);
        dirty ||= result.status !== "applied";
      }
    }
    if (direction === "pull") {
      const blobs = new Map(pulls.flatMap(({ op }) => op.next.type === "text" ? [[op.next.sha256, { path: op.path, ...op.next }] as const] : []));
      await uploadBlobs(port, lease.mirrorId, [...blobs.values()],
        (sha, offset, length) => readHandBlob(cwd, blobs.get(sha)!.path, offset, length, signal), signal);
      let batch: MirrorBatch = { ...lease, batchId: randomUUID(), ops: [] };
      let next: EntryState[] = [];
      async function flush() {
        if (!batch.ops.length) return;
        const include = requested ? batch.ops.flatMap(({ path }) => requested.extra.has(path) ? [path] : []) : [];
        const upload: Upload = { batch: MirrorBatchSchema.parse(batch), next, ...(include.length && { include }) };
        await update((log) => { current(log, context, lease).upload = upload; });
        for (const result of await uploadReceipt(context, lease, upload, "fresh")) {
          account(report, result);
          dirty ||= result.status !== "applied";
        }
        batch = { ...lease, batchId: randomUUID(), ops: [] };
        next = [];
      }
      for (const item of pulls) {
        if (batch.ops.length === MIRROR_LIMITS.applyOps || mirrorJsonBytes({ ...batch, ops: [...batch.ops, item.op] }) > MIRROR_LIMITS.responseBytes) await flush();
        batch.ops.push(item.op);
        next.push(item.next);
      }
      await flush();
      if (!requested) await sendMetadata(port, lease, hand.skipped, hand.summary, signal);
    }
    if (!dirty) {
      const fresh = await baselines.load(lease.mirrorId);
      if (fresh) await baselines.save({ ...fresh, git: hand.summary.git });
    }
    await update((log) => { current(log, context, lease).dirty = dirty; });
    report.status = report.conflicts.length ? "conflict" : report.notWrittenBack.length ? "failed" : "written_back";
    return { report, summary: hand.summary, dirty, skipped: requested ? requested.skipped : [] };
  }

  async function manualSync(context: Context, lease: MirrorLease, { op, paths }: HandSyncInput) {
    if (op === "status") {
      const record = current(await readLog(), context, lease);
      const { base, included, actions } = await compare(context, lease);
      const pending: string[] = [], behind: string[] = [], conflicts: string[] = [], unobserved: string[] = [];
      for (const action of actions) {
        if (!inScope(action.path, paths)) continue;
        if (action.kind === "push") pending.push(action.path);
        else if (action.kind === "pull") behind.push(action.path);
        else if (action.kind === "conflict") conflicts.push(action.path);
        else if (action.kind === "not_written_back") {
          const baseline = base.entries.get(action.path) ?? absent;
          if (action.brain && !sameEntryState(action.brain, baseline.type === "binary" ? absent : baseline)) pending.push(action.path);
          else unobserved.push(action.path);
        }
      }
      return { isError: false, text: [
        pathList("Brain changes pending writeback", pending), pathList("Hand changes pending pull", behind),
        pathList("Conflicts", conflicts), pathList("Additional included paths", [...included].filter((p) => inScope(p, paths))),
        unobserved.length && pathList("Unobserved paths", unobserved),
        (record.upload || record.local) && "A previous sync has an unconfirmed batch; status does not retry it.",
      ].filter(Boolean).join("\n") };
    }
    const { report, skipped, dirty } = await sync(context, lease, op, paths);
    const finished = report.status === "written_back";
    return { isError: !finished || skipped.length > 0, text: [
      `Mirror ${op} ${finished && !skipped.length ? "completed" : "incomplete"}.`,
      report.conflicts.length && pathList("Conflicts", report.conflicts),
      report.notWrittenBack.length && pathList("Could not sync", report.notWrittenBack.map(({ path, reason }) => `${path} [${reason}]`)),
      skipped.length && pathList("Skipped files or directories", skipped.map(({ path, reason }) => `${path} [${reason}]`)),
      op === "push" && finished && dirty && "Some brain changes are still pending outside the selected paths.",
    ].filter(Boolean).join("\n") };
  }

  async function abandonCreate(context: Pick<Context, "brainId" | "sessionId" | "cwd">, port?: RemoteAgentPort) {
    creating.delete(reservation(context));
    const item = (await readLog()).mirrors.find((r) => r.brainId === context.brainId && r.cwd === context.cwd &&
      r.writer?.sessionId === context.sessionId && !r.writer.agentId);
    if (!item) return;
    await treeSerial(item.tree, async () => {
      const record = (await readLog()).mirrors.find((r) => leaseMatches(r.lease, item.lease));
      if (record?.writer?.sessionId !== context.sessionId || record.writer.agentId) return;
      const { upload, lease } = record;
      if (upload && port && !port.signal.aborted) {
        // 用户取消的是同步，不取消收尾；仅查原批次，不在取消后重交。查不到足够证据时保留日志和锁。
        const signal = AbortSignal.any([port.signal, AbortSignal.timeout(2000)]);
        const { mirrorId, batchId } = upload.batch;
        for (;;) {
          const state = await remoteRequest(port, "mirror.batch", { mirrorId, batchId }, signal, requestOptions).catch(() => undefined);
          if (state?.state === "done") {
            await confirmUpload({ ...context, port, env: {}, signal }, lease, upload, state.result);
            break;
          }
          if (state?.state !== "in_progress" || signal.aborted) break;
          try { await delay(75, undefined, { signal }); } catch { break; }
        }
      }
      await update((log) => releaseWriter(log, current(log, context, lease)));
    });
  }

  function noteReceipt(log: Log, context: ReceiptContext) {
    const prompt = log.prompts.find((p) => p.sessionId === context.sessionId && p.agentId === context.agentId &&
      p.clientMessageId === context.clientMessageId && p.lease.mirrorId === context.mirror.mirrorId);
    if (!prompt || prompt.receipt) return;
    prompt.receipt = context.receipt;
    const record = log.mirrors.find((r) => r.brainId === context.brainId && leaseMatches(r.lease, prompt.lease));
    if (context.receipt.type === "turn") {
      const { turnId } = context.receipt;
      if (!resultOf(log, context.sessionId, turnId)) log.turns.push({ agentId: context.agentId, lease: prompt.lease,
        report: writeback(context.sessionId, turnId, "active", empty("pending")) });
    }
    if (record?.writer?.sessionId === context.sessionId) releaseWriter(log, record);
  }

  async function finish(context: Context & { agentId: string }, lease: MirrorLease, ending: RemoteTurnEnd) {
    const { sessionId, agentId } = context;
    const saved = await update((log) => {
      let turn = resultOf(log, sessionId, ending.turnId);
      if (turn?.delivered) return turn;
      current(log, context, lease);
      if (!turn) {
        turn = { agentId, lease, report: writeback(sessionId, ending.turnId, "ended", empty("pending")) };
        log.turns.push(turn);
      }
      turn.ending ??= ending;
      turn.report = { ...turn.report, modelState: "ended" };
      return turn;
    });
    if (saved.delivered) return saved.delivered;
    let report: SyncReport;
    try { ({ report } = await authorized(context, (live) => sync({ ...live, turnId: ending.turnId }, lease, "push"))); }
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
      turn.report = { ...writeback(sessionId, ending.turnId, "ended", report, turn.report.at), appliedFiles: summarizeApplied(turn.applied ?? []) };
      delete turn.applied;
      turn.delivered = delivered;
      if (report.status !== "written_back") record.dirty = true;
      releaseWriter(log, record);
    });
    return delivered;
  }

  const barrier: HandSyncBarrier = {
    async beforeCreate(context) {
      if (!access.read(context.brainId)?.allowMirror) throw unauthorized();
      if (!await isGitWorktree(context.cwd, context.signal)) throw mirrorError("not_git", "Mirror sessions require a Git worktree. Use the remote provider for this workspace.");
      const { stdout } = await promisify(execFile)("git", ["rev-parse", "--show-toplevel"], { cwd: context.cwd, signal: context.signal });
      const tree = await realpath(stdout.replace(/\r?\n$/, ""));
      context.signal.throwIfAborted();
      creating.add(reservation(context));
      try {
        await access.authorizeProject(context.brainId, context.cwd);
        return await treeSerial(tree, () => authorized(context, async (live) => {
          const { lease } = await take(live, tree);
          const { report, summary, dirty } = await sync(live, lease, "pull");
          if (report.status !== "written_back" || dirty) throw mirrorError("conflict", "The initial mirror could not be made consistent. Resolve the existing mirror changes first.");
          return { ...lease, summary };
        }));
      } catch (error) {
        await abandonCreate(context, context.port);
        throw error;
      }
    },
    async beforePrompt(context) {
      const old = find(await readLog(), context, context.mirror.mirrorId);
      return treeSerial(old.tree, () => authorized(context, async (live) => {
        const record = await take(live, old.tree, context.mirror.mirrorId);
        creating.delete(reservation(context));
        const { lease } = record;
        try {
          const log = await readLog();
          const prompts = log.prompts.filter((p) => p.sessionId === context.sessionId && leaseMatches(p.lease, lease));
          if (log.prompts.some((p) => p.sessionId === context.sessionId && p.clientMessageId === context.clientMessageId))
            throw mirrorError("busy", "This message ID is already recorded. Check its result instead of resending.");
          if (prompts.some((p) => !p.receipt)) throw mirrorError("busy", "A previous prompt has no confirmed result. Check the timeline before sending again.");
          const pending = log.turns.filter((t) => t.report.agentId === context.sessionId && leaseMatches(t.lease, lease) && !t.delivered);
          if (pending.some((t) => t.report.modelState !== "active")) throw mirrorError("busy", "A previous turn is still waiting for confirmed writeback.");
          const previous = log.turns.filter((t) => t.report.agentId === context.sessionId && t.delivered).at(-1);
          let prependText = previous && previous.report.status !== "written_back" ? previous.report.message ?? statusText(previous.report) : undefined;
          // hand 仍看到活跃轮时直接提交；宿主在实际接收时决定归属。轮末同步与此操作串行。
          if (!context.firstTurn && context.intent.type === "start" && !pending.length) {
            const { report } = await sync(live, lease, "pull");
            if (report.status !== "written_back") prependText = statusText(report);
          }
          live.signal.throwIfAborted();
          await update((fresh) => {
            current(fresh, live, lease);
            fresh.prompts.push({ sessionId: context.sessionId, agentId: context.agentId, clientMessageId: context.clientMessageId, intent: context.intent, lease });
          });
          return { lease, prependText };
        } catch (error) {
          await update((log) => releaseWriter(log, current(log, live, lease)));
          throw error;
        }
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
      if (!known && old.writer?.sessionId !== context.sessionId) return;
      const event = await treeSerial(old.tree, () => finish(context, known?.lease ?? old.lease, context.ending));
      return event.state === "failed" && event.error ? { error: event.error } : undefined;
    },
    async recover(context) {
      const old = find(await readLog(), context, context.mirror.mirrorId);
      return treeSerial(old.tree, async () => {
        const log = await readLog();
        const owned = find(log, context, context.mirror.mirrorId);
        if (owned.writer?.sessionId === context.sessionId && allowed(context.brainId, context.cwd)) {
          if (owned.upload || owned.local) await authorized(context, async (live) => {
            const { lease, upload, local } = owned;
            if (upload) await uploadReceipt(live, lease, upload);
            if (local) await localReceipt(live, lease, local, owned.localTurnId);
          }).catch((error: unknown) => { if (!mirrorErrorOf(error)) throw error; });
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
          await update((fresh) => {
            for (const turn of fresh.turns) {
              if (turn.report.agentId !== context.sessionId || !leaseMatches(turn.lease, owned.lease) || turn.ending) continue;
              const status = statuses.get(turn.report.turnId);
              if (status?.outcome) turn.ending = { type: "turn", turnId: turn.report.turnId, state: status.outcome };
              turn.report.modelState = status?.outcome ? "ended" :
                status?.state === "active" || (!status && context.activeTurnId === turn.report.turnId) ? "active" : "unknown";
            }
            releaseWriter(fresh, find(fresh, context, context.mirror.mirrorId));
          });
        }
        const turns = (await readLog()).turns.filter((t) => t.report.agentId === context.sessionId && t.agentId === context.agentId && t.lease.mirrorId === context.mirror.mirrorId);
        const completed: RemoteTurnEnd[] = [];
        for (const turn of turns) {
          if (turn.delivered) completed.push(turn.delivered);
          else if (turn.ending) completed.push(await finish(context, turn.lease, turn.ending));
        }
        return completed;
      });
    },
  };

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
    async syncCommand(context: HandSessionContext & { agentId: string }, input: CommandSync): Promise<SyncReport> {
      const lease = { mirrorId: input.mirrorId, generation: input.generation };
      try {
        const record = current(await readLog(), context, lease);
        const { report, dirty } = await treeSerial(record.tree, () => authorized(context, (live) => sync(live, lease, input.direction)));
        return boundedSyncReport(input.direction === "push" && dirty && report.status === "written_back"
          ? { ...report, status: "failed", message: "Brain changes remain pending." } : report);
      } catch (error) {
        const known = mirrorErrorOf(error);
        if (known) return failure(known);
        throw error;
      }
    },
    async syncManual(context: HandSessionContext & { agentId: string }, input: Extract<SyncInput, { reason: "manual" }>) {
      const lease = { mirrorId: input.mirrorId, generation: input.generation };
      try {
        const record = current(await readLog(), context, lease);
        return await treeSerial(record.tree, () => authorized(context, (live) => manualSync(live, lease, input.sync)));
      } catch (error) {
        const known = mirrorErrorOf(error);
        if (!known) throw error;
        return { isError: true, text: `${known.code}: ${known.detail}` };
      }
    },
    allowed,
    /** 先记录清理原代次。无授权时取消同步，但不删除未写回或仍活跃的镜像。 */
    async reconcile(ports: ReadonlyMap<string, RemoteAgentPort>, lifetime: AbortSignal) {
      lifetime.throwIfAborted();
      for (const operation of active) if (!allowed(operation.brainId, operation.cwd)) operation.stop.abort(unauthorized());
      for (const old of (await readLog()).mirrors) {
        lifetime.throwIfAborted();
        if (old.released) continue;
        const port = ports.get(old.brainId);
        if (allowed(old.brainId, old.cwd)) {
          // 重载或取消后，尚未关联 agent 的初始写者不可能已有模型改动。续接原批次再释放，不耗着锁。
          const { writer } = old;
          if (writer && !writer.agentId && port && !port.signal.aborted) {
            const signal = AbortSignal.any([port.signal, lifetime]);
            const context = { brainId: old.brainId, cwd: old.cwd, sessionId: writer.sessionId, env: {}, port, signal };
            if (!creating.has(reservation(context))) await treeSerial(old.tree, async () => {
              const found = (await readLog()).mirrors.find((r) => leaseMatches(r.lease, old.lease));
              if (!found || found.writer?.sessionId !== writer.sessionId || found.writer.agentId || creating.has(reservation(context))) return;
              if (found.upload) await authorized(context, (live) => uploadReceipt(live, old.lease, found.upload!));
              await update((log) => releaseWriter(log, current(log, context, old.lease)));
            });
          }
          continue;
        }
        await treeSerial(old.tree, async () => {
          const row = await update((log) => {
            const record = log.mirrors.find((r) => leaseMatches(r.lease, old.lease));
            if (!record || record.released || allowed(record.brainId, record.cwd)) return;
            record.release = true;
            if (record.opened || record.releaseGeneration === undefined) record.releaseGeneration = record.lease.generation;
            releaseWriter(log, record);
            return record;
          });
          if (!row || row.writer || !port || port.signal.aborted) return;
          // 成功回执（含已不存在）才是删除证据。旧代请求被拒、掉线或没有回执，都保留基线和原租约。
          const lease = { ...row.lease, generation: row.releaseGeneration! };
          lifetime.throwIfAborted();
          try { await remoteRequest(port, "mirror.release", lease, AbortSignal.any([port.signal, lifetime]), requestOptions); }
          catch { return; }
          await baselines.remove(row.lease.mirrorId);
          await update((log) => {
            const record = log.mirrors.find((r) => leaseMatches(r.lease, row.lease));
            if (record) {
              record.release = false;
              record.released = true;
              record.opened = false;
              delete record.releaseGeneration;
              delete record.reopening;
            }
          });
        });
      }
    },
    async list(agentId: string, cursor?: string) {
      const all = (await readLog()).turns.filter((t) => t.report.agentId === agentId);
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