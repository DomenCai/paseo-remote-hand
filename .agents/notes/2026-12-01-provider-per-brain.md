# 每个 brain 一个 provider

原来 hand 只注册一个 `remote-hand` provider，所有 brain 的模型都放在里面，名称写成「brain 名 · provider · 模型」。接了多个 brain 后，模型选择里全是 Remote Hand，很难分清。现在每个 brain 注册一个 provider：`id` 为 `remote-hand-<brainId 前 12 位>`，`label` 为 brain 的显示名称，模型名只剩「provider · 模型」，模型 ID 为 `<provider>/<model>`。

## provider 列表只在插件启动时读取

Paseo 0.17.3 的 `registerProvider` 只把 provider 放进插件进程里的表，插件就绪时随 `ready` 消息一次性交给 daemon。之后没有 `providers.changed` 通知（只有 tunnel provider 有），也没有注销接口；启动后再注册的 provider 不会出现。依据：Paseo `packages/server/src/server/plugins/plugin-process.ts` 的 `registerProvider` 和 `ready` 消息。

所以添加、改名、移除 brain 后，插件在 RPC 回复后用本机 daemon 连接调用 `reloadPlugin("remote-hand")` 重载自己。重载会关闭本机所有 remote-hand provider 连接，正在进行的远程会话会断开。brain 和 hand 在同一个插件进程里，本机若同时是 brain，重载还会撤销本机的 hand MCP 租约，其他设备正在执行的 `hand_*` 工具会中断，下一次 prompt 时才重建。这是用户选的方案，界面在这三个操作处都有提示。没选的方案是只提示「重载后生效」，让用户自己去重载。

重载只能由插件自己发起：0.17.3 插件客户端拿到的 `PaseoApi` 没有插件管理接口，只有服务端用本机凭据建的 DaemonClient 有 `reloadPlugin`。所以在 RPC 回复后用 `setImmediate` 发起，不在 handler 里等待。重载请求失败只记日志，界面不会知道；那时用户可在插件页手动重载。

模型目录变化和 hand 端模型勾选变化不需要重载，只按 brain 刷新对应 provider 的目录。

## 旧会话不兼容

旧会话以 provider `remote-hand` 和 `<brainId>/<provider>/<model>` 持久化。改版后不再注册 `remote-hand`，这些会话无法续接。这是用户确认的取舍，没有保留兼容注册。

## brain 端排除 hand provider

同一台机器既是 brain 又是 hand 时，brain 的目录和 `agent.open.before` 钩子按 `isHandProviderId` 排除这些 provider，避免远程会话再转给别的 brain。
