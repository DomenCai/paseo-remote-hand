import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { localMirrors, type LocalMirror, type LocalMirrorKey } from "../shared/settings";
import { errorMessage, messages } from "./messages";
import { ActionButton, ConfirmModal, NoticeBox, type PluginTheme } from "./ui";

const keyOf = ({ deviceId, mirrorId, generation }: LocalMirror): LocalMirrorKey => ({ deviceId, mirrorId, generation });

export function LocalMirrorsSection({ theme, hostId }: { theme: PluginTheme; hostId: string }) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const list = useRpc(localMirrors.list);
  const open = useRpc(localMirrors.open);
  const remove = useRpc(localMirrors.remove);
  const query = useQuery({ queryKey: ["remote-hand", hostId, "local-mirrors"], queryFn: () => list({}) });
  const [target, setTarget] = useState<LocalMirror | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groups = new Map<string, LocalMirror[]>();
  for (const row of query.data ?? []) {
    const group = groups.get(row.deviceId);
    if (group) group.push(row);
    else groups.set(row.deviceId, [row]);
  }

  async function openFolder(row: LocalMirror) {
    setBusy(true);
    try {
      await open(keyOf(row));
      toast.show(t("localMirrors.openRequested"), { variant: "success" });
    }
    catch (err) {
      toast.show(t("localMirrors.openFailed", { message: errorMessage(err) }), { variant: "error" });
    } finally { setBusy(false); }
  }

  async function confirmRemove() {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await remove(keyOf(target));
      setTarget(null);
      toast.show(t("localMirrors.removed"), { variant: "success" });
      await query.refetch();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  return (
    <SettingsSection title={t("localMirrors.title")} trailing={
      <ActionButton label={t("common.refresh")} icon="RefreshCw" compact theme={theme}
        disabled={busy || query.isFetching} onPress={() => void query.refetch()} />
    }>
      <Text style={{ color: theme.colors.foregroundMuted }}>{t("localMirrors.description")}</Text>
      {query.isPending && <SettingsRow label={t("common.loading")} />}
      {query.isError && <NoticeBox theme={theme} tone="danger" icon="AlertTriangle" items={[
        t("localMirrors.loadFailed", { message: errorMessage(query.error) }),
      ]} />}
      {!query.isPending && !query.isError && groups.size === 0 && <SettingsRow label={t("localMirrors.empty")} />}
      {[...groups].map(([deviceId, rows]) => (
        <SettingsCard key={deviceId}>
          <SettingsRow label={rows[0].deviceName ?? t("localMirrors.unpairedDevice")} hint={deviceId} />
          {rows.map((row) => (
            <View key={row.mirrorId} style={[styles.row, { borderTopColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{row.project}</Text>
              <Text selectable style={{ color: theme.colors.foregroundMuted }}>{row.path}</Text>
              {!row.available && <Text style={{ color: theme.colors.statusWarning }}>{t("localMirrors.unavailable")}</Text>}
              <View style={styles.actions}>
                <ActionButton label={t("localMirrors.openFolder")} theme={theme} icon="FolderOpen" compact
                  disabled={busy || !row.available} onPress={() => void openFolder(row)} />
                <ActionButton label={t("localMirrors.remove")} theme={theme} icon="Trash2" compact
                  disabled={busy} onPress={() => { setError(null); setTarget(row); }} />
              </View>
            </View>
          ))}
        </SettingsCard>
      ))}
      <ConfirmModal open={target !== null} theme={theme} icon="Trash2" busy={busy} error={error}
        title={t("localMirrors.removeTitle", { project: target?.project ?? "" })}
        body={t("localMirrors.removeBody", { path: target?.path ?? "" })}
        confirmLabel={t("localMirrors.remove")} cancelLabel={t("common.cancel")}
        onConfirm={() => void confirmRemove()} onClose={() => setTarget(null)} />
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 14, paddingVertical: 12, gap: 7, borderTopWidth: StyleSheet.hairlineWidth },
  actions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
});
