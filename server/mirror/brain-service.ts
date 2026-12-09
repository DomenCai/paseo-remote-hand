import type { z } from "zod";
import type { MirrorIdentity, MirrorLease, MirrorSummary, mirrorRequests } from "../../shared/mirror.ts";
import type { MirrorLayout } from "./layout.ts";
import { NotImplementedError } from "../not-implemented.ts";

// brain 端 mirror.* 请求的处理函数：把校验过的输入交给 store.ts。L3 实现，L4 在 brain/index.ts 的 attach 里
// 逐个用 handle(method, handlers[method]) 注册。错误一律抛 errors.ts 的 mirrorError，说明才能传给 hand。
// 每台设备只能访问自己的镜像：mirrorId 不属于 deviceId 时报 mirror.not_found。

export type MirrorRequestMethod = keyof typeof mirrorRequests;

export type MirrorRequestHandlers = {
  [M in MirrorRequestMethod]: (
    input: z.output<(typeof mirrorRequests)[M]["input"]>, signal: AbortSignal,
  ) => Promise<z.input<(typeof mirrorRequests)[M]["output"]>>;
};

export interface MirrorInfo {
  lease: MirrorLease;
  project: string;
  layout: MirrorLayout;
  /** 最近一次同代次已提交的元数据；分页未结束时不暴露半份结果。 */
  metadata?: { summary: MirrorSummary; skippedPath: string };
}

/** 供 L4 读租约和恢复 cwd/说明。按设备和镜像 ID 读同一份登记信息；未找到/已释放报 mirror.not_found。 */
export async function readMirrorInfo(paseoHome: string, deviceId: string, mirror: MirrorIdentity, signal?: AbortSignal): Promise<MirrorInfo> {
  void paseoHome; void deviceId; void mirror; void signal;
  throw new NotImplementedError("readMirrorInfo");
}

export function createMirrorRequestHandlers(options: { paseoHome: string; deviceId: string }): MirrorRequestHandlers {
  void options;
  throw new NotImplementedError("createMirrorRequestHandlers");
}
