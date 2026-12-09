import type { EntryState, MirrorScan, NotWrittenBackReason } from "../../shared/mirror.ts";
import { NotImplementedError } from "../not-implemented.ts";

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

/** L3：仅对指定候选路径，依据完整扫描、镜像范围及跳过前缀填入可确认的状态。
 * 可确认的 absent 必须来自可读范围的完整枚举或安全的逐路径核对，不能由过滤后的 entries 缺项单独推出。
 * confirmAbsent 由调用方负责补充范围/不存在证据，跳过或无法确认时留空。 */
export function observedSide(scan: MirrorScan, paths: Iterable<string>, confirmAbsent: (path: string) => boolean): SideState {
  void scan; void paths; void confirmAbsent;
  throw new NotImplementedError("observedSide");
}

export type ReconcileAction =
  /** hand 的改动带进镜像。base 是基线（也是对 brain 做 CAS 时的 expect）。 */
  | { kind: "pull"; path: string; base: EntryState; next: EntryState }
  /** brain 的改动写回 hand。base 是对 hand 做 CAS 时的 expect。 */
  | { kind: "push"; path: string; base: EntryState; next: EntryState }
  /** 两边改成了同样的结果，只推进基线。 */
  | { kind: "advance"; path: string; next: EntryState }
  | { kind: "conflict"; path: string; base: EntryState; brain: EntryState; hand: EntryState }
  | { kind: "not_written_back"; path: string; reason: NotWrittenBackReason; brain?: EntryState };

/** 返回有变化的路径，按 path 排序；没有变化的路径不出现。 */
export function reconcile(baseline: SideState, brain: SideState, hand: SideState): ReconcileAction[] {
  void baseline; void brain; void hand;
  throw new NotImplementedError("reconcile");
}
