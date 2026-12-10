import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { MirrorIdentitySchema, type MirrorDirectoryBinding } from "../../../shared/mirror.ts";
import { readMirrorJson, writeMirrorJson } from "./baseline.ts";
import { mirrorError } from "./errors.ts";

export const MIRROR_CONFLICT_DIR = ".remote-hand-conflicts";

/** 工作目录、人机共享缓存、内部登记分别存放，删除镜像只影响第一项。 */
export interface MirrorLayout { root: string; meta: string; cache: string }

export const mirrorDataRoot = (home: string) => path.join(home, "plugin-data", "remote-hand");
export const mirrorMetadataRoot = (home: string) => path.join(mirrorDataRoot(home), "mirror-meta-v3");

function id(value: string, valid: boolean) {
  if (!valid) throw mirrorError("invalid", "Invalid mirror or device ID.");
  return value;
}

export function mirrorMeta(home: string, deviceId: string, mirrorId: string): string {
  return path.join(mirrorMetadataRoot(home),
    id(deviceId, /^[A-Za-z0-9_-]{1,128}$/.test(deviceId)),
    id(mirrorId, MirrorIdentitySchema.safeParse({ mirrorId }).success));
}
export const mirrorCache = (home: string, deviceId: string) => path.join(mirrorDataRoot(home), "mirror-cache", deviceId);

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const folded = (value: string) => value.normalize("NFC").toLowerCase();
const component = z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u).refine((s) => !s.endsWith("."));
function slug(value: string, fallback: string) {
  const name = [...value.normalize("NFC").replace(/[^\p{L}\p{N}._-]/gu, "-").replace(/^\.+|\.+$/g, "")].slice(0, 40).join("").replace(/\.+$/, "");
  return name && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? name : fallback;
}

export const MirrorDirectorySchema = z.tuple([component, component, component]);
type MirrorDirectory = z.output<typeof MirrorDirectorySchema>;
const registrySchema = z.array(z.strictObject({
  id: z.string(), name: component,
  trees: z.array(z.strictObject({
    root: z.string(), name: component,
    sessions: z.array(z.strictObject({ id: z.string(), mirrorId: MirrorIdentitySchema.shape.mirrorId, name: component })),
  })),
}));

export function mirrorLayout(home: string, deviceId: string, mirrorId: string, directory: MirrorDirectory): MirrorLayout {
  return {
    root: path.join(mirrorDataRoot(home), "mirrors", ...MirrorDirectorySchema.parse(directory)),
    meta: mirrorMeta(home, deviceId, mirrorId),
    cache: mirrorCache(home, deviceId),
  };
}

function unique(names: string[], candidates: Iterable<string>): string {
  const used = new Set(names.map(folded));
  for (const candidate of candidates) if (!used.has(folded(candidate))) return candidate;
  throw mirrorError("conflict", "Mirror directory name is already in use.");
}
function* shortened(value: string, prefix = "", start = 8) {
  for (let length = Math.min(value.length, start); length <= value.length; length++) yield prefix + value.slice(0, length);
}

const allocations = new Map<string, Promise<unknown>>();
/** 每台设备、工作树和会话只分配一次。工作树同名时按完整规范路径消歧；短会话 ID 冲突则逐位延长。 */
export function allocateMirrorDirectory(
  home: string, deviceId: string, deviceName: string, mirrorId: string,
  { project, worktree, sessionId }: MirrorDirectoryBinding,
): Promise<MirrorDirectory> {
  const file = path.join(mirrorMetadataRoot(home), "layout.json");
  const run = async (): Promise<MirrorDirectory> => {
    mirrorMeta(home, deviceId, mirrorId);
    const devices = await readMirrorJson(file, registrySchema) ?? [];
    const existingDevice = devices.find(({ id }) => id === deviceId);
    const device = existingDevice ?? {
      id: deviceId, name: unique(devices.map(({ name }) => name), shortened(deviceId, `${slug(deviceName, "device")}-`)), trees: [],
    };
    const existingTree = device.trees.find(({ root }) => root === worktree);
    const treeName = slug(project, "workspace");
    const tree = existingTree ?? {
      root: worktree, name: unique(device.trees.map(({ name }) => name), [treeName, ...shortened(hash(worktree), `${treeName}-`, 6)]),
      sessions: [],
    };
    const session = tree.sessions.find(({ id }) => id === sessionId);
    if (session) {
      if (session.mirrorId !== mirrorId) throw mirrorError("conflict", "This hand conversation already has a mirror in the worktree.");
      return [device.name, tree.name, session.name];
    }
    // Paseo 对话通常是 UUID；保留可用的原始前缀，其余 ID 用稳定散列。
    const shortId = /^[A-Za-z0-9_-]{8,128}$/.test(sessionId) ? sessionId : hash(sessionId);
    const name = unique(tree.sessions.map(({ name }) => name), [...shortened(shortId), ...shortened(hash(sessionId), `${shortId.slice(0, 8)}-`)]);
    tree.sessions.push({ id: sessionId, mirrorId, name });
    if (!existingTree) device.trees.push(tree);
    if (!existingDevice) devices.push(device);
    await writeMirrorJson(file, devices);
    return [device.name, tree.name, name];
  };
  const result = (allocations.get(file) ?? Promise.resolve()).then(run, run);
  allocations.set(file, result);
  const done = () => { if (allocations.get(file) === result) allocations.delete(file); };
  void result.then(done, done);
  return result;
}
