# 镜像会话、hand_paseo、hand_view 实现分工

状态：本文保留启动时的分工和历史决策。当前契约见 [镜像会话设计](2026-12-09-mirror-session-design.md) 和 [应用协议](../../docs/protocol.md)：协议 v2 已取代本文的能力协商与旧对端成功配对方案，Paseo 最低 0.17.3；镜像的本机发布开关仍关闭。设计以 [镜像会话设计](2026-12-09-mirror-session-design.md) 为准；本文写的是设计没有定死、由框架决定的部分，以及每个任务的边界。本文会原样发给各实现者，自包含。

## 0. 给所有实现者

- **起点**：从框架分支 `worktree-agent-aeef4a853bf5be1a4` 的最新提交开出自己的分支，在独立 worktree 里工作。不要 push，不要合并到 main，由协调者合并。
- **仓库**：Paseo 插件，TypeScript，Node ≥ 20.19（不能用 `Array.fromAsync` 等 Node 22 才有的 API）。`npm ci --ignore-scripts` 装依赖，`npm test`、`npm run typecheck` 必须通过。
- **风格**：中文注释，简洁；沿用现有写法（zod `strictObject`、`AbortSignal` 贯穿、错误说明不泄露本机细节）。提交信息用中文 conventional 风格。
- **现有行为零变化**：远程模式、原有 6 个工具、协议、持久化格式都不能变。下面的「文件归属」是硬约束：只改自己拥有的文件和段落。觉得必须改公共约定（`shared/*.ts`、`server/mirror/barrier.ts`、`server/tool-result.ts` 等）时，先停下来问协调者，不要自己改。
- **能力开关**：`shared/capabilities.ts` 里每个能力一行，中间隔着注释。实现并验收后只改自己那一行为 `true`，不动别的行。没打开之前，本机既不向对端宣告，hand 也拒绝执行该工具（见 §1.2），所以未完成的代码不会被真实会话调用到。
- **测试位置**：`npm test` 跑 `server/*.test.ts`、`server/hand-tools/*.test.ts`、`server/provider/*.test.ts`、`server/brain/*.test.ts`、`server/mirror/*.test.ts`。在这些目录里新建自己的测试文件即可，不用改 `package.json`。需要 brain ↔ hand 回环时，从 `server/provider/test-harness.ts` 导入 `loopback`、`fakePaseo`、`eventually`、`awaitFile`，不要往 `server/provider/remote-agent.test.ts` 里加用例。不要改 `tsconfig.json`（各模块已经经由 `index.server.ts` 或 `server/mirror/protocol.test.ts` 的导入纳入 typecheck）。
- **桩**：框架里尚未实现的函数抛 `NotImplementedError`（`server/not-implemented.ts`）。实现完成后，自己负责的文件里不应再出现它。

## 1. 框架已经提供的约定（速查）

### 1.1 能力协商

- `hello` 新增可选字段 `capabilities?: string[]`，不升 `PROTOCOL_VERSION`。没有能力要宣告时不发这个字段，线上格式与旧版逐字相同；旧版按非严格 schema 解析 hello，会忽略它。
- 能力名：`hand-paseo`、`hand-view`、`mirror-v1`（`shared/capabilities.ts` 的 `CAPABILITIES`）。一个能力表示**本插件版本在 hand、brain 两种角色下都实现了它**，所以对称宣告，不分角色。
- 读对端能力：`peerSupports(port, "mirror-v1")`。`ConnectionPort.peerCapabilities` 必有；`RemoteAgentPort.peerCapabilities` 可选（测试替身可以没有），缺省视为空集。直连的 `SelectedPort` 沿用 relay 连接的能力。
- 测试里模拟不同版本：`new Peer(send, close, undefined, ["mirror-v1"])`；回环夹具 `loopback({ hand: [...], brain: [...] })`，其中 `hand` 是 hand 宣告的能力（brain 端口读到），`brain` 反之。
- 普通请求用 `remoteRequest(port, method, params, signal, { timeoutMs })` 透传到端口；远程请求默认 10 秒，最多 10 分钟，镜像请求带 `MIRROR_LIMITS.requestTimeoutMs`（60 秒）。

### 1.2 工具与工具集（`shared/hand-tools.ts`）

- 新增 `hand_paseo`、`hand_view` 的输入 schema、说明和 `HandToolOutputs`。`HAND_TOOL_CAPABILITY` 记录它们分别要求 `hand-paseo`、`hand-view`。
- `handToolSet(mode, peerCapabilities)`：远程模式 = 原 6 个 + 对端宣告了能力的新工具；镜像模式再去掉 `hand_write`、`hand_edit`。**权限级别不影响工具集**：`hand_bash` 总是注册、受限档调用时报错，`hand_paseo`、`hand_view` 受限档也提供；而且 brain 根本不知道 hand 的权限级别。
- 工具集在 brain 的 `agent.create` 里算一次，写到独立的 `remote-hand.tools` 元数据键（仅和原 6 个不同时写）。MCP 和首条 ACP 指令读这份快照；没有时按 `LEGACY_HAND_TOOLS`。远程指令原文不变；镜像指令允许原生 Read、Edit、Grep，git、编译、测试和项目相关 Paseo 命令交给 hand。
- 调用时两道检查：brain 发现 hand 现在不再宣告某工具要求的能力时直接报错；hand 收到 `tool.call` 时按 `handToolSet(会话模式, 本机已宣告的能力)` 核对，不在其中就回 `isError` 的结果（镜像会话里的 `hand_write`、未宣告的新工具都会被拒）。
- `HAND_COMMAND_TOOLS` = `hand_bash`、`hand_paseo`：镜像会话里 brain 在它们前后调用同步钩子。

### 1.3 工具结果里的图片

- `HandToolResult.images?: Array<HandToolImage | HandToolImageRef>`。`HandToolImage.data` 是原始字节（`Uint8Array`），`HandToolImageRef` 是 `{ index, etag, notModified: true, caption? }`。两者的 `index` 都是原始输入下标，不是成功序号；失败项允许跳过，剩余下标严格递增。
- `tool.call` 流上的事件：`image`（头）→ 若干 `image_chunk`（每块解码后 ≤ 256 KiB）→ 下一张；或 `image_not_modified`；`result` 永远最后。单个流事件 JSON ≤ 512 KiB。没有图片时只有 `result`，与旧版相同。
- 编解码已实现：hand 端 `toolResultEvents(result)`，brain 端 `ToolResultAssembler`（按 `HAND_VIEW_LIMITS` 校验张数和字节，`image_not_modified` 经 `resolve(etag)` 从缓存取图，取不到时在正文后提示模型重新查看），MCP 组装 `mcpContent(result)`（正文 → 每张图的说明文字 → image 块）。都在 `server/tool-result.ts`，已接进 `server/provider/index.ts` 和 `server/brain/index.ts`。
- `tool.call` 输入新增可选 `ifNoneMatch: string[]`（brain 已缓存的 etag，为空时不发送）。hand 经 `HandToolOptions.ifNoneMatch` 交给工具。brain 端由 `server/brain/view-cache.ts` 的 `ViewCache` 提供（`known`、`get`、`put`、`clear`），框架默认实现不缓存。

