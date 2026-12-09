# 镜像会话、hand_paseo、hand_view 实现分工

状态：公共框架已提交，等待实现。设计以 [镜像会话设计](2026-12-09-mirror-session-design.md) 为准；本文写的是设计没有定死、由框架决定的部分，以及每个任务的边界。本文会原样发给各实现者，自包含。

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
- 普通请求可以放宽超时：`port.request(method, params, signal, { timeoutMs })`，默认 10 秒，最多 10 分钟。

### 1.2 工具与工具集（`shared/hand-tools.ts`）

- 新增 `hand_paseo`、`hand_view` 的输入 schema、说明和 `HandToolOutputs`。`HAND_TOOL_CAPABILITY` 记录它们分别要求 `hand-paseo`、`hand-view`。
- `handToolSet(mode, peerCapabilities)`：远程模式 = 原 6 个 + 对端宣告了能力的新工具；镜像模式再去掉 `hand_write`、`hand_edit`。**权限级别不影响工具集**：`hand_bash` 总是注册、受限档调用时报错，`hand_paseo`、`hand_view` 受限档也提供；而且 brain 根本不知道 hand 的权限级别。
- 工具集在 brain 的 `agent.create` 里算一次，写进 owner 元数据的 `tools`（只有和原 6 个不同时才写），之后 MCP 只注册这些工具，system prompt 也只列这些。旧会话没有 `tools`，按 `LEGACY_HAND_TOOLS`。
- 调用时两道检查：brain 发现 hand 现在不再宣告某工具要求的能力时直接报错；hand 收到 `tool.call` 时按 `handToolSet(会话模式, 本机已宣告的能力)` 核对，不在其中就回 `isError` 的结果（镜像会话里的 `hand_write`、未宣告的新工具都会被拒）。
- `HAND_COMMAND_TOOLS` = `hand_bash`、`hand_paseo`：镜像会话里 brain 在它们前后调用同步钩子。

### 1.3 工具结果里的图片

- `HandToolResult.images?: Array<HandToolImage | HandToolImageRef>`。`HandToolImage.data` 是原始字节（`Uint8Array`），`HandToolImageRef` 是 `{ etag, notModified: true }`。
- `tool.call` 流上的事件：`image`（头）→ 若干 `image_chunk`（每块解码后 ≤ 256 KiB）→ 下一张；或 `image_not_modified`；`result` 永远最后。单个流事件 JSON ≤ 512 KiB。没有图片时只有 `result`，与旧版相同。
- 编解码已实现：hand 端 `toolResultEvents(result)`，brain 端 `ToolResultAssembler`（按 `HAND_VIEW_LIMITS` 校验张数和字节，`image_not_modified` 经 `resolve(etag)` 从缓存取图，取不到时在正文后提示模型重新查看），MCP 组装 `mcpContent(result)`（正文 → 每张图的说明文字 → image 块）。都在 `server/tool-result.ts`，已接进 `server/provider/index.ts` 和 `server/brain/index.ts`。
- `tool.call` 输入新增可选 `ifNoneMatch: string[]`（brain 已缓存的 etag，为空时不发送）。hand 经 `HandToolOptions.ifNoneMatch` 交给工具。brain 端由 `server/brain/view-cache.ts` 的 `ViewCache` 提供（`known`、`get`、`put`、`clear`），框架默认实现不缓存。

### 1.4 会话模式与身份

