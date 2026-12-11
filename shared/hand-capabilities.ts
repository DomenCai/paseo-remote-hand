import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// 设置首个 tab「本机 Skills 与 MCP」的契约。设计见 .agents/notes/2026-12-11-hand-skills-mcp-design.md。
// 这里的设置属于本机 hand，对所有 brain 生效；秘密（header 值、helper 命令的输出）永不出现在这些 schema 里。

const emptyInput = z.object({});
const noOutput = z.null();
const nonEmptyString = z.string().min(1);
const nameInput = z.string().trim().min(1).max(64);
const timestamp = z.iso.datetime();

// ---------- Skills ----------

/** 扫描的个人 skill 目录；顺序即「整包相同」时选代表的优先级。 */
export const SKILL_SOURCES = ["agents", "claude", "codex", "gemini", "cursor"] as const;
export const SkillSourceSchema = z.enum(SKILL_SOURCES);

export const SkillEntrySchema = z.object({
  /** hand 持久化的不透明 ID，对应代表目录的规范化真实路径。 */
  id: nonEmptyString,
  name: nonEmptyString,
  description: z.string(),
  /** 指向这份包的所有入口（软链合并、整包相同合并后的全部来源），供展示。 */
  sources: z.array(z.object({ source: SkillSourceSchema, path: nonEmptyString })).min(1),
  /** 代表目录的真实路径。 */
  realPath: nonEmptyString,
  modifiedAt: timestamp,
  /** 包内有 scripts/ 目录：受限档只能读说明。 */
  hasScripts: z.boolean(),
  /** 目录里有 .paseo-managed-files.json：Paseo 自带，brain 也有同一套，默认不交付。 */
  paseoManaged: z.boolean(),
  /** 存在同名但内容不同的其他条目；同一名字最多选一份。 */
  conflict: z.boolean(),
  /** 冲突时，与同名其他条目相比内容不同的相对路径（最多 20 条）。 */
  differingFiles: z.array(z.string()).max(20).optional(),
  selected: z.boolean(),
});
export type SkillEntry = z.infer<typeof SkillEntrySchema>;

/** 找到了目录但不能作为候选的条目，在列表里单独显示。 */
export const SkillIssueSchema = z.object({
  path: nonEmptyString,
  source: SkillSourceSchema,
  reason: z.enum(["broken-link", "invalid-frontmatter", "missing-fields", "too-large"]),
});
export type SkillIssue = z.infer<typeof SkillIssueSchema>;

// ---------- MCP ----------

export const MCP_IMPORT_SOURCES = ["codex", "claude", "pi", "antigravity"] as const;
export const McpImportSourceSchema = z.enum(MCP_IMPORT_SOURCES);
export type McpImportSource = z.infer<typeof McpImportSourceSchema>;

export const McpToolRowSchema = z.object({
  name: nonEmptyString,
  description: z.string().optional(),
  enabled: z.boolean(),
});

export const McpServerRowSchema = z.object({
  id: nonEmptyString,
  name: nonEmptyString,
  /** 去掉 userinfo、query 和 fragment 后的 URL，只用于展示。 */
  url: nonEmptyString,
  auth: z.object({
    /** 写死值的 header 名（值只存 hand 服务端）。 */
    headerNames: z.array(z.string()),
    /** 从环境变量取值的 header 名。 */
    envHeaderNames: z.array(z.string()),
    bearerTokenEnvVar: z.string().optional(),
    hasHelper: z.boolean(),
  }),
  origin: z.discriminatedUnion("type", [
    z.object({ type: z.literal("imported"), source: McpImportSourceSchema, entryName: nonEmptyString, at: timestamp }),
    z.object({ type: z.literal("manual"), at: timestamp }),
  ]),
  enabled: z.boolean(),
  /** 最近一次成功测试得到的工具快照；从未成功测试时为 null。 */
  tools: z.array(McpToolRowSchema).nullable(),
  lastTest: z.object({ at: timestamp, ok: z.boolean(), error: z.string().optional() }).nullable(),
});
export type McpServerRow = z.infer<typeof McpServerRowSchema>;

export const McpImportCandidateSchema = z.object({
  /** 来源配置里的条目名，导入时用它指定条目。 */
  key: nonEmptyString,
  name: nonEmptyString,
  url: z.string().optional(),
  transport: z.enum(["http", "sse", "stdio", "unknown"]),
  importable: z.boolean(),
  /** importable 为 false 时的原因。 */
  reason: z.enum(["stdio", "sse", "oauth", "paseo", "remote-hand", "invalid"]).optional(),
  /** 会被复制一份的写死 header 名。 */
  copiedSecretHeaders: z.array(z.string()),
  /** 与已有服务同名或同 URL 时，已有服务的 ID。 */
  duplicateOf: z.string().optional(),
  /** 与已有项不同的字段名，不包含值。 */
  changedFields: z.array(z.string()).optional(),
});
export type McpImportCandidate = z.infer<typeof McpImportCandidateSchema>;

