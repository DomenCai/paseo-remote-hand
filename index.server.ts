import type { PluginServerContext } from "@getpaseo/plugin/server";
import { DEFAULT_ALLOW_MIRROR, MIRROR_V1_ENABLED } from "./shared/mirror-release.ts";
import { sessionConnectionWatch } from "./shared/session-connection.ts";
import { access, brains, devices, direct, easyTier, endpoint, handProviderId, isHandProviderId, localMirrors, mirrorProviderId, writebacks } from "./shared/settings.ts";
import { BrainService } from "./server/brain.ts";
import { createBrainAgentService } from "./server/brain/index.ts";
import { resolvePaseoHome } from "./server/daemon-location.mjs";
import { easyTierSnapshots, importEasyTier } from "./server/direct/easytier-binary.ts";
import { createCapabilities, blockedEndpoint } from "./server/hand-capabilities.ts";
import { HandService } from "./server/hand.ts";
import { createLocalDaemon, openLocalFolder } from "./server/local-daemon.ts";
import { createHandMirrorSessions } from "./server/mirror/session.ts";
import { createLocalMirrorRegistry } from "./server/mirror/sync/index.ts";
import { createHandProvider } from "./server/provider/index.ts";
import { Snapshots } from "./server/snapshots.ts";
import { pluginStateDir, StateStore } from "./server/state.ts";