- `SessionMode = "remote" | "mirror"`，缺省一律是 remote，不按新默认值重新推断。
- `agent.create` 输入新增 `mode?`、`mirror?: MirrorCreate`（`mirrorId`、`generation`、`summary`），两者必须同时出现。**远程模式不发送这两个字段**（旧版 brain 按 strictObject 校验，多一个字段整个请求都会失败）。
- brain 的 owner 元数据新增可选 `mode`、`mirror`（只有身份，不含摘要）、`tools`，远程会话不写。hand 的持久化数据新增可选 `mode: "mirror"`、`mirror`，远程会话不写。
- `mirrorId`（UUID）由 hand 为某个（brain × 工作树）建镜像时生成，决定 brain 上的镜像目录，会话期间不变；`generation` 是 hand 上这棵工作树写锁的代次，每次重新取得写锁加一。所有修改请求带上它：brain 拒绝比记录更旧的代次，hand 拒绝不是当前写者的写回。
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
| `mirror.manifest` | hand → brain | brain 扫描镜像得到的清单，游标分页，单页响应 ≤ 96 KiB，同一次扫描同一个 `scanId` |
| `mirror.has` | hand → brain | brain 缓存里缺哪些 sha256 |
| `mirror.upload` | hand → brain | 写进 brain 的内容寻址缓存；小文件打包、大文件按 offset 分片、可选 gzip；单请求数据 ≤ 64 KiB，解压后 ≤ 1 MiB |
| `mirror.apply` | hand → brain | 按批应用到镜像，逐文件 CAS（比较类型、sha256、链接目标，不比较可执行位），按 `batchId` 记住结果，重复提交直接返回记录 |
| `mirror.batch` | hand → brain | 应答丢失时按 `batchId` 查：unknown / in_progress / done |
| `mirror.download` | hand → brain | 读镜像里文件的一段，用于写回；hand 拼完自己校验 sha256 |
| `mirror.metadata` | hand → brain | 跳过清单和二进制清单分页写到镜像外，最后一页带摘要 |
| `mirror.release` | hand → brain | 删除镜像目录和元数据 |
| `mirror.sync`（流） | brain → hand | brain MCP 在命令类工具前后请 hand 推或拉，最后一个事件是 `result`（`SyncReport`） |

- 清单条目：`text`（sha256、size、executable）、`binary`（只有 size，判定后可停读，不保证有哈希）、`symlink`（工作树内的链接，target 是链接文本）。`absent` 只用于对账结果和批次操作。
- 路径：相对工作树根，正斜杠，不以 `/` 开头，没有空段、`.`、`..`，任何一级都不是 `.git`（不分大小写），不含反斜杠和 NUL（`isMirrorPath`）。
- 跳过原因 `MirrorSkipReason`：binary、symlink_outside、case_conflict、submodule、special、unreadable、invalid_name、exec_config。
- 写回状态 `WritebackStatus`：written_back / pending / conflict / failed；未写回原因 `NotWrittenBackReason`；每轮结果 `TurnWriteback`（按 agentId + turnId）。
- 错误：**不新增协议错误码**（旧版收到未知 code 会断开连接），而是 `ProtocolError("failure", "mirror.<code>: 说明")`，整条 ≤ 500 字符。brain 端用 `server/mirror/errors.ts` 的 `mirrorError(code, detail)` 抛，任一端用 `mirrorErrorOf(error)` 解析。hand 本机抛给宿主的错误也用同一格式（`formatMirrorError`）。错误码：limit、not_authorized、busy、conflict、unsupported、not_git、stale_generation、not_found、branch_drift、invalid。
- 限额集中在 `MIRROR_LIMITS`：单请求数据 64 KiB、在途 4 个、镜像请求超时 60 秒、文本总量默认 256 MiB 等。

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
| `HandSyncBarrier.beforePrompt` | `sendPrompt`，`agent.prompt` 之前（含第一轮，`firstTurn`） | 拉；`running` 为 true（运行中追加消息）时跳过。返回 `prependText` 放在提示正文前 |
| `HandSyncBarrier.beforeTurnEnd` | 事件流里一轮结束（`turn` 的 completed/failed/canceled，或 `ready` 隐含的结束）交给界面之前 | 先写回再报告结束。返回 `error` 时这一轮改报 failed；抛错表示没处理，事件不交给界面，按原有逻辑等重连 |
| `BrainSyncBarrier.placeMirror` | `brain/index.ts` 的 `agent.create` 与 `openHook` | 返回镜像会话的 cwd、项目名和 system prompt 里的项目说明；必须确定；返回 undefined 时 brain 报 `mirror.unsupported` |
| `BrainSyncBarrier.beforeHandCommand` | brain MCP 工具调用外层，`hand_bash`、`hand_paseo` 执行前 | 返回 `error` 时不执行，作为工具错误交给模型；抛错同样不执行 |
| `BrainSyncBarrier.afterHandCommand` | 同上，工具返回后（取消时不调用） | 返回 `appendText` 附在结果正文后；抛错时附一句「同步失败」 |

默认实现 `noopHandSyncBarrier`、`noopBrainSyncBarrier`：不支持镜像，其余不做事。真实实现通过 `createHandProvider(directory, { barrier })` 和 `createBrainAgentService({ ..., barrier })` 传入。`server/provider/mirror-hooks.test.ts` 用假钩子验证了调用顺序和拒绝路径，L4 改调用点时这组测试必须继续通过。

