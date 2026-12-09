import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const agentId = z.string().min(1);
const status = z.enum(["reconnecting", "disconnected", "connected"]);
const snapshot = z.union([
  z.strictObject({ agentId, brainName: z.string().min(1), status }),
  z.strictObject({ agentId, brainName: z.null(), status: z.null() }),
]);
export type SessionConnectionStatus = z.infer<typeof status>;
export type SessionConnectionSnapshot = z.infer<typeof snapshot>;

// agentId 是 hand 宿主的 PASEO_AGENT_ID，不是 provider sessionId 或 brain agentId。
// 先发当前快照，再发变化后的完整快照。已保存会话的 runtime 被回收后，仍可报告断线状态。
// 没有可报告的连接状态时，brainName 和 status 都为 null。
// reconnecting：正在接续事件流，或正在等待自动重试。disconnected：当前不会自动重试。
// connected：本次 agent.events 已处理 ready；仅 Brain 传输层可用不算恢复。
export const sessionConnectionWatch = defineSubscription({
  name: "sessions.connection.watch",
  input: z.strictObject({ agentId }),
  event: snapshot,
});