### 1.4 会话模式与身份

- `SessionMode = "remote" | "mirror"`，缺省一律是 remote，不按新默认值重新推断。
- `agent.create` 输入新增 `mode?`、`mirror?: MirrorCreate`（`mirrorId`、`generation`、`summary`），两者必须同时出现。**远程模式不发送这两个字段**（旧版 brain 按 strictObject 校验，多一个字段整个请求都会失败）。
- brain owner 和 hand provider 持久化仅为镜像会话添加 `mode: "mirror"` 和 `mirror: MirrorIdentity`（只有 `mirrorId`）。`MirrorLease` = 身份 + 当前 `generation`；创建请求带首次同步的租约和摘要，但不会把代次保存进 owner、provider 持久化、基线或 MCP lease。
- `mirrorId`（UUID）由 hand 为（brain × 工作树）生成，决定 brain 上的镜像目录，会话期间不变。hand 写锁记录是权威来源，每次重新取锁前先持久化递增的代次，然后 `mirror.open` 更新 brain 记录；之后同步完成才能发提示。brain 在每次命令前读当前租约，工具前后复用该快照。hand 写回必须精确匹配当前会话、镜像和写锁代次；释放和迟到处理见 §8。
- provider ID：`handProviderId(brainId)` = `remote-hand-<前 12 位>`，`mirrorProviderId(brainId)` = 再加 `-mirror`。`isHandProviderId` 两种都识别，brain 不会把它们再导出。`provider.registration(brainId, name, mode)` 第三个参数决定注册哪一个。

### 1.5 每个 brain 的镜像设置（hand 端）

- `BrainSchema` 新增 `allowMirror: boolean`（默认 false）、`mirrorDefaultStart: "current" | "new-worktree"`（默认 `"current"`）。状态文件里这两个字段只在用户改过之后才写入，没改过的 `state.json` 保持原样。
- RPC：`brains.setMirror`（`brains.set-mirror`），输入 `{ brainId, allowMirror, mirrorDefaultStart }`，两项一起替换。读取走已有的 `brains.watch`。
- `HandService.setMirror()` 返回 `allowMirror` 是否变化。目前 RPC handler 只保存、不重载插件；L4 注册 `-mirror` provider 后在 `index.server.ts` 里于变化时 `reloadAfterReply()`。
- 默认起点选 `"current"` 的理由：它今天就能用，语义和远程模式一致（同一个 workspace，含未提交的修改）；`"new-worktree"` 依赖设计里「待验证」的 Paseo 钩子（`workspace.create.before` 或新建 workspace 的插件字段）。

### 1.6 镜像同步协议（`shared/mirror.ts`）

方向：**hand 是同步的协调方**，持有写锁、基线和代次。「拉」= hand → brain 镜像，「推」= brain 镜像 → hand（写回）。

| 方法 | 方向 | 作用 |
|---|---|---|
| `mirror.open` | hand → brain | 建立或找回镜像目录，记录代次；带项目名（只用于目录名） |
| `mirror.manifest` | hand → brain | 游标分页返回 `entries` 和 `skipped`，合计 JSON payload ≤ 96 KiB；同一次扫描同一个 `scanId` |
| `mirror.has` | hand → brain | brain 缓存里缺哪些 sha256 |
| `mirror.upload` | hand → brain | 写进 brain 的内容寻址缓存；小文件打包、大文件按 offset 分片、可选 gzip；单请求数据 ≤ 64 KiB，解压后 ≤ 1 MiB |
| `mirror.apply` | hand → brain | 逐文件 CAS（类型、sha256、可执行位或链接目标），请求上限 96 KiB / 256 项，按 `batchId` 记录结果；应答只含与原 ops 等长同序的状态数组 |
| `mirror.batch` | hand → brain | 按 `mirrorId + batchId` 查：unknown 无记录、in_progress 有执行者、paused 有进度但无执行者、done 返回紧凑结果；查询不要求旧租约仍有效 |
| `mirror.download` | hand → brain | 读镜像里文件的一段，用于写回；hand 拼完自己校验 sha256 |
| `mirror.metadata` | hand → brain | 跳过清单和二进制清单分页写到镜像外，最后一页带摘要 |
| `mirror.release` | hand → brain | 仅代次和当前记录精确匹配、且无在途修改才清理；不存在回 removed=false，代次不符报 stale_generation |
| `mirror.prompt` | hand → brain | 仅镜像会话使用；携带本轮 `lease`。`{ type: "start" }` 已拉取，brain 在发送宿主提示前核对会话绑定和当前租约；`{ type: "append", turnId }` 用宿主 steer 直接提交；`turnId` 是 hand 的观察，回执按实际轮次。明确拒绝先持久化再回执 |
| `mirror.turn-status` | hand → brain | 按脑端 agentId + clientMessageId 查询明确拒绝或关联轮次，调用方必须拥有该镜像会话。只读，不重发提示（§6） |
| `mirror.sync`（流） | brain → hand | 命令前后请 hand 推或拉；最后一个事件 `result` (`SyncReport`)，报告 ≤ 480 KiB，业务失败走 `report.error` |

