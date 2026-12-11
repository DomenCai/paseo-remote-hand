import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, SettingsCard, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { handMcp, type McpServerRow } from "../shared/hand-capabilities";
import { McpImportModal } from "./hand-mcp-import-modal";
import { McpServerFormModal } from "./hand-mcp-form-modal";
import { errorMessage, formatTimestamp, messages } from "./messages";
import {
  ActionButton,
  CollapseToggle,
  ConfirmModal,
  EmptyStateCard,
  InlineSwitch,
  NoticeBox,
  StatusBadge,
  type PluginLayout,
  type PluginTheme,
} from "./ui";

type FormTarget = { mode: "add" } | { mode: "edit"; id: string };

export function McpSection({
  servers,
  restrictedBrains,
  theme,
  layout,
}: {
  servers: McpServerRow[];
  restrictedBrains: number;
  theme: PluginTheme;
  layout: PluginLayout;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const removeServer = useRpc(handMcp.remove);
  const [importOpen, setImportOpen] = useState(false);
  const [formTarget, setFormTarget] = useState<FormTarget | null>(null);
  const [removeTarget, setRemoveTarget] = useState<McpServerRow | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const editing =
    formTarget?.mode === "edit" ? servers.find((server) => server.id === formTarget.id) ?? null : null;

  // 编辑中的服务被删除（例如另一端操作）时关闭表单。
  useEffect(() => {
    if (formTarget?.mode === "edit" && !editing) setFormTarget(null);
  }, [editing, formTarget]);

  const handleRemove = useCallback(async () => {
    if (!removeTarget) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      await removeServer({ id: removeTarget.id });
      toast.show(t("mcp.removed", { name: removeTarget.name }), { variant: "success" });
      setRemoveTarget(null);
    } catch (err) {
      setRemoveError(errorMessage(err));
    } finally {
      setRemoving(false);
    }
  }, [removeServer, removeTarget, t, toast]);

  const enabledCount = servers.filter((server) => server.enabled).length;
  const actions = (
    <View style={styles.headerActions}>
      {collapsed ? null : (
      <>
      <ActionButton
        label={t("mcp.importButton")}
        icon="Download"
        theme={theme}
        compact
        onPress={() => setImportOpen(true)}
      />
      <ActionButton
        label={t("mcp.addButton")}
        icon="Plus"
        theme={theme}
        variant="primary"
        compact
        onPress={() => setFormTarget({ mode: "add" })}
      />
      </>
      )}
      <CollapseToggle
        collapsed={collapsed}
        onToggle={() => setCollapsed((value) => !value)}
        label={collapsed ? t("mcp.expand") : t("mcp.collapse")}
        theme={theme}
      />
    </View>
  );

  return (
    <>
      <SettingsSection
        title={
          servers.length > 0
            ? t("mcp.sectionTitleCount", { enabled: enabledCount, total: servers.length })
            : t("mcp.sectionTitle")
        }
        trailing={actions}
      >
        {collapsed ? null : (
        <>
        <Text style={[styles.intro, { color: theme.colors.foregroundMuted }]}>{t("mcp.intro")}</Text>

        {restrictedBrains > 0 ? (
          <NoticeBox
            tone="warning"
            icon="ShieldAlert"
            items={[t("mcp.restrictedNotice", { count: restrictedBrains })]}
            theme={theme}
          />
        ) : null}

        {servers.length === 0 ? (
          <EmptyStateCard
            icon="Plug"
            title={t("mcp.empty")}
            description={t("mcp.emptyDescription")}
            theme={theme}
            layout={layout}
          />
        ) : (
          <SettingsCard>
            {servers.map((server, index) => (
              <McpServerItem
                key={server.id}
                server={server}
                first={index === 0}
                theme={theme}
                layout={layout}
                onEdit={() => setFormTarget({ mode: "edit", id: server.id })}
                onRemove={() => {
                  setRemoveError(null);
                  setRemoveTarget(server);
                }}
              />
            ))}
          </SettingsCard>
        )}
        </>
        )}
      </SettingsSection>

      {importOpen ? (
        <McpImportModal servers={servers} theme={theme} onClose={() => setImportOpen(false)} />
      ) : null}

      {formTarget ? (
        <McpServerFormModal
          key={formTarget.mode === "edit" ? formTarget.id : "add"}
          server={editing}
          theme={theme}
          onClose={() => setFormTarget(null)}
        />
      ) : null}

      <ConfirmModal
        open={removeTarget !== null}
        title={t("mcp.removeTitle", { name: removeTarget?.name ?? "" })}
        body={t("mcp.removeBody")}
        confirmLabel={t("mcp.remove")}
        cancelLabel={t("common.cancel")}
        busy={removing}
        error={removeError}
        theme={theme}
        onConfirm={() => void handleRemove()}
        onClose={() => setRemoveTarget(null)}
      />
    </>
  );
}

