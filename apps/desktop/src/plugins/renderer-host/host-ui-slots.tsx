import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { resolvePluginLocalizedString, type PluginDisposer } from "@pi-desktop/plugin-sdk";
import { isActiveInProject, type HostUiSlot, type PluginSummary } from "@pi-desktop/shared";
import { Badge, Button, Select } from "../../components/ui";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { slotRegistry } from "../renderer-slots/registry";

function HostControl({ pluginId, slot }: { pluginId: string; slot: HostUiSlot }) {
  const { t, i18n } = useTranslation();
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const title = resolvePluginLocalizedString(slot.title, i18n.language);
  const run = async (command: string) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    try {
      await api.executeCommand(command, { pluginId, slotId: slot.id });
    } catch (error) {
      console.warn(`[plugin-slot] ${pluginId} command failed`, error);
      useAppStore.getState().showToast(t("chat.contextCard.actionFailed"), { variant: "error" });
    } finally {
      running.current = false;
      setPending(false);
    }
  };
  const { command, items } = slot;
  if (command) return <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => void run(command)}>{title}</Button>;
  if (items) return (
    <Select aria-label={title} value="" disabled={pending} onChange={(event) => void run(event.target.value)}>
      <option value="" disabled>{title}</option>
      {items.map((item, index) => (
        <option key={`${index}:${item.command}`} value={item.command}>{resolvePluginLocalizedString(item.title, i18n.language)}</option>
      ))}
    </Select>
  );
  return slot.tone ? <Badge tone={slot.tone}>{title}</Badge> : <span>{title}</span>;
}

const mounted = new Map<string, { signature: string; remove: PluginDisposer }>();

export function syncHostUiSlots(plugins: readonly PluginSummary[], projectPath: string | null) {
  const wanted = new Set<string>();
  slotRegistry.batch(() => {
    for (const plugin of plugins) {
      if (!plugin.uiSlots?.length || plugin.status !== "ready" || !isActiveInProject(plugin, projectPath)) continue;
      const pluginId = plugin.id;
      for (const slot of plugin.uiSlots) {
        const key = `${pluginId}:${slot.id}`;
        wanted.add(key);
        const previous = mounted.get(key);
        const signature = JSON.stringify(slot);
        if (previous?.signature === signature) continue;
        previous?.remove();
        const remove = slotRegistry.register(pluginId, {
          slot: slot.slot,
          positions: [slot.position],
          order: slot.order,
          component: () => <HostControl pluginId={pluginId} slot={slot} />,
        }, []);
        mounted.set(key, { signature, remove });
      }
    }
    for (const [key, entry] of mounted) {
      if (wanted.has(key)) continue;
      entry.remove();
      mounted.delete(key);
    }
  });
}