- 清单条目：`text`（sha256、size、executable）、`binary`（只有 size，判定后可停读，不保证有哈希）、`symlink`（工作树内的链接，target 是链接文本）。`MirrorScan` 另带 `skipped`，无法枚举目录要记录其前缀；根无法枚举则整个扫描失败。`SideState` 中的 `absent` 必须确认，缺项=未观察（见 §5）；不是删除。
- 路径：相对工作树根，正斜杠，不以 `/` 开头，没有空段、`.`、`..`，任何一级都不是 `.git`（不分大小写），不含反斜杠和 NUL（`isMirrorPath`）。
- 跳过原因 `MirrorSkipReason`：binary、symlink_outside、case_conflict、submodule、special、unreadable、invalid_name、exec_config。
- 写回记录 `TurnWriteback` 按 **hand 本机 Paseo agentId（provider 的 sessionId）+ turnId**；`status` 分 written_back / pending / conflict / failed，`modelState` 分 active / ended / unknown。`writebacks.list({ agentId, cursor? })`（`mirror.writebacks.list`）在 hand 本机查询摘要，详见 §6/§7，由 L4 注册、F1 调用。
- 普通请求错误：**不新增协议错误码**（旧版收到未知 code 会断开连接），而是 `ProtocolError("failure", "mirror.<code>: 说明")`，整条 ≤ 500 字符。brain 端用 `server/mirror/errors.ts` 的 `mirrorError(code, detail)` 抛，任一端用 `mirrorErrorOf(error)` 解析。hand 本机抛给宿主的错误也用同一格式（`formatMirrorError`）。错误码：limit、not_authorized、busy、conflict、unsupported、not_git、stale_generation、not_found、branch_drift、invalid。
- 流 reset 只带协议码，不带说明。`mirror.sync` 的业务失败（含 stale_generation、授权、冲突、分支漂移）回 `result.report.error: { code, detail }`；断线、取消、协议错误才终止流。发送前用 `boundedSyncReport` 按实际 UTF-8 JSON 字节截断明细，保留真实计数；本地 `TurnWriteback` 共享状态和计数校验，但不受流的字节预算限制；缺失 result/异常 reset = 同步结果未知，不能放行前置命令或重跑命令。
- 限额集中在 `MIRROR_LIMITS`：单请求数据 64 KiB、在途 4 个、镜像请求超时 60 秒、文本总量默认 256 MiB 等。分页以实际 JSON 字节为准（包括转义、游标和摘要等），下载也要按 blob 字节和路径开销拆包。

### 1.7 brain 上的目录（`server/mirror/layout.ts`，已实现）

`<paseoHome>/plugin-data/remote-hand/` 下：

- `mirrors/<deviceId>/<项目名>-<sha256(mirrorId) 前 12 位>/`：镜像本身，即 agent 的 cwd。与远程模式的 `workspaces/` 分开。
- `mirror-meta/<deviceId>/<mirrorId>/`：代次、批次结果、扫描缓存、跳过清单、摘要，放在镜像外。
- `mirror-cache/<deviceId>/<sha 前 2 位>/<sha>`：按设备的内容寻址缓存，只增不改；放进镜像时复制或 CoW，不用硬链接。
- 镜像内的冲突副本目录 `MIRROR_CONFLICT_DIR` = `.remote-hand-conflicts`，扫描和对账都跳过它。

### 1.8 同步时机挂载点（`server/mirror/barrier.ts`）

调用点已经插在真实位置上，**只对镜像会话调用**，远程会话完全不经过：

| 钩子 | 位置 | 语义 |
|---|---|---|
| `HandSyncBarrier.beforeCreate` | `provider/index.ts` 的 `createRemoteAgent`，`agent.create` 之前 | 调用前已确认 brain 宣告 `mirror-v1`，否则直接报 `mirror.unsupported`。钩子内依次：核对授权 → 拿写锁 → 首次同步，返回 `MirrorCreate`；返回 undefined 表示不支持 |
| `HandSyncBarrier.beforePrompt` / `afterPrompt` | `sendPrompt`，`mirror.prompt` 前 / 收到回执后（未释放事件 gate） | start 拿锁、发布代次、拉取后返回租约；append 沿用租约并带观察到的 turnId，hand 只等待已经在执行的轮末写回。前置成功才记录 clientMessageId；turn/completed/rejected 回执和本地 not_sent 都走本地收尾（不受链路取消影响）。`prependText` 可带冲突说明 |
| `HandSyncBarrier.beforeTurnEnd` | 实时结束事件交给界面前 | 先持久化终态再写回；返回 `error` 时改报 failed；可重试错误抛出，不交付事件，在线时框架也会重新订阅 |
| `HandSyncBarrier.recover` | 每次收到 `ready`，交付恢复出的结束事件、开放新提示前 | 用持久记录补查/补推，只返回有本轮终态证据且已处理的结束事件；`ready` 只提供查询线索，不能补造完成/失败。不宣告 `mirror-v1` 的 brain 不开流、不动待写回状态 |
| `BrainSyncBarrier.placeMirror` | `brain/index.ts` 的 `agent.create` 与 `openHook` | 返回镜像会话的 cwd、项目名和 system prompt 里的项目说明；必须确定；返回 undefined 时 brain 报 `mirror.unsupported` |
| `BrainSyncBarrier.currentLease` | 创建 workspace 和 agent 前、start 发送前、每次镜像命令类工具开始时 | 从 brain 镜像登记读代次；创建/start 租约不匹配或已释放则拒绝；命令前后复用当前快照，不把租约写入 owner 或 MCP |
| `BrainSyncBarrier.readPromptRejection` / `recordPromptRejection` | 受理、回执及恢复查询 | 按设备、brain agentId、clientMessageId 持久化并查询明确拒绝；不保存提示内容 |
| `BrainSyncBarrier.beforeHandCommand` | brain MCP 工具调用外层，`hand_bash`、`hand_paseo` 执行前 | 返回 `error` 时不执行，作为工具错误交给模型；抛错同样不执行 |
| `BrainSyncBarrier.afterHandCommand` | 同上，工具返回后（取消时不调用） | 返回 `appendText` 附在结果正文后；抛错时附一句「同步失败」 |

默认实现 `noopHandSyncBarrier`、`noopBrainSyncBarrier`：不支持镜像，其余不做事。真实实现通过 `createHandProvider(directory, { barrier })` 和 `createBrainAgentService({ ..., barrier })` 传入。`server/provider/mirror-hooks.test.ts` 用假钩子验证了调用顺序和拒绝路径，L4 改调用点时这组测试必须继续通过。

## 2. 文件归属

