import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { PaseoApi, PaseoWorkspace, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

// 镜像会话在 brain 侧边栏里的归组。
//
// 非 git 目录的 Paseo 项目以 open 的目录本身为根、以目录名为名，镜像会话目录是
// mirrors/<设备>/<工作树>/<会话短 ID>，所以每个会话都会单独成为一个名为短 ID 的项目。
// 这里把上一级 mirrors/<设备>/<工作树> 登记为项目（addProject 只登记项目，不建 workspace），
// 再用 workspaces.create 的 source.projectId 把会话目录挂进去，项目名带上来源设备。
// workspace 设为后台：镜像 agent 本来就是后台的，brain 侧边栏默认不显示它们，
// 只在勾选「显示后台工作区」时出现，标题为 project-<会话短 ID>。
// 镜像目录、layout.json 和协议都不变；已有会话保持原位，只有新会话这样创建。

export type MirrorProjectClient = Pick<DaemonClient, "addProject" | "renameProject">;
type WorkspaceApi = Pick<PaseoApi["workspaces"], "open" | "create" | "list" | "ref">;

/** 侧边栏的项目名：「项目 · 设备」。设备名缺省时只用项目名。 */
export function mirrorProjectName(project: string, deviceName?: string): string {
  const device = deviceName?.trim();
  return device ? `${project} · ${device}` : project;
}

/** 后台 workspace 的标题：固定前缀加会话短 ID（镜像目录的最后一级）。 */
export function mirrorWorkspaceTitle(cwd: string): string {
  return `project-${path.basename(cwd)}`;
}

const mirrorDigest = (deviceId: string, mirrorId: string) =>
  createHash("sha256").update(`${deviceId}\0${mirrorId}`).digest("hex");

/** 由镜像身份确定的 workspace 幂等键，重试时 daemon 返回同一个 workspace。 */
export function mirrorWorkspaceKey(deviceId: string, mirrorId: string): string {
  return `remote-hand-mirror:${mirrorDigest(deviceId, mirrorId).slice(0, 32)}`;
}

/** 由镜像身份确定的 workspace ID（daemon 要求 wks_ 加 16 位十六进制），重试前按它查是否已建。 */
export function mirrorWorkspaceId(deviceId: string, mirrorId: string): string {
  return `wks_${mirrorDigest(deviceId, mirrorId).slice(0, 16)}`;
}

// 同一项目根的登记和改名串行执行，避免并发建出两个项目或重复改名。
const registering = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const result = (registering.get(key) ?? Promise.resolve()).then(run, run);
  registering.set(key, result);
  const done = () => { if (registering.get(key) === result) registering.delete(key); };
  void result.then(done, done);
  return result;
}

/** 登记分组项目并返回 projectId。用户已经在 Paseo 里改过项目名的，不覆盖。 */
export function ensureMirrorProject(client: MirrorProjectClient, root: string, name: string): Promise<string> {
  return serialized(root, async () => {
    const { project, error } = await client.addProject(root);
    if (!project) throw new Error(error ?? "Paseo did not register the mirror project.");
    if (!project.projectCustomName?.trim() && project.projectDisplayName !== name) {
      // 改名失败不影响归组，只是项目名不带设备名。
      await client.renameProject(project.projectId, name).catch((error: unknown) => {
        console.warn("Remote Hand could not name the mirror project.", error);
      });
    }
    return project.projectId;
  });
}

const canonical = (dir: string) => realpath(dir).catch(() => path.resolve(dir));

/**
 * 这个镜像已有的 workspace：先认固定 ID（后台 create 建的），再认同一目录（open 兜底建的，ID 由宿主分配）。
 * 镜像目录每个会话独有，目录相同就是同一会话。0.17.3 的列表不能按目录过滤，
 * 所以和 SDK 的 findWorkspace 一样分页遍历全部 workspace（含后台的）。
 * 中途某页失败时：已按目录找到的直接复用；还没找到就抛错，由 hand 重试。只有完整查完仍无匹配才返回 undefined，
 * 否则会给同一镜像再建一个 workspace。
 */
