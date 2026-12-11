import {
  useRpc,
  useSubscription,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  handCapabilities,
  handSkills,
  type HandCapabilitiesSnapshot,
  type SkillEntry,
  type SkillIssue,
} from "../shared/hand-capabilities";
import { McpSection } from "./hand-mcp-section";
import { errorMessage, formatTimestamp, messages } from "./messages";
import {
  ActionButton,
  EmptyStateCard,
  InlineSwitch,
  NoticeBox,
  TagBadge,
  type PluginLayout,
  type PluginTheme,
} from "./ui";

const EMPTY_INPUT = {};

/** 设置首个 tab：本机 skill 勾选与 MCP 服务。界面只反映服务端快照，默认值由服务端决定。 */
export function HandCapabilitiesScreen({ theme, layout }: PluginSurfaceProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const rescan = useRpc(handCapabilities.rescan);
  const [snapshot, setSnapshot] = useState<HandCapabilitiesSnapshot | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const subscription = useSubscription(handCapabilities.watch, EMPTY_INPUT, setSnapshot);

  const handleRescan = useCallback(async () => {
    setRescanning(true);
    try {
      await rescan({});
      toast.show(t("handCaps.rescanned"), { variant: "success" });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRescanning(false);
    }
  }, [rescan, t, toast]);

  const introItems = snapshot
    ? [t("handCaps.intro"), t("handCaps.scannedAt", { time: formatTimestamp(snapshot.scannedAt, locale) })]
    : [t("handCaps.intro")];

  return (
    <View style={styles.root}>
      <SettingsSection
        title={t("handCaps.title")}
        trailing={
          <ActionButton
            label={rescanning ? t("handCaps.rescanning") : t("handCaps.rescan")}
            icon="RefreshCw"
            theme={theme}
            compact
            disabled={rescanning || !snapshot}
            onPress={() => void handleRescan()}
          />
        }
      >
        <NoticeBox tone="muted" icon="Info" items={introItems} theme={theme} />

        {subscription.status === "error" ? (
          <NoticeBox
            tone="danger"
            icon="AlertTriangle"
            items={[t("handCaps.watchError", { message: subscription.error.message })]}
            theme={theme}
          />
        ) : null}
        {subscription.status === "closed" ? (
          <NoticeBox tone="warning" icon="Info" items={[t("handCaps.watchClosed")]} theme={theme} />
        ) : null}
        {!snapshot && subscription.status === "connecting" ? (
          <SettingsCard>
            <SettingsRow label={t("handCaps.connecting")} />
          </SettingsCard>
        ) : null}
      </SettingsSection>

      {snapshot ? (
        <>
          <SkillsSection
            skills={snapshot.skills}
            issues={snapshot.skillIssues}
            theme={theme}
            layout={layout}
          />
          <McpSection
            servers={snapshot.mcpServers}
            restrictedBrains={snapshot.restrictedBrains}
            theme={theme}
            layout={layout}
          />
        </>
      ) : null}
    </View>
  );
}

// ---------- Skills ----------

function matchesQuery(skill: SkillEntry, query: string): boolean {
  if (!query) return true;
  return skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query);
}

function uniqueSources(skill: SkillEntry): string[] {
  return [...new Set(skill.sources.map((entry) => entry.source))];
}