| 文件 | 归属 | 说明 |
|---|---|---|
| `shared/capabilities.ts` | 各任务 | 只改自己那一行：L1 `hand-paseo`，L2 `hand-view`，L4 `mirror-v1` |
| `shared/hand-tools.ts` | 框架 | L1 只改 `hand_paseo` 条目和 `HandToolOutputs["hand_paseo"]`；L2 只改 `hand_view` 条目、`HAND_VIEW_LIMITS`、`HAND_IMAGE_MIME_TYPES`、`HandToolOutputs["hand_view"]`。改动须兼容现有字段 |
| `shared/remote-agent.ts`、`shared/mirror.ts`、`shared/settings.ts` | 框架 | 含 L3/L4 持久化接缝、`mirror.prompt`、`mirror.turn-status` 和 F1 查询契约，不改；需要时找协调者 |
| `server/frames.ts`、`server/protocol{,.test}.ts`、`server/legacy-wire-fixture.ts`、`server/remote-agent-stream.ts`、`server/direct/selected-port.ts`、`server/tool-result{,.test}.ts`、`server/brain.ts`、`server/identity.test.ts`、`server/brain/hand-mcp.ts`、`server/mirror/barrier.ts`、`server/mirror/errors.ts`、`server/mirror/layout.ts`、`server/not-implemented.ts` | 框架 | 不改；图片原始下标与撤销回调已接好 |
| `server/provider/mirror-hooks.test.ts` | 框架 | L4 真实实现另加测试，保留本组通过 |
| `server/hand-tools/paseo.ts`、`server/hand-tools/paseo.test.ts`（新）、`server/provider/paseo.test.ts`（新，可选） | L1 | |
| `server/hand-tools/shell.ts`、`server/hand-tools/executables.ts` | L1 | 只做为复用而导出、拆分的小改动，`hand_bash` 行为不变 |
| `server/hand-tools/view.ts`、`server/hand-tools/view.test.ts`（新）、`server/brain/view-cache.ts`、`server/brain/view-cache.test.ts`、`server/provider/view.test.ts`（新） | L2 | |
| `server/hand-tools/index.ts` | 框架 | 分发已写好；确需改动时只改自己工具的 `case` |
| `server/mirror/source.ts`、`store.ts`、`reconcile.ts`、`baseline.ts`、`transfer.ts`、`brain-service.ts` 及其测试（新） | L3 | 含 paused 批次续接和 `readMirrorInfo`；`server/mirror/protocol.test.ts` 归框架 |
| `server/mirror/session.ts`、`server/mirror/brain-barrier.ts`（新）及其测试、`server/provider/mirror-session.test.ts`（新） | L4 | 含 hand 提示日志和 brain 拒绝回执持久化 |
| `server/provider/index.ts`、`server/brain/index.ts`、`server/brain/timeline.ts`、`index.server.ts`、`server/hand.ts`、`server/state.ts` | L4 | 接线、brain 轮次查询与 hand 本机写回查询；L1、L2、L3、F1 都不改 |
| `server/provider/test-harness.ts` | 共用 | 只允许加可选参数之类的向后兼容改动；L4 优先 |
| `index.client.tsx`、`client/*`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`README.md`、`README.en.md`、`docs/install-guide*.md` | F1 | |
| `docs/protocol.md` | L4 | 完成后补镜像请求的说明，不改旧协议约定 |

## 3. L1：hand_paseo

**范围**：hand 本机执行 paseo CLI。不接镜像同步（同步由 L4 的钩子按 `classifyPaseoArgs` 决定）。

**要实现**（`server/hand-tools/paseo.ts`）：

- `classifyPaseoArgs(args): { subcommand, sync, paths }`，纯函数，hand 执行前和 brain 的钩子都会调。
  - 白名单：`run`、`send`、`wait`、`logs`、`inspect`、`ls`、`provider ls`、`provider models`。`ls` 用于设计里「启动回执丢了先按记录查这个 agent」。其余（`daemon`、`plugin`、`config`、`permit`、`start`、`restart`、`reload`、`delete`、`archive`、`stop`、`host`、`hub`、`pair`、`onboard`、`agent`、`terminal`、`script`、`schedule`、`heartbeat`、`import`、`clone`、`attach`、`hooks`、`status` 等）一律拒绝。`stop` 是否开放由 L1 判断，默认不开放。
  - 拦下 `--host`、`--home` 等把命令转到别的 daemon 的参数，全局和子命令两级都要拦（`paseo run --help` 里也有 `--host`）；也要处理 `--host=x` 这种写法。
  - `sync`：查询类都为 false；`run`、`send` 先推；`wait` 后拉；`run` 默认会等子 agent 跑完（没有 `--no-wait` 时），这时也要后拉，`send` 按是否等待同理。
  - `paths`：参数里指向 hand 文件的路径（`--cwd`、`--image`、`--output-schema` 等，以 Paseo 0.17.x 的实际参数为准）。
- `runPaseo(input, cwd, options)`：参数数组直接 `spawn`，不经 shell。
  - 用会话 env 里的 `PATH` 找 `paseo`（桌面版 daemon 的 PATH 常常没有 Homebrew 目录），找不到时报清楚。
  - env = 插件进程环境 + 会话 env（带 `PASEO_AGENT_ID`，子 agent 挂在这个会话下）。
  - cwd 已由 `executeHandTool` 授权，缺省为会话绑定的工作树。
  - 受限档（`options.restricted`）：`--mode` 一律拒绝，不替调用方改选；`paths` 每项经 `options.paths.authorize` 授权，检查 `--env` 等能否规避限制。L1 必须核实用户确认情况及实际 provider/config 的权限和审批行为，未验证不能声称默认模式一定请求批准；无法证明受限档启动安全时，该档拒绝启动类操作并说明原因，不自动降到别的模式。把结果交给 F1。
  - 超时默认 120 秒、最长 540 秒；输出上限、取消和进程树回收与 `hand_bash` 一致（可以从 `shell.ts` 导出复用）。
  - `structured` 填 `HandToolOutputs["hand_paseo"]`。
- 视需要润色 `shared/hand-tools.ts` 里 `hand_paseo` 的说明（英文，给模型看）。

**打开能力**：验收通过后把 `shared/capabilities.ts` 的 `"hand-paseo"` 改为 `true`。

**验收与测试**（`server/hand-tools/paseo.test.ts`，另可加 `server/provider/paseo.test.ts`）：

- `classifyPaseoArgs` 表驱动测试：白名单、拒绝的子命令、`--host`/`--home`（含 `=` 写法、放在子命令后）、`sync` 的各种组合、`paths` 提取。
- 用一个假的 `paseo` 可执行文件（测试里写到临时目录，经会话 env 的 PATH 找到）验证：参数原样传递（含空格、引号、`$()`、换行，证明没经过 shell）、`PASEO_AGENT_ID` 传到子进程、缺省 cwd、受限档拒绝 `--mode`、受限档下未授权的 `--cwd`/`--image` 被拒、超时和取消会结束进程、找不到 paseo 时的报错。
- 回环：`loopback({ hand: ["hand-paseo"] })` 下 MCP 列出 `hand_paseo`，调用能在 hand 执行（打开能力后才能通过 hand 端检查）。
- `npm test`、`npm run typecheck` 通过；Windows 上不能跑的用例按现有写法 `skip`。

## 4. L2：hand_view

**范围**：hand 端识别、缩放、编码图片；brain 端缓存。传输、组装 MCP 图片块已由框架完成。

**要实现**：

