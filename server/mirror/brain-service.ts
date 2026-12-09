import type { z } from "zod";
import type { MirrorIdentity, MirrorLease, mirrorRequests } from "../../shared/mirror.ts";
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

/** 读 mirror.open 持久化的当前代次；未找到/已释放则抛 mirror.not_found。供 L4 的 brain barrier 使用。 */
export async function readMirrorLease(paseoHome: string, deviceId: string, mirror: MirrorIdentity, signal: AbortSignal): Promise<MirrorLease> {
  void paseoHome; void deviceId; void mirror; void signal;
  throw new NotImplementedError("readMirrorLease");
}

export function createMirrorRequestHandlers(options: { paseoHome: string; deviceId: string }): MirrorRequestHandlers {
  void options;
  throw new NotImplementedError("createMirrorRequestHandlers");
}