function McpServerItem({
  server,
  first,
  theme,
  layout,
  onEdit,
  onRemove,
}: {
  server: McpServerRow;
  first: boolean;
  theme: PluginTheme;
  layout: PluginLayout;
  onEdit(): void;
  onRemove(): void;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const setEnabled = useRpc(handMcp.setEnabled);
  const setToolEnabled = useRpc(handMcp.setToolEnabled);
  const testServer = useRpc(handMcp.test);
  const [testing, setTesting] = useState(false);
  const [showTools, setShowTools] = useState(false);
  // 开关先行展示的值，快照更新或请求失败时丢弃。
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const [pendingTools, setPendingTools] = useState<Readonly<Record<string, boolean>>>({});
  // 请求进行中的开关先禁用，避免连点。
  const [enabling, setEnabling] = useState(false);
  const [toolsBusy, setToolsBusy] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => setPendingEnabled(null), [server.enabled]);
  useEffect(() => setPendingTools({}), [server.tools]);

  const updateFailed = useCallback(
    (err: unknown) => toast.error(t("mcp.updateFailed", { name: server.name, message: errorMessage(err) })),
    [server.name, t, toast],
  );

  const handleEnabled = useCallback(
    async (next: boolean) => {
      setPendingEnabled(next);
      setEnabling(true);
      try {
        await setEnabled({ id: server.id, enabled: next });
      } catch (err) {
        setPendingEnabled(null);
        updateFailed(err);
      } finally {
        setEnabling(false);
      }
    },
    [server.id, setEnabled, updateFailed],
  );

  const handleTool = useCallback(
    async (tool: string, next: boolean) => {
      setPendingTools((current) => ({ ...current, [tool]: next }));
      setToolsBusy((current) => new Set(current).add(tool));
      try {
        await setToolEnabled({ id: server.id, tool, enabled: next });
      } catch (err) {
        setPendingTools((current) => {
          const { [tool]: _dropped, ...rest } = current;
          return rest;
        });
        updateFailed(err);
      } finally {
        setToolsBusy((current) => {
          const rest = new Set(current);
          rest.delete(tool);
          return rest;
        });
      }
    },
    [server.id, setToolEnabled, updateFailed],
  );

  const handleTest = useCallback(async () => {
    setTesting(true);
    try {
      const result = await testServer({ id: server.id });
      if (result.ok) {
        toast.show(
          result.toolCount === undefined
            ? t("mcp.testOkNoCount", { name: server.name })
            : t("mcp.testOk", { name: server.name, count: result.toolCount }),
          { variant: "success" },
        );
      } else {
        toast.error(
          t("mcp.testFailed", { name: server.name, message: result.error ?? t("common.unknown") }),
        );
      }
    } catch (err) {
      toast.error(t("mcp.testFailed", { name: server.name, message: errorMessage(err) }));
    } finally {
      setTesting(false);
    }
  }, [server.id, server.name, t, testServer, toast]);

  const muted = theme.colors.foregroundMuted;
  const enabled = pendingEnabled ?? server.enabled;
  const tools = server.tools;
  const enabledToolCount = tools
    ? tools.filter((tool) => pendingTools[tool.name] ?? tool.enabled).length
    : 0;
  const { auth } = server;
  const authParts = [
    ...(auth.headerNames.length > 0 ? [t("mcp.authHeaders", { names: auth.headerNames.join(", ") })] : []),
    ...(auth.envHeaderNames.length > 0
      ? [t("mcp.authEnvHeaders", { names: auth.envHeaderNames.join(", ") })]
      : []),
    ...(auth.bearerTokenEnvVar ? [t("mcp.authBearerEnv", { name: auth.bearerTokenEnvVar })] : []),
    ...(auth.hasHelper ? [t("mcp.authHelper")] : []),
  ];
  const authText = authParts.length > 0 ? authParts.join(" · ") : t("mcp.authNone");
  const origin =
    server.origin.type === "imported"
      ? t("mcp.originImported", {
          source: t(`mcpSource.${server.origin.source}`),
          entry: server.origin.entryName,
          time: formatTimestamp(server.origin.at, locale),
        })
      : t("mcp.originManual", { time: formatTimestamp(server.origin.at, locale) });

  return (
    <View
      style={[
        styles.item,
        {
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: layout.compact ? 12 : 14,
          borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.itemTop}>
        <View style={styles.itemMain}>
          <Text numberOfLines={1} style={[styles.itemName, { color: theme.colors.foreground }]}>
            {server.name}
          </Text>
          <Text selectable numberOfLines={1} style={[styles.mono, { color: muted }]}>
            {server.url}
          </Text>
          <Text style={[styles.meta, { color: muted }]}>{authText}</Text>
          <Text style={[styles.meta, { color: muted }]}>{origin}</Text>
        </View>
        <InlineSwitch
          accessibilityLabel={t("mcp.enableLabel", { name: server.name })}
          value={enabled}
          disabled={enabling}
          onValueChange={(next) => void handleEnabled(next)}
          theme={theme}
        />
      </View>

      <View style={styles.testLine}>
        {server.lastTest ? (
          <StatusBadge
            label={
              server.lastTest.ok
                ? t("mcp.lastTestOk", { time: formatTimestamp(server.lastTest.at, locale) })
                : t("mcp.lastTestFailed", { time: formatTimestamp(server.lastTest.at, locale) })
            }
            tone={server.lastTest.ok ? "success" : "danger"}
            theme={theme}
          />
        ) : (
          <StatusBadge label={t("mcp.neverTested")} tone="muted" theme={theme} />
        )}
      </View>
      {server.lastTest && !server.lastTest.ok && server.lastTest.error ? (
        <Text selectable numberOfLines={3} style={[styles.meta, { color: theme.colors.statusDanger }]}>
          {server.lastTest.error}
        </Text>
      ) : null}

      <View style={styles.actions}>
        <ActionButton
          label={testing ? t("mcp.testing") : t("mcp.test")}
          icon="Activity"
          theme={theme}
          compact
          disabled={testing}
          onPress={() => void handleTest()}
        />
        <ActionButton label={t("mcp.edit")} icon="Pencil" theme={theme} compact onPress={onEdit} />
        <ActionButton label={t("mcp.remove")} icon="Trash2" theme={theme} variant="danger" compact onPress={onRemove} />
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showTools }}
          onPress={() => setShowTools((current) => !current)}
          style={({ pressed }) => [styles.toolsToggle, { opacity: pressed ? 0.7 : 1 }]}
        >
          <Text style={[styles.toolsToggleText, { color: muted }]}>
            {showTools
              ? t("mcp.hideTools")
              : tools
                ? t("mcp.tools", { enabled: enabledToolCount, total: tools.length })
                : t("mcp.toolsUntested")}
          </Text>
          <Icon name={showTools ? "ChevronUp" : "ChevronDown"} size={14} color={muted} />
        </Pressable>
      </View>

      {showTools ? (
        <View style={[styles.tools, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }]}>
          {tools === null ? (
            <Text style={[styles.meta, { color: muted }]}>{t("mcp.toolsUntestedHint")}</Text>
          ) : tools.length === 0 ? (
            <Text style={[styles.meta, { color: muted }]}>{t("mcp.toolsEmpty")}</Text>
          ) : (
            tools.map((tool) => (
              <View key={tool.name} style={styles.toolRow}>
                <View style={styles.itemMain}>
                  <Text numberOfLines={1} style={[styles.toolName, { color: theme.colors.foreground }]}>
                    {tool.name}
                  </Text>
                  {tool.description ? (
                    <Text numberOfLines={2} style={[styles.meta, { color: muted }]}>
                      {tool.description}
                    </Text>
                  ) : null}
                </View>
                <InlineSwitch
                  accessibilityLabel={t("mcp.toolToggleLabel", { name: tool.name })}
                  value={pendingTools[tool.name] ?? tool.enabled}
                  disabled={toolsBusy.has(tool.name)}
                  onValueChange={(next) => void handleTool(tool.name, next)}
                  theme={theme}
                />
              </View>
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  headerActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  intro: {
    fontSize: 13,
    lineHeight: 19,
  },
  item: {
    gap: 8,
  },
  itemTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  itemMain: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  itemName: {
    fontSize: 15,
    fontWeight: "500",
  },
  mono: {
    fontSize: 12,
    fontFamily: "monospace",
  },
  meta: {
    fontSize: 12,
    lineHeight: 17,
  },
  testLine: {
    flexDirection: "row",
    alignItems: "center",
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  toolsToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
    marginLeft: 4,
  },
  toolsToggleText: {
    fontSize: 12,
    fontWeight: "500",
  },
  tools: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 10,
  },
  toolRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  toolName: {
    fontSize: 13,
    fontWeight: "500",
    fontFamily: "monospace",
  },
});
