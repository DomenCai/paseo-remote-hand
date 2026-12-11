# hand 上的 Skills 与 MCP 提供给 brain：设计

状态：设计已定，尚未实现。来源：2026-12-11 用户与 Claude、Gemini（gemini-4-neon）、Codex（gpt-6.2-astra）的三方讨论，用户逐项拍板。实现时以本文为准；与代码现状冲突时先回报，不自行改动契约。

## 0. 结论

- **Skill**：用户在 hand 设置的「远端机器」tab 里手动勾选，默认全不选，对所有 brain 生效。会话创建时，把选中 skill 的索引（id、名称、描述）写进 brain 会话的系统说明；正文和附件由新工具 `hand_skill` 按需从 hand 读取。脚本通过 `hand_bash` 在 hand 上运行。不往 brain 拷贝任何 skill 文件。
- **MCP**：Remote Hand 自己维护一份 MCP 服务配置，可以从 hand 上 Codex、Claude、Pi、Antigravity 的配置**导入**，也可以手动添加。hand 作为 MCP 客户端连接服务，把勾选服务的工具并入现有 `remote-hand` MCP 交给 brain；凭据始终留在 hand。第一期只支持 Streamable HTTP，并且只对完全档 brain 开放。
- **Paseo**：hand 上的 Paseo 只通过 `hand_paseo` 使用，永不作为 MCP 代理；Paseo 自带的 skill 标为「brain 自带」，默认不交付。
- **不做**：Jev 自动路由（见 §6）、stdio 与 SSE 类 MCP、OAuth、受限档使用 MCP、每台 brain 单独的配置。

## 1. 为什么这样交付

- 各 provider 发现 skill 的目录不同（Claude、Codex、`.agents` 等）。把文件写进 brain 的全局目录，会影响 brain 上的所有会话；而 skill 依赖的 CLI 和凭据（如 `lark-cli`、`agently-cli`、R2）都装在 hand 上。
- 按需加载沿用 skill 的标准三层结构：索引常驻，每条约几十 token；正文命中时读取；附件需要时读取。非 Claude 运行时需要自带加载器：一个返回 `SKILL.md` 和基目录的工具，加一个读附件的工具（参考 OpenRouter《What are Claude skills》）。
- 不采用只提供 `hand_search` 的方案：模型不知道 hand 上有什么，很难想到要去搜。
- 现有通道已经满足需要：brain 在 `agent.open.before` 给本插件的会话注入 `remote-hand` MCP（`server/brain/index.ts` 的 `openHook`），Claude 走回环 HTTP，其他 provider 走 stdio 桥。工具调用经已配对连接回到 hand，由 hand 复核会话和权限（`server/provider/index.ts` 的 `callTool`）。

## 2. 设置位置：「远端机器」tab

skill 和 MCP 都是交给远端 brain 用的，所以不单独开 tab，放在「远端机器」页的机器列表下面（`client/remote-machines-screen.tsx` 嵌入 `HandCapabilitiesSections`）。顺序是 MCP 服务在前、Skills 在后（skill 列表长，放最后，用户才看得到 MCP）。两个分区都可折叠，默认都展开；标题带摘要（「MCP 服务 · 已启用 1/3」「Skills · 已选 5/35」）。skill 每行只占一行：名称和关键标记（同名冲突、需要 shell、brain 自带）；描述、来源、冲突说明和路径都放进「详情」。

（2026-12-11 修订：最初写的是「注册在『远端机器』之前的首个 tab」，用户本意是放进「远端机器」tab。）

### 2.1 Skill 发现与去重

扫描各 agent 的个人 skill 目录中，直接包含 `SKILL.md` 的子目录：

- `~/.claude/skills`、`~/.codex/skills`（遵守 `$CODEX_HOME`）、`~/.agents/skills`、`~/.gemini/config/skills`、`~/.cursor/skills`
- 不扫厂商自带的目录：`~/.cursor/skills-cursor`、`~/.grok/bundled/skills`。也不扫项目级 skill：镜像会话会随项目复制它们，远程会话可以用 `hand_read` 读取。

分三级处理：

