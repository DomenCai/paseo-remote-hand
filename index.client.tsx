import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ANNOUNCED_CAPABILITIES } from "./shared/capabilities";
import { ConnectedDevicesScreen } from "./client/connected-devices-screen";
import { messages } from "./client/messages";
import { MirrorWritebacksPanel } from "./client/mirror-writebacks-panel";
import { RemoteMachinesScreen } from "./client/remote-machines-screen";
import { registerSessionConnectionPill } from "./client/session-connection-pill";

export default function contribute(client: PluginClientContext) {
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
  // L4 接好本机查询并启用镜像能力后，才向宿主注册面板。
  const removeMirrorWritebacks = ANNOUNCED_CAPABILITIES.includes("mirror-v1")
    ? client.addAgentPanel?.({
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
    removeMirrorWritebacks?.();
    removeConnectionPill();
  };
}