## 2. 文件归属

| 文件 | 归属 | 说明 |
|---|---|---|
| `shared/capabilities.ts` | 各任务 | 只改自己那一行：L1 `hand-paseo`，L2 `hand-view`，L4 `mirror-v1` |
| `shared/hand-tools.ts` | 框架 | L1 只改 `hand_paseo` 条目和 `HandToolOutputs["hand_paseo"]`；L2 只改 `hand_view` 条目、`HAND_VIEW_LIMITS`、`HAND_IMAGE_MIME_TYPES`、`HandToolOutputs["hand_view"]`。改动须兼容现有字段 |
| `shared/remote-agent.ts`、`shared/mirror.ts`、`shared/settings.ts` | 框架 | 不改；需要时找协调者 |
| `server/protocol.ts`、`server/direct/selected-port.ts`、`server/tool-result.ts`、`server/mirror/barrier.ts`、`server/mirror/errors.ts`、`server/mirror/layout.ts`、`server/not-implemented.ts` | 框架 | 不改 |
| `server/hand-tools/paseo.ts`、`server/hand-tools/paseo.test.ts`（新） | L1 | |
| `server/hand-tools/shell.ts`、`server/hand-tools/executables.ts` | L1 | 只做为复用而导出、拆分的小改动，`hand_bash` 行为不变 |
| `server/hand-tools/view.ts`、`server/hand-tools/view.test.ts`（新）、`server/brain/view-cache.ts`、`server/brain/view-cache.test.ts` | L2 | |
| `server/hand-tools/index.ts` | 框架 | 分发已写好；确需改动时只改自己工具的 `case` |
| `server/mirror/source.ts`、`store.ts`、`reconcile.ts`、`baseline.ts`、`transfer.ts`、`brain-service.ts` 及其测试（新） | L3 | `server/mirror/protocol.test.ts` 归框架 |
| `server/mirror/session.ts`、`server/mirror/brain-barrier.ts`（新）及其测试 | L4 | |
| `server/provider/index.ts`、`server/brain/index.ts`、`index.server.ts`、`server/hand.ts`、`server/state.ts` | L4 | L1、L2、L3、F1 都不改 |
| `server/provider/test-harness.ts` | 共用 | 只允许加可选参数之类的向后兼容改动；L4 优先 |
| `client/*`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`README.md`、`README.en.md`、`docs/install-guide*.md` | F1 | |
| `docs/protocol.md` | 框架 | L4 完成后补镜像请求的说明 |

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
  - 受限档（`options.restricted`）：`--mode` 一律拒绝，说明「受限级别下子 agent 使用 provider 默认模式」，不替调用方改选（和 brain 的 `allowDeviceModes` 一个原则）；`paths` 里每个路径经 `options.paths.authorize` 授权。也要检查 `--env` 等参数有没有绕过默认模式的办法。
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
  - `images` 与输入顺序一一对应；单张失败不影响其他张，失败写进正文和 `structured.images`。`caption` 写路径和输出尺寸。
- `server/brain/view-cache.ts` 的 `createViewCache()`：按设备隔离、限制总字节的 LRU；`known()` 记录「路径 + 裁剪 + 尺寸 → 上次的 etag」；`put` 在收齐新图时由框架调用；`clear` 在插件关闭时由框架调用。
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

