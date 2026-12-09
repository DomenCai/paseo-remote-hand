import type {
  OwnedSubscription,
  PaseoAgent,
  PaseoAgentListResult,
} from "@getpaseo/client";
import {
  useAgent,
  useHosts,
  useSubscription,
  useTranslation,
  type PluginButtonIcon,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginHostProps,
  type PluginSubscriptionHandle,
  type PluginText,
} from "@getpaseo/plugin/client";
import * as pluginUi from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useReducer, useState, type ComponentType } from "react";
import {
  sessionConnectionWatch,
  type SessionConnectionSnapshot,
} from "../shared/session-connection";
import { isHandProviderId } from "../shared/settings";
import { messages } from "./messages";

export const CONNECTION_PILL_ID = "brain-connection-status";

export type VisibleConnectionStatus = "reconnecting" | "disconnected";

export interface ConnectionPillPresentation {
  readonly status: VisibleConnectionStatus;
  readonly brainName: string;
  readonly icon: "RefreshCw" | "AlertTriangle";
  readonly messageKey: "connectionPill.reconnecting" | "connectionPill.disconnected";
}

// Paseo >=0.20 才提供声明式 addComposerPillItem 与 ComposerPill；
// 本仓库 SDK 停留在 0.17.3，这里按运行期能力探测并用局部类型桥接。
interface ComposerPillProps {
  icon: PluginButtonIcon;
  label: string;
  title?: string;
  onPress(): void | Promise<void>;
}

interface ComposerPillItemProps extends PluginHostProps {
  workspaceId: string;
  agentId: string;
}

interface ComposerPillItemContribution {
  id: string;
  title: PluginText;
  Component: ComponentType<ComposerPillItemProps>;
}

type ClientWithComposerPillItem = PluginClientContext & {
  addComposerPillItem?: (contribution: ComposerPillItemContribution) => () => void;
};

type TrackedAgentSnapshot = Pick<
  PaseoAgent,
  "id" | "provider" | "workspaceId" | "status" | "archivedAt"
>;

interface TrackedAgentEntry {
  workspaceId: string;
  unsubscribe: PluginSubscriptionHandle | null;
  pill: PluginButtonRegistration<PluginText> | null;
  lastKey: string | null;
}

export function resolveConnectionPill(
  snapshot: SessionConnectionSnapshot | null,
): ConnectionPillPresentation | null {
  if (!snapshot || !snapshot.brainName) return null;
  if (snapshot.status === "reconnecting") {
    return {
      status: "reconnecting",
      brainName: snapshot.brainName,
      icon: "RefreshCw",
      messageKey: "connectionPill.reconnecting",
    };
  }
  if (snapshot.status === "disconnected") {
    return {
      status: "disconnected",
      brainName: snapshot.brainName,
      icon: "AlertTriangle",
      messageKey: "connectionPill.disconnected",
    };
  }
  return null;
}

export function shouldTrackAgent(
  agent: TrackedAgentSnapshot,
): agent is TrackedAgentSnapshot & { workspaceId: string } {
  return (
    isHandProviderId(agent.provider) &&
    typeof agent.workspaceId === "string" &&
    agent.workspaceId.length > 0 &&
    !agent.archivedAt &&
    agent.status !== "closed"
  );
}

function getComposerPillComponent(): ComponentType<ComposerPillProps> | null {
  const candidate = (pluginUi as Record<string, unknown>).ComposerPill;
  if (typeof candidate === "function" || (typeof candidate === "object" && candidate !== null)) {
    return candidate as ComponentType<ComposerPillProps>;
  }
  return null;
}

function createComposerPillItem(
  client: PluginClientContext,
  ComposerPill: ComponentType<ComposerPillProps>,
): ComponentType<ComposerPillItemProps> {
  const openRemoteMachines = () => {
    client.openSettings?.("remote-machines");
  };

  function RemoteSessionConnectionPill({
    agentId,
    hostId,
    retry,
  }: {
    agentId: string;
    hostId: string;
    retry: () => void;
  }) {
    const { t } = useTranslation(messages);
    const hostOnline = useHosts().some(
      (host) => host.serverId === hostId && host.status === "online",
    );
    const [snapshot, setSnapshot] = useState<SessionConnectionSnapshot | null>(null);
    const input = useMemo(() => ({ agentId }), [agentId]);

    const onSnapshot = useCallback(
      (next: SessionConnectionSnapshot) => {
        if (next.agentId !== agentId) return;
        setSnapshot(next);
      },
      [agentId],
    );

    const subscription = useSubscription(sessionConnectionWatch, input, onSnapshot);
    const terminated = subscription.status === "closed" || subscription.status === "error";
    useEffect(() => {
      // Healthy subscriptions resume through the SDK. A terminated one needs a new mount.
      if (!terminated || !hostOnline) return;
      const timer = setTimeout(retry, 2_000);
      return () => clearTimeout(timer);
    }, [terminated, hostOnline, retry]);

    if (terminated) return null;

    const presentation = resolveConnectionPill(snapshot);
    if (!presentation) return null;

    const label = t(presentation.messageKey, { name: presentation.brainName });
    return (
      <ComposerPill
        icon={presentation.icon}
        label={label}
        title={label}
        onPress={openRemoteMachines}
      />
    );
  }

  return function SessionConnectionPillItem({ agentId, host }: ComposerPillItemProps) {
    const provider = useAgent(agentId, (agent) => agent.provider);
    const [attempt, retry] = useReducer((previous: number) => previous + 1, 0);
    if (provider !== null && !isHandProviderId(provider)) return null;
    return (
      <RemoteSessionConnectionPill
        key={`${host.id}:${agentId}:${attempt}`}
        agentId={agentId}
        hostId={host.id}
        retry={retry}
      />
    );
  };
}

