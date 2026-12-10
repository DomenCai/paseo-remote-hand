import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  ApplyOpSchema, EntryStateSchema, HandSyncInputSchema, MIRROR_LIMITS, MirrorBatchSchema, MirrorLeaseSchema, MirrorPathSchema,
  mirrorJsonBytes, sameEntryState, type ApplyOp, type ApplyResult, type BatchResult, type EntryState, type MirrorBatch,
  type HandSyncInput, type MirrorLease, type SyncReport,
} from "../../../shared/mirror.ts";
import type { RemoteAgentPort } from "../../../shared/remote-agent.ts";
import { ProtocolError, RequestNotSent } from "../../frames.ts";
import { remoteRequest } from "../../remote-agent-stream.ts";
import { openBaselineStore } from "./baseline.ts";
import { diffMirrorFile } from "./diff.ts";
import { mirrorError } from "./errors.ts";
import { observedSide, reconcile } from "./reconcile.ts";
import { applyToHand, checkIgnored, confirmHandAbsent, gitState, inspectLeaf, mirrorLeaf, readHandBlob, selectFiles, selectRequested, statIfPresent, statKey } from "./source.ts";
import { applyOnBrain, downloadFromBrain, fetchBrainManifest, sendMetadata, uploadBlobs } from "./transfer.ts";

interface SyncContext {
  brainId: string;
  cwd: string;
  port: RemoteAgentPort;
  signal: AbortSignal;
  turnId?: string;
}