async function existingWorkspace(workspaces: WorkspaceApi, workspaceId: string, cwd: string): Promise<PaseoWorkspaceHandle | undefined> {
  const target = path.resolve(cwd);
  const resolvedTarget = await canonical(cwd);
  let byDirectory: PaseoWorkspace | undefined;
  let cursor: string | undefined;
  do {
    let page: Awaited<ReturnType<WorkspaceApi["list"]>>;
    try {
      page = await workspaces.list({ filter: { includeBackground: true }, page: { limit: 200, ...(cursor && { cursor }) } });
    } catch (error) {
      if (byDirectory) return workspaces.ref(byDirectory);
      throw error;
    }
    const { entries, pageInfo } = page;
    for (const entry of entries) {
      if (entry.id === workspaceId) return workspaces.ref(entry);
      const dir = entry.workspaceDirectory;
      if (byDirectory || !dir || path.basename(dir) !== path.basename(target)) continue;
      if (path.resolve(dir) === target || await canonical(dir) === resolvedTarget) byDirectory = entry;
    }
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return byDirectory ? workspaces.ref(byDirectory) : undefined;
}

/**
 * 为新镜像会话创建后台 workspace，并挂到「设备 + 工作树」的共享项目下。
 * 同一镜像重试时复用已建的 workspace。项目登记失败时不归组，仍建后台 workspace；
 * 改名失败仍归组，只是项目名不带设备名；创建也失败时退回原来的 open(cwd)。
 */
export function openMirrorWorkspace(options: Parameters<typeof createMirrorWorkspace>[0]): Promise<PaseoWorkspaceHandle> {
  return serialized(`workspace:${options.cwd}`, () => createMirrorWorkspace(options));
}

async function createMirrorWorkspace({ workspaces, projects, cwd, project, deviceId, deviceName, mirrorId }: {
  workspaces: WorkspaceApi;
  projects?: () => Promise<MirrorProjectClient>;
  /** 会话的镜像目录 mirrors/<设备>/<工作树>/<会话短 ID>。 */
  cwd: string;
  /** hand 工作树的名称，用于项目名。 */
  project: string;
  deviceId: string;
  deviceName?: string;
  mirrorId: string;
}): Promise<PaseoWorkspaceHandle> {
  const title = mirrorWorkspaceTitle(cwd);
  // Paseo 的 create 允许同一目录有多个 workspace。上次若已建好（例如之后建 agent 失败、这次重试），
  // 必须复用，包括上次走 open 兜底建的前台 workspace；归组结果可能和上次不同，所以不能只靠幂等键。
  const workspaceId = mirrorWorkspaceId(deviceId, mirrorId);
  // 查询失败直接报错（本次 agent.create 失败，hand 可重试），不在没查完时创建。
  const existing = await existingWorkspace(workspaces, workspaceId, cwd);
  if (existing) return existing;
  let projectId: string | undefined;
  if (projects) {
    try {
      projectId = await ensureMirrorProject(await projects(), path.dirname(cwd), mirrorProjectName(project, deviceName));
    } catch (error) {
      console.warn("Remote Hand could not register the mirror project; the workspace stays ungrouped.", error);
    }
  }
  try {
    return await workspaces.create({
      workspaceId,
      source: { kind: "directory", path: cwd, ...(projectId && { projectId }) },
      title,
      background: true,
      // 归组与否的请求内容不同，键也分开，避免同键不同请求被 daemon 判为冲突。
      idempotencyKey: mirrorWorkspaceKey(deviceId, mirrorId) + (projectId ? "" : ":ungrouped"),
    });
  } catch (error) {
    console.warn("Remote Hand could not create a background mirror workspace; opening it directly.", error);
  }
  const workspace = await workspaces.open(cwd);
  if (workspace.name !== title) await workspace.setTitle(title);
  return workspace;
}
