// hello 里的可选能力位。不升 PROTOCOL_VERSION：旧版按非严格 schema 解析 hello，会忽略这个字段；
// 对端没有宣告的能力一律当作不支持。一个能力表示本插件版本在 hand、brain 两种角色下都实现了它。
export const CAPABILITIES = ["hand-paseo", "hand-view", "mirror-v1"] as const;
export type Capability = (typeof CAPABILITIES)[number];

// 本版本向对端宣告哪些能力。实现并验收后由负责的任务把自己那一行改成 true。
// 每行之间隔一行注释，几个任务并行修改时 git 不会判成冲突。
const announced: Record<Capability, boolean> = {
  // L1：hand 能执行 hand_paseo；brain 能把它放进工具集并转发。
  "hand-paseo": false,
  // L2：hand 能执行 hand_view 并逐张发图片事件；brain 能组装 MCP 图片块并缓存。
  "hand-view": false,
  // L4：两端实现 shared/mirror.ts 的全部请求，brain 能放置镜像目录，hand 能注册 -mirror provider。
  "mirror-v1": false,
};

export const ANNOUNCED_CAPABILITIES: readonly Capability[] = CAPABILITIES.filter((name) => announced[name]);

// 线上字段的格式。未知能力名照样接收，只是没人查询；格式不对才算协议错误。
export const CAPABILITY_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
export const MAX_CAPABILITIES = 64;

export interface CapabilityHolder {
  /** 对端在 hello 里宣告的能力。旧版对端、测试替身可以没有这个字段。 */
  readonly peerCapabilities?: ReadonlySet<string>;
}

export function peerSupports(port: CapabilityHolder | undefined, capability: Capability): boolean {
  return port?.peerCapabilities?.has(capability) === true;
}
