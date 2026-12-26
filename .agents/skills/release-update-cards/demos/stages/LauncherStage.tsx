/*
  Multi-target demo: the plugin panel grid, panned across three installed tiles.

  Every cell is the shipped `LauncherTileButton`, inside the launcher's own
  `.plugin-launcher-group` / `.plugin-launcher-grid` containers, with the group
  heading from the real catalog key. The grid is eight columns wide in the app;
  the demo keeps that geometry and lets the camera crop it instead of squeezing
  the cells, which is why the surface is wider than the 300 px stage.

  Clicking a tile is a real activation of the real control: it moves the
  selected cell and the pin. Beats can also patch `active` / `pinned`, so a
  scene can pan across the family without a click.
*/
import { useTranslation } from "react-i18next";
import { LauncherTileButton } from "@renderer/components/launcher/LauncherTileButton";
import type { LauncherTile } from "@renderer/lib/launcher-search";
import { readNumber, useDrivenState } from "../demo-state";
import { PLUGIN_PANELS, pick, type DemoLang } from "../fixtures";

type Selection = { active: number; pinned: string[] };

function selectionOf(state: Record<string, unknown>): Selection {
  const active = readNumber(state, "active", 0);
  const pinned = Array.isArray(state.pinned)
    ? state.pinned.filter((entry): entry is string => typeof entry === "string")
    : [];
  return { active, pinned };
}

/** The launcher cell shape, from the vendored plugin list. */
export function pluginTiles(lang: DemoLang): LauncherTile[] {
  return PLUGIN_PANELS.map((panel) => ({
    id: panel.tileId,
    kind: "plugin",
    name: pick(lang, panel.names),
    monogram: panel.monogram,
    pluginId: panel.pluginId,
  }));
}

export function LauncherGrid({
  lang,
  tiles,
  selection,
  onOpen,
  onTogglePin,
}: {
  lang: DemoLang;
  tiles: readonly LauncherTile[];
  selection: Selection;
  onOpen: (tile: LauncherTile, index: number) => void;
  onTogglePin: (tile: LauncherTile) => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="plugin-launcher-group" aria-label={t("pluginLauncher.allPlugins")}>
      <header className="plugin-launcher-group-header">
        <h2>{t("pluginLauncher.allPlugins")}</h2>
      </header>
      <div className="plugin-launcher-grid plugin-launcher-grid-all" role="listbox">
        {tiles.map((tile, index) => (
          <div key={tile.id} className="demo-tile" data-demo-part={`tile-${index + 1}`}>
            <LauncherTileButton
              tile={tile}
              pinned={selection.pinned.includes(tile.id)}
              active={selection.active === index}
              disabled={false}
              optionId={`demo-plugin-option-${index}`}
              onOpen={() => onOpen(tile, index)}
              onTogglePin={() => onTogglePin(tile)}
            />
          </div>
        ))}
      </div>
      <span className="sr-only">{lang === "zh-CN" ? "已安装的插件面板" : "Installed plugin panels"}</span>
    </section>
  );
}

export function LauncherStage({ lang, state }: { lang: DemoLang; state: Record<string, unknown> }) {
  const tiles = pluginTiles(lang);
  const [selection, setSelection] = useDrivenState<Selection>(selectionOf(state));

  return (
    <div className="demo-launcher" data-demo-part="launcher">
      <LauncherGrid
        lang={lang}
        tiles={tiles}
        selection={selection}
        onOpen={(_tile, index) => setSelection({ ...selection, active: index })}
        onTogglePin={(tile) =>
          setSelection({
            ...selection,
            pinned: selection.pinned.includes(tile.id)
              ? selection.pinned.filter((entry) => entry !== tile.id)
              : [...selection.pinned, tile.id],
          })
        }
      />
    </div>
  );
}