export const McpImportPreviewSchema = z.object({
  source: McpImportSourceSchema,
  /** 读取的配置文件；不存在时为 null，candidates 为空。 */
  file: z.string().nullable(),
  candidates: z.array(McpImportCandidateSchema),
  /** 文件存在但无法解析时的说明。 */
  error: z.string().optional(),
});
export type McpImportPreview = z.infer<typeof McpImportPreviewSchema>;

const headerMap = z.record(z.string().trim().min(1).max(256), z.string().max(8192));
const httpUrl = z.url({ protocol: /^https?$/ });

// ---------- 快照与 RPC ----------

export const HandCapabilitiesSnapshotSchema = z.object({
  skills: z.array(SkillEntrySchema),
  skillIssues: z.array(SkillIssueSchema),
  mcpServers: z.array(McpServerRowSchema),
  /** 当前受限档 brain 的数量；大于 0 时提示「受限档 brain 不使用这里的 MCP」。 */
  restrictedBrains: z.int().nonnegative(),
  scannedAt: timestamp,
  /** 最近一次 skill 扫描失败的原因；成功后清空。从未成功时 skills 为空、scannedAt 是 1970 年，界面据此区分「扫描失败」和「没有 skill」。 */
  skillScanError: z.string().nullable(),
});
export type HandCapabilitiesSnapshot = z.infer<typeof HandCapabilitiesSnapshotSchema>;

export const handCapabilities = {
  // 订阅开始时和每次变化时发送完整快照。订阅开始时会重新扫描 skill 目录。
  watch: defineSubscription({ name: "hand-capabilities.watch", input: emptyInput, event: HandCapabilitiesSnapshotSchema }),
  rescan: defineRpc({ name: "hand-capabilities.rescan", input: emptyInput, output: noOutput }),
};

export const handSkills = {
  /** 整体替换手动勾选；同名冲突的多个 ID 同时出现时报错。 */
  set: defineRpc({ name: "hand-skills.set", input: z.object({ selected: z.array(nonEmptyString) }), output: noOutput }),
};

export const handMcp = {
  importPreview: defineRpc({
    name: "hand-mcp.import-preview", input: z.object({ source: McpImportSourceSchema }), output: McpImportPreviewSchema,
  }),
  importApply: defineRpc({
    name: "hand-mcp.import-apply",
    input: z.object({
      source: McpImportSourceSchema,
      items: z.array(z.object({ key: nonEmptyString, onDuplicate: z.enum(["skip", "replace", "add"]) })).min(1),
    }),
    output: z.object({ added: z.int().nonnegative(), replaced: z.int().nonnegative(), skipped: z.int().nonnegative() }),
  }),
  add: defineRpc({
    name: "hand-mcp.add",
    input: z.object({ name: nameInput, url: httpUrl, headers: headerMap.default({}), headersHelper: z.string().trim().min(1).optional() }),
    output: z.object({ id: nonEmptyString }),
  }),
  /** 省略的字段保持不变；headers 给出时整体替换，headersHelper 为 null 时删除。 */
  update: defineRpc({
    name: "hand-mcp.update",
    input: z.object({
      id: nonEmptyString, name: nameInput.optional(), url: httpUrl.optional(), headers: headerMap.optional(),
      headersHelper: z.string().trim().min(1).nullable().optional(),
    }),
    output: noOutput,
  }),
  remove: defineRpc({ name: "hand-mcp.remove", input: z.object({ id: nonEmptyString }), output: noOutput }),
  setEnabled: defineRpc({ name: "hand-mcp.set-enabled", input: z.object({ id: nonEmptyString, enabled: z.boolean() }), output: noOutput }),
  setToolEnabled: defineRpc({
    name: "hand-mcp.set-tool-enabled", input: z.object({ id: nonEmptyString, tool: nonEmptyString, enabled: z.boolean() }), output: noOutput,
  }),
  /** 连接服务、分页列出工具并刷新工具快照；失败不抛错，以 ok: false 返回。 */
  test: defineRpc({
    name: "hand-mcp.test", input: z.object({ id: nonEmptyString }),
    output: z.object({ ok: z.boolean(), toolCount: z.int().nonnegative().optional(), error: z.string().optional() }),
  }),
};
