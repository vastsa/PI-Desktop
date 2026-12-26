import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import {
  FONT_SCALE_PRESETS,
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  FONT_SCALE_STEP,
  resolveFontScale,
  resolveFontScaleReply,
} from "@pi-desktop/shared";
import { SegmentedControl } from "../ui";
import { SettingsRow } from "../../features/settings/primitives";

const PRESETS = [
  { scale: FONT_SCALE_PRESETS.small, key: "settings.fontSizeSmall" },
  { scale: FONT_SCALE_PRESETS.default, key: "settings.fontSizeDefault" },
  { scale: FONT_SCALE_PRESETS.large, key: "settings.fontSizeLarge" },
  { scale: FONT_SCALE_PRESETS.xl, key: "settings.fontSizeXl" },
] as const;

/**
 * Type scale row (Settings → Appearance → Interface).
 *
 * Two independent axes share this control. `target: "ui"` persists
 * `AppSettings.fontScale` and multiplies the `--text-*` ramp on `:root`, which
 * is every piece of chrome. `target: "reply"` persists `AppSettings.fontScaleReply`
 * and drives `--font-scale-reply`, which only `.prose-chat` and user bubbles
 * consume — so a reader can enlarge the transcript without enlarging menus,
 * and an interface size change never resizes the transcript. Window zoom stays
 * independent from both.
 */
export function FontSizeRow({
  settings,
  saveSettings,
  target = "ui",
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  /** Which type scale this row owns; defaults to the interface scale. */
  target?: "ui" | "reply";
}) {
  const { t } = useTranslation();
  const isReply = target === "reply";
  const current = isReply ? resolveFontScaleReply(settings) : resolveFontScale(settings);

  const commit = (next: number) => {
    const scale = resolveFontScale({ fontScale: next });
    if (scale === current) return;
    const patch: Partial<AppSettings> = isReply
      ? { fontScaleReply: scale }
      : { fontScale: scale };
    void saveSettings(patch).catch(() => undefined);
  };

  const titleKey = isReply ? "settings.fontSizeReply" : "settings.fontSize";
  const descriptionKey = isReply ? "settings.fontSizeReplyDesc" : "settings.fontSizeDesc";

  return (
    <SettingsRow title={t(titleKey)} description={t(descriptionKey)}>
      <div className="settings-font-size">
        <SegmentedControl
          value={String(current)}
          onChange={(value) => commit(Number(value))}
          options={PRESETS.map((preset) => ({ value: String(preset.scale), label: t(preset.key) }))}
          label={t(titleKey)}
        />
        <div className="settings-font-size-slider">
          <input
            type="range"
            min={MIN_FONT_SCALE}
            max={MAX_FONT_SCALE}
            step={FONT_SCALE_STEP}
            value={current}
            aria-label={t("settings.fontSizeScale")}
            aria-valuetext={t("settings.fontSizePercent", {
              value: Math.round(current * 100),
            })}
            onChange={(event) => commit(Number(event.target.value))}
          />
          <span className="settings-font-size-percent">
            {t("settings.fontSizePercent", {
              value: Math.round(current * 100),
            })}
          </span>
        </div>
      </div>
    </SettingsRow>
  );
}