const id = z.string().min(1);
const localOpSchema = z.strictObject({ op: ApplyOpSchema, before: z.string().nullable() });
export const mirrorSyncStateSchema = z.strictObject({
  brainId: id, project: id, lease: MirrorLeaseSchema,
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
type MirrorSyncState = z.output<typeof mirrorSyncStateSchema>;
const empty = (): SyncReport => ({ status: "written_back", conflicts: [], notWrittenBack: [] });
const leaseMatches = (a: MirrorLease, b: MirrorLease) => a.mirrorId === b.mirrorId && a.generation === b.generation;
const absent = { type: "absent" } as const;
const requestOptions = { timeoutMs: MIRROR_LIMITS.requestTimeoutMs };

/** 宿主负责授权及按工作树串行；同步意图和已应用路径仍在宿主原有日志里原子写入。 */
export function createMirrorSync<Context extends SyncContext>(dir: string, journal: {
  read(context: Context, lease: MirrorLease): Promise<MirrorSyncState>;
  update(context: Context, lease: MirrorLease, change: (record: MirrorSyncState) => void): Promise<void>;
  noteApplied(context: Context, lease: MirrorLease, turnId: string, paths: readonly string[]): Promise<void>;
}) {
  const baselines = openBaselineStore(dir);
  const peers = new WeakSet<RemoteAgentPort>();
  async function requirePeer(port: RemoteAgentPort, signal: AbortSignal) {
    signal.throwIfAborted();
    port.signal.throwIfAborted();
    if (peers.has(port)) return;
    try {
      await remoteRequest(port, "mirror.verify", {}, signal, requestOptions);
      peers.add(port);
    } catch (error) {
      // 旧 v2 不认识镜像探针；不要先发可能会重建空目录的旧 open。
      if (error instanceof ProtocolError && error.code === "invalid")
        throw mirrorError("unsupported", "This brain does not verify mirror roots. Update Remote Hand on the brain before using mirrors.");
      throw error;
    }
  }

  async function open(context: Context, record: MirrorSyncState) {
    const { lease, project } = record;
    if (record.opened) return;
    const old = await baselines.load(lease.mirrorId);
    if (record.release && !record.reopening) await journal.update(context, lease, (current) => { current.reopening = true; });
    let created: boolean;
    try {
      ({ created } = await remoteRequest(context.port, "mirror.open", { ...lease, project }, context.signal, requestOptions));
    } catch (error) {
      if (error instanceof RequestNotSent && record.release && !record.reopening) {
        await journal.update(context, lease, (current) => { delete current.reopening; });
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
      root: context.cwd, git: await gitState(context.cwd, context.signal), entries: new Map() });
    await journal.update(context, lease, (currentRecord) => {
      currentRecord.opened = true;
      delete currentRecord.reopening;
      if (created) {
        currentRecord.release = false;
        delete currentRecord.releaseGeneration;
      }
    });
  }

  type Upload = NonNullable<MirrorSyncState["upload"]>;
  async function clearUpload(context: Context, lease: MirrorLease, upload: Upload, dirty = false) {
    await journal.update(context, lease, (record) => {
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

  async function localReceipt(context: Context, lease: MirrorLease, ops: NonNullable<MirrorSyncState["local"]>, turnId?: string, fresh = false): Promise<ApplyResult[]> {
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
    if (turnId && applied.length) await journal.noteApplied(context, lease, turnId, applied);
    await baselines.advance(lease.mirrorId, ops.flatMap(({ op }) => results.get(op.path)?.status === "applied" ? [{ path: op.path, state: op.next }] : []));
    await journal.update(context, lease, (record) => {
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

  async function compare(context: Context, lease: MirrorLease, requestedPull?: readonly string[], inspectedPath?: string) {
    const { cwd, port, signal } = context;
    const base = await baselines.load(lease.mirrorId);
    if (!base || base.root !== cwd || base.brainId !== context.brainId) throw mirrorError("invalid", "Mirror baseline binding is unavailable.");
    const included = new Set(base.included);
    const normal = await selectFiles(cwd, { signal, maxTotalBytes: MIRROR_LIMITS.defaultTotalBytes, included });
    const requested = requestedPull && await selectRequested(normal, requestedPull, included, signal);
    const hand = requested ? requested.selection : normal;
    const brain = await fetchBrainManifest(port, lease, signal);
    const candidates = new Set([...base.entries.keys(), ...hand.entries.map((e) => e.path), ...brain.entries.map((e) => e.path)]);
    if (inspectedPath) candidates.add(inspectedPath);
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
  async function syncFiles(context: Context, lease: MirrorLease, direction: "push" | "pull", paths?: readonly string[], replaceBrain?: string) {
    const { cwd, port, signal } = context;
    await requirePeer(port, signal);
    const record = await journal.read(context, lease);
    if (replaceBrain && (record.upload || record.local))
      throw mirrorError("busy", "An earlier write is unconfirmed. Confirm it before forcing a pull.");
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
    const { base, hand, handSide, brainSide, included, requested, actions } = await compare(context, lease, direction === "pull" && !replaceBrain ? paths : undefined);
    const selected = (p: string) => replaceBrain ? p === replaceBrain : requested ? requested.paths.has(p) : inScope(p, paths);
    if (paths) {
      report.conflicts = report.conflicts.filter((p) => inScope(p, paths));
      report.notWrittenBack = report.notWrittenBack.filter(({ path }) => inScope(path, paths));
    }
    const brainMayBeDirty = actions.some((a) => a.kind === "push" || a.kind === "conflict" || a.kind === "not_written_back");
    if (branchChanged(base.git, hand.summary.git) && (brainMayBeDirty || seen.size)) throw drift();
    if (branchChanged(hand.summary.git, await gitState(cwd, signal))) throw drift();
    let replacement: ApplyOp | undefined;
    if (replaceBrain) {
      const conflict = actions.find((action) => action.path === replaceBrain);
      if (conflict?.kind !== "conflict" || conflict.hand.type !== "text" ||
          (conflict.brain.type !== "text" && conflict.brain.type !== "absent"))
        throw mirrorError("invalid", "Force pull requires a conflicted text file with a readable hand version and no binary or link on the brain.");
      replacement = { path: replaceBrain, expect: conflict.brain, next: conflict.hand };
    }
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
      else if (action.kind === "conflict") {
        if (action.path === replacement?.path) pulls.push({ op: replacement, next: replacement.next });
        else { report.conflicts.push(action.path); dirty = true; }
      }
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
    // 对账已看见冲突时不启动本次写入。旧批次已应用的事实仍要确认。
    if (report.conflicts.length) {
      await journal.update(context, lease, (record) => { record.dirty = true; });
      report.status = "conflict";
      return { report, summary: hand.summary, dirty: true, skipped: requested ? requested.skipped : [], applied: [] };
    }
    const applied: string[] = [];
    // 已有同字节的副本也算确认；不同的版本仍走对账和 CAS。
    for (const p of requested ? requested.extra : []) {
      const handState = handSide.get(p), brainState = brainSide.get(p);
      if (handState?.type === "text" && brainState && sameEntryState(handState, brainState))
        changes.set(p, { path: p, state: handState, include: true });
    }
    if (changes.size) await baselines.advance(lease.mirrorId, [...changes.values()]);
    for (let i = 0; i < pushes.length; i += MIRROR_LIMITS.applyOps) {
      const local: NonNullable<MirrorSyncState["local"]> = [];
      for (const op of pushes.slice(i, i + MIRROR_LIMITS.applyOps)) {
        const info = await statIfPresent(await mirrorLeaf(cwd, op.path));
        local.push({ op, before: info ? statKey(info) : null });
      }
      await journal.update(context, lease, (record) => {
        record.local = local;
        record.localTurnId = context.turnId;
      });
      for (const result of await localReceipt(context, lease, local, context.turnId, true)) {
        account(report, result);
        if (result.status === "applied") applied.push(result.path);
        dirty ||= result.status !== "applied";
      }
    }
    if (direction === "pull") {
      const blobs = new Map(pulls.flatMap(({ op }) => op.next.type === "text" ? [[op.next.sha256, { path: op.path, ...op.next }] as const] : []));
      await uploadBlobs(port, lease.mirrorId, [...blobs.values()],
        (sha, offset, length) => readHandBlob(cwd, blobs.get(sha)!.path, offset, length, signal), signal);
      if (replacement) {
        // 即使 brain 缓存命中，也核对 agent 选择的 hand 版本仍是当前内容。
        const file = await mirrorLeaf(cwd, replacement.path);
        const actual = await inspectLeaf(cwd, file, await statIfPresent(file), signal);
        if (typeof actual === "string" || !sameEntryState(actual, replacement.next))
          throw mirrorError("conflict", "The hand file changed before force pull. Check the diff again.");
        if (branchChanged(hand.summary.git, await gitState(cwd, signal))) throw drift();
      }
      let batch: MirrorBatch = { ...lease, batchId: randomUUID(), ops: [] };
      let next: EntryState[] = [];
      async function flush() {
        if (!batch.ops.length) return;
        const include = requested ? batch.ops.flatMap(({ path }) => requested.extra.has(path) ? [path] : []) : [];
        const upload: Upload = { batch: MirrorBatchSchema.parse(batch), next, ...(include.length && { include }) };
        await journal.update(context, lease, (record) => { record.upload = upload; });
        for (const result of await uploadReceipt(context, lease, upload, "fresh")) {
          account(report, result);
          if (result.status === "applied") applied.push(result.path);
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
      if (!paths) await sendMetadata(port, lease, hand.skipped, hand.summary, signal);
    }
    if (!dirty) {
      const fresh = await baselines.load(lease.mirrorId);
      if (fresh) await baselines.save({ ...fresh, git: hand.summary.git });
    }
    await journal.update(context, lease, (record) => { record.dirty = dirty; });
    report.status = report.conflicts.length ? "conflict" : report.notWrittenBack.length ? "failed" : "written_back";
    return { report, summary: hand.summary, dirty, skipped: requested ? requested.skipped : [], applied };
  }

  async function manualSync(context: Context, lease: MirrorLease, input: HandSyncInput) {
    const parsed = HandSyncInputSchema.safeParse(input);
    if (!parsed.success) throw mirrorError("invalid", parsed.error.issues[0].message);
    const { op, paths, force } = parsed.data;
    await requirePeer(context.port, context.signal);
    if (op === "diff") {
      const file = paths![0];
      const { handSide, brainSide } = await compare(context, lease, undefined, file);
      const text = await diffMirrorFile(context.cwd, context.port, lease, file, handSide.get(file), brainSide.get(file), context.signal);
      return { isError: false, text };
    }
    if (op === "status") {
      const record = await journal.read(context, lease);
      const { base, included, actions, handSide, brainSide } = await compare(context, lease);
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
      const kind = (p: string, side: typeof handSide) => {
        const next = side.get(p), before = base.entries.get(p);
        const absentBefore = !before || before.type === "absent" || (side === brainSide && before.type === "binary");
        return next?.type === "absent" ? "deleted" : absentBefore ? "added" : "modified";
      };
      const changes = (label: string, files: string[], describe: (path: string) => string) => {
        const shown = files.slice(0, 8).map((p) => `${JSON.stringify(p).slice(0, 180)} [${describe(p)}]`).join(", ");
        return `${label} (${files.length}): ${shown || "—"}${files.length > 8 ? ", …" : ""}`;
      };
      return { isError: false, text: [
        changes("Brain changes pending writeback", pending, (p) => kind(p, brainSide)),
        changes("Hand changes pending pull", behind, (p) => kind(p, handSide)),
        changes("Conflicts", conflicts, (p) => `hand: ${kind(p, handSide)}, brain: ${kind(p, brainSide)}`),
        pathList("Additional included paths", [...included].filter((p) => inScope(p, paths))),
        unobserved.length && pathList("Unobserved paths", unobserved),
        (record.upload || record.local) && "A previous sync has an unconfirmed batch; status does not retry it.",
      ].filter(Boolean).join("\n") };
    }
    const { report, skipped, dirty, applied } = await syncFiles(context, lease, op, paths, force ? paths![0] : undefined);
    const finished = report.status === "written_back";
    return { isError: !finished || skipped.length > 0, text: [
      `Mirror ${op} ${finished && !skipped.length ? "completed" : "incomplete"}.`,
      applied.length && pathList(op === "push" ? "Applied on hand" : "Applied on brain", applied),
      report.conflicts.length && pathList("Conflicts", report.conflicts),
      report.conflicts.length && "Use hand_sync diff on one file to compare the current hand and brain versions.",
      report.notWrittenBack.length && pathList("Could not sync", report.notWrittenBack.map(({ path, reason }) => `${path} [${reason}]`)),
      skipped.length && pathList("Skipped files or directories", skipped.map(({ path, reason }) => `${path} [${reason}]`)),
      op === "push" && finished && dirty && "Some brain changes are still pending outside the selected paths.",
    ].filter(Boolean).join("\n") };
  }

  return {
    sync: (context: Context, lease: MirrorLease, direction: "push" | "pull") => syncFiles(context, lease, direction),
    manualSync, requirePeer,
    forget: baselines.remove,
    async recover(context: Context, lease: MirrorLease) {
      await requirePeer(context.port, context.signal);
      const { upload, local, localTurnId } = await journal.read(context, lease);
      if (upload) await uploadReceipt(context, lease, upload);
      if (local) await localReceipt(context, lease, local, localTurnId);
    },
    async settleCanceledUpload(context: Context, lease: MirrorLease) {
      const { upload } = await journal.read(context, lease);
      if (!upload || context.port.signal.aborted) return;
      // 取消后只查原批次的回执，不重交写入。
      const signal = AbortSignal.any([context.port.signal, AbortSignal.timeout(2000)]);
      const { mirrorId, batchId } = upload.batch;
      for (;;) {
        const state = await remoteRequest(context.port, "mirror.batch", { mirrorId, batchId }, signal, requestOptions).catch(() => undefined);
        if (state?.state === "done") {
          await confirmUpload({ ...context, signal }, lease, upload, state.result);
          return;
        }
        if (state?.state !== "in_progress" || signal.aborted) return;
        try { await delay(75, undefined, { signal }); } catch { return; }
      }
    },
  };
}
