# L4：Paseo 0.20.2 隔离宿主的验证结果

在同一台 macOS 上用独立的 `PASEO_HOME`、回环监听地址、测试专用 Git 仓库和本地桩 provider 验证。只在隔离插件副本临时启用 `mirror-v1`，未重启或重载用户 daemon；下表不是生成模型或跨机吞吐基准。

| 路径 | 冷首条提示受理（CLI `run --no-wait`） | 暖提示受理（同一会话 `send --no-wait`） | MCP 命令（含前推、执行、后拉） |
|---|---:|---:|---:|
| 公共 relay + Noise | 3.92 s | 1.70 s | 3.58 s |
| 同机 EasyTier 直连 + Noise | 0.35 s | 0.15 s | 0.24 s |

使用很小的文本仓库，暖提示的 MCP 命令在 hand 验证 brain 写入的文件、生成另一文件，后者返回镜像；两轮都能在 hand 真实 agent ID 上查询 `written_back`。默认 EasyTier 拓扑在本机配独立会合节点时未建成，持续回落 relay；上表直连使用隔离副本里的测试拓扑（两侧明确监听互连，关 STUN），`brains.watch` 确认是 `direct`。

## 宿主边界

- **worktree**：显式 `paseo run --new-workspace worktree --base refs/heads/main --new-branch …` 用提交内容创建真实工作树；原工作区的未提交修改不在其中，provider cwd 是新工作树。CLI 先请求创建 workspace，再创建 agent；`workspace.create.before` 里的 `firstAgentContext` 不给 provider ID。未找到能覆盖 CLI/UI/自动化、同时不改写显式原生参数的默认新建方案；保留当前 workspace，F1 的默认新建选项保持不可用。未实测 UI 复合入口。
- **取消/超时**：对真实镜像入口在 16 MiB 合成文本首次同步时执行 `cancelAgent`，约 0.66 s 收到取消、未开模型轮。独立桩让首条提示 65 s 后才发受理回执，`paseo run --no-wait` 约 65.18 s 成功；只能证实此版本在该入口没有更短的阈值，不代表无上限或 0.17.3 行为相同。
- **重订阅**：结束后新订阅没有收到旧 `turn_completed`，持久时间线仍能读到用户行和 turnId；`agent.turn.after` 给出非空 turnId 与 `outcome.kind`。provider 的 `sessionId` 与 Paseo agent ID 不同；真实面板查询键必须用 `config.env.PASEO_AGENT_ID`。
- **后台 agent**：默认列表隐藏，`includeBackground: true` 能枚举运行中的后台 agent；按 ID `inspect`/`send` 可成功，插件的 `agent.open.before` 仍运行，真实回环能加载 MCP。`background` 不是权限控制；未找到阻止宿主按 ID 直发的插件钩子，发布前必须经协调者确认。没有用用户桌面打开测试 agent。
- **steer**：支持 `prompt.steer` 的 provider 收到 `delivery: "steer"`。若 provider 回一个新 turnId 作为 steer 回执，宿主会停止并以同一个消息 ID 再交一次。回执必须锚定 hand 接到该请求时的活跃轮次；真实写回和终态仍按 brain 实际受理的轮次持久化。Paseo 的 hand 时间线用户行可能仍归在旧轮。另一项发布阻塞：SDK 在活跃 provider 不支持 steer 时，不带 agent 来源的 `activeTurnBehavior: "steer"` 实测退化为中断原轮并重开，并非追加。不要把它宣称为对所有 provider 都满足的能力；需要决定 provider 可用范围或宿主行为。
- **执行配置**：文件级回环确认 `.claude/settings.json`、`.codex/config.toml`、`.mcp.json` 不在镜像，`AGENTS.md` 保留；未用真实 Claude/Codex 认证模型各跑一轮来验证启动行为。
