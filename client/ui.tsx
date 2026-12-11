import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";

export type PluginTheme = PluginSurfaceProps["theme"];
export type PluginLayout = PluginSurfaceProps["layout"];
export type StatusTone = "success" | "warning" | "danger" | "muted";
export type ButtonVariant = "primary" | "outline" | "danger";

export function toneColor(theme: PluginTheme, tone: StatusTone): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "muted":
      return theme.colors.foregroundMuted;
  }
}

export function ActionButton({
  label,
  onPress,
  theme,
  variant = "outline",
  icon,
  disabled = false,
  compact = false,
  accessibilityLabel,
}: {
  label: string;
  onPress(): void;
  theme: PluginTheme;
  variant?: ButtonVariant;
  icon?: string;
  disabled?: boolean;
  compact?: boolean;
  accessibilityLabel?: string;
}) {
  const colors = useMemo(() => {
    if (variant === "primary") {
      return {
        backgroundColor: theme.colors.accent,
        borderColor: theme.colors.accent,
        textColor: theme.colors.accentForeground,
      };
    }
    if (variant === "danger") {
      return {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.statusDanger,
        textColor: theme.colors.statusDanger,
      };
    }
    return {
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
      textColor: theme.colors.foreground,
    };
  }, [theme, variant]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        compact ? styles.buttonCompact : null,
        {
          backgroundColor: colors.backgroundColor,
          borderColor: colors.borderColor,
          opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={14} color={colors.textColor} /> : null}
      <Text style={[styles.buttonText, { color: colors.textColor }]}>{label}</Text>
    </Pressable>
  );
}

// 分区标题右侧的折叠按钮。SettingsSection 的标题只接受字符串，所以折叠入口放在 trailing。
export function CollapseToggle({
  collapsed,
  onToggle,
  label,
  theme,
}: {
  collapsed: boolean;
  onToggle(): void;
  /** 无障碍名称，例如「展开 MCP 服务」。 */
  label: string;
  theme: PluginTheme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: !collapsed }}
      hitSlop={6}
      onPress={onToggle}
      style={({ pressed }) => [
        styles.collapseToggle,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2, opacity: pressed ? 0.8 : 1 },
      ]}
    >
      <Icon name={collapsed ? "ChevronDown" : "ChevronUp"} size={14} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

