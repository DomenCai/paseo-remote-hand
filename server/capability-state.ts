import { createHash } from "node:crypto";
import { z } from "zod";
import { McpServerRowSchema } from "../shared/hand-capabilities.ts";
import { mcpCatalogTool, type McpCatalogTool } from "../shared/remote-agent.ts";

export const upstreamTool = mcpCatalogTool.extend({ name: z.string().min(1), description: z.string().optional() });
export const configSchema = z.strictObject({
  name: z.string().min(1),
  url: z.url({ protocol: /^https?$/ }),
  headers: z.record(z.string(), z.string()),
  envHeaders: z.record(z.string(), z.string()),
  bearer: z.string().optional(),
  helper: z
    .union([
      z.string().min(1),
      z.array(z.string()).min(1),
      z.strictObject({
        command: z.string().min(1),
        args: z.array(z.string()).optional(),
        cwd: z.string().optional(),
        timeout_ms: z.int().positive().optional(),
      }),
    ])
    .optional(),
});
export type McpConfig = z.infer<typeof configSchema>;
export const storedServer = configSchema.extend({
  id: z.uuid(),
  revision: z.uuid(),
  enabled: z.boolean(),
  origin: McpServerRowSchema.shape.origin,
  tools: z.array(upstreamTool).nullable(),
  lastTest: McpServerRowSchema.shape.lastTest,
  allow: z.array(z.string()).nullable(),
  denied: z.array(z.string()),
  exposure: z.strictObject({ fallback: z.boolean(), byName: z.record(z.string(), z.boolean()) }).optional(),
  explicitlyEnabled: z.array(z.string()).optional(),
});
export type StoredServer = z.infer<typeof storedServer>;
export const capabilityState = z.strictObject({
  ids: z.record(z.string(), z.uuid()),
  selected: z.array(z.uuid()),
  servers: z.array(storedServer),
});
export const emptyCapabilities = () => ({ ids: {}, selected: [], servers: [] });

// 固定在 hand 的 provider persistence 里；只有 skill 索引和工具定义发往 brain。
export const grantsSchema = z.strictObject({
  skills: z.array(
    z.strictObject({ id: z.uuid(), root: z.string(), entry: z.string(), name: z.string(), description: z.string() }),
  ),
  routes: z.array(z.strictObject({ server: z.uuid(), revision: z.uuid(), upstream: z.string(), tool: mcpCatalogTool })),
  ticket: z.uuid(),
});
export type Grants = z.infer<typeof grantsSchema>;

export function catalogDigest(tools: Iterable<McpCatalogTool>) {
  const hash = createHash("sha256");
  for (const tool of tools) hash.update(JSON.stringify([tool.name, tool.description, tool.inputSchema])).update("\n");
  return hash.digest("hex");
}