| 情况 | 处理 |
|---|---|
| 多个入口经 `realpath` 指向同一目录（软链） | 合并为一条，列出全部来源 |
| 真实目录不同，但整包内容相同 | 合并为一条，列出全部来源。按固定顺序取一份作代表：`.agents` > `.claude` > `.codex` > `.gemini` > `.cursor` |
| 同名，内容不同 | 显示为冲突组，同一名字最多勾一份。每份显示来源目录、修改时间和不同的文件 |

- **整包摘要**：对包内普通文件按「相对路径 + 内容」计算哈希，跳过 `.git`、`node_modules` 和 `.paseo-managed-files.json`。包过大（例如超过 20 MB 或 2000 个文件）时不计算摘要，视为不同。
- **本机实测（2026-12-11）**：三处 74 个入口，按真实路径去重后剩 41 份、35 个名称。6 组同名非软链副本都是 Paseo 自带 skill，`.agents` 与 `.claude` 两份整包相同。
- **身份**：hand 持久化一个不透明的 `skillId`，对应代表目录的规范化真实路径。名称不作主键，内容摘要只当版本用。
  - 一组内容原本相同、后来出现差异时，组会拆开：原勾选留在代表那份上，新分出来的不勾选。
  - 入口改为指向另一个真实目录时，不继承原来的勾选。
- **Paseo 自带 skill**：目录里有 `.paseo-managed-files.json` 的（本机正好是 `paseo`、`paseo-plugin`、`paseo-help`、`paseo-handoff`、`paseo-advisor`、`paseo-committee`），标「brain 自带」，默认不交付，用户可以手动勾选。理由是 brain 装了 Paseo 就有同一套，重复交付只会造成同名冲突和版本漂移。
- **不进入候选、但要在列表里显示的条目**：断链、frontmatter 解析失败、缺少 `name` 或 `description`。
- **其他提示**：带 `scripts/` 的 skill 标「需要 shell」，受限档只能读说明，不能运行脚本。
- **交互**：搜索框、已选计数、「全选」和「清空」。打开 tab 时重新扫描，另有「重新扫描」按钮。

### 2.2 MCP 服务列表

列表里是 Remote Hand **自己的** MCP 服务，每行显示：名称、URL 的主机部分、认证方式（只显示 header 名，不显示值）、来源（「从 Codex 导入，2026-12-11」或「手动添加」）、开关、工具数量和「测试连接」。

- **默认全部关闭**。可以展开查看工具清单，逐个取消某个工具；从带工具白名单的配置导入时，沿用原来的白名单。
- **两个入口**：「从 agent 导入」和「手动添加」，见 §4.1。
- **受限档提示**：存在受限档 brain 时，显示「受限档 brain 不使用这里的 MCP」。

### 2.3 设置契约（`shared/settings.ts`，沿用 `defineRpc` / `defineSubscription`）

- `handCapabilities.watch`：推送快照 `{ skills, mcpServers, scannedAt }`。所有秘密都要脱敏：header 只给名称，helper 只给「已配置」。
- `handSkills.set { selected: skillId[] }`。
- `handMcp.importPreview { source }`：返回可导入条目、不支持的原因，以及与已有服务的重复情况。
- `handMcp.importApply`、`handMcp.add`、`handMcp.update`、`handMcp.remove`、`handMcp.setEnabled`、`handMcp.setToolEnabled`。
- `handMcp.test { serverId }`：连接服务、列出工具，刷新工具快照。

持久化到插件 `state.json`（已是 0600 权限）。导入时复制下来的固定秘密只存在服务端，不发给前端、不写日志、不经 relay。

## 3. Skill 的交付与读取

### 3.1 索引

- **何时生成**：hand 发起 `agent.create` 时，在请求里附上本会话的 skill 索引 `[{ id, name, description }]`，按会话创建那一刻的勾选生成。
- **写到哪里**：brain 把它拼进 `config.systemPrompt`，放在 `context` 和 `toolInstructions` 之后。走首条消息前缀的 provider（acp、cursor、copilot）放进现有前缀，时间线照旧把前缀剥掉。
- **索引开头的通用规则**：
  - 这些 skill 在 hand 上，用 `hand_skill(id)` 读取，不要用本机路径去读。
  - skill 要求运行命令行时，用 `hand_bash`。
  - skill 要求使用 Paseo（无论 MCP 还是 CLI）时，用 `hand_paseo`。
  - 本机（brain）上出现的 paseo 工具操作的是 brain，不是 hand。