// 可勾选的胶囊标签，用于 brain 的允许 provider 和 hand 的允许模型。
export function CheckChip({
  label,
  selected,
  disabled = false,
  onPress,
  theme,
}: {
  label: string;
  selected: boolean;
  disabled?: boolean;
  onPress(): void;
  theme: PluginTheme;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.checkChip,
        {
          backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      {selected ? <Icon name="Check" size={13} color={theme.colors.accentForeground} /> : null}
      <Text
        style={[
          styles.checkChipText,
          { color: selected ? theme.colors.accentForeground : theme.colors.foreground },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function StatusBadge({
  label,
  tone,
  theme,
}: {
  label: string;
  tone: StatusTone;
  theme: PluginTheme;
}) {
  const color = toneColor(theme, tone);
  return (
    <View style={styles.badge}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={[styles.badgeText, { color }]}>{label}</Text>
    </View>
  );
}

/** 列表行内的开关，用于无法套用 SettingsSwitch 整行布局的地方。 */
export function InlineSwitch({
  value,
  onValueChange,
  disabled = false,
  accessibilityLabel,
  theme,
}: {
  value: boolean;
  onValueChange(next: boolean): void;
  disabled?: boolean;
  accessibilityLabel: string;
  theme: PluginTheme;
}) {
  return (
    <Switch
      accessibilityLabel={accessibilityLabel}
      value={value}
      disabled={disabled}
      onValueChange={onValueChange}
      trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
      style={disabled ? styles.switchDisabled : undefined}
    />
  );
}

/** 小号描边标签，例如 skill 的来源目录和「需要 shell」。 */
export function TagBadge({
  label,
  tone = "muted",
  icon,
  theme,
}: {
  label: string;
  tone?: StatusTone;
  icon?: string;
  theme: PluginTheme;
}) {
  const color = toneColor(theme, tone);
  return (
    <View
      style={[
        styles.tagBadge,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: tone === "muted" ? theme.colors.border : color,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={11} color={color} /> : null}
      <Text style={[styles.tagBadgeText, { color }]}>{label}</Text>
    </View>
  );
}

export function TransportBadge({
  transport,
  label,
  theme,
}: {
  transport: "direct" | "relay";
  label: string;
  theme: PluginTheme;
}) {
  const isDirect = transport === "direct";
  return (
    <View
      style={[
        styles.transportBadge,
        {
          backgroundColor: isDirect ? theme.colors.accent : theme.colors.surface2,
          borderColor: isDirect ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      {isDirect ? (
        <Icon name="Zap" size={11} color={theme.colors.accentForeground} />
      ) : null}
      <Text
        style={[
          styles.transportBadgeText,
          {
            color: isDirect ? theme.colors.accentForeground : theme.colors.foregroundMuted,
            fontWeight: isDirect ? "600" : "500",
          },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

export function DirectFallbackNotice({
  title,
  detail,
  reason,
  expandLabel,
  collapseLabel,
  theme,
  action,
  defaultExpanded = false,
  compact = false,
}: {
  title: string;
  // 接在标题后的重试状态，例如倒计时。
  detail?: string;
  reason: string;
  expandLabel: string;
  collapseLabel: string;
  theme: PluginTheme;
  action?: ReactNode;
  defaultExpanded?: boolean;
  compact?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  return (
    <View
      style={[
        compact ? styles.fallbackCompact : styles.fallbackBox,
        {
          backgroundColor: compact ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.fallbackHeader}>
        <View style={styles.fallbackTitleRow}>
          <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
          <Text
            style={[
              styles.fallbackTitle,
              { color: compact ? theme.colors.foregroundMuted : theme.colors.foreground },
            ]}
          >
            {detail ? `${title} · ${detail}` : title}
          </Text>
        </View>
        <View style={styles.fallbackActions}>
          {action}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((current) => !current)}
            style={({ pressed }) => [styles.fallbackToggle, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={[styles.fallbackToggleText, { color: theme.colors.foregroundMuted }]}>
              {expanded ? collapseLabel : expandLabel}
            </Text>
            <Icon
              name={expanded ? "ChevronUp" : "ChevronDown"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>
      {expanded ? (
        <Text
          selectable
          style={[
            styles.fallbackReason,
            {
              color: theme.colors.foregroundMuted,
              backgroundColor: compact ? theme.colors.surface1 : theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {reason}
        </Text>
      ) : null}
    </View>
  );
}

export function NoticeBox({
  tone,
  icon,
  title,
  items,
  theme,
  children,
}: {
  tone: "warning" | "danger" | "muted";
  icon: string;
  title?: string;
  items?: readonly string[];
  theme: PluginTheme;
  children?: ReactNode;
}) {
  const accent = toneColor(theme, tone);
  const borderColor = tone === "muted" ? theme.colors.border : accent;
  return (
    <View
      style={[
        styles.noticeBox,
        {
          backgroundColor: theme.colors.surface1,
          borderColor,
        },
      ]}
    >
      {title ? (
        <View style={styles.noticeHeader}>
          <Icon name={icon} size={16} color={accent} />
          <Text style={[styles.noticeTitle, { color: accent }]}>{title}</Text>
        </View>
      ) : null}
      {items?.map((item, index) => (
        <View key={`${index}-${item}`} style={styles.noticeItem}>
          {!title ? <Icon name={icon} size={15} color={accent} /> : <Text style={{ color: accent }}>•</Text>}
          <Text style={[styles.noticeBody, { color: theme.colors.foreground }]}>{item}</Text>
        </View>
      ))}
      {children}
    </View>
  );
}

export function EmptyStateCard({
  icon,
  title,
  description,
  theme,
  layout,
  action,
}: {
  icon: string;
  title: string;
  description: string;
  theme: PluginTheme;
  layout: PluginLayout;
  action?: ReactNode;
}) {
  return (
    <View
      style={[
        styles.emptyCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          padding: layout.compact ? 20 : 28,
        },
      ]}
    >
      <View
        style={[
          styles.emptyIconWrap,
          { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
        ]}
      >
        <Icon name={icon} size={22} color={theme.colors.foregroundMuted} />
      </View>
      <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>{title}</Text>
      <Text style={[styles.emptyDescription, { color: theme.colors.foregroundMuted }]}>
        {description}
      </Text>
      {action ? <View style={styles.emptyAction}>{action}</View> : null}
    </View>
  );
}

export function ConfirmModal({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel,
  confirmVariant = "danger",
  icon = "AlertTriangle",
  busy = false,
  error,
  theme,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  confirmVariant?: "danger" | "primary";
  icon?: string;
  busy?: boolean;
  error?: string | null;
  theme: PluginTheme;
  onConfirm(): void;
  onClose(): void;
}) {
  const iconColor =
    confirmVariant === "danger" ? theme.colors.statusDanger : theme.colors.statusWarning;
  return (
    <Modal
      title={title}
      icon={<Icon name={icon} size={18} color={iconColor} />}
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <Modal.Content>
        <Text style={[styles.confirmBody, { color: theme.colors.foreground }]}>{body}</Text>
        {error ? (
          <Text accessibilityRole="alert" style={[styles.errorText, { color: theme.colors.statusDanger }]}>
            {error}
          </Text>
        ) : null}
        <View style={styles.modalActions}>
          <ActionButton
            label={cancelLabel}
            theme={theme}
            variant="outline"
            disabled={busy}
            onPress={onClose}
          />
          <ActionButton
            label={confirmLabel}
            theme={theme}
            variant={confirmVariant}
            disabled={busy}
            onPress={onConfirm}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  checkChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  checkChipText: {
    fontSize: 13,
    fontWeight: "500",
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  buttonCompact: {
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  collapseToggle: {
    width: 28,
    height: 28,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: {
    fontSize: 13,
    fontWeight: "500",
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  badgeText: {
    fontSize: 13,
    fontWeight: "500",
  },
  switchDisabled: {
    opacity: 0.5,
  },
  tagBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: 1,
  },
  tagBadgeText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "500",
  },
  transportBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  transportBadgeText: {
    fontSize: 12,
    lineHeight: 16,
  },
  fallbackBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  fallbackCompact: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
  },
  fallbackHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  fallbackTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  fallbackTitle: {
    fontSize: 12,
    lineHeight: 17,
    flexShrink: 1,
  },
  fallbackActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  fallbackToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
  },
  fallbackToggleText: {
    fontSize: 12,
    fontWeight: "500",
  },
  fallbackReason: {
    fontSize: 12,
    lineHeight: 17,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  noticeBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
    gap: 8,
  },
  noticeHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  noticeTitle: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  noticeItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  noticeBody: {
    fontSize: 13,
    lineHeight: 19,
    flex: 1,
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 12,
    alignItems: "center",
    gap: 10,
  },
  emptyIconWrap: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
  },
  emptyDescription: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: "center",
    maxWidth: 440,
  },
  emptyAction: {
    marginTop: 6,
  },
  confirmBody: {
    fontSize: 14,
    lineHeight: 20,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 10,
    marginTop: 4,
  },
});