function startImperativeConnectionPills(client: PluginClientContext): () => void {
  if (typeof client.addComposerPill !== "function" || typeof client.subscribe !== "function") {
    return () => {};
  }

  let disposed = false;
  const tracked = new Map<string, TrackedAgentEntry>();
  let listSubscription: OwnedSubscription<PaseoAgentListResult> | null = null;
  let unsubscribeListSnapshot: (() => void) | null = null;

  const openRemoteMachines = () => {
    client.openSettings?.("remote-machines");
  };

  const removePill = (entry: TrackedAgentEntry) => {
    entry.pill?.remove();
    entry.pill = null;
    entry.lastKey = null;
  };

  const untrack = (agentId: string) => {
    const entry = tracked.get(agentId);
    if (!entry) return;
    tracked.delete(agentId);
    removePill(entry);
    entry.unsubscribe?.();
    entry.unsubscribe = null;
  };

  const syncAgent = (agent: TrackedAgentSnapshot) => {
    if (disposed) return;
    if (!shouldTrackAgent(agent)) {
      untrack(agent.id);
      return;
    }

    const existing = tracked.get(agent.id);
    if (existing) {
      if (existing.workspaceId === agent.workspaceId) return;
      untrack(agent.id);
    }

    const entry: TrackedAgentEntry = {
      workspaceId: agent.workspaceId,
      unsubscribe: null,
      pill: null,
      lastKey: null,
    };
    tracked.set(agent.id, entry);

    try {
      const handle = client.subscribe(
        sessionConnectionWatch,
        { agentId: agent.id },
        (snapshot) => {
          if (disposed || tracked.get(agent.id) !== entry) return;
          if (snapshot.agentId !== agent.id) return;

          const presentation = resolveConnectionPill(snapshot);
          if (!presentation) {
            removePill(entry);
            return;
          }

          const key = `${presentation.status}:${presentation.brainName}`;
          if (entry.pill && entry.lastKey === key) return;

          const text = messages.message(presentation.messageKey, { name: presentation.brainName });
          if (entry.pill) {
            entry.pill.update({
              title: text,
              label: text,
              icon: presentation.icon,
            });
          } else {
            entry.pill = client.addComposerPill({
              id: CONNECTION_PILL_ID,
              workspaceId: entry.workspaceId,
              agentId: agent.id,
              button: {
                title: text,
                label: text,
                icon: presentation.icon,
                behavior: {
                  kind: "action",
                  onPress: openRemoteMachines,
                },
              },
            });
          }
          entry.lastKey = key;
        },
        {
          onClosed: () => {
            if (tracked.get(agent.id) === entry) {
              tracked.delete(agent.id);
              removePill(entry);
              entry.unsubscribe = null;
            }
          },
        },
      );
      entry.unsubscribe = handle;
      void handle.ready.catch(() => {
        if (tracked.get(agent.id) === entry) {
          tracked.delete(agent.id);
          removePill(entry);
          entry.unsubscribe = null;
        }
      });
    } catch {
      tracked.delete(agent.id);
      removePill(entry);
    }
  };

  const applySnapshot = (
    entries: PaseoAgentListResult["entries"],
    isComplete: boolean,
  ) => {
    if (disposed) return;
    const activeIds = new Set<string>();
    for (const item of entries) {
      if (shouldTrackAgent(item.agent)) {
        activeIds.add(item.agent.id);
        syncAgent(item.agent);
      } else {
        untrack(item.agent.id);
      }
    }
    if (isComplete) {
      for (const agentId of [...tracked.keys()]) {
        if (!activeIds.has(agentId)) untrack(agentId);
      }
    }
  };

  const unsubscribeUpdates = client.paseo.agents.subscribe((update) => {
    if (disposed) return;
    if (update.kind === "remove") {
      untrack(update.agentId);
      return;
    }
    syncAgent(update.agent);
  });

  void client.paseo.agents
    .list({ scope: "active", page: { limit: 200 }, subscribe: {} })
    .then((listed) => {
      if (disposed) {
        void listed.subscription.release().catch(() => {});
        return;
      }
      listSubscription = listed.subscription;
      applySnapshot(listed.entries, !listed.pageInfo.hasMore);
      unsubscribeListSnapshot = listed.subscription.subscribe({
        snapshot: (next) => applySnapshot(next.entries, !next.pageInfo.hasMore),
        update: () => {},
      });
    })
    .catch(() => {});

  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribeUpdates();
    unsubscribeListSnapshot?.();
    unsubscribeListSnapshot = null;
    void listSubscription?.release().catch(() => {});
    listSubscription = null;
    for (const agentId of [...tracked.keys()]) {
      untrack(agentId);
    }
  };
}

export function registerSessionConnectionPill(client: PluginClientContext): () => void {
  const addComposerPillItem = (client as ClientWithComposerPillItem).addComposerPillItem;
  const ComposerPill = getComposerPillComponent();
  if (typeof addComposerPillItem === "function" && ComposerPill) {
    return addComposerPillItem({
      id: CONNECTION_PILL_ID,
      title: messages.message("connectionPill.title"),
      Component: createComposerPillItem(client, ComposerPill),
    });
  }
  return startImperativeConnectionPills(client);
}
