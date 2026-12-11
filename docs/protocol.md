# Remote Hand 应用协议

Relay v2 为 brain 建立一条控制 WebSocket，为每个 hand 连接建立一条数据 WebSocket。应用帧只走强制 protected 的 Noise 通道，均为 UTF-8 JSON，单帧上限 128 KiB。

- 双方首帧为 `hello { protocolVersion: 4, pluginVersion, port: true }`。协议版本必须相同；版本不同就在认证前拒绝连接，升级协议号较低一侧的 Remote Hand 插件。设备认证成功后才开放应用端口和流帧。
- hello 不交换能力字段，基础远程连接仍由协议号约束。同版 brain 总是接收已认证 hand 发来的镜像请求；hand 默认注册镜像 provider，显式关闭或撤销则不能使用。镜像专属能力在使用时通过请求检查。版本不匹配不会转换已有会话的模式，也不会清除待写回。
- 请求为 `request { id, method, payload }`，成功返回 `response { id, payload }`，失败返回 `error { id, code, message? }`。`message` 只在 handler 抛出插件自己构造的 `ProtocolError` 时附上，例如 brain 的并发上限提示；其他异常一律只回 `failure`，不带文字，以免把本机细节发给对端。各方向独立分配递增 ID，响应可乱序，最多 32 个请求在途。取消或超时会向对端发送 `request.cancel { id }`，并取消 handler 的 signal。连接关闭后不重放请求。
- `describe` 可在认证前读取 `brainName`、`os`、`relay`、`risks`，预览不发送邀请秘密。`auth.challenge` 返回连接专用的 32 字节随机数，有效期 15 秒，每连接只允许一次认证尝试。
- `auth.pair` 发送 Ed25519 公钥、签名、邀请秘密、设备名和已确认风险码；`auth.resume` 只发送公钥和签名。签名覆盖 `["remote-hand/v1", purpose, fingerprint, challenge, ...]` 的 UTF-8 JSON，其中配对的 `purpose` 为 `pair`，并附邀请秘密的 SHA-256；重连使用 `reconnect`。
- 认证后可用 `ping` 或 `self.revoke`。brain 移除授权后发 `{type:"revoked"}` 并关闭设备连接；若通知丢失，下次认证返回 `revoked`。
- 切换 relay 时，brain 通过旧连接发 `relay.move { relay }`，最多等两秒。hand 校验并写入新地址后应答；旧连接写出应答后，hand 用原设备密钥和固定的 brain 公钥重连。未能收到通知的设备可以手动更新。

## 双向端口与流

`BrainService.port(deviceId)` 和 `HandService.port(brainId)` 返回当前认证连接上的 `ConnectionPort`，不可用时返回 `undefined`。两端都可调用 `request(method, params, signal?, { timeoutMs? })`、`open(method, params, signal?)`，并用 `handle(method, handler)` 注册接收端。普通请求默认 10 秒超时，可按需放宽到最多 10 分钟（例如镜像同步）。方法名及数据由应用层约定；普通 handler 返回 `Promise<Json>`，流 handler 返回 `AsyncIterable<Json>`。端口的 `signal` 在断线或撤销时取消，取消单个操作只影响对应 handler。

- `stream.open { streamId, requestId, method, payload }` 是流式请求，由读取方在第一次 `next()` 时发出。ID 以 `h:` / `b:` 区分发起方向。
- `stream.credit { streamId, bytes: 524288 }` 允许发送方拉取一个 JSON 事件；初始额度为零。每次 `next()` 只给一份额度，未用完的额度不结转。
- `stream.data { streamId, chunk, final }` 发送标准 base64 数据；每块解码后最多 32 KiB，`final` 标记当前 JSON 事件的最后一块。单事件解码后的 JSON 最多 512 KiB。
- `stream.credit { streamId, bytes: 0 }` 确认当前事件已交给下游的 `next()`，只释放发送方的连接窗口；下一次 `next()` 才补流额度。
- 每个方向最多 16 条流，共享 2 MiB 连接字节窗口。发送端在写第一块前为整个事件占用窗口，等待回执或 reset 才释放；接收端也校验实际缓冲总量。
- `stream.end { streamId }` 正常结束；`stream.reset { streamId, code }` 只取消对应流并释放窗口。迭代器 `return()` 会发送 reset，连接关闭则令所有未完成的流失败。
- 普通请求和 `stream.open` 的参数仍受 128 KiB 单帧限制；更大的业务参数需要在应用层分段。断线后由调用方决定是否用新端口重新发起操作。

## hand 的 Skills 与 MCP（v4）

