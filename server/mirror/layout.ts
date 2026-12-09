import { createHash } from "node:crypto";
import path from "node:path";

// brain 上和镜像有关的目录，都在 <paseoHome>/plugin-data/remote-hand 下：
// - mirrors/<deviceId>/<项目名>-<mirrorId 前 12 位>/   镜像本身，也就是 agent 的 cwd。和远程模式的 workspaces/ 分开。
// - mirror-meta/<deviceId>/<mirrorId>/                 同步元数据：代次、批次结果、扫描缓存、跳过清单、摘要。放在镜像外，agent 看不到。
// - mirror-cache/<deviceId>/<sha256 前 2 位>/<sha256>  按设备的内容寻址缓存，只增不改。放进镜像时复制或 CoW，不用硬链接。
// 冲突副本放在镜像内的 MIRROR_CONFLICT_DIR，只在有冲突时创建，解决后清理；扫描和对账都跳过它。

export const MIRROR_CONFLICT_DIR = ".remote-hand-conflicts";

export interface MirrorLayout {
  /** 镜像根目录，agent 的 cwd。 */
  root: string;
  /** 镜像外的元数据目录。 */
  meta: string;
  /** 这台设备的内容寻址缓存目录。 */
  cache: string;
}

/** 目录名里的项目名，与远程模式的 placement() 用同一种清洗规则。 */
export function mirrorProjectSlug(project: string): string {
  return project.replace(/[^\p{L}\p{N}._-]/gu, "-").slice(0, 80) || "workspace";
}

export function mirrorLayout(paseoHome: string, deviceId: string, mirrorId: string, project: string): MirrorLayout {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) throw new Error("Invalid device ID for a mirror.");
  if (!/^[0-9a-f-]{36}$/.test(mirrorId)) throw new Error("Invalid mirror ID.");
  const base = path.join(paseoHome, "plugin-data", "remote-hand");
  const short = createHash("sha256").update(mirrorId).digest("hex").slice(0, 12);
  return {
    root: path.join(base, "mirrors", deviceId, `${mirrorProjectSlug(project)}-${short}`),
    meta: path.join(base, "mirror-meta", deviceId, mirrorId),
    cache: path.join(base, "mirror-cache", deviceId),
  };
}