export default function contribute(server: PluginServerContext) {
  const paseoHome = resolvePaseoHome();
  const state = new StateStore(pluginStateDir(paseoHome));
  const local = createLocalDaemon(paseoHome);
  const agents = createBrainAgentService({ paseoHome, cancelAgent: local.cancelAgent, subagents: local.subagents, projects: local.projects });
  const capabilities = createCapabilities(state, blockedEndpoint(paseoHome, agents.handMcpPort));
  capabilities.register(server);
  const localRegistry = createLocalMirrorRegistry(paseoHome);
  const accessPolicy = {
    get providers() { return state.current.access.providers; },
    get allowDeviceModes() { return state.current.access.allowDeviceModes; },
    get maxConcurrentPerDevice() { return brain.access().maxConcurrentPerDevice; },
  };
  const brain = new BrainService(state, Date.now, (deviceId, port) => {
    agents.attach({ deviceId, deviceName: state.current.devices[deviceId]?.name, paseo: local.api, access: accessPolicy, port });
  }, agents.activeSessions, agents.revokeDevice);
  const unsubscribeSessions = agents.onActiveSessionsChange(() => brain.snapshots.changed());
  const hand = new HandService(state);
  const mirrors = createHandMirrorSessions(state.dir, {
    read(brainId) {
      const record = state.current.brains[brainId];
      return record && { allowMirror: (record.allowMirror ?? DEFAULT_ALLOW_MIRROR) && !record.revoked, projects: record.projects.map(({ root }) => root) };
    },
    authorizeProject: (brainId, cwd) => hand.authorizeProject(brainId, cwd),
  });
  const provider = createHandProvider({
    listBrains: () => hand.brains().map(({ brainId, name, status, allowedModels }) => ({ id: brainId, name, status, allowedModels, port: hand.port(brainId) })),
    subscribe: (listener) => hand.snapshots.subscribe(listener),
    readPolicy: async (brainId) => hand.readPolicy(brainId),
    authorizeProject: (brainId, cwd) => hand.authorizeProject(brainId, cwd),
  }, { mirrors, paseo: local.api, capabilities });
  const unregisterHook = agents.registerHook(server);
  const archiveLifetime = new AbortController();
  const unregisterArchive = server.addHook("agent.archive.after", async ({ agent, archivedAt }) => {
    if (agent.parentAgentId || agent.background || (!isHandProviderId(agent.provider) || !agent.provider.endsWith("-mirror"))) return;
    // 标签关闭事件不作为依据；使用最新宿主状态确认仍是本次归档。
    await mirrors.archive(agent.id, (brainId) => hand.port(brainId), archiveLifetime.signal, async () => {
      const current = (await (await local.api()).agents.ref(agent.id).refresh())?.agent;
      return current?.archivedAt === archivedAt;
    }).catch((error: unknown) => {
      if (!archiveLifetime.signal.aborted) console.warn("Remote Hand kept an unconfirmed archived mirror.", error);
    });
  });

  // 每个 brain 一个 provider，名称即 brain 名称。provider 列表只在启动时读取，增删和改名 brain 后重载插件。
  const mirrorProviders = new Set<string>();
  for (const { brainId, name, allowMirror, status } of hand.brains()) {
    server.registerProvider(provider.registration(brainId, name));
    if (MIRROR_V1_ENABLED && allowMirror && status !== "revoked") {
      server.registerProvider(provider.registration(brainId, `${name} · 镜像`, "mirror"));
      mirrorProviders.add(brainId);
    }
  }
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
    capabilities.snapshots.changed();
    for (const { brainId, models, allowedModels } of hand.brains()) {
      const current = JSON.stringify([models ?? [], allowedModels]);
      if (visibleModels.get(brainId) === current) continue;
      visibleModels.set(brainId, current);
      refresh = refresh.then(async () => {
        if (stopping || visibleModels.get(brainId) !== current) return;
        const providers = [handProviderId(brainId)];
        if (mirrorProviders.has(brainId)) providers.push(mirrorProviderId(brainId));
        await (await local.api()).providers.refresh({ providers });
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
  server.handle(devices.invite, ({ label }) => brain.invite(label));
  server.handle(devices.revoke, ({ deviceId }) => { brain.revoke(deviceId); return null; });
  server.handle(devices.watch, (_, context) => brain.snapshots.watch(context));
  server.handle(localMirrors.list, async () => (await localRegistry.list()).map((row) => {
    const deviceName = state.current.devices[row.deviceId]?.name;
    return { ...row, ...(deviceName && { deviceName }) };
  }));
  server.handle(localMirrors.open, async (key) => { await openLocalFolder(await localRegistry.folder(key)); return null; });
  server.handle(localMirrors.remove, async (key, { paseo }) => {
    const { deviceId, mirrorId, generation } = key;
    await localRegistry.remove(key, (root) => agents.assertMirrorIdle(paseo, deviceId, { mirrorId, generation }, root));
    return null;
  });
  server.handle(access.get, () => brain.access());
  server.handle(access.set, (input) => { brain.setAccess(input); return null; });

  server.handle(brains.preview, ({ pairingCode }) => hand.preview(pairingCode));
  server.handle(brains.add, async ({ pairingCode, name, acknowledgedRiskCodes }) => {
    const added = await hand.add(pairingCode, name, acknowledgedRiskCodes);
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
  server.handle(brains.setMirror, ({ brainId, allowMirror, mirrorDefaultStart }) => {
    if (hand.setMirror(brainId, allowMirror, mirrorDefaultStart)) reloadAfterReply();
    return null;
  });
  server.handle(brains.setRelay, ({ brainId, relay }) => { hand.setRelay(brainId, relay); return null; });
  server.handle(brains.setPolicy, ({ brainId, policy }) => { hand.setPolicy(brainId, policy); return null; });
  server.handle(brains.retryDirect, ({ brainId }) => { hand.retryDirect(brainId); return null; });
  server.handle(brains.revokeProject, ({ brainId, root }) => { hand.revokeProject(brainId, root); return null; });
  server.handle(brains.watch, (_, context) => hand.snapshots.watch(context));
  server.handle(sessionConnectionWatch, ({ agentId }, context) => provider.watchConnection(agentId, context));
  server.handle(writebacks.list, ({ agentId, cursor }) => mirrors.list(agentId, cursor));

  brain.start();
  hand.start();
  return async () => {
    stopping = true;
    unsubscribeModels();
    unsubscribeSessions();
    unregisterHook();
    unregisterArchive();
    archiveLifetime.abort();
    await agents.close();
    await provider.dispose();
    capabilities.close();
    hand.stop();
    brain.stop();
    await local.close();
  };
}