- `server/hand-tools/view.ts` 的 `viewImages(input, paths, options)`：
  - 每个路径单独 `paths.authorize`，受限档也可用。
  - 按文件头识别（PNG、JPEG、WebP、GIF，以及系统工具能读的 HEIC 等可转成支持的输出格式），再实际解码确认。
  - 缩放与重新编码：默认长边 1568（`HAND_VIEW_LIMITS.defaultMaxEdge`），支持 `max_edge` 和按原图像素裁剪 `crop`；限制像素数、处理时间、输出字节（`maxImageBytes`、`maxTotalBytes`）。应用 EXIF 方向后去掉元数据；动图只取第一帧并在 `structured` 里标 `firstFrameOnly`。
  - 不引入原生 npm 依赖：macOS 用 `sips`；Linux、Windows 找系统已有的工具（例如 ImageMagick、PowerShell + System.Drawing），参数数组调用，不经 shell。找不到工具时，原图字节和尺寸都在上限内就原样返回，否则这一张报「预览不可用」。
  - etag：由原图 sha256、输出尺寸、裁剪、格式和 `VIEW_ENCODER_VERSION` 算出，满足 `^[A-Za-z0-9_-]{16,128}$`（例如 sha256 的十六进制）。在 `options.ifNoneMatch` 里时只回 `HandToolImageRef`，不传字节，但每次都重新核对授权和文件内容。
  - 正常图片和引用都填写原始 `index`，按它排序；失败项不发图片事件，写进正文和 `structured.images`。`caption` 写当前路径和输出尺寸（引用也要写）。
- `server/brain/view-cache.ts` 的 `createViewCache()`：按设备隔离、限制总字节的 LRU；`put(deviceId, input, image)` 用 `input.images[image.index]` 解析原始路径与裁剪，加上 `input.max_edge` 记录 etag，`known()` 用相同的键查询。框架在收齐新图时 put，设备撤销（含自撤销）时 `clear(deviceId)`，插件关闭时 `clear()`，普通重连不清空。
- 视需要润色 `hand_view` 的说明和 `HAND_VIEW_LIMITS`（改限额前确认 `server/tool-result.test.ts` 仍通过）。

**打开能力**：`"hand-view"` 改为 `true`。

**验收与测试**：

- `server/hand-tools/view.test.ts`：测试里生成小图（直接写 PNG 字节），覆盖识别、非图片报错、未授权路径、ifNoneMatch 命中只回引用、文件改动后 etag 变化；缩放用例在没有系统工具时 `skip`，macOS 上必须跑 `sips` 路径（含 EXIF 方向、裁剪、长边）。
- `server/brain/view-cache.test.ts`：替换框架的默认测试，覆盖按设备隔离、LRU 淘汰、`known` 与 `get`。
- 回环（`server/provider/view.test.ts`）：`loopback({ hand: ["hand-view"] })`，MCP 调用返回 `image` 内容块；第二次调用走 `image_not_modified` 并从缓存补图；多张大图时每个流事件都在 512 KiB 内。
- 手工验收：用真实的 Claude 至少验证一次模型能看清返回的图片，并记录其他 provider 的结果（设计要求实测）。

## 5. L3：镜像同步引擎（纯模块，不接线）

**范围**：hand 端选材与写回、brain 端存储与缓存、三方对账、基线、传输客户端、brain 端请求处理函数。不改 `provider/index.ts`、`brain/index.ts`、`index.server.ts`，也不实现写锁、写回状态记录、同步时机，这些归 L4。

**要实现**（签名和逐条规则见各文件注释，以注释为准）：

- `reconcile.ts`：`reconcile(baseline, brain, hand)`；两端用 `observedSide(scan, paths, confirmAbsent)` 组装状态（候选来自基线和两侧已观察条目）。仅在完整扫描、未被跳过的范围内并有不存在证据时填 `absent`：可由完整目录枚举或安全的逐路径核对确认；权限错误、祖先目录不可读/被跳过、范围外、过滤后的缺项都不是证据。只有确认且在镜像范围内的基线路径才可写回删除；任一侧未观察则不操作、不推进基线。brain 按同一 scanId 分页暴露包括祖先在内的跳过项；hand 结合选材与 ignore 检查。对账、两端 CAS 共用 `sameEntryState`，实际二进制不能覆盖。
- `source.ts`（hand）：`isGitWorktree`、`selectFiles`（`git ls-files -z -co --exclude-standard`；流式判定文本并算哈希；总量超限报 `mirror.limit` 并列出最大的目录和文件；工作树内的符号链接记为 `symlink`，指向外面的跳过；子模块、只差大小写、特殊文件、`exec_config` 跳过）、`classifyFile`、`readHandBlob`、`checkIgnored`、`gitState`、`applyToHand`（逐文件 CAS，临时文件 + 原子改名，只同步可执行位，**不碰暂存区**）。
- `exec_config` 的清单由 L3 确定并写进代码注释，至少考虑 `.claude/settings.json`、`.claude/settings.local.json`、`.mcp.json`、`.codex/config.toml`；`.claude/skills/`、`CLAUDE.md`、`AGENTS.md` 等上下文要保留。
- `store.ts`（brain）：`openBlobCache`（分片可乱序、到齐后校验、只增不改、物化用复制或 `COPYFILE_FICLONE`）、`openMirrorStore`（`open` 保存项目名与代次，`manifest` 按字节分页且返回跳过项、mtime+size 仅缓存哈希、排除冲突目录，`apply` 逐项 CAS 并持久化 batchId、进度和状态，`batch`、`read`、`writeMetadata`、`release`）。所有路径确认位于镜像根内，拒绝经由符号链接逃出。批次按原 ops 顺序确认；同 ID 不能换租约或 payload。仅仍有执行者时报告 in_progress；取消时先停止修改、落进度再释放执行权，之后报 paused；重启发现未完成的记录也报 paused。paused 由 hand 重交原批次续做，不在 brain 后台自动续做；有执行者时不能再应用同一批次。中断恰落在改文件之后、记录之前时，用持久意图和现场重核来确认或对账，不盲目重复。校验租约和修改/清理须防竞态。
- `baseline.ts`（hand）：原子保存的基线，`advance` 只推进接收方确认过的路径。
- `transfer.ts`（hand）：`fetchBrainManifest` 合并同一个 scanId 的 entries/skipped、`uploadBlobs`（去重、打包、分片、按收益 gzip）、`applyOnBrain(port, batch, signal)`（调用者给完整持久批次；先查 batch，done 校验 ID 与条数，unknown/paused 在原租约仍有效时发原批次，in_progress 等待再查；断线交回 L4）、`downloadFromBrain`、`sendMetadata`。在途请求 ≤ `MIRROR_LIMITS.inFlight`，通过 `remoteRequest` 传 `{ timeoutMs: MIRROR_LIMITS.requestTimeoutMs }`。
- `brain-service.ts`：`createMirrorRequestHandlers({ paseoHome, deviceId })` 实现 `shared/mirror.ts` 的普通请求；不负责 `mirror.prompt` / `mirror.turn-status`。`readMirrorInfo(paseoHome, deviceId, mirror, signal?)` 从同一份登记信息返回 `{ lease, project, layout, metadata? }`，供 L4 的 `currentLease` 和 `placeMirror` 使用。`project` 是首个 open 落盘的项目名（同一 mirrorId 不改变目录），`metadata` 只返回当前代次已提交的 `{ summary, skippedPath }`，未完成分页时不返回半份结果。mirrorId 不属于该设备、未登记或已释放时报 `mirror.not_found`；错误用 `mirrorError`。

