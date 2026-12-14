/*
  Cross-plugin demo: the plugin panel entry, then the plugin's own document.

  The product has no plugin-to-plugin navigation — a plugin cannot open another
  plugin's page, and this demo does not pretend one exists. The real boundary it
  crosses is the one the app crosses whenever a panel opens: the host's tile grid
  (renderer) hands over to a document the plugin ships and the host composites
  in a native view.

  Entry: the shipped `LauncherTileButton` cells, in the launcher's own grid, for
  the three plugins vendored under `apps/desktop/resources/plugins/`.

  Destination: `pi.browser`'s `views/browser.html`, imported as text and rendered
  in the host's real container classes (`.work-plugin-view`,
  `.work-plugin-view-surface`). That document is the unmodified vendored file:
  its own chrome, its own URL row, its own empty state. It is the only vendored
  view that paints without the plugin bridge — the file manager loads
  `./assets/index.js` by URL, and the enhancements view is a 283 KB bundle that
  waits for the bridge before drawing. `README.md` records that choice.

  Limits, stated rather than papered over:
    * the review page has no host, so the document cannot hand off to a native
      view; the same document is shown in an iframe instead;
    * with no bridge, the document's own script stops at its first bridge call,
      so the destination is its *idle* state ("No page open") and its built-in
      copy stays in the document's default locale.
*/
import { useState } from "react";
import { useTranslation } from "react-i18next";
import browserDocument from "../../../../../apps/desktop/resources/plugins/pi.browser/views/browser.html?raw";
import { useDrivenState } from "../demo-state";
import { BROWSER_VIEW, pick, type DemoLang, type DemoState } from "../fixtures";
import { LauncherGrid, pluginTiles } from "./LauncherStage";

type Selection = { active: number; pinned: string[] };

function selectionOf(state: DemoState): Selection {
  const active = typeof state.active === "number" ? state.active : 0;
  const pinned = Array.isArray(state.pinned)
    ? state.pinned.filter((entry): entry is string => typeof entry === "string")
    : [];
  return { active, pinned };
}

export function PluginStage({ lang, state }: { lang: DemoLang; state: DemoState }) {
  const { t } = useTranslation();
  const tiles = pluginTiles(lang);
  const [selection, setSelection] = useDrivenState<Selection>(selectionOf(state));
  const [opened, setOpened] = useState(state.opened === true);

  return (
    <div className="demo-plugin" data-demo-part="plugin">
      <div className="demo-plugin-entry" data-demo-part="entry">
        <LauncherGrid
          lang={lang}
          tiles={tiles}
          selection={selection}
          onOpen={(_tile, index) => {
            setSelection({ ...selection, active: index });
            setOpened(true);
          }}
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
      {/* The destination keeps its box before the entry is used, for the same
          reason the composer's answer pane does: the camera measured it at
          establish time, and a region that mounted later could not be framed. */}
      <div
        className="demo-plugin-destination"
        data-demo-part="destination"
        data-open={opened ? "true" : "false"}
        data-view={BROWSER_VIEW.ref}
      >
        <div className="work-plugin-view">
          <div className="work-plugin-view-surface demo-plugin-surface">
            <iframe
              className="demo-plugin-frame"
              title={`${pick(lang, BROWSER_VIEW.titles)} · ${BROWSER_VIEW.ref} · ${t("pluginLauncher.typePlugin")}`}
              srcDoc={browserDocument}
              sandbox=""
              tabIndex={-1}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
