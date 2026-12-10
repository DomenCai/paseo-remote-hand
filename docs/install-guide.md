# Remote hand 安装教程

这篇教程一步一步带你装好 Remote hand，大约需要 10 分钟。截图和操作以 macOS 为例。想让 coding agent 代装，把 [agent 安装手册](install-agent.md) 发给它即可。English: [install-guide.en.md](install-guide.en.md).

## Remote hand 能做什么

在 A 电脑上写代码，却想用 B 电脑上的模型：比如 B 是一台常开的 Mac mini，登录了 Claude、Codex 订阅。装好 Remote hand 后：

- 在 A 的 Paseo 里新建 agent，模型选「B · Codex · GPT-…」。
- 对话跑在 B 上，用的是 B 的订阅。
- 读文件、改文件、运行命令都发生在 A 的项目里。

教程里的两个称呼：

| 称呼 | 是哪台机器 | 例子 |
|---|---|---|
| **brain** | 提供模型的机器 | 常开的 Mac mini |
| **hand** | 放项目、你在上面干活的机器 | 你的笔记本 |

```mermaid
flowchart LR
  subgraph hand["hand：你的笔记本"]
    P["项目文件<br/>读写、命令"]
  end
  subgraph brain["brain：Mac mini"]
    M["Claude / Codex 等模型"]
  end
  hand <-->|"加密连接（relay 或直连）"| brain
```

一台机器可以同时当 brain 和 hand。**两台机器都要安装插件。**

---

## 准备工作（两台机器都要做）

### 1. 安装 Paseo

两台机器都需要 Paseo **0.17.3 或更新版本**，没装的话到 <https://paseo.sh> 下载。两端的 Remote Hand 插件协议版本也必须一致。查看版本：打开 Paseo App →「设置」→「关于」。

### 2. 确认电脑上有 git 和 Node

Paseo 安装插件时要用 `git` 下载代码、用 `npm` 安装依赖，所以电脑上必须有这两样。

打开「终端」App（按 `Cmd + 空格`，输入"终端"后回车），粘贴下面这行并回车：

```bash
git --version && node --version && npm --version
```

看到三行版本号，并且 Node 是 **v20.19.0 或更新**（截图里是 v24.16.0）就没问题：

![终端里显示三行版本号](images/install/01-check-git-node.png)

如果报 `command not found`：

- **缺 git**：在终端运行 `xcode-select --install`，在弹窗里点「安装」。
- **缺 node / npm**：到 <https://nodejs.org> 下载 LTS 版安装包，双击安装；装了 Homebrew 的话也可以运行 `brew install node`。