**验收与测试**（`server/mirror/*.test.ts`，用临时 git 仓库）：

- 对账：设计里每条规则至少一个用例（单边改、双边同改、双边不同改、文本↔二进制两个方向、brain 在 hand 二进制路径新建、确认删除、只改可执行位、符号链接）；漏扫单文件、不可读祖先、范围收缩都不得写回删除或推进基线。
- 选材：已跟踪 + 未跟踪未忽略的都选上，被忽略的不选；NUL、非法 UTF-8、GBK、UTF-16 判为二进制，空文件、带 BOM、CRLF 是文本且哈希按原始字节；可执行位；工作树内外的符号链接；子模块；只差大小写（在大小写敏感的文件系统上）；总量超限的报错内容；非 git 目录；monorepo 子目录。
- 写回：CAS 冲突不改文件（含扫描后 chmod）；**同一文件已暂存和未暂存的修改，写回后 `git diff --cached` 不变、工作树是新内容**（设计的验收用例）；写回不产生 `index.lock`。
- 存储：缓存分片乱序、校验失败丢弃；改镜像文件不改缓存；清单分页满足字节上限、中途改动换 scanId；同一 batchId 幂等且重启可查询；旧代次应用/释放被拒；符号链接逃逸被拒。
- 传输：用 `server/provider/test-harness.ts` 的 `loopback()`，在 brain 端注册 `createMirrorRequestHandlers` 的处理函数，跑完整一轮「选材 → 上传 → 应用 → 清单一致 → 下载写回」；模拟已应用但应答丢失，用新端口和同一持久批次查到 done，并断言没有重复应用；另覆盖只应用一部分后取消或重启，查到 paused，用原租约和完整批次续交，只续做未确认项；大于 64 KiB 的文件被分片；在途请求不超过 4 个；gzip 解压超限被拒。
- `npm test`、`npm run typecheck` 通过。

**不打开任何能力。**

## 6. L4：镜像会话接线（L3 合并后开始，最好也在 L1 合并后）

**范围**：把 L3 的模块接到真实会话上，实现 `barrier.ts` 的两个接口，注册 `-mirror` provider。

**要实现**：

- `server/mirror/session.ts`（hand）：`HandSyncBarrier` 的实现，以及 hand 端 `mirror.sync` 流的处理函数。
  - mirrorId、代次、写锁、同步日志须原子持久化到插件状态目录下的独立存储（例如 `mirrors.json`），不改 `state.json`。待确认提示以本机 agentId + clientMessageId 为键；待写回轮次以本机 agentId + turnId 为键。保存 brain agentId、镜像身份/租约及未确认批次的完整 `MirrorBatch`，包括原 ops 顺序和代次。
  - 写锁：同一工作树同时只有一个镜像写者；只在「有正在运行的轮次、正在同步、或有没写回的改动」时持有；空闲且写回干净后释放；插件重载后能回收。被占用时报 `mirror.busy`。
  - `beforeCreate`：没开「允许镜像」报 `mirror.not_authorized`；不是 git 工作树报 `mirror.not_git`；然后 `authorizeProject` 自动登记（含同仓库新建的 worktree）→ 拿锁、代次加一 → `mirror.open` → 选材、上传、应用、`mirror.metadata` → 返回 `MirrorCreate`。
  - `beforePrompt`：start 拿锁或续用（新代次先 `mirror.open`）、拉；append 沿用租约，携带观察到的 turnId，不额外拉取；已经在执行轮末写回时先等写回。发送前持久化 clientMessageId、intent 和租约，返回该租约；失败或返回 undefined 时不能留下待确认意图。上一轮冲突可经 `prependText` 注入。
  - `afterPrompt`：turn 回执记录待写回，completed 无新轮次；not_sent（本端确定未交传输）和 rejected（brain 确定未调用宿主发送）都关闭该意图并保留原因，不触碰其他轮次的锁或记录。本地收尾不得因链路已断而取消。可能已发出但无回执保留日志，不自动重发。
  - `beforeTurnEnd`：先保存实际结束事件并把写回状态置为 pending，再推。冲突时返回 error，写明「模型已经完成，不要重跑，先处理写回」。可重试的中断抛出，由框架重订阅触发 `recover`；不可自动恢复的业务失败持久化并返回，不抛入重试循环。
  - `recover`：先续接未确认的同步，再按日志补查漏掉的回执/轮次状态，不依赖活跃轮次的内存。已结束的轮次先写回再返回结束事件；仍活跃的只保留待写回。`ready` 的 activeTurnId 只用来定位，不是结束或成功证明；`mirror.turn-status` 的 rejected 用原错误关闭待确认提示（不创建轮次）；ended 缺 outcome 不能伪造终态。证据不足时保留 pending，阻止新一轮覆盖未同步数据，不假报已完成、不重发提示。结束处理幂等：写回状态和已处理的结束结果要一起落盘，避免崩溃在写回成功到事件交付之间时重复写回；按 turnId 去重。
  - 批次确认：L4 按 `MirrorBatchSchema` 的项数和实际字节分批，**发前保存**完整批次，调用 `applyOnBrain`。同一代次的 unknown 或 paused 才重交；in_progress 轮询；已换代时可查询旧结果但不能重发旧批次，重新对账。按已确认结果推进基线后才能清理日志；基线推进与日志清理之间崩溃也要能安全重做。hand 本地写回中断同样保留 CAS 预期和目标状态，以现场重核补齐未确认项。
  - 分支漂移：hand 换了分支而镜像有没写回的改动时暂停写回并通知（`mirror.branch_drift`）；同一分支 HEAD 前进照常对账。
  - 首次同步可以被用户中断：现在 brain 上还没有 agent 时点停止会等到 agent 建好才取消，需要给创建过程加取消。只改镜像会话的行为，远程会话保持原样（或者明确决定并测试两者）。
  - 核实 Paseo 等待第一条提示返回有没有超时；首次同步慢时会不会被宿主判失败。
  - 会话恢复时对端已降级（不再宣告 `mirror-v1`）：保留没写回的改动并停住，不改用远程模式。
  - 撤销项目授权或关闭「允许镜像」时尽力 `mirror.release`；brain 离线时记下原租约，下次连上补发，不用新代次替换旧清理。自动回收只回收写回干净、没有活跃写者的镜像。待写回不能因断线、降级或自动回收被丢弃。
