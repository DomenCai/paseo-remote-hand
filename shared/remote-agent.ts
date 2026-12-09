import { z } from "zod";
import type { CapabilityHolder } from "./capabilities.ts";
import { HAND_IMAGE_MIME_TYPES, HAND_TOOL_NAMES } from "./hand-tools.ts";
import { MirrorCreateSchema, MirrorLeaseSchema, mirrorRequests, mirrorStreams, SessionModeSchema } from "./mirror.ts";

export const remoteAgentJson = z.json();
export type RemoteAgentJson = z.infer<typeof remoteAgentJson>;
export const remoteAgentObject = z.record(z.string(), remoteAgentJson);
const id = z.string().min(1);
const providerId = id.regex(/^[^/]+$/);
const platform = z.enum(["darwin", "win32", "linux"]);
const empty = z.strictObject({});
const agent = z.strictObject({ agentId: id });
export const remoteAgentCursor = z.strictObject({ epoch: id, seq: z.number().int().nonnegative() });
export type RemoteAgentCursor = z.infer<typeof remoteAgentCursor>;

const model = z.strictObject({
  id, label: id, description: z.string().optional(), isDefault: z.boolean().optional(),
  contextWindowMaxTokens: z.number().optional(),
});
const mode = z.strictObject({
  id, label: id, description: z.string().optional(), isUnattended: z.boolean().optional(),
  icon: z.string().optional(), colorTier: z.string().optional(),
});
const catalog = z.strictObject({
  providers: z.array(z.strictObject({
    id: providerId, label: id, models: z.array(model), modes: z.array(mode), defaultMode: id.optional(),
  })),
});
// 思考档位不放进 agent.catalog：旧版 hand 按 strictObject 校验目录，多一个字段整个目录都会失败。
// 旧版 brain 没有 agent.thinking，会回 invalid，hand 据此当作没有档位。
const thinking = z.strictObject({
  providers: z.array(z.strictObject({
    id: providerId,
    models: z.array(z.strictObject({
      id,
      options: z.array(z.strictObject({ id, label: id, description: z.string().optional() })),
      defaultOptionId: id.optional(),
    })),
  })),
});
export const remoteAgentPermissionResponse = z.discriminatedUnion("behavior", [
  z.strictObject({
    behavior: z.literal("allow"), selectedActionId: id.optional(), updatedInput: remoteAgentObject.optional(),
    updatedPermissions: z.array(remoteAgentObject).optional(),
  }),
  z.strictObject({
    behavior: z.literal("deny"), selectedActionId: id.optional(), message: z.string().optional(),
    interrupt: z.boolean().optional(),
  }),
]);
const usage = z.strictObject({
  inputTokens: z.number().optional(), cachedInputTokens: z.number().optional(), outputTokens: z.number().optional(),
  totalCostUsd: z.number().optional(), contextWindowMaxTokens: z.number().optional(), contextWindowUsedTokens: z.number().optional(),
});
const error = z.strictObject({ message: z.string(), code: z.string().optional(), diagnostic: z.string().optional() });

export const remoteAgentEvents = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("timeline"), revision: z.number().int().nonnegative(), item: remoteAgentObject, timestamp: id }),
  z.strictObject({ type: z.literal("checkpoint"), cursor: remoteAgentCursor }),
  z.strictObject({
    type: z.literal("turn"), turnId: id, state: z.enum(["started", "completed", "failed", "canceled"]),
    error: error.optional(), usage: usage.optional(),
    metrics: z.array(z.strictObject({ label: z.string(), value: z.string(), tone: z.enum(["default", "ok", "warning", "danger"]).optional() })).optional(),
  }),
  z.strictObject({ type: z.literal("permissions"), requests: z.array(remoteAgentObject) }),
  z.strictObject({
    type: z.literal("ready"), activeTurnId: id.nullable(), error: error.optional(), usage: usage.optional(),
  }),
  z.strictObject({ type: z.literal("history_gap") }),
]);
export type RemoteAgentEvent = z.infer<typeof remoteAgentEvents>;
type TurnEvent = Extract<RemoteAgentEvent, { type: "turn" }>;
export type RemoteTurnEnd = TurnEvent & { state: Exclude<TurnEvent["state"], "started"> };
// 一张图拆成 image（头）和若干 image_chunk，单个流事件的 JSON 不超过 512 KiB；result 永远是最后一个事件。
// 只有 hand_view 会产生图片事件，而 brain 只对宣告了 hand-view 的 hand 提供这个工具，旧版 brain 不会收到。
// 编解码见 server/tool-result.ts。
export const TOOL_IMAGE_CHUNK_BYTES = 256 * 1024;
const etag = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
// 输入 images 的原始下标，可跳过失败项；同一张图的头、分块和引用使用这一个下标。
const imageIndex = z.int().nonnegative();
export const remoteToolEvents = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("output"), chunk: z.string() }),
  z.strictObject({
    type: z.literal("image"), index: imageIndex, etag, mimeType: z.enum(HAND_IMAGE_MIME_TYPES),
    width: z.int().positive(), height: z.int().positive(), byteLength: z.int().positive(), caption: z.string().max(1000).optional(),
  }),
  // 按顺序拼接；解码后每块最多 TOOL_IMAGE_CHUNK_BYTES，合计等于头里的 byteLength。
  z.strictObject({ type: z.literal("image_chunk"), index: imageIndex, data: z.base64().min(1) }),
  z.strictObject({ type: z.literal("image_not_modified"), index: imageIndex, etag, caption: z.string().max(1000).optional() }),
  z.strictObject({
    type: z.literal("result"), text: z.string(), isError: z.boolean(), structured: remoteAgentJson.optional(),
  }),
]);
export type RemoteToolEvent = z.infer<typeof remoteToolEvents>;

