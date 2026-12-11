# Remote hand

中文 | [English](README.en.md)

Remote hand 是 Paseo 插件。**hand** 是保存项目的本机，**brain** 是运行 agent 的机器；每台机器可以同时承担两种角色。在 hand 上选择以 brain 名称命名的 provider 和它的模型，所选 provider 的会话在 brain 运行，默认**远程模式**下项目读写和命令由 hand 的工具执行；也实现了按 brain 授权的**镜像会话**，把文本文件同步到 brain 让 agent 使用原生读写搜索工具，同时在 hand 上执行构建、测试、git 和 Paseo 命令并把改动写回 hand。

两端通过插件自己的 relay 端点建立 protected Noise 通道。默认使用 `relay.paseo.sh:443`，自建 relay 需提供同样的 v2 协议和有效 TLS。无需启用 Paseo daemon 的 relay，也无需交换 daemon 配对链接。配对码五分钟内有效，只能使用一次；通过私密渠道交给预期设备。可在两端启用 [EasyTier 直连](docs/direct.md)，会合节点需[自建](docs/direct.md#自建会合节点)，可用[一键部署脚本](deploy/rendezvous.sh)；配对仍走已配置的 relay。

## 安装

- **图文教程**：[安装教程](docs/install-guide.md)，从准备工作到配对、使用，每一步都有截图。
- **让 coding agent 代装**：把 [agent 安装手册](docs/install-agent.md) 的链接发给任意 coding agent，并说"看一下这个文档，帮我安装这个插件"：

  ```text
  看一下 https://github.com/DomenCai/paseo-remote-hand/blob/main/docs/install-agent.md ，然后帮我安装这个插件
  ```

下面是命令行安装的简要说明。两端都安装 Paseo 0.17.3 或更新版本，并启用插件。brain 需要能在 Paseo 内运行所选 provider。插件会为自己的会话注入 MCP；无需开启 daemon 的 MCP 注入或 Claude 的 Paseo Tools。在两台机器上分别执行：

```sh
paseo plugin install git:DomenCai/paseo-remote-hand
```

Paseo 会克隆仓库并执行 `npm ci --omit=dev --ignore-scripts`。安装后在 Paseo 的插件页点 Remote hand，详情页依次是「远端机器」（hand）、「使用本机的设备」（brain）和「直连加速」（两端）。用 `paseo plugin ls remote-hand --json` 可找到安装目录的 `path`，`dev/*.mjs` 脚本需在该目录运行。

开发时也可从本地目录安装：在插件目录执行 `npm ci --omit=dev --ignore-scripts` 后运行 `paseo plugin install "$PWD"`；改动服务端后执行 `paseo plugin reload remote-hand`。

## 配对与撤销

以下命令在各自的插件目录中执行。开发工具只连接本机 daemon；如果使用自定义 Paseo home，先将 `PASEO_HOME` 设为该实例的目录。

1. 在 **brain** 查看端点，等 `status` 为 `connected` 后发出邀请。

   ```sh
   node dev/rpc.mjs endpoint.get
   node dev/rpc.mjs devices.invite '{"label":"My hand"}'
   ```

2. 在 **hand** 将配对码读入 shell 临时变量，从标准输入传给预览。以下读入命令适用于 zsh 和 bash。不要将配对码写进命令历史。

   ```sh
   read -rs pairing_code
   printf '%s' "$pairing_code" | node -e 'console.log(JSON.stringify({pairingCode:require("node:fs").readFileSync(0,"utf8")}))' | node dev/rpc.mjs brains.preview -
   ```

3. 核对预览结果后添加 brain。若预览有风险，阅读文案并将确认的 code 放入 `acknowledgedRiskCodes`；下例适用于无风险提示的预览。

   ```sh
   printf '%s' "$pairing_code" | node -e 'console.log(JSON.stringify({pairingCode:require("node:fs").readFileSync(0,"utf8"),name:"My brain",acknowledgedRiskCodes:[]}))' | node dev/rpc.mjs brains.add -
   unset pairing_code
   node dev/watch.mjs brains.watch
   ```

4. 在 **brain** 查看并撤销设备，使用快照里对应的 `deviceId`。在 hand 的订阅中可以看到该 brain 随后变为 `revoked`。

   ```sh
   node dev/watch.mjs devices.watch --once
   node dev/rpc.mjs devices.revoke '{"deviceId":"<deviceId>"}'
   ```

`brains.remove` 删除本地设备密钥和 brain 记录，并尝试撤销远端身份。返回 `remoteRevoked: false` 时，本地已移除，但远端撤销仍未获得确认，可在 brain 的设备列表上再撤销。

brain 可用 `node dev/rpc.mjs endpoint.set-relay '{"relay":"relay.example.com:443"}'` 切换 relay。切换前会通知在线的 hand 保存新地址并自动重连；已有端点密钥和设备身份保留，未使用的旧邀请失效。运行 `node dev/watch.mjs endpoint.watch` 查看注册状态；注册失败时，可从快照的 `lastError` 查看原因。

切换时离线的 hand 可以从 brain 复制新 `host:port`，保留现有身份手动重连：

```sh
node dev/rpc.mjs brains.set-relay '{"brainId":"<brainId>","relay":"relay.example.com:443"}'
```

## 使用

1. hand 为每个 brain 注册一个 provider，名称就是添加时起的显示名称，id 形如 `remote-hand-<brainId 前 12 位>`，可用 `paseo provider ls` 查看；除非明确关闭该 brain 的「允许镜像」，还会注册 `remote-hand-<brainId 前 12 位>-mirror`。在 hand 上运行 `paseo provider models <provider id>`，复制一个形如 `<provider>/<model>` 的模型 ID。brain 的「使用本机的设备」可限制开放的 provider；hand 上该 brain 页面的「可用模型」可再限制出现在模型选择里的模型。增删 brain、改名或开关「允许镜像」后插件会自动重载，本机正在进行的远程会话会断开。
2. 从 hand 的项目目录发起会话。例如：

   ```sh
   paseo run --no-wait --new-workspace local --provider 'remote-hand-<brainId 前 12 位>' \
     --model 'claude/<model>' --cwd "$PWD" \
     '读取 README 第一行，然后运行 ls，报告结果'
   ```

   加 `--new-workspace local` 会按指定目录新建 workspace。省略这个选项时，Paseo 可能沿用当前 agent 或终端的 workspace。

   省略 `--mode`，或在 App 里选择 **Use brain default**，使用 brain 为该 provider 设置的默认 mode。brain 的「使用本机的设备」→「访问控制」默认关闭「允许设备选择权限模式」，此时每个 provider 只提供默认 mode，指定其他 mode 会被拒绝；开启后设备可选 provider 提供的任意 mode，包括完全访问。agent 在 brain 上也能用 brain 自带的工具，只对信任的设备开启。新建会话时，App 的 mode 列表合并各个 brain 提供的选项。Cursor 的 hand 工具仍会请求审批。
3. 用命令返回的 **hand agent ID** 查看时间线、等待或停止；如果出现权限请求，用对应请求 ID 应答。

   ```sh
   paseo wait <agentId>
   paseo logs <agentId>
   paseo stop <agentId>
   paseo permit ls
   paseo permit allow <agentId> <requestId>
   ```

通用 ACP provider 在 brain 收到的首条用户消息包含项目说明。hand 的实时和历史时间线显示用户原话。

受限档是默认值。新会话第一次发送消息时会授权该项目的真实路径，文件工具和 `hand_view` 只可访问已授权项目，`hand_bash` 被拒绝，`hand_paseo` 仅可查询 provider 和模型。需要在 hand 运行 shell 命令时，可以把该 brain 切为完全档：

```sh
node dev/rpc.mjs brains.set-policy '{"brainId":"<brainId>","policy":"full"}'
```

完全档允许该 brain 通过 hand 工具访问运行 daemon 的用户能访问的文件、shell（`hand_bash`）以及白名单内的 `hand_paseo` 子命令。只对信任的 brain 启用。要恢复受限档，把 `policy` 改回 `restricted`。

工具由当前协议和会话模式确定，工具集在创建时固定；升级不会给已有会话添加新工具。

- **`hand_view`**：查看 hand 上的图片（两档均可用，逐路径核对授权）。发往 brain 和模型服务商的可能是处理后的预览图，也可能是原图；原图可能保留元数据。
- **`hand_paseo`**：不经 shell 直接调用 hand 本机的 `paseo`，拦下 `--host`、`--home` 等跨 daemon 参数。受限档只允许 `provider ls` 和 `provider models`，拒绝 `run`、`send`、`ls`、`wait`、`logs`、`inspect` 以及 `--mode`、`--env`；完全档还允许上述查询、启动和发送命令，以及 `archive <id> [--force]` 和处理子 agent 权限请求的 `permit ls`、`permit allow`、`permit deny`。完全档 `run` 未写 `--mode` 时，claude 和 antigravity 默认用 `auto`，codex 默认用 `auto-review`，其他 provider 用各自的默认模式。两档的 `hand_paseo` 均不开放 `stop`。

两档都可用 `hand_skill` 按需读取手动勾选的个人 skill；只有完全档可调用已启用的 Streamable HTTP MCP 工具。认证配置保留在 hand，新勾选的能力在新会话生效，取消授权会阻止后续调用。

hand 和 brain 必须使用相同的 Remote Hand 协议版本。本版使用 v4；与旧版混用会拒连，包括普通远程会话。升级前先结束活跃会话并确认写回，再升级两端插件。

### 镜像会话（可选）

镜像入口默认提供，普通远程仍是未指定模式时的默认选择。新建会话时选择「机器名 · 镜像」，或者将上面的 `--provider` 换成 `remote-hand-<brainId 前 12 位>-mirror`。选取模式只影响这一个会话，首次发送消息才会同步项目。每个主对话有独立镜像，可以同时针对同一工作树开发；Claude 原生子任务使用父对话的镜像。镜像只支持 Git 工作树，而且要求 hand 与 brain 均更新到支持镜像根校验的版本。受限档仍不开放 `hand_bash`。需要关闭某台 brain 的镜像入口，可在 hand 的「远端机器」中关闭「允许镜像」；插件会重载。

- **默认起点**：目前支持「镜像当前 workspace」（含未提交的修改）；「新建 worktree」（从某个提交开始，不含未提交、未跟踪的文件和依赖）待 Paseo 侧能力验证后再开放。调用方显式传入 Paseo 原生 worktree 参数时以参数为准。
- **同步与工具**：默认按 Git 忽略规则选材（含 `.git/info/exclude` 和全局排除规则），同步文本文件到 brain，让 agent 使用原生读写搜索工具；二进制文件留在 hand 上，`.claude/`、`.codex/` 中可执行命令的配置不进镜像。镜像会话移除 `hand_write`、`hand_edit`，保留只读工具、`hand_bash`、`hand_paseo`、`hand_view` 和 `hand_sync`。开始工作时从 hand 拉取，工作结束时推回。工作中用 `hand_sync` 显式选择文件，`hand_bash` 和 `hand_paseo` 不隐式推拉。写回 hand 不触碰 git 暂存区。
- **检查和解决冲突**：`hand_sync {"op":"status"}` 列出两侧待同步路径和变化类型；`hand_sync {"op":"diff","paths":["src/a.ts"]}` 显示一个文本文件当前的两侧行差异（`-hand`、`+brain`），不改文件或基线。普通 `pull`、`push` 在写入前发现选区有冲突，这次不会发起新写入。查看差异并保留所需的 brain 改动后，可以显式调用 `hand_sync {"op":"pull","paths":["src/a.ts"],"force":true}` 以 hand 的版本覆盖这一个冲突镜像文件，再由 agent 编辑并正常 `push`。覆盖仍校验两侧版本；没有强制写回 hand 的选项。先前未确认的批次仍按原记录恢复。
- **其他手动同步**：普通 `pull` 可指定相对路径拉取被忽略的文本，并纳入此镜像之后的同步。例如：显式推送生成器的输入，在 hand 上运行生成器，再按路径拉回生成文件。
- **本机镜像管理**：在 brain 的「使用本机的设备」→「本机镜像」查看各 hand 的副本、在 brain 上请求打开文件夹，或确认移除选中的本机副本。在线 hand 有写入或待写回、brain 上有运行中的会话时，移除会被拒绝。离线设备的副本也可管理；只有副本中的未写回改动可能丢失。全局 EasyTier 设置在单独的「直连加速」页。
- **后台子任务**：在 hand 主对话输入框上方的 Subagents 菜单查看 brain 的原生子任务和 hand 上的 Paseo 子对话；父轮暂时空闲并不代表最终写回完成。
- **归档**：主对话归档后，两端在线确认镜像干净且无活跃工作才删除其工作目录。离线或不能确认时保留副本，其他对话和共享缓存不受影响。[目录布局和生命周期](docs/mirror-conversations.md)
- **写回状态**：会话的「镜像写回」面板区分模型状态和写回状态，可按轮展开查看成功写回的路径和总数。
- **安全与边界说明**：
  - 镜像意味着源码存放在 brain 的磁盘上，它不是沙箱。
  - 默认按 Git 忽略规则选材，未被忽略或已被跟踪的 `.env`、密钥文件会同步到 brain。
  - 撤销项目授权或关闭「允许镜像」可停止后续传输并尽力通知 brain 清理，但不能保证删掉已经复制过去的内容。
  - 「brain 原生 Bash 只做只读命令」只是使用约定，插件无法强制。
  - 镜像运行中可追加消息；如果已经开始写回，消息会等写回结束再发送。
  - 请从 hand 操作镜像会话。brain 默认列表隐藏镜像会话，但仍可按 ID 访问。

## Windows hand

- 使用 Paseo 0.17.3 或更新版本和 Node 22.16+，让本机 daemon 和 `dev/*.mjs` 读取同一个 `PASEO_HOME`。默认是当前账户的 `%USERPROFILE%\.paseo`；自定义时优先使用绝对路径。Paseo 支持 `~/` 展开，`~\` 不展开。开发脚本从该目录读取 `paseo.pid`、`server-id` 和 `local-credential`，只连接本机命名管道或回环 TCP。配对可直接在 App 中操作。
- 在私有 NTFS 用户目录下保存 Paseo home。`state.json` 和写入时的暂存文件含设备私钥，Windows 的 `0600` / `0700` 不会限制其他账户读取；插件依赖目录与文件继承的 ACL，不会配置 Windows ACL。自定义目录应先限制其他账户的访问；可用 `icacls (Join-Path $env:PASEO_HOME 'plugin-data\remote-hand')` 检查插件状态目录的权限（先把 `$env:PASEO_HOME` 设为 daemon 实际使用的目录）。不要放到共享目录、网络盘或无法提供账户 ACL 的卷上。
- 项目使用带盘符的绝对路径（如 `C:\Work Space\repo`）或普通 UNC 路径。受限档按真实目录授权；不接受盘符相对路径、设备路径、NTFS 数据流及命名管道。新建文件需要文件系统支持硬链接；覆盖会用暂存文件替换，Windows 上不会复制目标文件单独设置的 ACL，在验证前请勿用工具覆盖这类文件。网络共享、长路径和文件被其他进程占用时的行为取决于文件系统及 Windows 设置。
- 完全档的 `hand_bash` 优先使用 PATH 中的 PowerShell 7 (`pwsh.exe`)，再用系统 Windows PowerShell；启动时跳过 profile。取消走 `taskkill /T /F`，已脱离进程树、或父进程先退出的子进程可能无法回收。插件界面当前没有 Git Bash 选项。
- 尚无 Windows 真机验证。需要实测：安装和出站 relay 配对、重启后复用设备身份、命名管道连接、带空格与不同大小写的路径、junction 越界拒绝、ACL 和文件占用，以及 PowerShell 和进程树取消。

## 卸载

1. 在 hand 使用 `brains.remove` 移除各 brain。若远端撤销未确认，在对应 brain 用 `devices.revoke` 撤销。
2. 在各机器执行 `paseo plugin remove remote-hand`。插件状态目录会保留，以便重新安装时复用身份。

## 已知问题

- Brain 的原生工具仍可用。插件通过系统提示或首条用户消息说明项目位置和 `hand_*` 工具；模型可能仍调用 brain 的原生工具。「brain 原生 Bash 只做只读命令」只是使用约定，插件无法强制。时间线里的工具前缀由所选 provider 决定。受限档约束的是 hand 的工具。
- 镜像会话需要 git 工作树和两端支持；同步方式及 brain 端访问边界见[镜像会话](#镜像会话可选)。
- 目录和工具输出走 relay；普通请求和开流参数有 128 KiB 帧上限。断线时正在执行的写入或命令可能结果未知，先核对项目和时间线再重试。
- 思考档位只能在新建会话时选，会话开始后不能切换。可选档位来自 brain 上该模型的设置；brain 的插件版本较旧时，它的模型不显示档位，按 brain 的默认档位运行。
- 「每台设备同时运行的会话上限」只计正在启动或执行任务的会话，Linux 上的 brain 最多设为 2。达到上限时，该设备给新会话或空闲会话发消息会被拒绝；远程模式下，给正在运行的会话追加消息不受此并发上限影响。Claude 已通过跨机验收；Codex、Antigravity、Grok、Kimi、Pi 已通过跨机 hand 文件读取验证。

## 状态与开发

端点和设备状态保存在 `$PASEO_HOME/plugin-data/remote-hand/state.json`。在 POSIX 上目录权限为 `0700`，状态文件为 `0600`；Windows 依赖目录 ACL，见[Windows hand](#windows-hand)。移除插件后目录保留，以便重新安装时复用身份。不要复制或分享该目录。

运行本地类型检查和设备认证测试（测试需 Node 22.18+）：

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

M1a 接入可参考[应用协议](docs/protocol.md)。可选直连的底层测试与接入说明见 [EasyTier 直连](docs/direct.md)。

## 许可证

[Apache-2.0](LICENSE)。原项目署名见 [NOTICE](NOTICE)。依赖沿用各自的许可证。
