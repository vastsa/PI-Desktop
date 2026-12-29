/*
  Text demo: the product's own Markdown renderer, streaming.

  `Markdown` is the shipped renderer (`streaming` is the real prop the transcript
  passes while an assistant message is still receiving text). The stage types
  into `state.answer`; the renderer re-blocks the growing source on every beat,
  so what the crop shows is the app's real reflow — not a hand-animated typing
  effect.

  The wrapper is `.prose-chat`, the same class the transcript puts around an
  assistant answer. Nothing else is added: no caption, no cursor, no frame.
*/
import { Markdown } from "@renderer/components/Markdown";
import { readString } from "../demo-state";
import type { DemoState } from "../fixtures";

export function MarkdownStage({ state, lang }: { state: DemoState; lang: "en" | "zh-CN" }) {
  const source = readString(state, "answer", lang === "en" ? "### Before release\n\n1. Read both languages.\n2. Replay the demo." : "### 发布前检查\n\n1. 读完两种语言的文案。\n2. 重播演示。");
  return (
    <div className="demo-text" data-demo-part="text">
      <div className="prose-chat" data-demo-part="text-body">
        <Markdown source={source} streaming />
      </div>
    </div>
  );
}
