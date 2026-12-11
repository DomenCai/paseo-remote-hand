import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { z } from "zod";
import { handMcp, type McpServerRow } from "../shared/hand-capabilities";
import { errorMessage, messages } from "./messages";
import { ActionButton, type PluginTheme } from "./ui";

const HttpUrlSchema = z.url({ protocol: /^https?$/ });
const MAX_NAME_LENGTH = 64;

type HeaderRow = { id: number; name: string; value: string };
// keep：不提交该字段；set：提交新值；remove：提交 null 删除（仅 helper）。
type HelperMode = "keep" | "set" | "remove";

/**
 * 手动添加或编辑 MCP 服务。server 为 null 时是添加。
 *
 * 编辑语义（对应 handMcp.update）：
 * - 名称、URL 只在改动后提交；URL 快照已去掉查询参数，原样回传会丢掉它们。
 * - headers 一旦提交就整体替换，而快照里只有 header 名没有值，所以默认不提交；
 *   用户点「重新设置 headers」后必须重填全部值，保存时整体替换（列表为空即全部删除）。
 * - helper 命令不回显：保留 / 替换 / 删除（null）三选一。
 */
export function McpServerFormModal({
  server,
  theme,
  onClose,
}: {
  server: McpServerRow | null;
  theme: PluginTheme;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const addServer = useRpc(handMcp.add);
  const updateServer = useRpc(handMcp.update);
  const isEdit = server !== null;
  const nextRowId = useRef(0);
  const makeRow = useCallback(
    (name = ""): HeaderRow => ({ id: nextRowId.current++, name, value: "" }),
    [],
  );

  const [name, setName] = useState(server?.name ?? "");
  const [url, setUrl] = useState(server?.url ?? "");
  const [editHeaders, setEditHeaders] = useState(!isEdit);
  const [rows, setRows] = useState<HeaderRow[]>([]);
  const [helperMode, setHelperMode] = useState<HelperMode>(isEdit ? "keep" : "set");
  const [helper, setHelper] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const startHeaderReset = useCallback(() => {
    // 预填现有 header 名，值需重新填写。
    setRows((server?.auth.headerNames ?? []).map((headerName) => makeRow(headerName)));
    setEditHeaders(true);
  }, [makeRow, server]);

  const updateRow = useCallback((id: number, patch: Partial<Omit<HeaderRow, "id">>) => {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setError(null);
  }, []);

  /** 校验并组装 headers；出错时返回错误文案。 */
  const buildHeaders = useCallback((): Record<string, string> | string => {
    const headers: Record<string, string> = {};
    const seen = new Set<string>();
    for (const row of rows) {
      const headerName = row.name.trim();
      if (!headerName && !row.value) continue;
      if (!headerName) return t("mcpForm.headerNameRequired");
      if (!row.value) return t("mcpForm.headerValueRequired");
      const lower = headerName.toLowerCase();
      if (seen.has(lower)) return t("mcpForm.headerDuplicate", { name: headerName });
      seen.add(lower);
      headers[headerName] = row.value;
    }
    return headers;
  }, [rows, t]);

  const handleSubmit = useCallback(async () => {
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    if (!trimmedName || trimmedName.length > MAX_NAME_LENGTH) {
      setError(t("mcpForm.nameRequired"));
      return;
    }
    const urlChanged = !server || trimmedUrl !== server.url;
    if (urlChanged && !HttpUrlSchema.safeParse(trimmedUrl).success) {
      setError(t("mcpForm.urlInvalid"));
      return;
    }
    const headers = editHeaders ? buildHeaders() : undefined;
    if (typeof headers === "string") {
      setError(headers);
      return;
    }
    const trimmedHelper = helper.trim();
    if (isEdit && helperMode === "set" && !trimmedHelper) {
      setError(t("mcpForm.helperRequired"));
      return;
    }

    setError(null);
    setBusy(true);
    try {
      if (!server) {
        await addServer({
          name: trimmedName,
          url: trimmedUrl,
          headers: headers ?? {},
          ...(trimmedHelper ? { headersHelper: trimmedHelper } : {}),
        });
        toast.show(t("mcpForm.added", { name: trimmedName }), { variant: "success" });
      } else {
        await updateServer({
          id: server.id,
          ...(trimmedName !== server.name ? { name: trimmedName } : {}),
          ...(urlChanged ? { url: trimmedUrl } : {}),
          ...(headers ? { headers } : {}),
          ...(helperMode === "set" ? { headersHelper: trimmedHelper } : {}),
          ...(helperMode === "remove" ? { headersHelper: null } : {}),
        });
        toast.show(t("mcpForm.saved", { name: trimmedName }), { variant: "success" });
      }
      onClose();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }, [
    addServer,
    buildHeaders,
    editHeaders,
    helper,
    helperMode,
    isEdit,
    name,
    onClose,
    server,
    t,
    toast,
    updateServer,
    url,
  ]);

  const muted = theme.colors.foregroundMuted;
  const inputStyle = [
    styles.input,
    { color: theme.colors.foreground, backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
  ];
  const envNames = server
    ? [
        ...server.auth.envHeaderNames,
        ...(server.auth.bearerTokenEnvVar ? [`$${server.auth.bearerTokenEnvVar}`] : []),
      ]
    : [];

  return (
    <Modal
      title={server ? t("mcpForm.editTitle", { name: server.name }) : t("mcpForm.addTitle")}
      icon={<Icon name="Plug" size={18} color={theme.colors.foreground} />}
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <Modal.Content>
        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>{t("mcpForm.nameLabel")}</Text>
          <TextInput
            accessibilityLabel={t("mcpForm.nameLabel")}
            placeholder={t("mcpForm.namePlaceholder")}
            placeholderTextColor={muted}
            value={name}
            onChangeText={(value) => {
              setName(value);
              setError(null);
            }}
            maxLength={MAX_NAME_LENGTH}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            style={inputStyle}
          />
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>{t("mcpForm.urlLabel")}</Text>
          {server ? <Text style={[styles.hint, { color: muted }]}>{t("mcpForm.urlEditHint")}</Text> : null}
          <TextInput
            accessibilityLabel={t("mcpForm.urlLabel")}
            placeholder={t("mcpForm.urlPlaceholder")}
            placeholderTextColor={muted}
            value={url}
            onChangeText={(value) => {
              setUrl(value);
              setError(null);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={!busy}
            style={inputStyle}
          />
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>{t("mcpForm.headersLabel")}</Text>
          {editHeaders ? (
            <>
              <Text style={[styles.hint, { color: muted }]}>
                {server ? t("mcpForm.headersResetHint") : t("mcpForm.headersHint")}
              </Text>
              {rows.map((row, index) => (
                <View key={row.id} style={styles.headerRow}>
                  <TextInput
                    accessibilityLabel={t("mcpForm.headerName")}
                    placeholder={t("mcpForm.headerName")}
                    placeholderTextColor={muted}
                    value={row.name}
                    onChangeText={(value) => updateRow(row.id, { name: value })}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    style={[inputStyle, styles.headerName]}
                  />
                  <TextInput
                    accessibilityLabel={t("mcpForm.headerValue")}
                    placeholder={t("mcpForm.headerValue")}
                    placeholderTextColor={muted}
                    value={row.value}
                    onChangeText={(value) => updateRow(row.id, { value })}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    style={[inputStyle, styles.headerValue]}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("mcpForm.removeHeader", { index: index + 1 })}
                    disabled={busy}
                    onPress={() => setRows((current) => current.filter((item) => item.id !== row.id))}
                    style={({ pressed }) => [styles.iconButton, { opacity: pressed ? 0.6 : 1 }]}
                  >
                    <Icon name="X" size={16} color={muted} />
                  </Pressable>
                </View>
              ))}
              <View style={styles.inlineActions}>
                <ActionButton
                  label={t("mcpForm.addHeader")}
                  icon="Plus"
                  theme={theme}
                  compact
                  disabled={busy}
                  onPress={() => setRows((current) => [...current, makeRow()])}
                />
                {server ? (
                  <ActionButton
                    label={t("mcpForm.headersKeep")}
                    theme={theme}
                    compact
                    disabled={busy}
                    onPress={() => {
                      setRows([]);
                      setEditHeaders(false);
                      setError(null);
                    }}
                  />
                ) : null}
              </View>
            </>
          ) : (
            <>
              <Text style={[styles.hint, { color: muted }]}>
                {server && server.auth.headerNames.length > 0
                  ? t("mcpForm.headersKept", { names: server.auth.headerNames.join(", ") })
                  : t("mcpForm.headersNoneKept")}
              </Text>
              <View style={styles.inlineActions}>
                <ActionButton
                  label={t("mcpForm.headersReset")}
                  theme={theme}
                  compact
                  disabled={busy}
                  onPress={startHeaderReset}
                />
              </View>
            </>
          )}
          {envNames.length > 0 ? (
            <Text style={[styles.hint, { color: muted }]}>
              {t("mcpForm.envAuthNote", { names: envNames.join(", ") })}
            </Text>
          ) : null}
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>{t("mcpForm.helperLabel")}</Text>
          <Text style={[styles.hint, { color: muted }]}>{t("mcpForm.helperHint")}</Text>
          {helperMode === "set" ? (
            <>
              <TextInput
                accessibilityLabel={t("mcpForm.helperLabel")}
                placeholder={t("mcpForm.helperPlaceholder")}
                placeholderTextColor={muted}
                value={helper}
                onChangeText={(value) => {
                  setHelper(value);
                  setError(null);
                }}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy}
                style={[inputStyle, styles.mono]}
              />
              {server ? (
                <View style={styles.inlineActions}>
                  <ActionButton
                    label={t("mcpForm.helperKeep")}
                    theme={theme}
                    compact
                    disabled={busy}
                    onPress={() => {
                      setHelper("");
                      setHelperMode("keep");
                      setError(null);
                    }}
                  />
                </View>
              ) : null}
            </>
          ) : (
            <>
              <Text style={[styles.hint, { color: helperMode === "remove" ? theme.colors.statusWarning : muted }]}>
                {helperMode === "remove"
                  ? t("mcpForm.helperWillRemove")
                  : server?.auth.hasHelper
                    ? t("mcpForm.helperConfigured")
                    : t("mcpForm.helperNone")}
              </Text>
              <View style={styles.inlineActions}>
                <ActionButton
                  label={server?.auth.hasHelper ? t("mcpForm.helperReplace") : t("common.add")}
                  theme={theme}
                  compact
                  disabled={busy}
                  onPress={() => setHelperMode("set")}
                />
                {server?.auth.hasHelper && helperMode === "keep" ? (
                  <ActionButton
                    label={t("mcpForm.helperRemove")}
                    theme={theme}
                    variant="danger"
                    compact
                    disabled={busy}
                    onPress={() => setHelperMode("remove")}
                  />
                ) : null}
                {helperMode === "remove" ? (
                  <ActionButton
                    label={t("mcpForm.helperKeep")}
                    theme={theme}
                    compact
                    disabled={busy}
                    onPress={() => setHelperMode("keep")}
                  />
                ) : null}
              </View>
            </>
          )}
        </View>

        {error ? (
          <Text accessibilityRole="alert" style={[styles.hint, { color: theme.colors.statusDanger }]}>
            {error}
          </Text>
        ) : null}

        <View style={styles.modalActions}>
          <ActionButton label={t("common.cancel")} theme={theme} disabled={busy} onPress={onClose} />
          <ActionButton
            label={busy ? t("common.saving") : server ? t("common.save") : t("mcpForm.submitAdd")}
            theme={theme}
            variant="primary"
            disabled={busy}
            onPress={() => void handleSubmit()}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  field: {
    gap: 8,
  },
  label: {
    fontSize: 14,
    fontWeight: "500",
  },
  hint: {
    fontSize: 13,
    lineHeight: 18,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  mono: {
    fontFamily: "monospace",
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  headerName: {
    flex: 2,
    minWidth: 0,
  },
  headerValue: {
    flex: 3,
    minWidth: 0,
  },
  iconButton: {
    padding: 4,
  },
  inlineActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 10,
    marginTop: 4,
  },
});
