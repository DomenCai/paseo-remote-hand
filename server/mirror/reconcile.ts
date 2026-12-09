import type { EntryState, NotWrittenBackReason } from "../../shared/mirror.ts";
import { NotImplementedError } from "../not-implemented.ts";

// 三方对账（纯函数）：基线、brain 镜像、hand 工作树。L3 实现。
//
// 输入都是「路径 → 状态」，缺少的路径视为 absent。规则（设计文档「同步」「选材」两节）：
// - 只有一边偏离基线：同步到另一边（hand 偏离 → pull，brain 偏离 → push）。
// - 两边都偏离、结果相同：advance，只推进基线。
// - 两边都偏离、结果不同：conflict。
// - 比较 text 时看 sha256 和可执行位；只改了可执行位也算改动。symlink 看 target。binary 只看类型，不看大小。
// - hand 上文本变成二进制：pull（next 为 binary，表示从镜像移除、基线记为 binary）；brain 同时改过它则 conflict。
// - brain 把文本改成二进制：not_written_back(binary_on_brain)，不删除 hand 上的原文件。
// - brain 在 hand 已有二进制的路径上新建文件：conflict。
// - brain 改了符号链接：not_written_back(symlink)。
// - 不在基线里、brain 上也没有的路径，永远不会让 hand 上的文件被删除；brain 删除基线里的 binary 路径也一样（镜像里本来就没有它）。
// - brain 新建的路径要由 hand 用 git check-ignore 判定能否写回：这里照常给出 push，调用方过滤成 not_written_back(ignored_on_hand)。
// - 不处理 MIRROR_CONFLICT_DIR 下的路径，调用方在扫描时就排除它。

export type SideState = ReadonlyMap<string, EntryState>;

export type ReconcileAction =
  /** hand 的改动带进镜像。base 是基线（也是对 brain 做 CAS 时的 expect）。 */
  | { kind: "pull"; path: string; base: EntryState; next: EntryState }
  /** brain 的改动写回 hand。base 是对 hand 做 CAS 时的 expect。 */
  | { kind: "push"; path: string; base: EntryState; next: EntryState }
  /** 两边改成了同样的结果，只推进基线。 */
  | { kind: "advance"; path: string; next: EntryState }
  | { kind: "conflict"; path: string; base: EntryState; brain: EntryState; hand: EntryState }
  | { kind: "not_written_back"; path: string; reason: NotWrittenBackReason; brain: EntryState };

/** 返回有变化的路径，按 path 排序；没有变化的路径不出现。 */
export function reconcile(baseline: SideState, brain: SideState, hand: SideState): ReconcileAction[] {
  void baseline; void brain; void hand;
  throw new NotImplementedError("reconcile");
}
