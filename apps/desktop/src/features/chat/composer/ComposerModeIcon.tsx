import type { Mode, ModeIcon as ModeIconId } from "@pi-desktop/shared";
import {
  IconClipboard,
  IconSearch,
  IconTerminal,
  IconCode,
  IconListChecks,
  IconShield,
  IconSparkles,
  IconTarget,
  IconWorkflow,
} from "../../../components/icons";

/** Builtins keep their glyphs; a user mode shows whether it runs in stages. */
export function ModeIcon({ mode, staged, icon }: { mode: Mode; staged?: boolean; icon?: ModeIconId }) {
  if (mode === "ptc") return <IconCode size={14} />;
  if (icon) {
    const Glyph = { terminal: IconTerminal, clipboard: IconClipboard, target: IconTarget, search: IconSearch, workflow: IconWorkflow }[icon];
    return <Glyph size={14} aria-hidden="true" />;
  }
  if (mode === "plan") return <IconListChecks size={14} />;
  if (mode === "goal") return <IconTarget size={14} />;
  if (mode === "agent" || staged === undefined) return <IconShield size={14} />;
  return staged ? <IconWorkflow size={14} /> : <IconSparkles size={14} />;
}