- `server/mirror/brain-barrier.ts`（brain）：`BrainSyncBarrier` 的实现。
  - `placeMirror`：用 L3 的 `readMirrorInfo`，以 `layout.root` 和记录的 `project` 放置，恢复用已提交的 `metadata.summary` / `skippedPath`，不直接读 L3 私有文件或按 handCwd 猜目录。项目说明要写明镜像根目录、hand 上的项目路径对照、覆盖范围与各类跳过计数、二进制只在 hand 上、明细文件的位置、git/编译/测试/paseo 要用 hand 工具在 hand 上执行，以及委派内置 subagent 时要写进任务的规则（设计「子 agent 和外部 agent」一节）。
  - `currentLease`：读 L3 的 `readMirrorInfo(...).lease`，框架在创建及 start 调用宿主前精确核对。hand 持锁覆盖创建及提示受理，结果未知时保留待确认记录；每次命令拿一次，前后复用。hand 在 `mirror.sync` 校验设备、本机当前写者、镜像和代次。
  - `beforeHandCommand`、`afterHandCommand`：`hand_bash` 前推后拉，`hand_paseo` 按 `classifyPaseoArgs(...).sync`；经 `mirror.sync` 流请 hand 执行；推送没有全部成功（包含 `report.error`、非 written_back 或结果未知）就返回 error（命令不执行）；冲突交给模型合并。
  - `recordPromptRejection` / `readPromptRejection`：在 brain 独立存储原子保存拒绝原因，键是 deviceId + brain agentId + clientMessageId，不含正文或图片；写入完成后才应答，不能依赖请求端口仍在线。重启可查询；会话恢复窗口内不要淘汰。存储失败不得返回可确定已记录的回执。
- 接线：
  - `brain/index.ts` 的 `attach` 用 L3 的 `createMirrorRequestHandlers` 注册引擎请求；`createBrainAgentService` 传入 brain 钩子。框架已注册 `mirror.turn-status` 并检查会话所有权、优先查拒绝记录；L4 在无拒绝记录时按 clientMessageId 查持久化 user_message 行和 turnId（可复用 `promptTurn` 的时间线查询，不能调用 `agent.send`）。有行无 turnId 回 no_turn，无证据回 unobserved；有 turnId 时获取一致的新证据区分 active/ended，只有能证明本轮终态才附 outcome。
  - L4 在 brain 复用 `agent.turn.after` 通知，按 brain agentId + 非空 turnId 原子保存可证实的 `outcome.kind`，供断线时 `mirror.turn-status` 查询；只处理镜像 owner。该通知不能阻塞提示，也不保证插件停机期间不漏，缺记录仍保留待写回，不能用全局状态补造终态。
  - 镜像提示走框架已有的 `mirror.prompt`，旧 `agent.prompt` 不能绕过。宿主 send 前重读会话绑定及租约；运行中直接要求 Paseo steer，不由插件排队或按旧 turnId 拒绝。宿主实际在新轮受理时记录新轮；允许和上一轮写回短暂重叠，最后一轮仍完整写回并用逐文件 CAS 保留 hand 修改。
  - L4 仅为 brain 镜像 agent 设置 `background: true`，从默认列表和标签页隐藏，远程路径不变。核实隐藏后 agent 仍能按 ID 恢复、挂 MCP、计入并发限制。宿主 UI/CLI 可绕开插件 RPC；实测按 ID 打开/发送（含 `paseo send`）能否被宿主拦截。`background` 不是权限控制，仍可按 ID 访问；若不能拦截，记录限制、告知协调者和 F1，不得把隐藏当阻断，也不得声称可以从 brain 直接操作镜像会话。
  - `provider/index.ts` 在 `reconcileDirectory` 的端口绑定里注册 `mirror.sync` 处理函数；`createHandProvider` 传入 hand 钩子；`HandBrainDirectory` 按需增加读取镜像设置的方法。
  - `index.server.ts`：对 `allowMirror` 为 true 的 brain 额外 `registerProvider(provider.registration(brainId, label, "mirror"))`，label 建议「brain 名 · 镜像」并与 F1 的文案一致；`brains.setMirror` 在 `allowMirror` 变化时 `reloadAfterReply()`。
  - `index.server.ts` 注册 `writebacks.list`：只从 hand 本地存储按 hand agentId 分页读写回摘要，最新在前、游标稳定、每页最多 50 条；非镜像/无记录返回空页。写回状态按轮次保存，agent label 只放最新摘要；查询失效或未知时不推断成功。
  - `docs/protocol.md` 补镜像请求的说明。
- `.claude/`、`.codex/` 里能执行命令的配置不进镜像（L3 的 `exec_config`）；确认 brain 上的 Claude、Codex 确实没有加载到 hand 仓库的 hooks 和 MCP。

**打开能力**：真实接线按已确认的追加语义验收完成、brain 本机访问边界有实测结论后，才可把 `"mirror-v1"` 改为 `true`。如直接发送不能阻断，先报告限制并由协调者确认能否发布。

**验收与测试**：

- `server/provider/mirror-hooks.test.ts` 继续通过：旧租约不能创建 workspace 或开新轮、运行中 steer 且跨轮时以实际回执为准、无证据的 ready 不报告结束、超帧提示不发出、拒绝回执丢失可查询。L4 另验收真实存储跨重启查询拒绝、brain 默认列表隐藏与按 ID 直发行为。
- 新的回环测试（`server/provider/mirror-session.test.ts` 等）：完整一轮「建会话 → 首次同步 → brain 改文件 → hand_bash 前推 → hand 上改文件 → 命令后拉 → 一轮结束写回」；冲突在 `hand_bash` 前报工具错误、在一轮结束时这一轮报 failed 且下一轮注入；写锁占用报 busy；第一轮释放 → 第二轮重拿锁 → 迟到写回/清理被拒；批次已应用但应答丢失、写回中断后重启（无 turn 事件重放）、relay 在线写回失败后重新订阅都能安全续接；恢复或重连发现 brain 降级时保留 pending 且不订阅；逐轮查询区分模型已结束与待写回；分支漂移暂停写回；新 hand + 旧 brain 在发出任何清单之前报不支持；旧 hand + 新 brain 走远程路径；已有远程会话不受影响。
- 实测并记录：冷启动、暖启动的首轮可用时间，同步中途取消和工具调用的延迟，relay 和直连各一遍（记到 `.agents/notes/`）。

## 7. F1：前端与文档（Gemini）

**范围**：hand 端每个 brain 的设置界面、会话的写回状态面板、权限说明文案、中英文 messages、OVERVIEW、README。不改 `shared/`、`server/`、`index.server.ts`。

