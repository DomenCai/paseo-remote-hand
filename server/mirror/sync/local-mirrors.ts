import { readdir } from "node:fs/promises";
import path from "node:path";
import { MirrorIdentitySchema } from "../../../shared/mirror.ts";
import type { LocalMirror, LocalMirrorKey } from "../../../shared/settings.ts";
import { mirrorError, mirrorErrorOf } from "./errors.ts";
import { mirrorLayout } from "./layout.ts";
import { missingFile, statIfPresent } from "./source.ts";
import { assertMirrorAvailable, openMirrorStore, readMirrorRegistration, verifyMirrorRoot } from "./store.ts";

async function directories(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if (missingFile(error)) return [];
    throw error;
  });
  return entries.filter((item) => item.isDirectory()).map(({ name }) => name);
}

export function createLocalMirrorRegistry(paseoHome: string) {
  const metadataRoot = path.join(paseoHome, "plugin-data", "remote-hand", "mirror-meta");
  async function registered(deviceId: string, mirrorId: string) {
    const { meta } = mirrorLayout(paseoHome, deviceId, mirrorId, "workspace");
    const record = await readMirrorRegistration(meta);
    if (record?.lease.mirrorId !== mirrorId) return undefined;
    const layout = mirrorLayout(paseoHome, deviceId, mirrorId, record.project);
    return { record, layout };
  }

  async function selected(key: LocalMirrorKey) {
    const item = await registered(key.deviceId, key.mirrorId);
    if (!item) throw mirrorError("not_found", "This mirror is no longer registered on the brain.");
    if (item.record.lease.generation !== key.generation)
      throw mirrorError("stale_generation", "This mirror changed since the list was loaded. Refresh before trying again.");
    return item;
  }

  return {
    async list(): Promise<LocalMirror[]> {
      const devices = await directories(metadataRoot);
      const rows: LocalMirror[] = [];
      for (const deviceId of devices) {
        if (!/^[0-9a-f]{64}$/.test(deviceId)) continue;
        for (const mirrorId of await directories(path.join(metadataRoot, deviceId))) {
          if (!MirrorIdentitySchema.safeParse({ mirrorId }).success) continue;
          const item = await registered(deviceId, mirrorId);
          if (!item) continue;
          const { record, layout } = item;
          // 已完成的清理只留下代次和证据；rm 失败留下的目录仍可重试。
          if (record.released && !await statIfPresent(layout.root)) continue;
          const available = await verifyMirrorRoot(layout, record).then(() => true, (error: unknown) => {
            if (missingFile(error) || mirrorErrorOf(error)?.code === "conflict") return false;
            throw error;
          });
          rows.push({ deviceId, ...record.lease, project: record.project, path: layout.root, available });
        }
      }
      return rows.sort((a, b) => a.deviceId.localeCompare(b.deviceId) || a.project.localeCompare(b.project) || a.path.localeCompare(b.path));
    },
    async folder(key: LocalMirrorKey) {
      const { record, layout } = await selected(key);
      assertMirrorAvailable(layout.meta);
      return verifyMirrorRoot(layout, record);
    },
    async remove(key: LocalMirrorKey, assertIdle: (root: string) => Promise<void>) {
      const { record, layout } = await selected(key);
      await openMirrorStore(layout).release(record.lease, () => assertIdle(layout.root));
    },
  };
}
