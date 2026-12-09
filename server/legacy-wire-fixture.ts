// 从 main 的 62cdeea 固定快照摘取，不能引用新版 schema 或工具名来模拟旧端。
import { z } from "zod";

export const legacyHello = z.object({
  type: z.literal("hello"),
  protocolVersion: z.int().positive(),
  pluginVersion: z.string().regex(/^[a-zA-Z0-9.+-]{1,64}$/),
  port: z.literal(true).optional(),
});

const id = z.string().min(1);
const providerId = id.regex(/^[^/]+$/);
const platform = z.enum(["darwin", "win32", "linux"]);
const agent = z.strictObject({ agentId: id });
const remoteAgentObject = z.record(z.string(), z.json());

export const legacyAgentCreate = z.strictObject({
  provider: providerId, model: id, modeId: id.optional(), thinkingOptionId: id.optional(), handCwd: id.max(32767),
  handPlatform: platform, title: z.string().optional(),
});
export const legacyToolCall = agent.extend({
  name: z.enum(["hand_read", "hand_write", "hand_edit", "hand_glob", "hand_grep", "hand_bash"]), input: remoteAgentObject,
});
export const legacyOwner = z.strictObject({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  handCwd: z.string(),
  handPlatform: platform,
  delivery: z.enum(["stdio-system", "stdio-prompt"]).optional(),
});
