import {
  useRpc,
  useTranslation,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { z } from "zod";
import type { WritebackStatus } from "../shared/mirror";
import { writebacks } from "../shared/settings";
import {
  errorMessage,
  formatTimestamp,
  messages,
  writebackModelStateKey,
  writebackStatusKey,
  type WritebackModelState,
} from "./messages";
import { ActionButton, EmptyStateCard, NoticeBox, StatusBadge, type StatusTone } from "./ui";

export type WritebackTurn = z.output<typeof writebacks.list.output>["turns"][number];

export function modelStateTone(state: WritebackModelState): StatusTone {
  switch (state) {
    case "ended":
      return "success";
    case "active":
    case "unknown":
      return "warning";
  }
}

export function writebackStatusTone(status: WritebackStatus): StatusTone {
  switch (status) {
    case "written_back":
      return "success";
    case "pending":
      return "warning";
    case "conflict":
    case "failed":
      return "danger";
  }
}

// 翻页追加时按 turnId 去重；若同一轮次状态已更新，就地保留最新快照。
export function mergeWritebackTurns(
  existing: readonly WritebackTurn[],
  incoming: readonly WritebackTurn[],
): WritebackTurn[] {
  const merged = [...existing];
  const indexByTurnId = new Map<string, number>();
  merged.forEach((turn, index) => {
    indexByTurnId.set(turn.turnId, index);
  });
  for (const turn of incoming) {
    const existingIndex = indexByTurnId.get(turn.turnId);
    if (existingIndex === undefined) {
      indexByTurnId.set(turn.turnId, merged.length);
      merged.push(turn);
    } else {
      merged[existingIndex] = turn;
    }
  }
  return merged;
}

export function MirrorWritebacksPanel({
  params,
  theme,
  layout,
  revision,
}: PluginAgentPanelProps) {
  const { t, locale } = useTranslation(messages);
  const listWritebacks = useRpc(writebacks.list);
  const agentId = params.agentId;

  const [turns, setTurns] = useState<WritebackTurn[]>([]);
  const [expandedTurn, setExpandedTurn] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState<{ message: string; cursor?: string } | null>(null);

  const requestSeqRef = useRef(0);
  const prevAgentIdRef = useRef(agentId);

  const loadFirstPage = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    try {
      const page = await listWritebacks({ agentId });
      if (requestSeqRef.current !== seq) return;
      setTurns(page.turns);
      setNextCursor(page.nextCursor);
      setHasLoaded(true);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError({ message: errorMessage(err) });
    } finally {
      if (requestSeqRef.current === seq) setLoading(false);
    }
  }, [agentId, listWritebacks]);

  const loadNextPage = useCallback(async (cursor: string) => {
    if (loading || loadingMore) return;
    const seq = requestSeqRef.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await listWritebacks({ agentId, cursor });
      if (requestSeqRef.current !== seq) return;
      setTurns((current) => mergeWritebackTurns(current, page.turns));
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError({ message: errorMessage(err), cursor });
    } finally {
      if (requestSeqRef.current === seq) setLoadingMore(false);
    }
  }, [agentId, listWritebacks, loading, loadingMore]);

  useEffect(() => {
    if (prevAgentIdRef.current !== agentId) {
      prevAgentIdRef.current = agentId;
      setTurns([]);
      setExpandedTurn(null);
      setNextCursor(undefined);
      setHasLoaded(false);
      setError(null);
    }
    void loadFirstPage();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [agentId, loadFirstPage, revision]);

  const hasActiveOrPending = turns.some(
    (turn) => turn.modelState === "active" || turn.status === "pending",
  );
  const loadingFirstPage = !hasLoaded && loading;
  const isEmpty = hasLoaded && turns.length === 0 && !error;
  const pad = layout.compact ? 12 : 16;

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={[styles.root, { padding: pad }]}
    >
      <SettingsSection
        title={t("writebacks.title")}
        trailing={
          <ActionButton
            label={t("common.refresh")}
            icon="RefreshCw"
            theme={theme}
            variant="outline"
            compact
            disabled={loading || loadingMore}
            onPress={() => void loadFirstPage()}
          />
        }
      >
        {error ? (
          <NoticeBox
            tone="danger"
            icon="AlertTriangle"
            items={[t("writebacks.loadError", { message: error.message })]}
            theme={theme}
          >
            <View style={styles.noticeActions}>
              <ActionButton
                label={t("common.retry")}
                icon="RefreshCw"
                theme={theme}
                variant="outline"
                compact
                disabled={loading || loadingMore}
                onPress={() => {
                  if (error.cursor === undefined) void loadFirstPage();
                  else void loadNextPage(error.cursor);
                }}
              />
            </View>
          </NoticeBox>
        ) : null}

        {loadingFirstPage && (
          <SettingsCard>
            <SettingsRow label={t("writebacks.loading")} />
          </SettingsCard>
        )}

        {isEmpty && (
          <EmptyStateCard
            icon="RefreshCw"
            title={t("writebacks.emptyTitle")}
            description={t("writebacks.emptyDescription")}
            theme={theme}
            layout={layout}
          />
        )}

        {!loadingFirstPage && !isEmpty && (
          <View style={styles.list}>
            {hasActiveOrPending ? (
              <NoticeBox
                tone="warning"
                icon="Info"
                items={[t("writebacks.hint")]}
                theme={theme}
              />
            ) : null}

            {turns.map((turn) => {
              const endedPending = turn.modelState === "ended" && turn.status === "pending";
              const unknownModel = turn.modelState === "unknown";
              const files = turn.appliedFiles;
              const expanded = expandedTurn === turn.turnId;

              return (
                <View
                  key={turn.turnId}
                  style={[
                    styles.turnCard,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      padding: layout.compact ? 12 : 14,
                    },
                  ]}
                >
                  <View style={styles.turnHeader}>
                    <Text
                      selectable
                      numberOfLines={1}
                      style={[styles.turnId, { color: theme.colors.foreground }]}
                    >
                      {t("writebacks.turnLabel", { turnId: turn.turnId })}
                    </Text>
                    <Text style={[styles.turnTime, { color: theme.colors.foregroundMuted }]}>
                      {formatTimestamp(turn.at, locale)}
                    </Text>
                  </View>

                  <View style={styles.statusGrid}>
                    <View style={styles.statusItem}>
                      <Text style={[styles.statusLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("writebacks.modelStateLabel")}
                      </Text>
                      <StatusBadge
                        label={t(writebackModelStateKey(turn.modelState))}
                        tone={modelStateTone(turn.modelState)}
                        theme={theme}
                      />
                    </View>
                    <View style={styles.statusItem}>
                      <Text style={[styles.statusLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("writebacks.writebackStatusLabel")}
                      </Text>
                      <StatusBadge
                        label={t(writebackStatusKey(turn.status))}
                        tone={writebackStatusTone(turn.status)}
                        theme={theme}
                      />
                    </View>
                  </View>

                  {endedPending ? (
                    <View
                      style={[
                        styles.callout,
                        {
                          backgroundColor: theme.colors.surface2,
                          borderColor: theme.colors.statusWarning,
                        },
                      ]}
                    >
                      <Icon name="Info" size={14} color={theme.colors.statusWarning} />
                      <Text style={[styles.calloutText, { color: theme.colors.statusWarning }]}>
                        {t("writebacks.endedPendingCallout")}
                      </Text>
                    </View>
                  ) : null}

                  {unknownModel ? (
                    <View
                      style={[
                        styles.callout,
                        {
                          backgroundColor: theme.colors.surface2,
                          borderColor: theme.colors.statusWarning,
                        },
                      ]}
                    >
                      <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                      <Text style={[styles.calloutText, { color: theme.colors.statusWarning }]}>
                        {t("writebacks.unknownStateCallout")}
                      </Text>
                    </View>
                  ) : null}

                  {files && (files.total === 0 ? (
                    <Text style={[styles.fileText, { color: theme.colors.foregroundMuted }]}>
                      {t("writebacks.noWrittenFiles")}
                    </Text>
                  ) : (
                    <View style={styles.files}>
                      <View style={styles.fileAction}>
                        <ActionButton
                          label={t(expanded ? "writebacks.hideFiles" : "writebacks.showFiles", { count: files.total })}
                          icon={expanded ? "ChevronUp" : "ChevronDown"}
                          theme={theme}
                          variant="outline"
                          compact
                          onPress={() => setExpandedTurn(expanded ? null : turn.turnId)}
                        />
                      </View>
                      {expanded && (
                        <View style={styles.files}>
                          {files.paths.map((path) => (
                            <Text key={path} selectable style={[styles.fileText, { color: theme.colors.foreground }]}>
                              {path}
                            </Text>
                          ))}
                          {files.total > files.paths.length && (
                            <Text style={[styles.fileText, { color: theme.colors.foregroundMuted }]}>
                              {t("writebacks.truncatedFiles", { shown: files.paths.length, total: files.total })}
                            </Text>
                          )}
                        </View>
                      )}
                    </View>
                  ))}

                  {turn.message ? (
                    <Text
                      selectable
                      style={[
                        styles.message,
                        {
                          color: theme.colors.foregroundMuted,
                          backgroundColor: theme.colors.surface2,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      {turn.message}
                    </Text>
                  ) : null}
                </View>
              );
            })}

            {nextCursor ? (
              <View style={styles.footer}>
                <ActionButton
                  label={loadingMore ? t("writebacks.loadingMore") : t("writebacks.loadMore")}
                  theme={theme}
                  variant="outline"
                  disabled={loading || loadingMore}
                  onPress={() => void loadNextPage(nextCursor)}
                />
              </View>
            ) : null}
          </View>
        )}
      </SettingsSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  root: {
    gap: 12,
  },
  noticeActions: {
    flexDirection: "row",
    justifyContent: "flex-start",
    marginTop: 2,
  },
  list: {
    gap: 10,
  },
  turnCard: {
    borderWidth: 1,
    borderRadius: 10,
    gap: 10,
  },
  turnHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  turnId: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  turnTime: {
    fontSize: 12,
  },
  statusGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 16,
  },
  statusItem: {
    gap: 4,
  },
  statusLabel: {
    fontSize: 12,
  },
  callout: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  calloutText: {
    fontSize: 12,
    fontWeight: "500",
    flex: 1,
    lineHeight: 17,
  },
  message: {
    fontSize: 12,
    lineHeight: 17,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  files: { gap: 6 },
  fileAction: { alignItems: "flex-start" },
  fileText: { fontSize: 12, lineHeight: 17 },
  footer: {
    alignItems: "center",
    paddingTop: 4,
  },
});