- hand 在 `agent.create` 中可附 `skills: [{id,name,description}]` 和 `mcpCatalog: {ticket,count,digest}`，不附文件、上游连接信息或认证配置。brain 把索引追加在系统说明或首条消息前缀末尾。两种模式和权限档都提供 `hand_skill {id,path?,offset?,limit?}`；hand 核对会话索引、当前勾选和包根后才读取。
- brain 用 `mcp.catalog {agentId,ticket?}` 取固定目录，每个事件是非空工具数组，每项为 `{name,description,inputSchema}`，整页 JSON 上限 512 KiB。首次取目录与 `agent.create` 共用 60 秒请求预算，验完目录才创建宿主会话；hand 此时只允许同一 brain 凭本次创建的票据读目录，不授权工具调用。恢复时由打开钩子重新取目录。受限档返回空目录。
- `mcp.call {agentId,tool,arguments}` 要求已建立的会话。hand 复核完全档、会话固定映射以及当前服务和工具开关。结果沿用图片头、分块和末尾 result；末事件的 structured 包含 content 块顺序及可选上游结构化数据。断线不重放。服务凭据、helper 和上游会话均留在 hand。
- `hand_paseo archive <id> [--force]` 与 `permit ls / allow / deny` 仅允许完全档。完全档 `run` 未写 `--mode` 时，hand 为 claude、antigravity 补 `--mode auto`，为 codex 补 `--mode auto-review`。

## 镜像会话（`mirror-v1`）

认证后，hand 选择 `-mirror` provider 才发起镜像；需要项目授权，失败不回退为远程会话。`agent.create` 只有在镜像模式才携带 `mode: "mirror"` 及 `mirror`（ID、代次、首次同步摘要）。每条 hand 主对话绑定独立的镜像 ID、完整 hand 对话 ID 和工作树；`generation` 区分清理前后的镜像，不随父模型轮次结束而失效。工作树修改按文件做 CAS，不操作 Git 暂存区。

- hand → brain：hand 用 `mirror.verify` 确认 brain 支持镜像根身份校验。`mirror.open` 按设备、工作树和 hand 对话身份登记目录；已有目录缺失或被替换时报冲突，不将空目录当作旧镜像；`mirror.manifest` 按一致的 `scanId` 分页返回清单；`mirror.has` / `mirror.upload` 复制缺失的内容；`mirror.apply` 应用持久化批次，`mirror.batch` 查询已完成、执行中、可续做或未知状态；`mirror.download` 分片下载；`mirror.metadata` 发布跳过清单和摘要；`mirror.archive` 针对指定对话和代次确认清理；不确定回执只查询原操作。同步普通请求超时 60 秒，分页和批次按实际 JSON 字节限制。
- hand → brain：`mirror.prompt` 在核对会话与租约后提交宿主。`append.turnId` 是 hand 当时观察到的活跃轮次，不是宿主的原子前置条件。hand 等已经在做的轮末写回，但不等模型轮次结束；brain 请求 Paseo steer，若宿主已进入新轮，以实际受理的轮次作为写回依据。相同的消息 ID 不重发；已受理证据优先于拒绝记录。传输结果不明时用 `mirror.turn-status` 查原提示，无证据不推断成功或失败。
- brain → hand：`mirror.sync` 只响应镜像会话的显式 `hand_sync`，使用 `reason: "manual"` 和 `sync: { op, paths?, force? }`，末事件为 `manual_result { text, isError }`；指定路径拉回的忽略文本在收到批次回执后与基线一起记录；确认重新创建镜像时不继承旧纳入范围。`diff` 和 `pull` 的 `force: true` 都要求一个文件路径，只有 `pull` 可以显式覆盖 brain 侧。普通镜像业务错误用 `failure` 携带 `mirror.<code>: <说明>`；流的业务错误放在终态事件里。
- hand 按本机 agent ID 和 turn ID 持久化模型终态和写回结果。重订阅时按日志补推，不要求实时结束事件重放。仅 `ready` 不足以证明指定轮次已完成。本机 `mirror.writebacks.list` 分页返回写回状态和可选的 `appliedFiles: { paths, total }`，不经 relay；它包含手动推送和最终写回的去重路径。旧记录缺少该字段时仍返回状态。

镜像的 `agent.events` 流同时投影 brain provider 子任务的状态及独立时间线，按子任务游标补历史。hand 从父会话发出 `session.subsession`，和以 hand 为父会话的 Paseo 子对话共用原生 Subagents 菜单。父轮结束而子任务仍在运行时，hand 记录轮次终态并推迟最终写回，直到收到父会话处理回报后的终态证据。

brain 本机管理镜像的 RPC 只接受本机登记身份和代次。移除之前，brain 在同一清理锁下核对宿主运行中的 agent，并用 `mirror.can-remove` 向在线 hand 查询是否仍有活跃工作或待确认的写回；已离线则只核对本机。主对话归档触发的自动清理另行要求在线确认：核对宿主及原生子任务状态、同步基线和实际镜像内容，再移除该对话的目录。手动和自动清理均不删除 hand 文件、共享缓存或对话历史。
