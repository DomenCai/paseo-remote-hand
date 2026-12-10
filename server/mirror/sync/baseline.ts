import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { EntryStateSchema, MIRROR_LIMITS, MirrorIdentitySchema, MirrorPathSchema, MirrorSummarySchema, type EntryState, type MirrorIdentity, type MirrorSummary } from "../../../shared/mirror.ts";
import { mirrorError } from "./errors.ts";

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
  /** 显式拉回并确认的额外选材，按 mirrorId 保留（包括之后被删除的文件）。 */
  included?: string[];
}

export interface BaselineStore {
  load(mirrorId: string): Promise<Baseline | undefined>;
  save(baseline: Baseline): Promise<void>;
  /**
   * 只在接收方确认应用成功后调用（批次结果为 applied 的项、advance 的项），把这些路径推进到新状态。
   * absent 表示从基线移除。
   */
  advance(mirrorId: string, changes: ReadonlyArray<{ path: string; state: EntryState; include?: boolean }>): Promise<void>;
  remove(mirrorId: string): Promise<void>;
}

const baselineSchema = z.strictObject({
  identity: MirrorIdentitySchema, brainId: z.string().min(1), root: z.string().min(1),
  git: MirrorSummarySchema.shape.git, entries: z.array(z.tuple([MirrorPathSchema, EntryStateSchema])),
  included: z.array(MirrorPathSchema).max(MIRROR_LIMITS.includedPaths).optional(),
});

// 单个插件进程内，不同 store 实例也串行更新同一份记录。
const pending = new Map<string, Promise<unknown>>();
function serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
  const result = (pending.get(key) ?? Promise.resolve()).then(run, run);
  pending.set(key, result);
  const clear = () => { if (pending.get(key) === result) pending.delete(key); };
  void result.then(clear, clear);
  return result;
}

/** 镜像私有记录的单文件原子发布；读取者不会看见未写完的 JSON。 */
export async function writeMirrorJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = await open(temp, "wx", 0o600);
  try {
    try {
      await fd.writeFile(JSON.stringify(value));
      await fd.sync();
    } finally { await fd.close(); }
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

export async function readMirrorJson<S extends z.ZodType>(file: string, schema: S): Promise<z.output<S> | undefined> {
  const raw = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (raw === undefined) return undefined;
  try { return schema.parse(JSON.parse(raw)); }
  catch { throw mirrorError("invalid", "Invalid stored mirror record."); }
}

export function openBaselineStore(dir: string): BaselineStore {
  const fileFor = (id: string) => {
    if (!MirrorIdentitySchema.safeParse({ mirrorId: id }).success) throw mirrorError("invalid", "Invalid mirror ID.");
    return path.resolve(dir, "mirror-baselines", `${id}.json`);
  };
  async function load(mirrorId: string): Promise<Baseline | undefined> {
    const stored = await readMirrorJson(fileFor(mirrorId), baselineSchema);
    if (!stored) return undefined;
    if (stored.identity.mirrorId !== mirrorId) throw mirrorError("invalid", "Baseline identity mismatch.");
    return { ...stored, entries: new Map(stored.entries) };
  }
  const save = (file: string, baseline: Baseline) => writeMirrorJson(file, baselineSchema.parse({
    ...baseline, entries: [...baseline.entries].filter(([, state]) => state.type !== "absent"),
  }));
  return {
    load,
    save(baseline) {
      const file = fileFor(baseline.identity.mirrorId);
      return serialize(file, () => save(file, baseline));
    },
    advance(mirrorId, changes) {
      const file = fileFor(mirrorId);
      return serialize(file, async () => {
        const baseline = await load(mirrorId);
        if (!baseline) throw mirrorError("not_found", "Mirror baseline not found.");
        const included = new Set(baseline.included);
        for (const { path, state, include } of changes) {
          if (include && state.type === "text") included.add(path);
          if (state.type === "absent") baseline.entries.delete(path);
          else baseline.entries.set(path, state);
        }
        if (included.size) baseline.included = [...included].sort();
        await save(file, baseline);
      });
    },
    remove(mirrorId) {
      const file = fileFor(mirrorId);
      return serialize(file, () => rm(file, { force: true }));
    },
  };
}