- `reconcile.ts`：`reconcile(baseline, brain, hand)`，纯函数，规则来自设计的「选材」「同步」两节，已逐条写在文件头。
- `source.ts`（hand）：`isGitWorktree`、`selectFiles`（`git ls-files -z -co --exclude-standard`；流式判定文本并算哈希；总量超限报 `mirror.limit` 并列出最大的目录和文件；工作树内的符号链接记为 `symlink`，指向外面的跳过；子模块、只差大小写、特殊文件、`exec_config` 跳过）、`classifyFile`、`readHandBlob`、`checkIgnored`、`gitState`、`applyToHand`（逐文件 CAS，临时文件 + 原子改名，只同步可执行位，**不碰暂存区**）。
- `exec_config` 的清单由 L3 确定并写进代码注释，至少考虑 `.claude/settings.json`、`.claude/settings.local.json`、`.mcp.json`、`.codex/config.toml`；`.claude/skills/`、`CLAUDE.md`、`AGENTS.md` 等上下文要保留。
- `store.ts`（brain）：`openBlobCache`（分片可乱序、到齐后校验、只增不改、物化用复制或 `COPYFILE_FICLONE`）、`openMirrorStore`（`open` 记录项目名和代次，`manifest` 分页且单页 ≤ `MIRROR_LIMITS.responseBytes`、用 mtime+size 缓存哈希、跳过冲突目录，`apply` 逐项 CAS 并按 batchId 记录结果，`batch`、`read`、`writeMetadata`、`release`）。所有路径确认落在镜像根内，拒绝经由符号链接逃出；修改类操作核对代次，旧代次报 `mirror.stale_generation`。
- `baseline.ts`（hand）：原子保存的基线，`advance` 只推进接收方确认过的路径。
- `transfer.ts`（hand）：`fetchBrainManifest`、`uploadBlobs`（先 `mirror.has` 去重，打包、分片、按收益 gzip）、`applyOnBrain`（应答丢失时按 batchId 查询，unknown 才重发，不把断线当作没执行）、`downloadFromBrain`、`sendMetadata`。在途请求 ≤ `MIRROR_LIMITS.inFlight`，请求带 `{ timeoutMs: MIRROR_LIMITS.requestTimeoutMs }`。
- `brain-service.ts`：`createMirrorRequestHandlers({ paseoHome, deviceId })`，每个 `mirror.*` 方法一个处理函数，输入已按 schema 校验；mirrorId 不属于该设备时报 `mirror.not_found`；错误一律用 `mirrorError`。

**验收与测试**（`server/mirror/*.test.ts`，用临时 git 仓库）：

- 对账：设计里每条规则至少一个用例（单边改、双边同改、双边不同改、文本↔二进制两个方向、brain 在 hand 二进制路径新建、删除、只改可执行位、符号链接）。
- 选材：已跟踪 + 未跟踪未忽略的都选上，被忽略的不选；NUL、非法 UTF-8、GBK、UTF-16 判为二进制，空文件、带 BOM、CRLF 是文本且哈希按原始字节；可执行位；工作树内外的符号链接；子模块；只差大小写（在大小写敏感的文件系统上）；总量超限的报错内容；非 git 目录；monorepo 子目录。
- 写回：CAS 冲突不改文件；**同一文件已暂存和未暂存的修改，写回后 `git diff --cached` 不变、工作树是新内容**（设计的验收用例）；写回不产生 `index.lock`。
- 存储：缓存分片乱序、校验失败丢弃；改镜像文件不改缓存；清单分页满足字节上限、中途改动换 scanId；同一 batchId 幂等；旧代次被拒；符号链接逃逸被拒。
- 传输：用 `server/provider/test-harness.ts` 的 `loopback()`，在 brain 端注册 `createMirrorRequestHandlers` 的处理函数，跑完整一轮「选材 → 上传 → 应用 → 清单一致 → 下载写回」；模拟应答丢失后按 batchId 查到 done；大于 64 KiB 的文件被分片；在途请求不超过 4 个；gzip 解压超限被拒。
- `npm test`、`npm run typecheck` 通过。

**不打开任何能力。**

## 6. L4：镜像会话接线（L3 合并后开始，最好也在 L1 合并后）

**范围**：把 L3 的模块接到真实会话上，实现 `barrier.ts` 的两个接口，注册 `-mirror` provider。

**要实现**：