> ⚠️ **刚装完 Node，一定要彻底退出 Paseo 再打开**：按 `Cmd + Q`，确认屏幕顶部菜单栏里的 Paseo 图标也消失了，再重新打开。否则 Paseo 还找不到 npm，安装时会报下面这个错（见[常见问题](#安装时报-spawn-npm-enoent)）：

![spawn npm ENOENT 报错](images/install/02-error-npm-enoent.png)

---

## 第一步：安装插件（两台机器都要做）

### 1. 打开插件页并开启插件功能

打开 Paseo App →「设置」，在左侧「主机」下找到本机（图里是 Macbook），点最下面的「插件」。

如果页面顶部显示「xxx 上的插件已关闭」，点「开启」。新装的 Paseo 默认关闭插件。

> 截图来自已经装过插件的机器。第一次安装时，下方「已安装」列表里没有 Remote hand。

![左侧插件入口和开启按钮](images/install/03-plugins-off.png)

### 2. 在「浏览」里找到 Remote hand

Remote hand 已收录在 Paseo 官方插件注册表。点插件页上方的「浏览」，在搜索框输入 `remote hand`，找到作者为 **domencai** 的 **Remote hand**，点这一行的「安装」。

> 下面两张截图是英文界面，按钮位置和中文界面相同。

![浏览页里搜索到的 Remote hand](images/install-en/04-browse-search.png)

安装弹窗会显示作者、来源和版本。确认作者是 `domencai`；来源是 `https://github.com/DomenCai/paseo-remote-hand`，弹窗里可能被截断成「…」。黄色提示「以你在 xxx 上的权限运行」是正常的：Paseo 的插件都没有沙箱隔离。确认后点「安装」。

![显示作者、来源和版本的安装弹窗](images/install-en/05-install-dialog.png)

### 3. 等待安装完成

Paseo 会先从 GitHub 下载代码，再安装依赖，通常需要 10 秒到 1 分钟。完成后，「已安装」列表里会出现 **Remote hand**，右边的开关是打开的。

![已安装列表里的 Remote hand](images/install/06-installed.png)

### 4. 打开 Remote hand 的设置

点 Remote hand 这一行，进入插件详情页。上方依次有三个标签页，后面都在这里操作：

- **远端机器**：hand 用，添加别的机器来用它们的模型。
- **使用本机的设备**：brain 用，邀请设备、查看和管理本机镜像。
- **直连加速**：两端都可用，设置全局 EasyTier 直连。

**两台机器都完成第一步后，再往下做。**

---

## 第二步：在 brain 上生成配对码

以下操作都在 **brain**（提供模型的机器）上做。

### 1. 确认模型在 brain 上能用

brain 只能把 Paseo 里**已经能用**的模型提供出去。先在 brain 自己的 Paseo 里试一下：打开任意项目，用 Claude 或 Codex 新建一个 agent，随便聊一句，确认有回复。

### 2. 打开「使用本机的设备」

插件页 → Remote hand → 切到「使用本机的设备」标签。确认「本机端点」里的「端点状态」是 **已连接**；如果是「连接中」，等几秒。

![旧版标签截图，本机端点已连接](images/install/07-connected-devices-tab.png)

### 3. 邀请设备

往下滚到设备列表（标题也是「使用本机的设备」），点标题旁边的「邀请设备」；还没有配对设备时，空列表里也有一个「邀请设备」按钮。「设备备注」可以填对方电脑的名字，比如"工作电脑"，也可以留空。点「生成配对码」。

![邀请设备弹窗](images/install/08-invite-dialog.png)

### 4. 复制配对码

弹窗里会显示一串以 `rh1.` 开头的配对码，配对码下方右侧是剩余时间。点「复制配对码」，再点「完成」。

![生成好的配对码和复制按钮](images/install/09-pairing-code.png)

> 🔒 **配对码是秘密**：
>
> - **5 分钟内有效**，**只能用一次**。
> - 关掉弹窗后不会再显示，过期了重新生成就行。
> - 只通过私密渠道发给自己的另一台机器，例如 AirDrop、自己和自己的聊天窗口。不要发到群里。

### 5.（可选）限制开放哪些模型

在「使用本机的设备」标签往下滚，找到「访问控制」，默认开启「允许全部 provider」。只想开放部分模型时，关掉它，勾选要开放的 provider，再点「保存访问控制」右侧的「保存」。

同一区块还有两项：「允许设备选择权限模式」默认关闭，设备只能用本机为各 provider 设置的默认模式；「每台设备同时运行的会话上限」在 Linux 上默认 1、最多 2，在其他系统上默认 2，空闲会话不计入。

---

## 第三步：在 hand 上添加远端机器

以下操作都在 **hand**（你干活的机器）上做，要在配对码过期前完成。

### 1. 打开「远端机器」

插件页 → Remote hand → 「远端机器」标签，点「添加远端机器」。

![远端机器标签和添加按钮](images/install/10-remote-machines-empty.png)

### 2. 粘贴配对码

把刚才复制的配对码粘贴到输入框里，点「下一步」。

![粘贴配对码](images/install/11-add-paste-code.png)

### 3. 核对信息并添加

弹窗会显示「远端机器信息」：机器名称、系统、中继地址。确认是你自己的 brain。

「显示名称」是之后模型列表里这台机器的 provider 名称，可以改成好认的名字，比如"Mac mini"。添加、改名或移除远端机器后插件会自动重载，本机正在进行的远程会话会断开。

如果出现「请逐条确认以下风险后再继续」，逐条读完后全部勾选。

点「添加远端机器」。

![远端机器信息和显示名称](images/install/12-add-preview.png)

### 4. 看到「已连接」就成功了

列表里出现这台机器，状态是 **已连接**，下面一行写着系统、权限档和传输方式（relay）。

![远端机器列表显示已连接](images/install/13-remote-machine-connected.png)

回到 brain 的「使用本机的设备」标签，也能在设备列表里看到 hand，状态是「在线」。

---

## 第四步：开始使用

### 1. 选择远端模型

在 hand 上打开一个项目 workspace，新建 agent。点输入框下方的模型按钮，在列表里找到以 brain 显示名称命名的 provider（例如「Mac mini」），展开后选一个模型。模型名的格式是「provider · 模型」，例如「Codex · GPT-6.2-Sol」。每个 brain 各是一个 provider。

旁边的模式保持「Use brain default」即可，使用 brain 为该 provider 设置的默认模式。

![模型列表里的远端机器](images/install/14-pick-model.png)

### 2. 试一下

发一句：

```
看一下这个项目里面有什么东西
```

时间线里会出现类似 `remote-hand / hand_read` 的工具调用（前缀随所选 provider 略有不同，工具名都以 `hand_` 开头），路径是 **hand 上这个项目**的路径，说明一切正常：模型在 brain 上思考，文件在 hand 上读。

![远端会话读取本机项目](images/install/15-first-session.png)

> 截图里还有 `hand_bash`（在 hand 上运行命令），这需要把权限档切到「完全」，见下一节。默认的「受限」档会拒绝运行命令。

---

## 权限：受限和完全

每台远端机器都有一个「权限档」。在 hand 上打开 插件页 → Remote hand →「远端机器」，点进这台机器，往下滚到「权限设置」。

| 权限档 | 能做什么 | 适合 |
|---|---|---|
| **受限**（默认） | 文件工具和 `hand_view`（图片查看）只能访问已授权项目，**不能执行 shell 命令（`hand_bash`）**；`hand_paseo` 只允许 `provider ls` 和 `provider models`，拒绝 `run`、`send`、`ls`、`wait`、`logs`、`inspect`、`--mode` 和 `--env` | 看代码、改代码 |
| **完全** | 可以读写你能访问的所有文件、在 hand 上**运行任意 shell 命令（`hand_bash`）**，`hand_paseo` 允许上述八个子命令 | 需要跑测试、构建、git 操作 |

切到「完全」时会弹窗再确认一次。只对你信任的 brain 开启。两档的 `hand_paseo` 均不开放 `stop`。

同协议的两端支持 `hand_paseo` 和 `hand_view`；升级不会给已有会话添加新工具。`hand_view` 会将处理后的预览图或原图发到 brain 和模型服务商；原图可能保留元数据。

![远端机器详情页的权限设置](images/install/16-policy.png)

这个页面还能看到：

- **镜像会话**（镜像入口默认提供，使用时仍需为本次会话选镜像 provider）：与权限档相互独立，受限档也可以开启「允许镜像」，只是不能运行 `hand_bash`。hand 会为这台机器额外注册镜像 provider，让 agent 在 brain 上用原生工具读写和搜索项目文本文件，在权限允许时在 hand 上运行 git、构建、测试与 Paseo 命令，再把改动写回 hand（不触碰 git 暂存区）。
  - 开关「允许镜像」会重载插件，断开本机正在进行的远程会话；本机若同时是 brain，其他设备正在用的 hand 工具也会中断。
  - 默认起点目前为「镜像当前 workspace」（含未提交的修改）；「新建 worktree」待 Paseo 侧能力验证后再开放。会话的「镜像写回」面板可按轮查看模型状态、写回状态和成功应用的文件。
  - 在 brain 的「使用本机的设备」→「本机镜像」能查看、打开或确认移除本机副本。全局 EasyTier 配置在单独的「直连加速」页；连接详情仍显示各设备的回落状态。
  - 注意：镜像只支持 git 工作树，且意味着源码存放在 brain 的磁盘上（不是沙箱）；默认按 Git 忽略规则选材，未被忽略或已被跟踪的 `.env` 和密钥文件会同步到 brain；`hand_sync` 可显式纳入忽略的文本；撤销能停止后续传输，但不能保证删掉已经复制过去的内容；「brain 原生 Bash 只做只读命令」只是使用约定，插件无法强制。
  - 镜像运行中可追加消息；如果已经开始写回，消息会等写回结束再发送。请从 hand 操作镜像会话；brain 默认列表隐藏镜像会话，但仍可按 ID 访问。
- **已授权项目**：在某个项目里第一次用这台机器时，会自动加入列表；不想再授权时可以在这里撤销。
- **可用模型**：默认开启「允许全部模型」，brain 开放的模型都会出现在模型列表里。关掉后可以勾选只显示哪些模型；brain 之后新增的模型默认不勾选。

验证「完全」档是否生效：新建一个会话，让它运行 `hostname`。返回的应该是 **hand** 的机器名。

---

## 可选：直连加速

默认情况下，两台机器之间的数据经 Paseo 官方 relay 中转，开箱即用。如果想更快，可以开启直连：两台机器打通后点对点传输，打不通时自动回到 relay，不影响使用。

直连需要一个**会合节点**，帮两台机器互相找到对方。插件不提供公共会合节点，需要你**在一台有公网 IP 的 Linux 服务器（VPS）上自己部署**。在服务器上运行这一行即可，脚本跑完会打印要填的两个地址：

```bash
curl -fsSL https://raw.githubusercontent.com/DomenCai/paseo-remote-hand/main/deploy/rendezvous.sh | sudo bash
```

记得在云厂商的安全组里放行 `11010` 端口的 TCP 和 UDP。脚本做了什么、怎么卸载、怎么手动部署，见 [自建会合节点](direct.md#自建会合节点)。会合节点只帮两端建立连接，不转发业务数据，配置很低的 VPS 就够用。

部署好之后，**两台机器都要做：**

1. 打开 插件页 → Remote hand，切到「直连加速」标签。
2. 打开「启用直连加速」。
3. 在会合节点输入框里分别填入 `udp://你的服务器地址:11010` 和 `tcp://你的服务器地址:11010`，每填一个点一次「添加」。
4. 点「保存直连加速配置」右侧的「保存」。

两端都保存好配置后开始协商直连，首次会自动下载一个约 30 MB 的 EasyTier 组件，「EasyTier 组件」一栏会显示下载进度，完成后变成「已就绪」。大约 1 分钟后，hand 上这台远端机器的「传输方式」会从 relay 变成 **直连**。

![远端机器详情页显示直连](images/install/17-direct-connected.png)

如果下载很慢或失败，按页面上的提示，从官方链接手动下载 ZIP，再把文件路径粘贴进去点「导入」。技术细节见 [EasyTier 直连](direct.md)。

---

## 常见问题

### 安装时报 `spawn npm ENOENT`

Paseo 找不到 npm。处理方法：

1. 按[准备工作](#2-确认电脑上有-git-和-node)确认终端里能运行 `npm --version`；不能就先安装 Node。
2. **彻底退出 Paseo（`Cmd + Q`）再打开**，然后重新安装。
3. 如果 Node 是用 nvm、fnm、mise 之类的工具安装的，Paseo 有时仍然找不到。到 <https://nodejs.org> 下载官方安装包再装一份，然后按第 2 条再彻底退出并重新打开 Paseo。

`spawn git ENOENT` 同理，按准备工作安装 git。

### 安装时卡很久或报网络错误

安装要访问 GitHub 和 npm。网络不好时，开启代理后重试。

### 添加远端机器时提示配对码无效

配对码已经过期（超过 5 分钟）或者已经用过。回到 brain 重新「邀请设备」生成一个。

### 远端机器一直显示「断开」或「连接中」

- 确认 brain 开着机，Paseo 也在运行。
- 点进这台机器，看「最近错误」里的具体原因。
- 如果 brain 更换过 relay 地址，按页面提示在「更新 relay 地址」里粘贴新地址，不需要重新配对。

### 模型列表里没有远端机器或没有远端模型

- 刚添加或改名的机器要等插件重载完，几秒后再打开模型列表。
- 确认远端机器是「已连接」。
- 在 hand 上该机器页面的「可用模型」里，确认要用的模型已勾选或开启了「允许全部模型」。
- 到 brain 的「使用本机的设备」→「访问控制」，看看要用的 provider 是否已开放。
- 确认这个模型在 brain 本机的 Paseo 里能正常使用。

### 还是解决不了

在终端运行下面的命令，把输出发给维护者：

```bash
paseo plugin logs remote-hand
```

---

## 卸载

1. 在 hand 上：插件页 → Remote hand →「远端机器」→ 点进机器 → 页面底部「移除机器」→「移除」。这样也会撤销本机在 brain 上的访问权限。
2. 两台机器分别在插件页的 Remote hand 详情页右上角「···」里卸载，或者在终端运行：

   ```bash
   paseo plugin remove remote-hand
   ```

插件的设备身份会保留在本机，重新安装后不需要重新生成身份。
