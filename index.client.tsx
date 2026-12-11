import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MIRROR_V1_ENABLED } from "./shared/mirror-release";
import { ConnectedDevicesScreen } from "./client/connected-devices-screen";
import { DirectAccelerationSection } from "./client/direct-acceleration-section";
import { messages } from "./client/messages";
import { MirrorWritebacksPanel } from "./client/mirror-writebacks-panel";
import { RemoteMachinesScreen } from "./client/remote-machines-screen";
import { registerSessionConnectionPill } from "./client/session-connection-pill";

export default function contribute(client: PluginClientContext) {
  // 「远端机器」页同时包含交给 brain 用的 MCP 服务和 skill 勾选。
  const removeRemoteMachines = client.addSettingsScreen({
    id: "remote-machines",
    title: messages.message("screens.remoteMachines"),
    icon: "Server",
    Component: RemoteMachinesScreen,
  });
  const removeConnectedDevices = client.addSettingsScreen({
    id: "connected-devices",
    title: messages.message("screens.connectedDevices"),
    icon: "Laptop",
    Component: ConnectedDevicesScreen,
  });
  const removeDirectAcceleration = client.addSettingsScreen({
    id: "direct-acceleration",
    title: messages.message("screens.directAcceleration"),
    icon: "Zap",
    Component: DirectAccelerationSection,
  });
  // L4 接好本机查询并启用镜像能力后，才向宿主注册面板。
  const removeMirrorWritebacks = MIRROR_V1_ENABLED
    ? client.addAgentPanel({
        id: "mirror-writebacks",
        title: messages.message("panels.mirrorWritebacks"),
        icon: "RefreshCw",
        Component: MirrorWritebacksPanel,
      })
    : undefined;
  const removeConnectionPill = registerSessionConnectionPill(client);

  return () => {
    removeRemoteMachines();
    removeConnectedDevices();
    removeDirectAcceleration();
    removeMirrorWritebacks?.();
    removeConnectionPill();
  };
}