const promptInput = agent.extend({
  clientMessageId: id, text: z.string(), images: z.array(z.strictObject({ data: id, mimeType: id })).optional(),
});
const promptAccepted = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("turn"), turnId: id }),
  z.strictObject({ type: z.literal("completed") }),
]);
const mirrorPromptIntent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("start") }), // hand 已完成本轮拉取
  z.strictObject({ type: z.literal("append"), turnId: id }), // turnId 是 hand 看到的轮次；以宿主实际受理的轮次为准
]);
export type MirrorPromptIntent = z.infer<typeof mirrorPromptIntent>;
const promptRejection = z.strictObject({ message: z.string().max(500) });
export type MirrorPromptRejection = z.infer<typeof promptRejection>;

export const remoteAgentRequests = {
  ...mirrorRequests,
  "agent.catalog": { input: empty, output: catalog },
  "agent.thinking": { input: empty, output: thinking },
  "agent.create": {
    input: z.strictObject({
      // 只有用户选了档位才发送；档位只来自新版 brain 的 agent.thinking，所以不会发给旧版 brain。
      provider: providerId, model: id, modeId: id.optional(), thinkingOptionId: id.optional(), handCwd: id.max(32767),
      handPlatform: platform, title: z.string().optional(),
      // 远程模式不发送这两个字段：旧版 brain 按 strictObject 校验，多一个字段整个请求都会失败。
      // mirror 只发给宣告了 mirror-v1 的 brain，并且必须同时带上 mirror。
      mode: SessionModeSchema.optional(), mirror: MirrorCreateSchema.optional(),
    }).refine((input) => (input.mode === "mirror") === (input.mirror !== undefined), "mode and mirror must be sent together."),
    output: agent.extend({ modeId: id.optional() }),
  },
  "agent.prompt": { input: promptInput, output: promptAccepted },
  // 单独的方法保证旧远程提示的请求和应答 schema 原样不动。
  "mirror.prompt": {
    input: promptInput.extend({ intent: mirrorPromptIntent, lease: MirrorLeaseSchema }),
    output: z.discriminatedUnion("type", [
      ...promptAccepted.options,
      // 仅在确定尚未调用 Paseo 发送接口时使用；调用后的错误或断线并不证明未执行。
      z.strictObject({ type: z.literal("rejected"), error: promptRejection }),
    ]),
  },
  // 仅属于该设备的镜像会话可查。明确拒绝从 brain 的持久记录恢复，其余由 L4 补查轮次。
  "mirror.turn-status": {
    input: agent.extend({ clientMessageId: id }),
    output: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("unobserved") }),
      z.strictObject({ state: z.literal("rejected"), error: promptRejection }),
      z.strictObject({ state: z.literal("no_turn") }),
      z.strictObject({ state: z.literal("active"), turnId: id }),
      z.strictObject({ state: z.literal("ended"), turnId: id, outcome: z.enum(["completed", "failed", "canceled"]).optional() }),
    ]),
  },
  "agent.cancel": { input: agent, output: empty },
  "agent.permission": { input: agent.extend({ permissionId: id, response: remoteAgentPermissionResponse }), output: empty },
} as const;
export const remoteAgentStreams = {
  ...mirrorStreams,
  "agent.events": {
    input: agent.extend({ cursor: remoteAgentCursor.optional(), history: z.enum(["replay", "skip"]) }),
    event: remoteAgentEvents,
  },
  "tool.call": {
    input: agent.extend({
      name: z.enum(HAND_TOOL_NAMES), input: remoteAgentObject,
      // brain 已缓存的结果标识（目前只有 hand_view 用）。为空时不发送，旧版 hand 按 strictObject 校验。
      ifNoneMatch: z.array(etag).min(1).max(64).optional(),
    }),
    event: remoteToolEvents,
  },
} as const;
export type RemoteAgentRequest = keyof typeof remoteAgentRequests;
export type RemoteAgentStream = keyof typeof remoteAgentStreams;
export type RemoteAgentPlatform = z.infer<typeof platform>;
export type RemoteBrainCatalog = z.infer<typeof catalog>;
export type RemoteBrainThinking = z.infer<typeof thinking>;

// 一个端口只代表一次已认证连接。关闭端口或调用方取消时，request/open 须及时拒绝，
// 并取消对端 handler 的 signal；提前释放迭代器也取消远端流。
// 断线后不得重试请求或流，由应用决定是否重新发起。
export interface RemoteAgentPort extends CapabilityHolder {
  readonly signal: AbortSignal;
  /** timeoutMs 默认 10 秒，见 server/protocol.ts 的 MAX_REQUEST_TIMEOUT_MS。 */
  request(method: RemoteAgentRequest, params: RemoteAgentJson, signal?: AbortSignal, options?: { timeoutMs?: number }): Promise<RemoteAgentJson>;
  open(method: RemoteAgentStream, params: RemoteAgentJson, signal?: AbortSignal): AsyncIterable<RemoteAgentJson>;
  handle(
    method: RemoteAgentRequest | RemoteAgentStream,
    handler: (params: RemoteAgentJson, signal: AbortSignal) => Promise<RemoteAgentJson> | AsyncIterable<RemoteAgentJson>,
  ): () => void;
}
