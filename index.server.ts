import type { PluginServerContext } from "@getpaseo/plugin/server";
import { access, brains, devices, direct, easyTier, endpoint, handProviderId, tunnel } from "./shared/settings.ts";
import { BrainService } from "./server/brain.ts";
import { createBrainAgentService } from "./server/brain/index.ts";
import { resolvePaseoHome } from "./server/daemon-location.mjs";
import { easyTierSnapshots, importEasyTier } from "./server/direct/easytier-binary.ts";
import { HandService } from "./server/hand.ts";
import { createLocalDaemon } from "./server/local-daemon.ts";
import { createHandProvider } from "./server/provider/index.ts";
import { Snapshots } from "./server/snapshots.ts";
import { pluginStateDir, StateStore } from "./server/state.ts";

export default function contribute(server: PluginServerContext) {
  const paseoHome = resolvePaseoHome();
  const state = new StateStore(pluginStateDir(paseoHome));
  const local = createLocalDaemon(paseoHome);
  const agents = createBrainAgentService({ paseoHome, cancelAgent: local.cancelAgent });
  const accessPolicy = {
    get providers() { return state.current.access.providers; },
    get allowDeviceModes() { return state.current.access.allowDeviceModes; },
    get maxConcurrentPerDevice() { return brain.access().maxConcurrentPerDevice; },
  };
  const brain = new BrainService(state, Date.now, (deviceId, port) => {
    agents.attach({ deviceId, paseo: local.api, access: accessPolicy, port });
  }, agents.activeSessions);
  const unsubscribeSessions = agents.onActiveSessionsChange(() => brain.snapshots.changed());
  const hand = new HandService(state);
  const provider = createHandProvider({
    listBrains: () => hand.brains().map(({ brainId, allowedModels }) => ({ id: brainId, allowedModels, port: hand.port(brainId) })),
    subscribe: (listener) => hand.snapshots.subscribe(listener),
    readPolicy: async (brainId) => hand.readPolicy(brainId),
    authorizeProject: (brainId, cwd) => hand.authorizeProject(brainId, cwd),
  });
  const unregisterHook = agents.registerHook(server);
  // 每个 brain 一个 provider，名称即 brain 名称。provider 列表只在启动时读取，增删和改名 brain 后重载插件。
  for (const { brainId, name } of hand.brains()) server.registerProvider(provider.registration(brainId, name));
  let stopping = false;
  function reloadAfterReply() {
    setImmediate(() => void local.reloadSelf().catch(() => {
      if (!stopping) console.error("Could not reload Remote Hand after a brain change.");
    }));
  }

  // 0.17.3 会缓存此前为空的模型目录。只在某个 brain 的可见目录变化时刷新它的 provider。
  const visibleModels = new Map<string, string>();
  let refresh = Promise.resolve();
  const unsubscribeModels = hand.snapshots.subscribe(() => {
    for (const { brainId, models, allowedModels } of hand.brains()) {
      const current = JSON.stringify([models ?? [], allowedModels]);
      if (visibleModels.get(brainId) === current) continue;
      visibleModels.set(brainId, current);
      refresh = refresh.then(async () => {
        if (stopping || visibleModels.get(brainId) !== current) return;
        await (await local.api()).providers.refresh({ providers: [handProviderId(brainId)] });
      }).catch(() => { if (!stopping) console.error("Could not refresh a Remote Hand provider catalog."); });
    }
  });

  const directSnapshots = new Snapshots(() => state.current.direct);
  server.handle(direct.get, () => state.current.direct);
  server.handle(direct.watch, (_, context) => directSnapshots.watch(context));
  server.handle(direct.set, (input) => {
    if (JSON.stringify(input) === JSON.stringify(state.current.direct)) return null;
    state.update((current) => { current.direct = input; });
    brain.directSettingsChanged();
    hand.directSettingsChanged();
    directSnapshots.changed();
    return null;
  });

  server.handle(easyTier.watch, (_, context) => easyTierSnapshots(state.dir).watch(context));
  server.handle(easyTier.import, async ({ path }) => { await importEasyTier(state.dir, path); return null; });

  server.handle(endpoint.get, () => brain.endpoint());
  server.handle(endpoint.watch, (_, context) => brain.endpointSnapshots.watch(context));
  server.handle(endpoint.setRelay, async ({ relay }) => { await brain.setRelay(relay); return null; });
  server.handle(tunnel.get, () => brain.tunnel());
  server.handle(tunnel.watch, (_, context) => brain.tunnelSnapshots.watch(context));
  server.handle(tunnel.set, (input) => { brain.setTunnel(input); return null; });
  server.handle(devices.invite, ({ label }) => brain.invite(label));
  server.handle(devices.revoke, ({ deviceId }) => { brain.revoke(deviceId); return null; });
  server.handle(devices.watch, (_, context) => brain.snapshots.watch(context));
  server.handle(access.get, () => brain.access());
  server.handle(access.set, (input) => { brain.setAccess(input); return null; });

  server.handle(brains.preview, ({ pairingCode, tunnelPort }) => hand.preview(pairingCode, tunnelPort));
  server.handle(brains.add, async ({ pairingCode, name, acknowledgedRiskCodes, tunnelPort }) => {
    const added = await hand.add(pairingCode, name, acknowledgedRiskCodes, tunnelPort);
    reloadAfterReply();
    return added;
  });
  server.handle(brains.rename, ({ brainId, name }) => { hand.rename(brainId, name); reloadAfterReply(); return null; });
  server.handle(brains.remove, async ({ brainId }) => {
    const removed = await hand.remove(brainId);
    reloadAfterReply();
    return removed;
  });
  server.handle(brains.setAllowedModels, ({ brainId, allowedModels }) => {
    hand.setAllowedModels(brainId, allowedModels);
    return null;
  });
  server.handle(brains.setRelay, ({ brainId, relay }) => { hand.setRelay(brainId, relay); return null; });
  server.handle(brains.setTunnel, ({ brainId, port }) => { hand.setTunnel(brainId, port); return null; });
  server.handle(brains.setPolicy, ({ brainId, policy }) => { hand.setPolicy(brainId, policy); return null; });
  server.handle(brains.retryDirect, ({ brainId }) => { hand.retryDirect(brainId); return null; });
  server.handle(brains.revokeProject, ({ brainId, root }) => { hand.revokeProject(brainId, root); return null; });
  server.handle(brains.watch, (_, context) => hand.snapshots.watch(context));

  brain.start();
  hand.start();
  return async () => {
    stopping = true;
    unsubscribeModels();
    unsubscribeSessions();
    unregisterHook();
    await agents.close();
    await provider.dispose();
    hand.stop();
    brain.stop();
    await local.close();
  };
}
