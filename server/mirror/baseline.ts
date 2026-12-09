import type { EntryState, MirrorIdentity, MirrorSummary } from "../../shared/mirror.ts";
import { NotImplementedError } from "../not-implemented.ts";

// hand 端持久化的基线：上一次两边一致时每个路径的状态。三方对账的第三方。L3 实现。
// 存在 hand 的插件状态目录下（pluginStateDir，与 state.json 同级）的 mirror-baselines/<mirrorId>.json，
// 先写临时文件再改名，崩溃后要么是旧基线、要么是新基线。

export interface Baseline {
  identity: MirrorIdentity;
  brainId: string;
  /** 绑定的 hand 工作树，已 realpath。 */
  root: string;
  /** 建立或上次推进基线时的分支与 HEAD，用来检测分支漂移。 */
  git: MirrorSummary["git"];
  entries: Map<string, EntryState>;
}

export interface BaselineStore {
  load(mirrorId: string): Promise<Baseline | undefined>;
  save(baseline: Baseline): Promise<void>;
  /**
   * 只在接收方确认应用成功后调用（批次结果为 applied 的项、advance 的项），把这些路径推进到新状态。
   * absent 表示从基线移除。
   */
  advance(mirrorId: string, changes: ReadonlyArray<{ path: string; state: EntryState }>): Promise<void>;
  remove(mirrorId: string): Promise<void>;
}

export function openBaselineStore(dir: string): BaselineStore {
  void dir;
  throw new NotImplementedError("openBaselineStore");
}