- `server/mirror/session.ts`（hand）：`HandSyncBarrier` 的实现，以及 hand 端 `mirror.sync` 流的处理函数。
  - mirrorId、代次、写锁的持久化：建议放在插件状态目录下的独立文件（例如 `mirrors.json`），不改 `state.json` 的格式。
  - 写锁：同一工作树同时只有一个镜像写者；只在「有正在运行的轮次、正在同步、或有没写回的改动」时持有；空闲且写回干净后释放；插件重载后能回收。被占用时报 `mirror.busy`。
  - `beforeCreate`：没开「允许镜像」报 `mirror.not_authorized`；不是 git 工作树报 `mirror.not_git`；然后 `authorizeProject` 自动登记（含同仓库新建的 worktree）→ 拿锁、代次加一 → `mirror.open` → 选材、上传、应用、`mirror.metadata` → 返回 `MirrorCreate`。
  - `beforePrompt`：`running` 时跳过；否则拉。上一轮的写回冲突放进 `prependText` 注入给模型。
  - `beforeTurnEnd`：写回（推）；每轮结果按 agentId + turnId 存成 `TurnWriteback`，agent 的 label 只放最新状态的摘要；冲突时返回 error，文案写明「模型已经完成，不要重跑，先处理写回」；断线时抛错，重连后先补推再报告结束（**要验证**事件流重连后会重放这一轮的结束事件，框架假设如此，见 §8）。
  - 分支漂移：hand 换了分支而镜像有没写回的改动时暂停写回并通知（`mirror.branch_drift`）；同一分支 HEAD 前进照常对账。
  - 首次同步可以被用户中断：现在 brain 上还没有 agent 时点停止会等到 agent 建好才取消，需要给创建过程加取消。只改镜像会话的行为，远程会话保持原样（或者明确决定并测试两者）。
  - 核实 Paseo 等待第一条提示返回有没有超时；首次同步慢时会不会被宿主判失败。
  - 会话恢复时对端已降级（不再宣告 `mirror-v1`）：保留没写回的改动并停住，不改用远程模式。
  - 撤销项目授权或关闭「允许镜像」时尽力 `mirror.release`；brain 离线时记下，下次连上补发。自动回收只回收写回干净、没有活跃写者的镜像。
- `server/mirror/brain-barrier.ts`（brain）：`BrainSyncBarrier` 的实现。
  - `placeMirror`：用 `mirrorLayout()`；项目说明要写明镜像根目录、hand 上的项目路径对照、覆盖范围与各类跳过计数、二进制只在 hand 上、明细文件的位置、git/编译/测试/paseo 要用 hand 工具在 hand 上执行，以及委派内置 subagent 时要写进任务的规则（设计「子 agent 和外部 agent」一节）。
  - `beforeHandCommand`、`afterHandCommand`：`hand_bash` 前推后拉，`hand_paseo` 按 `classifyPaseoArgs(...).sync`；经 `mirror.sync` 流请 hand 执行；推送没有全部成功就返回 error（命令不执行）；冲突交给模型合并。
- 接线：
  - `brain/index.ts` 的 `attach` 里用 L3 的 `createMirrorRequestHandlers` 注册全部 `mirror.*`；`createBrainAgentService` 传入 brain 钩子。
  - `provider/index.ts` 在 `reconcileDirectory` 的端口绑定里注册 `mirror.sync` 处理函数；`createHandProvider` 传入 hand 钩子；`HandBrainDirectory` 按需增加读取镜像设置的方法。
  - `index.server.ts`：对 `allowMirror` 为 true 的 brain 额外 `registerProvider(provider.registration(brainId, label, "mirror"))`，label 建议「brain 名 · 镜像」并与 F1 的文案一致；`brains.setMirror` 在 `allowMirror` 变化时 `reloadAfterReply()`。
  - `docs/protocol.md` 补镜像请求的说明。
- `.claude/`、`.codex/` 里能执行命令的配置不进镜像（L3 的 `exec_config`）；确认 brain 上的 Claude、Codex 确实没有加载到 hand 仓库的 hooks 和 MCP。

**打开能力**：`"mirror-v1"` 改为 `true`。

**验收与测试**：

- `server/provider/mirror-hooks.test.ts` 继续通过（这组测试锁定了调用点）。
- 新的回环测试（`server/provider/mirror-session.test.ts` 等）：完整一轮「建会话 → 首次同步 → brain 改文件 → hand_bash 前推 → hand 上改文件 → 命令后拉 → 一轮结束写回」；冲突在 `hand_bash` 前报工具错误、在一轮结束时这一轮报 failed 且下一轮注入；写锁占用报 busy；代次过期的迟到写回被拒；分支漂移暂停写回；新 hand + 旧 brain 在发出任何清单之前报不支持；旧 hand + 新 brain 走远程路径；已有远程会话不受影响。
- 实测并记录：冷启动、暖启动的首轮可用时间，同步中途取消和工具调用的延迟，relay 和直连各一遍（记到 `.agents/notes/`）。

## 7. F1：前端与文档（Gemini）

**范围**：hand 端每个 brain 的设置界面、权限说明文案、中英文 messages、OVERVIEW、README。不改 `shared/`、`server/`、`index.server.ts`。

