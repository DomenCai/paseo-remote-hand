import { isMirrorPath, sameEntryState, type EntryState, type MirrorScan, type MirrorSkip, type NotWrittenBackReason } from "../../../shared/mirror.ts";
import { MIRROR_CONFLICT_DIR } from "./layout.ts";

const absent = { type: "absent" } as const;
const fold = (path: string) => path.normalize("NFC").toLowerCase();

// 三方对账（纯函数）：基线、brain 镜像、hand 工作树。L3 实现。
//
// 基线缺项表示没有共同版本；两端扫描缺项表示未知，绝不解释为删除。
// 从完整扫描构造 SideState 时，只有处于范围内、未被自身或祖先跳过，且能确认不存在的路径才能填 absent。
// 任一侧未知时不生成 pull/push/advance；未观察到的基线路径报告 unobserved。
// 其余规则（设计文档「同步」「选材」两节）：
// - 只有一边偏离基线：同步到另一边（hand 偏离 → pull，brain 偏离 → push）。
// - 两边都偏离、结果相同：advance，只推进基线。
// - 两边都偏离、结果不同：conflict。
// - 对账和 CAS 都使用 sameEntryState；只改可执行位也算改动。
// - hand 上文本变成二进制：pull（next 为 binary，表示从镜像移除、基线记为 binary）；brain 同时改过它则 conflict。
// - brain 把文本改成二进制：not_written_back(binary_on_brain)，不删除 hand 上的原文件。
// - brain 在 hand 已有二进制的路径上新建文件：conflict。
// - brain 改了符号链接：not_written_back(symlink)。
// - 不在基线里、brain 上也没有的路径，永远不会让 hand 上的文件被删除；brain 删除基线里的 binary 路径也一样（镜像里本来就没有它）。
// - brain 新建的路径要由 hand 用 git check-ignore 判定能否写回：这里照常给出 push，调用方过滤成 not_written_back(ignored_on_hand)。
// - 不处理 MIRROR_CONFLICT_DIR 下的路径，调用方在扫描时就排除它。

export type SideState = ReadonlyMap<string, EntryState>;

// 用现有的 skipped.detail 记录被目录占用的文件路径，不改变 wire schema。
export const observedDirectoryDetail = "readable_directory";
export function isObservedDirectory(skip: MirrorSkip): boolean {
  return skip.reason === "special" && skip.detail === observedDirectoryDetail;
}

/** L3：仅对指定候选路径，依据完整扫描、镜像范围及跳过前缀填入可确认的状态。
 * 可确认的 absent 必须来自可读范围的完整枚举或安全的逐路径核对，不能由过滤后的 entries 缺项单独推出。
 * confirmAbsent 由调用方负责补充范围/不存在证据，跳过或无法确认时留空。 */
export function observedSide(scan: MirrorScan, paths: Iterable<string>, confirmAbsent: (path: string) => boolean): SideState {
  const entries = new Map(scan.entries.map(({ path, ...state }) => [path, state]));
  const skipped = new Set(scan.skipped.filter(({ reason }) => reason !== "binary").map(({ path }) => path));
  const blockedPrefixes = new Set(scan.skipped.filter((skip) => skip.reason !== "binary" && !isObservedDirectory(skip)).map(({ path }) => path));
  const cases = new Set(scan.skipped.filter(({ reason }) => reason === "case_conflict").map(({ path }) => fold(path)));
  const directories = new Set<string>();
  const spellings = new Map<string, string>();
  for (const path of [...entries.keys(), ...skipped]) {
    spellings.set(fold(path), path);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const dir = path.slice(0, i);
      directories.add(dir);
      spellings.set(fold(dir), dir);
    }
  }
  const alias = (path: string) => (spellings.get(fold(path)) ?? path) !== path;
  const side = new Map<string, EntryState>();
  for (const path of paths) {
    if (!inMirrorScope(path)) continue;
    let blocked = skipped.has(path) || cases.has(fold(path)) || alias(path);
    for (let i = path.indexOf("/"); !blocked && i >= 0; i = path.indexOf("/", i + 1)) {
      const parent = path.slice(0, i);
      blocked = blockedPrefixes.has(parent) || cases.has(fold(parent)) || entries.has(parent) || alias(parent);
    }
    if (blocked) continue;
    const entry = entries.get(path);
    if (entry) side.set(path, entry);
    else if (!directories.has(path) && confirmAbsent(path)) side.set(path, absent);
  }
  return side;
}

export type ReconcileAction =
  /** hand 的改动带进镜像。base 是 brain 的 CAS expect；基线为 binary 时，在 brain 上对应 absent。 */
  | { kind: "pull"; path: string; base: EntryState; next: EntryState }
  /** brain 的改动写回 hand。base 是对 hand 做 CAS 时的 expect。 */
  | { kind: "push"; path: string; base: EntryState; next: EntryState }
  /** 两边改成了同样的结果，只推进基线。 */
  | { kind: "advance"; path: string; next: EntryState }
  | { kind: "conflict"; path: string; base: EntryState; brain: EntryState; hand: EntryState }
  | { kind: "not_written_back"; path: string; reason: NotWrittenBackReason; brain?: EntryState };

function inMirrorScope(path: string): boolean {
  return isMirrorPath(path) && path.split("/", 1)[0].toLowerCase() !== MIRROR_CONFLICT_DIR;
}

/** 返回有变化的路径，按 path 排序；没有变化的路径不出现。 */
export function reconcile(baseline: SideState, brain: SideState, hand: SideState): ReconcileAction[] {
  const actions: ReconcileAction[] = [];
  for (const path of [...new Set([...baseline.keys(), ...brain.keys(), ...hand.keys()])].sort()) {
    if (!inMirrorScope(path)) continue;
    const base = baseline.get(path) ?? absent;
    const b = brain.get(path), h = hand.get(path);
    if (!b || !h) {
      if (base.type !== "absent" || (b && b.type !== "absent") || (h && h.type !== "absent")) {
        actions.push({ kind: "not_written_back", path, reason: "unobserved", ...(b && { brain: b }) });
      }
      continue;
    }
    // 二进制是 hand 的基线状态，在 brain 对应的是没有副本。
    const bChanged = !sameEntryState(b, base.type === "binary" ? absent : base);
    const hChanged = !sameEntryState(h, base);
    if (!bChanged && !hChanged) continue;
    if (bChanged && hChanged && sameEntryState(b, h) && b.type !== "binary") {
      actions.push({ kind: "advance", path, next: h });
    } else if (bChanged && h.type === "binary") {
      actions.push({ kind: "conflict", path, base, brain: b, hand: h });
    } else if (bChanged && b.type === "binary") {
      actions.push({ kind: "not_written_back", path, reason: "binary_on_brain", brain: b });
    } else if (bChanged && (b.type === "symlink" || base.type === "symlink")) {
      actions.push({ kind: "not_written_back", path, reason: "symlink", brain: b });
    } else if (bChanged && hChanged) {
      actions.push({ kind: "conflict", path, base, brain: b, hand: h });
    } else if (hChanged) {
      // hand 的二进制只记基线；删除一个没有副本的二进制也无需实际改文件。
      if (b.type === "absent" && h.type === "absent") actions.push({ kind: "advance", path, next: h });
      else actions.push({ kind: "pull", path, base: b, next: h });
    } else if (b.type !== "absent" || base.type === "text") {
      actions.push({ kind: "push", path, base: h, next: b });
    }
  }
  return actions;
}
