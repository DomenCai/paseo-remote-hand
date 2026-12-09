# SSH 反向隧道传输（可选，与 relay 并存）

在企业内网或受限网络环境中，如果 brain 已经可以通过 SSH 访问 hand（开发机），但不想让业务流量经过公网 `relay.paseo.sh:443`，也不想单独部署带 TLS 证书的自建 relay，可以启用可选的 **本地回环隧道入口**，配合由 brain 主动发起的 `ssh -R` 反向端口转发完成端到端通信。

该能力作为独立传输通道扩展，**不会覆盖或关闭原有的 `relay` 配置**：
- Brain 侧的 `tunnel` 监听仅绑定 `127.0.0.1:<port>`（路径 `/remote-hand/tunnel`），与 `endpoint.relay` 互不干扰；
- Hand 侧按每个 brain 独立配置 `tunnelPort`（默认 `null`），设为端口即走 SSH 隧道，设为 `null` 即刻切回原 `relay`；
- 所有隧道连接照常经过 `protectedPeer` 完成 **Noise 端到端加密**与 **Ed25519 设备签名认证**，并校验 `serverId`。

## 配置步骤

以下命令均在各自的插件目录中运行（Node >= 20.19）：

### 1. 在 Brain 开启本地回环隧道监听

```sh
node dev/rpc.mjs tunnel.set '{"enabled":true,"port":16868}'
node dev/rpc.mjs tunnel.get
```

### 2. 从 Brain 发起 SSH 反向隧道到 Hand

```sh
ssh -N \
  -o BatchMode=yes \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=15 \
  -o ServerAliveCountMax=3 \
  -R 127.0.0.1:16868:127.0.0.1:16868 \
  <hand-host>
```

> 多台 hand 可以各自建一条 `-R 127.0.0.1:16868:127.0.0.1:16868`，共用 brain 本机同一个 `127.0.0.1:16868` 端口。日常建议配合 macOS `launchd`、Linux `systemd` 或 `autossh` 做断线重连。

### 3. 在 Hand 启用隧道

- **已有配对的 brain**（无需重新配对，保留原 `relay` 地址）：

  ```sh
  node dev/rpc.mjs brains.set-tunnel '{"brainId":"<brainId>","port":16868}'
  ```

  要切回原 `relay`，将 `port` 设为 `null` 即可：

  ```sh
  node dev/rpc.mjs brains.set-tunnel '{"brainId":"<brainId>","port":null}'
  ```

- **纯内网首次配对**（不依赖外部 relay）：

  在 brain 上运行 `node dev/rpc.mjs devices.invite '{"label":"devbox"}'` 生成配对码，在 hand 上预览和添加时传入 `tunnelPort`：

  ```sh
  printf '%s' "$pairing_code" | node -e 'console.log(JSON.stringify({pairingCode:require("node:fs").readFileSync(0,"utf8"),tunnelPort:16868}))' | node dev/rpc.mjs brains.preview -
  printf '%s' "$pairing_code" | node -e 'console.log(JSON.stringify({pairingCode:require("node:fs").readFileSync(0,"utf8"),name:"My brain",acknowledgedRiskCodes:[],tunnelPort:16868}))' | node dev/rpc.mjs brains.add -
  ```

### 4. 验证

在 hand 运行 `node dev/watch.mjs brains.watch --once`，对应 brain 的 `status` 为 `"connected"`、`transport` 为 `"tunnel"` 即可。