- **勾选变化何时生效**：新勾选的 skill 在新会话生效；取消勾选立即生效，hand 拒绝后续读取。已经读进模型上下文的内容无法收回。

### 3.2 `hand_skill`

```text
hand_skill({ id, path?, offset?, limit? })
```

- **不带 `path`**：返回一段运行环境说明，加上 `SKILL.md` 全文、该 skill 在 hand 上的基目录，以及包内文件的相对路径列表。运行环境说明写明三点：在 hand 上执行；当前有没有 shell；Paseo 走 `hand_paseo`。
- **带 `path`**：读包内的相对路径文件，支持分页，单次上限沿用 `MAX_RESULT_BYTES`。
- **读取前的检查**：
  - `id` 必须属于本会话的索引，而且仍处于勾选状态。
  - 会话创建时，hand 记下 `id → 真实目录`；读取时如果真实目录变了，就拒绝。
  - 规范化路径、解析符号链接后，文件仍须在包根目录以内，只读普通文件。复用 `server/hand-tools/paths.ts` 和 `files.ts` 的现有检查。
- **包内容中途改了**：如果和本会话第一次读取时的摘要不同，在返回内容开头提示「此 skill 在 hand 上已更新，请重新读取 SKILL.md」，避免旧说明配新脚本。
- **权限**：受限档也提供 `hand_skill`，它只额外放开勾选 skill 包内的只读权限，不扩大项目根，也不开放 shell。镜像模式同样提供；个人 skill 不进镜像，也不参加写回。
- **代码改动**：`hand_skill` 加进 `shared/hand-tools.ts` 的工具表和 `handToolSet`（两种模式都提供），由 hand 侧的 `executeHandTool` 实现。

## 4. MCP：Remote Hand 自带的 HTTP 客户端

### 4.1 导入与手动添加

