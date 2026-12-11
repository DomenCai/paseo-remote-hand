import {
  useSubscription,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MIRROR_V1_ENABLED } from "../shared/mirror-release";
import { brains, type Brain } from "../shared/settings";
import { AddBrainModal } from "./add-brain-modal";
import { BrainDetailView, brainStatusTone, DirectFallback, isDirectFallback } from "./brain-detail";
import { HandCapabilitiesSections } from "./hand-capabilities-screen";
import {
  brainStatusKey,
  messages,
  osIconName,
  osLabelKey,
  policyShortKey,
} from "./messages";
import {
  ActionButton,
  EmptyStateCard,
  NoticeBox,
  StatusBadge,
  TransportBadge,
} from "./ui";

const EMPTY_INPUT = {};

export function RemoteMachinesScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const [items, setItems] = useState<Brain[]>([]);
  const [hasSnapshot, setHasSnapshot] = useState(false);
  const [selectedBrainId, setSelectedBrainId] = useState<string | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);

  const onBrainsEvent = useCallback((next: Brain[]) => {
    setItems(next);
    setHasSnapshot(true);
  }, []);

  const subscription = useSubscription(brains.watch, EMPTY_INPUT, onBrainsEvent);

  const selectedBrain = selectedBrainId
    ? items.find((item) => item.brainId === selectedBrainId) ?? null
    : null;

  const handleBack = useCallback(() => setSelectedBrainId(null), []);
  const waitingForBrains = !hasSnapshot && subscription.status === "connecting";

  // 如果正在查看的机器已被移除，自动回到列表页。
  useEffect(() => {
    if (selectedBrainId && hasSnapshot && !selectedBrain) {
      setSelectedBrainId(null);
    }
  }, [hasSnapshot, selectedBrain, selectedBrainId]);

  if (selectedBrain) {
    return (
      <BrainDetailView
        key={selectedBrain.brainId}
        brain={selectedBrain}
        theme={theme}
        onBack={handleBack}
      />
    );
  }

  return (
    <View style={styles.root}>
      <SettingsSection
        title={t("remoteMachines.sectionTitle")}
        trailing={
          <ActionButton
            label={t("remoteMachines.addButton")}
            icon="Plus"
            theme={theme}
            variant="primary"
            compact
            onPress={() => setAddModalOpen(true)}
          />
        }
      >
        {subscription.status === "error" ? (
          <NoticeBox
            tone="danger"
            icon="AlertTriangle"
            items={[
              t("remoteMachines.subscriptionError", {
                message: subscription.error.message,
              }),
            ]}
            theme={theme}
          />
        ) : null}

        {subscription.status === "closed" ? (
          <NoticeBox
            tone="warning"
            icon="Info"
            items={[t("remoteMachines.subscriptionClosed")]}
            theme={theme}
          />
        ) : null}

        {waitingForBrains && (
          <SettingsCard>
            <SettingsRow label={t("remoteMachines.subscriptionConnecting")} />
          </SettingsCard>
        )}

        {!waitingForBrains && items.length === 0 && (
          <EmptyStateCard
            icon="Server"
            title={t("remoteMachines.emptyTitle")}
            description={t("remoteMachines.emptyDescription")}
            theme={theme}
            layout={layout}
            action={
              <ActionButton
                label={t("remoteMachines.addButton")}
                icon="Plus"
                theme={theme}
                variant="primary"
                onPress={() => setAddModalOpen(true)}
              />
            }
          />
        )}

        {!waitingForBrains && items.length > 0 && (
          <SettingsCard>
            {items.map((brain) => {
              const directFallback = isDirectFallback(brain);
              const metaText = [
                t(osLabelKey(brain.os)),
                t(policyShortKey(brain.policy)),
                ...(brain.allowMirror && MIRROR_V1_ENABLED
                  ? [t("remoteMachines.mirrorBadge")]
                  : []),
              ].join(" · ");
              const padH = layout.compact ? 14 : 16;
              const padV = layout.compact ? 12 : 14;

              return (
                <View key={brain.brainId}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={brain.name}
                    onPress={() => setSelectedBrainId(brain.brainId)}
                    style={({ pressed }) => [
                      styles.row,
                      {
                        paddingTop: padV,
                        paddingBottom: directFallback ? 8 : padV,
                        paddingHorizontal: padH,
                        opacity: pressed ? 0.75 : 1,
                      },
                    ]}
                  >
                    <View style={styles.rowLeading}>
                      <Icon
                        name={osIconName(brain.os)}
                        size={18}
                        color={theme.colors.foregroundMuted}
                      />
                    </View>
                    <View style={styles.rowMain}>
                      <View style={styles.rowTop}>
                        <Text
                          numberOfLines={1}
                          style={[styles.rowTitle, { color: theme.colors.foreground }]}
                        >
                          {brain.name}
                        </Text>
                        <StatusBadge
                          label={t(brainStatusKey(brain.status))}
                          tone={brainStatusTone(brain.status)}
                          theme={theme}
                        />
                      </View>
                      <View style={styles.rowMetaLine}>
                        <Text
                          numberOfLines={1}
                          style={[styles.rowMeta, { color: theme.colors.foregroundMuted }]}
                        >
                          {metaText}
                        </Text>
                        {brain.transport ? (
                          <TransportBadge
                            transport={brain.transport}
                            label={
                              brain.transport === "direct"
                                ? t("transport.direct")
                                : t("transport.relay")
                            }
                            theme={theme}
                          />
                        ) : null}
                      </View>
                      {!directFallback && brain.lastError ? (
                        <Text
                          numberOfLines={2}
                          style={[styles.rowError, { color: theme.colors.statusDanger }]}
                        >
                          {brain.lastError}
                        </Text>
                      ) : null}
                    </View>
                    <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
                  </Pressable>
                  {directFallback ? (
                    <View
                      style={[
                        styles.fallbackWrap,
                        {
                          paddingHorizontal: padH,
                          paddingBottom: layout.compact ? 12 : 14,
                        },
                      ]}
                    >
                      <DirectFallback brain={brain} theme={theme} compact />
                    </View>
                  ) : null}
                </View>
              );
            })}
          </SettingsCard>
        )}
      </SettingsSection>

      {/* skill 和 MCP 都是交给远端 brain 用的，放在机器列表下面。 */}
      <HandCapabilitiesSections theme={theme} layout={layout} />

      <AddBrainModal
        open={addModalOpen}
        theme={theme}
        onClose={() => setAddModalOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 4,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  rowLeading: {
    width: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "500",
    flexShrink: 1,
  },
  rowMetaLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  rowMeta: {
    fontSize: 13,
  },
  rowError: {
    fontSize: 12,
    lineHeight: 16,
  },
  fallbackWrap: {
    paddingTop: 2,
  },
});