function SkillsSection({
  skills,
  issues,
  theme,
  layout,
}: {
  skills: SkillEntry[];
  issues: SkillIssue[];
  theme: PluginTheme;
  layout: PluginLayout;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const setSelected = useRpc(handSkills.set);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  // 提交中的勾选，先行展示；新快照到达后以服务端为准。
  const [pending, setPending] = useState<ReadonlySet<string> | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  // 提交期间到达的快照可能已含本次结果，记下来，提交成功后据此放弃先行值。
  const snapshotDuringSaveRef = useRef(false);

  useEffect(() => {
    if (savingRef.current) snapshotDuringSaveRef.current = true;
    else setPending(null);
  }, [skills]);

  // 按名称排序，让同名冲突的副本挨在一起。
  const sorted = useMemo(
    () => [...skills].sort((a, b) => a.name.localeCompare(b.name) || a.realPath.localeCompare(b.realPath)),
    [skills],
  );
  const byName = useMemo(() => {
    const map = new Map<string, SkillEntry[]>();
    for (const skill of skills) {
      const group = map.get(skill.name);
      if (group) group.push(skill);
      else map.set(skill.name, [skill]);
    }
    return map;
  }, [skills]);
  const selected = useMemo(
    () => pending ?? new Set(skills.filter((skill) => skill.selected).map((skill) => skill.id)),
    [pending, skills],
  );

  const normalizedQuery = query.trim().toLowerCase();
  const visible = useMemo(
    () => sorted.filter((skill) => matchesQuery(skill, normalizedQuery)),
    [normalizedQuery, sorted],
  );

  const commit = useCallback(
    async (next: ReadonlySet<string>) => {
      setPending(next);
      savingRef.current = true;
      snapshotDuringSaveRef.current = false;
      setSaving(true);
      try {
        await setSelected({ selected: skills.filter((skill) => next.has(skill.id)).map((skill) => skill.id) });
        if (snapshotDuringSaveRef.current) setPending(null);
      } catch (err) {
        setPending(null);
        toast.error(t("skills.saveFailed", { message: errorMessage(err) }));
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [setSelected, skills, t, toast],
  );

  // 同名冲突互斥：勾选一份时，先去掉同名的其他份再提交。
  const handleToggle = useCallback(
    (skill: SkillEntry, on: boolean) => {
      const next = new Set(selected);
      if (on) {
        for (const other of byName.get(skill.name) ?? []) {
          if (other.id !== skill.id) next.delete(other.id);
        }
        next.add(skill.id);
      } else {
        next.delete(skill.id);
      }
      void commit(next);
    },
    [byName, commit, selected],
  );

  // 「全选」只作用于当前筛选结果，规则：
  // - 不自动勾选 brain 自带（paseoManaged）的条目；
  // - 同名组里已有一份被选（不论是否在筛选结果里）时保持原样；
  // - 否则在同名组的非 brain 自带条目中，只剩一份时选它；多份内容不同时整组跳过并提示，
  //   由用户自己决定用哪一份，不替用户猜。
  const handleSelectAll = useCallback(() => {
    const next = new Set(selected);
    const visibleIds = new Set(visible.map((skill) => skill.id));
    const skipped: string[] = [];
    for (const name of new Set(visible.map((skill) => skill.name))) {
      const group = byName.get(name) ?? [];
      if (group.some((skill) => next.has(skill.id))) continue;
      const candidates = group.filter((skill) => !skill.paseoManaged);
      if (candidates.length > 1) {
        skipped.push(name);
        continue;
      }
      const only = candidates[0];
      if (only && visibleIds.has(only.id)) next.add(only.id);
    }
    if (skipped.length > 0) {
      toast.show(t("skills.selectAllSkipped", { names: skipped.join(", ") }), { variant: "info" });
    }
    if (next.size !== selected.size) void commit(next);
  }, [byName, commit, selected, t, toast, visible]);

  // 「清空」同样只作用于当前筛选结果。
  const handleClear = useCallback(() => {
    const next = new Set(selected);
    for (const skill of visible) next.delete(skill.id);
    if (next.size !== selected.size) void commit(next);
  }, [commit, selected, visible]);

  const toggleExpanded = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const filtering = normalizedQuery.length > 0;
  const padH = layout.compact ? 14 : 16;
  const padV = layout.compact ? 10 : 12;

  return (
    <SettingsSection title={t("skills.sectionTitle")}>
      {skills.length === 0 ? (
        <EmptyStateCard
          icon="BookOpen"
          title={t("skills.empty")}
          description={t("skills.emptyDescription")}
          theme={theme}
          layout={layout}
        />
      ) : (
        <SettingsCard>
          <View style={[styles.toolbar, { paddingHorizontal: padH, paddingVertical: padV }]}>
            <TextInput
              accessibilityLabel={t("skills.searchLabel")}
              placeholder={t("skills.searchPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              value={query}
              onChangeText={setQuery}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <View style={styles.toolbarRow}>
              <Text style={[styles.count, { color: theme.colors.foregroundMuted }]}>
                {t("skills.count", { selected: selected.size, total: skills.length })}
              </Text>
              <View style={styles.toolbarActions}>
                <ActionButton
                  label={filtering ? t("skills.selectMatches") : t("skills.selectAll")}
                  theme={theme}
                  compact
                  disabled={saving || visible.length === 0}
                  onPress={handleSelectAll}
                />
                <ActionButton
                  label={filtering ? t("skills.clearMatches") : t("skills.clear")}
                  theme={theme}
                  compact
                  disabled={saving || !visible.some((skill) => selected.has(skill.id))}
                  onPress={handleClear}
                />
              </View>
            </View>
          </View>

          {visible.length === 0 ? (
            <SettingsRow label={t("skills.noMatches", { query: query.trim() })} />
          ) : (
            visible.map((skill) => (
              <SkillRow
                key={skill.id}
                skill={skill}
                selected={selected.has(skill.id)}
                disabled={saving}
                expanded={expanded.has(skill.id)}
                onToggle={(on) => handleToggle(skill, on)}
                onToggleExpanded={() => toggleExpanded(skill.id)}
                theme={theme}
                padH={padH}
                padV={padV}
              />
            ))
          )}
        </SettingsCard>
      )}

      {issues.length > 0 ? <SkillIssuesBox issues={issues} theme={theme} /> : null}
    </SettingsSection>
  );
}

function SkillRow({
  skill,
  selected,
  disabled,
  expanded,
  onToggle,
  onToggleExpanded,
  theme,
  padH,
  padV,
}: {
  skill: SkillEntry;
  selected: boolean;
  disabled: boolean;
  expanded: boolean;
  onToggle(on: boolean): void;
  onToggleExpanded(): void;
  theme: PluginTheme;
  padH: number;
  padV: number;
}) {
  const { t, locale } = useTranslation(messages);
  const muted = theme.colors.foregroundMuted;

  return (
    <View
      style={[
        styles.skillRow,
        { paddingHorizontal: padH, paddingVertical: padV, borderTopColor: theme.colors.border },
      ]}
    >
      <View style={styles.skillTop}>
        <View style={styles.skillMain}>
          <View style={styles.skillTitleLine}>
            <Text numberOfLines={1} style={[styles.skillName, { color: theme.colors.foreground }]}>
              {skill.name}
            </Text>
            {uniqueSources(skill).map((source) => (
              <TagBadge key={source} label={source} theme={theme} />
            ))}
            {skill.hasScripts ? (
              <TagBadge label={t("skills.needsShell")} icon="Terminal" tone="warning" theme={theme} />
            ) : null}
            {skill.paseoManaged ? (
              <TagBadge label={t("skills.paseoManaged")} icon="Package" theme={theme} />
            ) : null}
            {skill.conflict ? (
              <TagBadge label={t("skills.conflict")} icon="AlertTriangle" tone="danger" theme={theme} />
            ) : null}
          </View>
          {skill.description ? (
            <Text numberOfLines={1} style={[styles.skillDescription, { color: muted }]}>
              {skill.description}
            </Text>
          ) : null}
          {skill.conflict ? (
            <Text style={[styles.skillConflict, { color: theme.colors.statusDanger }]}>
              {t("skills.conflictHint", { name: skill.name })}
            </Text>
          ) : null}
        </View>
        <View style={styles.skillControls}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={onToggleExpanded}
            style={({ pressed }) => [styles.detailsToggle, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={[styles.detailsToggleText, { color: muted }]}>
              {expanded ? t("skills.hideDetails") : t("skills.showDetails")}
            </Text>
            <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={14} color={muted} />
          </Pressable>
          <InlineSwitch
            accessibilityLabel={t("skills.toggleLabel", { name: skill.name })}
            value={selected}
            disabled={disabled}
            onValueChange={onToggle}
            theme={theme}
          />
        </View>
      </View>

      {expanded ? (
        <View style={[styles.details, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }]}>
          <Text selectable style={[styles.detailText, { color: theme.colors.foreground }]}>
            {t("skills.realPath", { path: skill.realPath })}
          </Text>
          <Text style={[styles.detailText, { color: muted }]}>
            {t("skills.modifiedAt", { time: formatTimestamp(skill.modifiedAt, locale) })}
          </Text>
          <Text style={[styles.detailHeading, { color: muted }]}>{t("skills.entries")}</Text>
          {skill.sources.map((entry) => (
            <Text key={`${entry.source}:${entry.path}`} selectable style={[styles.detailMono, { color: muted }]}>
              {entry.source} · {entry.path}
            </Text>
          ))}
          {skill.conflict ? (
            <>
              <Text style={[styles.detailHeading, { color: muted }]}>{t("skills.differingFiles")}</Text>
              {skill.differingFiles && skill.differingFiles.length > 0 ? (
                skill.differingFiles.map((file) => (
                  <Text key={file} selectable style={[styles.detailMono, { color: theme.colors.foreground }]}>
                    {file}
                  </Text>
                ))
              ) : (
                <Text style={[styles.detailText, { color: muted }]}>{t("skills.differingFilesUnknown")}</Text>
              )}
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function SkillIssuesBox({ issues, theme }: { issues: SkillIssue[]; theme: PluginTheme }) {
  const { t } = useTranslation(messages);
  const items = issues.map((issue) =>
    t("skills.issue", {
      source: issue.source,
      path: issue.path,
      reason: t(`skills.issueReason.${issue.reason}`),
    }),
  );
  return (
    <NoticeBox tone="muted" icon="AlertTriangle" title={t("skills.issuesTitle")} items={items} theme={theme} />
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 4,
  },
  toolbar: {
    gap: 10,
  },
  toolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  toolbarActions: {
    flexDirection: "row",
    gap: 8,
  },
  count: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  skillRow: {
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  skillTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  skillMain: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  skillTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  skillName: {
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
  },
  skillDescription: {
    fontSize: 12,
    lineHeight: 17,
  },
  skillConflict: {
    fontSize: 12,
    lineHeight: 17,
  },
  skillControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  detailsToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
  },
  detailsToggleText: {
    fontSize: 12,
    fontWeight: "500",
  },
  details: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 3,
  },
  detailHeading: {
    fontSize: 12,
    fontWeight: "600",
    marginTop: 4,
  },
  detailText: {
    fontSize: 12,
    lineHeight: 17,
  },
  detailMono: {
    fontSize: 12,
    lineHeight: 17,
    fontFamily: "monospace",
  },
});
