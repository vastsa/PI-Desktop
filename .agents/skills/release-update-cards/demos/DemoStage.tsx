/*
  The demo library's front door.

  `DemoStage` is what the review builder mounts through a portal into
  `.update-card-stage` in place of the regular card preview, and only for a card
  whose meta says `demoStage: true`.

  Contract with the builder
  -------------------------
    <DemoStage id={...} lang={...} state={...} />

    id     The demo key, or the same key with a `demo-` prefix
           (`"interaction"` / `"demo-interaction"`). `demoKeyOf` resolves it, and
           `DEMO_KEYS` lists what resolves. A key that does not resolve renders
           nothing, so an unknown card falls back to no stage instead of a
           half-drawn one — `static` is one of those keys on purpose: that demo
           is the builtin preview and never a DemoStage.
    lang   `"en" | "zh-CN"`. Used for the demo's own bilingual fixture copy;
           product strings come from the page's existing i18n instance.
    state  The scene's committed state, plain JSON. It is the only input that
           changes while a scene plays; every stage paints from it.

  Requirements this component does not enforce (they belong to the host page):
    * an `I18nextProvider` above the stage — the review already provides one,
      and every stage uses `useTranslation()` rather than a second instance;
    * the camera wrapper around this root, which owns framing;
    * the scene director, which commits state, moves the camera, types, activates
      and holds in that order.

  The component itself sets no timers: a beat is a state patch, and the hold is
  the director's. That is what makes an expectation ("after this beat, this
  selector says this") checkable at all.
*/
import type { DemoLang, DemoState } from "./fixtures";
import { ComposerStage } from "./stages/ComposerStage";
import { LauncherStage } from "./stages/LauncherStage";
import { MarkdownStage } from "./stages/MarkdownStage";
import { PluginStage } from "./stages/PluginStage";
import { ShortcutStage } from "./stages/ShortcutStage";
import { SliderStage } from "./stages/SliderStage";
import "./demo-stage.css";

export type DemoKey =
  | "interaction"
  | "metric"
  | "shortcut"
  | "closeup"
  | "multi"
  | "cross-plugin"
  | "text";

/** Every demo a scene can name; `static` is deliberately absent (builtin preview). */
export const DEMO_KEYS: readonly DemoKey[] = [
  "interaction",
  "metric",
  "shortcut",
  "closeup",
  "multi",
  "cross-plugin",
  "text",
];

export type DemoStageProps = {
  id: string;
  lang: DemoLang;
  state?: DemoState;
};

/**
 * Resolve a card id to a demo key.
 *
 * The card ids in `cards.json` are the demo keys, so a card never needs a second
 * lookup table. A release card with its own id can still point here by passing
 * its `meta.cards[id].demo` value as `id`, which keeps the scene adapter key
 * separate from a release's card id.
 */
export function demoKeyOf(id: string): DemoKey | null {
  const key = id.startsWith("demo-") ? id.slice("demo-".length) : id;
  return (DEMO_KEYS as readonly string[]).includes(key) ? (key as DemoKey) : null;
}

export function DemoStage({ id, lang, state }: DemoStageProps) {
  const key = demoKeyOf(id);
  if (!key) return null;
  const data: DemoState = state ?? {};

  return (
    <div className="demo-stage" data-demo={key}>
      {key === "interaction" ? <ComposerStage lang={lang} state={data} mode="story" /> : null}
      {key === "metric" ? <ComposerStage lang={lang} state={data} mode="metric" /> : null}
      {key === "shortcut" ? <ShortcutStage state={data} /> : null}
      {key === "closeup" ? <SliderStage state={data} /> : null}
      {key === "multi" ? <LauncherStage lang={lang} state={data} /> : null}
      {key === "cross-plugin" ? <PluginStage lang={lang} state={data} /> : null}
      {key === "text" ? <MarkdownStage state={data} lang={lang} /> : null}
    </div>
  );
}