**可用的接口**：`brains.watch` 推送的每个 brain 里有 `allowMirror`、`mirrorDefaultStart`；`brains.setMirror({ brainId, allowMirror, mirrorDefaultStart })`（两项一起替换）。参考 `client/brain-detail.tsx` 里 `setPolicy`、`setAllowedModels` 的写法。

**要做**：

- 每个 brain 的设置：「允许镜像」开关（默认关）；「镜像会话默认起点」二选一：镜像当前 workspace（含未提交的修改，默认）/ 新建 worktree（从某个提交开始，不含未提交、未跟踪的文件和依赖）。「新建 worktree」依赖 Paseo 侧尚待验证的能力，先和 L4 确认能否支持；不能支持时隐藏或标为不可用。
- 开关「允许镜像」会重载插件、断开本机的远程会话（L4 接线后生效），提示方式与增删、改名 brain 一致。
- 逐轮状态（待 L4 查询 handler 可用后接线）：在 `index.client.tsx` 用 Paseo 0.17.3 的 `addAgentPanel` 注册「镜像写回」，使用 `props.params.agentId` 调 hand 本机 `writebacks.list`（从 `shared/settings.ts` 导入），以 turnId 区分轮次，渲染独立的模型状态与写回状态。模型已结束但 pending 要明确写「模型已答完，待写回 hand」；未知不显示为已完成。提供刷新及后续页；普通会话/无记录显示空态。和 L4 联测一轮从 pending 到 written_back，以及 conflict。
- 镜像运行中可追加，已经开始轮末写回时发送会等待写回。brain 的镜像会话默认隐藏，不代表阻断；仅按 L4 的实测结果描述 brain 直接访问风险和限制。
- 权限级别说明：受限档提供 `hand_view`，`hand_paseo` 能做什么以 L1 核实的范围为准。拒绝显式 mode 不代表默认提供审批，未核实前不要写「命令一定会请求批准」。「允许镜像」和「允许 hand shell」（完全档）是独立的开关，受限档也可以开镜像，只是没有 shell。
- 必须写到的诚实文案（设计「授权和文案」一节）：镜像意味着源码存放在 brain 的磁盘上，它不是沙箱；只按 gitignore 选材，没被忽略或已被跟踪的 `.env`、密钥文件会同步到 brain；撤销能停止后续传输，但不能保证删掉已经复制过去的内容；「brain 原生 Bash 只做只读命令」只是约定，插件无法强制；`hand_view` 缩小后的预览图会发到 brain 和模型服务商。
- `client/messages.ts` 中英文同步补齐；`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`README.md`、`README.en.md` 加镜像会话、`hand_paseo`、`hand_view` 的介绍（标明镜像会话需要两端都更新）。

**验收**：`npm run typecheck` 通过；在本机 Paseo 里打开插件页手工检查两种语言的显示、开关能保存并在重开页面后保持。

## 8. 框架做的取舍和留下的问题

设计没写死、由框架决定的：

- hand 是同步协调方，`mirror.*` 都是 hand → brain 的请求；按设计把命令前后的同步挂在 brain MCP 外层，所以另有一个 brain → hand 的 `mirror.sync` 流，由 brain 请 hand 去做。
- 能力对称宣告、每个能力一个开关；本次一个都不宣告。
- `handToolSet` 不接收权限级别（§1.2）。工具快照独立于严格的 owner，使有新工具的**远程**会话也能被旧 brain 恢复；降级只注册原 6 个工具，已保存的远程系统提示可能仍提到新工具。镜像会话不降级，手上保留待写回状态。混版测试用 main 的旧 schema 快照校验真实发送的参数，不把同版 Peer 当成旧端。
- 远程模式在 `agent.create`、owner、hand 持久化里都不写 `mode`；镜像设置只在用户改过后才写进 `state.json`。
- 普通镜像请求的错误用 `failure` 说明；流的业务错误必须经终态 report 送达，reset 不传说明。批次用有界的同序状态而非复制路径明细；同步报告超限只截明细，不截真实计数。
- 清单里加了 `symlink` 类型（v1 工作树内的链接只从 hand 同步到 brain），因为 `CLAUDE.md → AGENTS.md` 这类链接很常见，跳过会丢项目上下文。二进制不带哈希。只有确认不存在才是删除，未观察不能充当 absent；CAS 和对账都看可执行位。
- 加了跳过原因 `exec_config`，对应设计里「能执行命令的配置不启用」。
- 默认起点 `"current"`（理由见 §1.5）。
- `hand_paseo` 受限档拒绝 `--mode` 而非替调用方改选；是否允许受限档启动要由 L1 核实，F1 不预先承诺审批。白名单加了 `ls`。
- 图片按 256 KiB 分块；限额 8 张、单张 2 MiB、合计 8 MiB。图片索引保留原始槽位，缓存按设备撤销，不因断线清空；未命中提示模型重看。
- 普通请求可放宽超时（最多 10 分钟），镜像请求统一显式传 60 秒。
- 稳定镜像身份和动态写租约分离。hand 写锁状态、brain 的 `mirror.open` 代次记录是各自权威；旧清理不能以新代次重发，也不能删已重新启用的镜像。release 保留代次水位以拒绝同代次的迟到 open；若先清理后收到较新代次的合法 open，按新建处理并重建基线。
- 重订阅补的是时间线与 ready 快照，不是实时终态；即使旧 activeTurn 消失也不能推断完成。L4 按持久化的提示/轮次证据恢复；L3 让新端口查到 done 或续做 paused，F1 按两个状态显示（§5–§7）。
- 镜像提示单设 `mirror.prompt`，不改远程 wire。开新轮须携带拉取后的租约。确定未交传输走 not_sent；宿主发送前的明确拒绝先落盘再回复，可查询找回；不确定不重发。

需要确认和验证的：

- **追加语义（已确认）**：仅等待已经开始的轮末写回，其他时候直接请求 Paseo steer，不由插件排队或拒绝。SDK 0.17.3 不按指定 turnId 原子追加，消息跨轮时以实际受理结果为准，保证最后一轮完整写回并用逐文件 CAS 保护 hand 的修改。
- brain 的 `background` 只隐藏，不阻断按 ID 操作。L4 负责实测宿主绕行边界，不以插件 RPC 的检查代替宿主验证。

- SDK 0.17.3 已声明 `workspace.create.before`，但能否满足 UI、CLI、自动化等入口的 worktree 创建语义仍须宿主实测；存在钩子不等于功能可用。
- 首次同步的中断和 Paseo 等待第一条提示的超时（见 §6）。
- `server/provider/*.test.ts`、`server/hand-tools/*.test.ts` 不在 `tsconfig.json` 的入口里，由 `npm test` 运行。
