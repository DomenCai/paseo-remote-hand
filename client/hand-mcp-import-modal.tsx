import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  handMcp,
  MCP_IMPORT_SOURCES,
  type McpImportCandidate,
  type McpImportPreview,
  type McpImportSource,
  type McpServerRow,
} from "../shared/hand-capabilities";
import { errorMessage, messages } from "./messages";
import { ActionButton, CheckChip, InlineSwitch, NoticeBox, type PluginTheme } from "./ui";

type DuplicateAction = "skip" | "replace" | "add";
const DUPLICATE_ACTIONS: readonly DuplicateAction[] = ["skip", "replace", "add"];

/** 从 hand 上某个 agent 的配置导入 HTTP MCP 服务：选来源 → 预览 → 勾选 → 导入。 */
export function McpImportModal({
  servers,
  theme,
  onClose,
}: {
  servers: McpServerRow[];
  theme: PluginTheme;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const importPreview = useRpc(handMcp.importPreview);
  const importApply = useRpc(handMcp.importApply);
  const [source, setSource] = useState<McpImportSource | null>(null);
  const [preview, setPreview] = useState<McpImportPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 默认不勾选任何条目：导入可能复制写死的 header 值，交给用户逐项确认。
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  // 重复条目的处理方式，默认跳过。
  const [duplicateActions, setDuplicateActions] = useState<Readonly<Record<string, DuplicateAction>>>({});
  const requestRef = useRef(0);

  const loadPreview = useCallback(
    async (next: McpImportSource) => {
      const request = ++requestRef.current;
      setSource(next);
      setPreview(null);
      setSelected(new Set());
      setDuplicateActions({});
      setError(null);
      setLoading(true);
      try {
        const result = await importPreview({ source: next });
        if (request === requestRef.current) setPreview(result);
      } catch (err) {
        if (request === requestRef.current) setError(errorMessage(err));
      } finally {
        if (request === requestRef.current) setLoading(false);
      }
    },
    [importPreview],
  );

  const toggleCandidate = useCallback((key: string, on: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const chosen = preview?.candidates.filter((candidate) => candidate.importable && selected.has(candidate.key)) ?? [];
  const copiedSecrets = chosen.filter((candidate) => candidate.copiedSecretHeaders.length > 0);

  const handleApply = useCallback(async () => {
    if (!preview || chosen.length === 0) return;
    setApplying(true);
    setError(null);
    try {
      const result = await importApply({
        source: preview.source,
        items: chosen.map((candidate) => ({
          key: candidate.key,
          onDuplicate: candidate.duplicateOf ? duplicateActions[candidate.key] ?? "skip" : "skip",
        })),
      });
      toast.show(t("mcpImport.result", result), { variant: "success" });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setApplying(false);
    }
  }, [chosen, duplicateActions, importApply, onClose, preview, t, toast]);

  const busy = loading || applying;
  const muted = theme.colors.foregroundMuted;

  return (
    <Modal
      title={t("mcpImport.title")}
      icon={<Icon name="Download" size={18} color={theme.colors.foreground} />}
      open
      onOpenChange={(next) => {
        if (!next && !applying) onClose();
      }}
    >
      <Modal.Content>
        <Text style={[styles.hint, { color: muted }]}>{t("mcpImport.hint")}</Text>

        <View style={styles.block}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>{t("mcpImport.sourceLabel")}</Text>
          <View style={styles.chips}>
            {MCP_IMPORT_SOURCES.map((item) => (
              <CheckChip
                key={item}
                label={t(`mcpSource.${item}`)}
                selected={source === item}
                disabled={applying}
                onPress={() => void loadPreview(item)}
                theme={theme}
              />
            ))}
          </View>
        </View>

        {loading ? <Text style={[styles.hint, { color: muted }]}>{t("mcpImport.loading")}</Text> : null}

        {error ? <NoticeBox tone="danger" icon="AlertTriangle" items={[error]} theme={theme} /> : null}

        {preview ? (
          preview.file === null ? (
            <NoticeBox
              tone="muted"
              icon="Info"
              items={[t("mcpImport.notFound", { source: t(`mcpSource.${preview.source}`) })]}
              theme={theme}
            />
          ) : (
            <View style={styles.block}>
              <Text selectable style={[styles.mono, { color: muted }]}>
                {t("mcpImport.file", { path: preview.file })}
              </Text>
              {preview.error ? (
                <NoticeBox
                  tone="danger"
                  icon="AlertTriangle"
                  items={[t("mcpImport.parseError", { message: preview.error })]}
                  theme={theme}
                />
              ) : null}
              {!preview.error && preview.candidates.length === 0 ? (
                <Text style={[styles.hint, { color: muted }]}>{t("mcpImport.noCandidates")}</Text>
              ) : null}

              {copiedSecrets.length > 0 ? (
                <NoticeBox
                  tone="warning"
                  icon="KeyRound"
                  title={t("mcpImport.copiedSecretsTitle")}
                  items={copiedSecrets.map(
                    (candidate) => `${candidate.name}: ${candidate.copiedSecretHeaders.join(", ")}`,
                  )}
                  theme={theme}
                />
              ) : null}

              {preview.candidates.map((candidate) => (
                <CandidateRow
                  key={candidate.key}
                  candidate={candidate}
                  selected={selected.has(candidate.key)}
                  duplicateName={
                    candidate.duplicateOf
                      ? servers.find((server) => server.id === candidate.duplicateOf)?.name ?? candidate.duplicateOf
                      : null
                  }
                  duplicateAction={duplicateActions[candidate.key] ?? "skip"}
                  disabled={busy}
                  onToggle={(on) => toggleCandidate(candidate.key, on)}
                  onDuplicateAction={(action) =>
                    setDuplicateActions((current) => ({ ...current, [candidate.key]: action }))
                  }
                  theme={theme}
                />
              ))}
            </View>
          )
        ) : null}

        <View style={styles.modalActions}>
          <ActionButton label={t("common.cancel")} theme={theme} disabled={applying} onPress={onClose} />
          <ActionButton
            label={applying ? t("mcpImport.applying") : t("mcpImport.apply")}
            theme={theme}
            variant="primary"
            disabled={busy || chosen.length === 0}
            onPress={() => void handleApply()}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function CandidateRow({
  candidate,
  selected,
  duplicateName,
  duplicateAction,
  disabled,
  onToggle,
  onDuplicateAction,
  theme,
}: {
  candidate: McpImportCandidate;
  selected: boolean;
  duplicateName: string | null;
  duplicateAction: DuplicateAction;
  disabled: boolean;
  onToggle(on: boolean): void;
  onDuplicateAction(action: DuplicateAction): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const muted = theme.colors.foregroundMuted;
  const actionLabel: Record<DuplicateAction, string> = {
    skip: t("mcpImport.duplicateSkip"),
    replace: t("mcpImport.duplicateReplace"),
    add: t("mcpImport.duplicateAdd"),
  };

  return (
    <View
      style={[
        styles.candidate,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          opacity: candidate.importable ? 1 : 0.55,
        },
      ]}
    >
      <View style={styles.candidateTop}>
        <View style={styles.candidateMain}>
          <Text numberOfLines={1} style={[styles.candidateName, { color: theme.colors.foreground }]}>
            {candidate.name}
          </Text>
          <Text numberOfLines={1} style={[styles.mono, { color: muted }]}>
            {candidate.url ? `${candidate.transport} · ${candidate.url}` : candidate.transport}
          </Text>
        </View>
        <InlineSwitch
          accessibilityLabel={t("mcpImport.selectLabel", { name: candidate.name })}
          value={candidate.importable && selected}
          disabled={disabled || !candidate.importable}
          onValueChange={onToggle}
          theme={theme}
        />
      </View>

      {!candidate.importable ? (
        <Text style={[styles.hint, { color: muted }]}>
          {candidate.reason ? t(`mcpImport.reason.${candidate.reason}`) : t("common.unknown")}
        </Text>
      ) : null}

      {candidate.importable && candidate.copiedSecretHeaders.length > 0 ? (
        <Text style={[styles.hint, { color: theme.colors.statusWarning }]}>
          {t("mcpImport.copiedSecrets", { names: candidate.copiedSecretHeaders.join(", ") })}
        </Text>
      ) : null}

      {candidate.importable && duplicateName !== null ? (
        <View style={styles.block}>
          <Text style={[styles.hint, { color: theme.colors.statusWarning }]}>
            {t("mcpImport.duplicateOf", { name: duplicateName })}
          </Text>
          {candidate.changedFields ? (
            <Text style={[styles.hint, { color: muted }]}>
              {candidate.changedFields.length > 0
                ? t("mcpImport.changedFields", { fields: candidate.changedFields.join(", ") })
                : t("mcpImport.unchanged")}
            </Text>
          ) : null}
          <View style={styles.chips}>
            {DUPLICATE_ACTIONS.map((action) => (
              <CheckChip
                key={action}
                label={actionLabel[action]}
                selected={duplicateAction === action}
                disabled={disabled || !selected}
                onPress={() => onDuplicateAction(action)}
                theme={theme}
              />
            ))}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: {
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
  mono: {
    fontSize: 12,
    fontFamily: "monospace",
  },
  chips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  candidate: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
  },
  candidateTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  candidateMain: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  candidateName: {
    fontSize: 14,
    fontWeight: "500",
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 10,
    marginTop: 4,
  },
});