| 来源 | 位置 | 说明（字段名实施时按实际配置核对） |
|---|---|---|
| Codex | `~/.codex/config.toml` 的 `[mcp_servers.*]` | `url`、`http_headers`、`env_http_headers`、`bearer_token_env_var`、`http_headers_helper` |
| Claude | `~/.claude.json` 顶层 `mcpServers` | `type: "http"`、`url`、`headers`、`headersHelper`；不导入项目级条目 |
| Pi | `~/.pi/agent/mcp.json` 的 `mcpServers` | `url`、`headers`、`toolExposure` |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` 的 `mcpServers` | `serverUrl` / `httpUrl`、`headers`、`tools` |

- **尽量导入「间接」写法，不复制最终值**：
  - helper 导入的是命令本身，每次连接时在 hand 上执行，所以凭据轮换后能自动跟上。
  - 环境变量导入的是变量名，连接时从 hand 进程环境读取。
  - 只有写死在 headers 里的值会被复制。导入预览要明确列出「以下值会复制一份」。
- **预览里显示但不能导入的条目**，各自标明原因：
  - stdio 类服务：「暂不支持」。
  - SSE 类服务：「已弃用，暂不支持」。
  - 需要 OAuth 的服务，比如 Claude 存在钥匙串里的凭据、claude.ai 连接器：「需要 OAuth，暂不支持」。
  - Paseo 和 Remote Hand 自己的服务：见 §5。
- **去重**：导入时如果发现已有同名或同 URL 的服务，由用户选择跳过、替换，或作为另一项添加。同 URL 可能对应不同账号，所以不自动合并。
- **重新导入**：「从来源重新导入」先显示差异，用户确认后才覆盖。来源文件后来变化，不会自动同步。
- **手动添加**：填名称、URL、headers 和 helper 命令。

**实测参考**：本机的 soul-jar 在 5 份配置里出现，URL 相同，认证方式有 4 种（Claude 和 Codex 各用一种 helper，Antigravity 两份用同一组固定 headers，Pi 用另一组），说明各 agent 很可能各用一个身份。另外，hand 上不一定装了 brain 所用的 provider，所以不按 provider 选配置，统一用 Remote Hand 自己的这一份。服务端看到的身份就是导入时那份配置的身份。

### 4.2 连接与工具快照

- **客户端**：用 `@modelcontextprotocol/sdk`（已是依赖，1.32.2）的 `Client` 和 `StreamableHTTPClientTransport`。
- **helper**：用 hand 用户的登录环境执行（沿用 `hand_bash` 解析环境的方式），超时 10 秒，输出 JSON 对象作为 headers。结果在内存里短时缓存；遇到 401 时重新执行一次再重试。
- **「测试连接」和首次启用**：执行 `initialize`，再分页取完 `tools/list`，把工具快照（名称、描述、`inputSchema`、时间）存进状态。失败原因显示在这一行上。
- **新会话用快照**：创建会话时不实时连接服务；之后要更新快照，点「测试连接」或「刷新工具」。

### 4.3 交给 brain

- **目录随会话固定**：会话创建时，hand 为该会话生成 MCP 工具目录：勾选并启用的服务 × 未取消的工具。受限档 brain 的目录为空。
  - `agent.create` 只带目录摘要。
  - brain 在 `openHook` 里经流方法 `mcp.catalog { agentId }` 向 hand 取完整目录。单个流事件上限 512 KiB，可以绕开 128 KiB 的单帧限制。
  - hand 返回的始终是会话创建时那份快照。
- **并入 `remote-hand` MCP**：不为每个服务单独注册一个 MCP。在 Codex 等走 stdio 桥的 provider 上，每多一个入口就要多起一个桥进程。
  - **工具名**：形如 `hm_<服务短名>_<工具名>`，加上 provider 自带的前缀后也必须符合常见的 64 字符上限。超长时截断，并加 4 位哈希保证唯一。
  - **路由**：hand 端用固定映射表找到对应服务和工具，不靠拆字符串。
  - **描述**：前面加「[hand · soul-jar]」。
- **转发参数定义**：`hand-mcp.ts` 现在用 `McpServer.registerTool` 注册 zod 定义的工具，要改为用 SDK 底层的 `Server` 自己处理 `tools/list` 和 `tools/call`。上游的 JSON Schema 原样转发，不反推成 zod。
- **调用**：新增流方法 `mcp.call { agentId, tool, arguments }`（brain → hand）。现有 `tool.call` 的 `name` 是固定枚举，不复用。
  - hand 在执行前复核：会话归属、brain 仍是完全档、服务和工具仍处于启用状态、工具在本会话目录里。
  - 执行时用 `client.callTool` 并传入取消信号。
  - 结果沿用 `toolResultEvents`，保留 `isError`、文本、图片和结构化内容；超限或不支持的内容类型明确报错。
  - 断线时，有副作用的调用返回「结果未知，不要自动重试」，和 `hand_bash` 一致。
- **连接生命周期**：每个 hand 会话 × 服务一个客户端，第一次调用时才连接，会话结束、撤权或空闲 10 分钟后关闭。HTTP 连接很便宜，按会话分开可以避免服务端会话状态串到别的会话。
- **生效时机**：关闭服务或工具立即生效，hand 拒绝后续调用；新开的服务和新增的工具在新会话生效。
- **第一期不透传**：sampling、elicitation、roots、resources，以及上游发起的反向请求。

## 5. 与 Paseo 的重叠

1. **hand 的 Paseo 只走 `hand_paseo`**：受限档的子命令限制、子 agent 挂到当前会话、默认 cwd、防止 brain → hand → brain 回环，这些都在 `hand_paseo` 里（`server/hand-tools/paseo.ts`）。直接代理 Paseo MCP 会绕过这些。
   - **导入和手动添加时拦截**：名称为 `paseo`，或 URL 指向本机 Paseo daemon 监听地址的条目，标「由 hand_paseo 提供」，不能添加。识别 daemon 地址的方法实施时核对。
   - **Remote Hand 自己的回环 MCP 地址也拦截**。
   - **说明**：Paseo daemon 运行时给 agent 注入的 paseo 工具不在任何配置文件里，本来就不会被导入。
2. **brain 自己的 Paseo 工具删不掉**：paseo-plugin SKILL.md 写明，`agent.open.before` 里 `tools` 和 `mcpServers` 对每个插件都从空开始，插件无法移除 brain daemon 注入的工具。所以只能在 `toolInstructions` 里写明：本机 paseo 工具操作的是 brain，项目相关的委派用 `hand_paseo`。这是提示，不是技术隔离。远程会话里本来就存在这个混淆风险，与本功能无关，一并处理。
3. **用户自己写的 Paseo 相关 skill**（如 `call-agent`）照常交付，靠 §3.1 的通用规则和 `hand_skill` 的运行环境说明，把执行落到 hand。

## 6. 为什么不做 Jev 自动路由

讨论中评估过一个自动模式：每轮由 TypeSafe Jev 判断该附带哪些 skill。在 jev-1.14.0 上，用本机 35 个 skill 和编造的 prompt 实测：

- **准确度**：工具类 skill 的首位全部命中（0.87–0.98），无关请求没有误选。改进后的请求构造（把其他候选名单一起发，并写明正反判断标准）能把描述宽泛的 skill 误选从 0.86 降到 0.25。
- **漏判**：流程类 skill 会漏判，「大而模糊的事先拆清楚」本应命中 `wayfinder`，最高只到 0.68。
- **跟进消息**：跟进类消息必须带上一轮上下文，否则不会命中。
- **成本**：每轮约 5–9k 输入 token（约 $0.0002–0.0004）。
- **延迟**：每轮多 0.5–1.6 秒首字延迟。

三方一致认为：35 个 skill 的全部索引约 3–4k token，可以命中 prompt 缓存，强模型按描述自己挑本来就准；Jev 的收益抵不过每轮增加的延迟、把每条用户消息发给第三方的隐私问题、按轮注入的实现复杂度，以及漏判导致 skill 不可见的风险。用户随后决定只做手动勾选。只有当 skill 数量上百、或 brain 常用弱模型时，才值得重新评估；届时先用相同的 provider 和任务，对比任务完成率、首字延迟和费用。

## 7. 协议与兼容

- `PROTOCOL_VERSION` 从 3 升到 4（严格同版，两端一起升级，沿用 v2→v3 的策略）。新增内容：
  - `agent.create` 的 skill 索引和 MCP 目录摘要；
  - `hand_skill` 工具；
  - `mcp.catalog`、`mcp.call` 两个流方法。
- 同步更新 `docs/protocol.md`，以及 README 中受限档、完全档能力的说明。
- 没有勾选任何 skill、也没有启用任何 MCP 时，会话的系统说明和工具集与现在保持一致（`hand_skill` 除外：它总是注册，索引为空时调用会报错）。

## 8. 验收

- **扫描**：本机实测数字可以复现（41 份、35 个名称、6 组 Paseo 同名副本合并为 6 条并标「brain 自带」）；人为制造一个同名不同内容的副本，显示为冲突且只能勾一份。
- **用真实 Claude 和 Codex 各跑远程、镜像两种会话**：勾选 skill → 索引可见 → `hand_skill` 读正文 → 读相对路径附件 → 按说明用 `hand_bash` 运行脚本。受限档能读说明、不能运行，也读不出包外的文件（`../`、软链逃逸都要拒绝）。
- **取消勾选、改链接**：会话中途取消勾选，下一次读取被拒；软链改指别的目录，读取被拒。
- **MCP 导入**：从 Codex、Claude 导入 soul-jar，helper 正常执行，测试连接列出工具；brain 上的 Claude 和 Codex 都能调用并拿到结果；关闭服务后调用立即被拒；受限档的 brain 看不到这些工具。
- **MCP 边界情况**：超过 128 KiB 的工具目录能经流方法传完；工具名截断后仍然唯一；调用中途断线返回「结果未知」。
- **Paseo 拦截**：导入时 Paseo 条目被拦截；skill 要求委派时，agent 用的是 `hand_paseo`，不是 brain 本机的 paseo 工具（提示词层面，抽样检查）。
- **测试位置与检查**：测试放在现有目录（`server/hand-tools/`、`server/provider/`、`server/brain/`），回环场景用 `server/provider/test-harness.ts`。`npm test`、`npm run typecheck` 必须通过。

## 9. 实施时需要核对的点

- 各 agent MCP 配置的准确字段名，以及 Codex `http_headers_helper` 的输出格式。
- 各 provider 对工具名长度和字符的限制；Codex 在 MCP 工具较多时是否全部常驻上下文（必要时在界面上提示工具数量）。
- 识别本机 Paseo daemon MCP 地址的可靠方法。
- `hand-mcp.ts` 改用底层 `Server` 后，Claude 的 HTTP 路径和 stdio 桥的表现是否不变。