**可用的接口**：`brains.watch` 推送的每个 brain 里有 `allowMirror`、`mirrorDefaultStart`；`brains.setMirror({ brainId, allowMirror, mirrorDefaultStart })`（两项一起替换）。参考 `client/brain-detail.tsx` 里 `setPolicy`、`setAllowedModels` 的写法。

**要做**：

- 每个 brain 的设置：「允许镜像」开关（默认关）；「镜像会话默认起点」二选一：镜像当前 workspace（含未提交的修改，默认）/ 新建 worktree（从某个提交开始，不含未提交、未跟踪的文件和依赖）。「新建 worktree」依赖 Paseo 侧尚待验证的能力，先和 L4 确认能否支持；不能支持时隐藏或标为不可用。
- 开关「允许镜像」会重载插件、断开本机的远程会话（L4 接线后生效），提示方式与增删、改名 brain 一致。
- 权限级别说明：受限档也提供 `hand_paseo`（启动 hand 上的 agent，子 agent 用 provider 默认模式，要执行命令时在 hand 的 Paseo 里请求批准）和 `hand_view`（查看图片）；「允许镜像」和「允许 hand shell」（完全档）是两个独立的开关，受限档也可以开镜像，只是没有 shell。
- 必须写到的诚实文案（设计「授权和文案」一节）：镜像意味着源码存放在 brain 的磁盘上，它不是沙箱；只按 gitignore 选材，没被忽略或已被跟踪的 `.env`、密钥文件会同步到 brain；撤销能停止后续传输，但不能保证删掉已经复制过去的内容；「brain 原生 Bash 只做只读命令」只是约定，插件无法强制；`hand_view` 缩小后的预览图会发到 brain 和模型服务商。
- `client/messages.ts` 中英文同步补齐；`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`README.md`、`README.en.md` 加镜像会话、`hand_paseo`、`hand_view` 的介绍（标明镜像会话需要两端都更新）。

**验收**：`npm run typecheck` 通过；在本机 Paseo 里打开插件页手工检查两种语言的显示、开关能保存并在重开页面后保持。

## 8. 框架做的取舍和留下的问题

设计没写死、由框架决定的：

- hand 是同步协调方，`mirror.*` 都是 hand → brain 的请求；按设计把命令前后的同步挂在 brain MCP 外层，所以另有一个 brain → hand 的 `mirror.sync` 流，由 brain 请 hand 去做。
- 能力对称宣告、每个能力一个开关；本次一个都不宣告。
- `handToolSet` 不接收权限级别（理由见 §1.2）。工具集写进 owner 元数据，只在与原 6 个不同时才写，所以现有会话和不宣告新能力时的新会话元数据都不变。代价：brain 插件降级到旧版后，带 `tools` 或 `mode` 的会话会因旧版的严格 schema 不再被认作本设备的会话。
- 远程模式在 `agent.create`、owner、hand 持久化里都不写 `mode`；镜像设置只在用户改过后才写进 `state.json`。
- 镜像错误放在 `failure` 的说明里（`mirror.<code>: …`），不新增协议错误码。
- 清单里加了 `symlink` 类型（工作树内的链接只从 hand 同步到 brain），因为 `CLAUDE.md → AGENTS.md` 这类链接很常见，跳过会丢项目上下文。二进制条目不带哈希。
- 加了跳过原因 `exec_config`，对应设计里「能执行命令的配置不启用」。
- 默认起点 `"current"`（理由见 §1.5）。
- `hand_paseo` 受限档拒绝 `--mode` 而不是替调用方改选；白名单加了 `ls`。
- 图片按 256 KiB 分块；限额 8 张、单张 2 MiB、合计 8 MiB；brain 缓存未命中时不让调用失败，提示模型重看。
- 普通请求可以放宽超时（最多 10 分钟），镜像请求默认 60 秒。

需要后续验证的：

- `beforeTurnEnd` 抛错时，事件流重连后是否一定会重放这一轮的结束事件（取决于 checkpoint 游标的位置），L4 要用测试确认，必要时在事件流里补处理。
- 「新建 worktree」起点依赖 Paseo 的 `workspace.create.before` 钩子或新建 workspace 的插件字段，尚未验证。
- 首次同步的中断和 Paseo 等待第一条提示的超时（见 §6）。
- `server/provider/*.test.ts`、`server/hand-tools/*.test.ts` 历来不在 `tsconfig.json` 里，只在 `npm test` 时由 Node 去掉类型后运行；这次没有改变这一点。
