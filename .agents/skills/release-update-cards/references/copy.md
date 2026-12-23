# Copy — saying what changed, in two languages

The card is read once, at launch, by someone who did not ask for it. It earns
that moment by being concrete: what is different on their screen, how it behaves
at the edges, and where to go to try it.

Two constraints come from the product, not from taste:

- Copy carries **no code** — no identifiers, paths, or snippets. The linked pull
  request is the place for detail.
- Both locales ship: `zh-CN` and `en`, identical card ids, order and paragraph
  count. English is the baseline other locales fall back to, so it must read like
  original prose, never like a translation.

## Shape

```
tag        新增 · 对话                     New · Chat
title      输入框会报告生成速度            The composer reports how fast the reply is
paragraphs 3 short paragraphs             the same three, same order
credit     由 @Tioit-Wang 实现 · PR #2816   implemented by @Tioit-Wang · PR #2816
action     查看改动                        See the change
```

## Tag

`<type> · <area>`, one space around the middle dot.

- Type: `新增` / `改进` / `插件更新` — `New` / `Improved` / `Plugin`.
  `新增` = a capability that did not exist. `改进` = existing behavior changed.
  `插件更新` = a plugin or bundled-extension release.
- Area is the surface in the user's word: `对话`, `思考`, `Goal`, `侧边栏`,
  `浏览器`, `文件`, `记忆`, `设置` — `Chat`, `Reasoning`, `Goal`, `Sidebar`,
  `Browser`, `Files`, `Memory`, `Settings`.
- A card may carry two themes when they shipped together (the shipped Goal card
  also added a code font): keep the first surface as the area and say the second
  thing in the last paragraph.

## Title

One sentence about the user's outcome, present tense, no marketing.

- Say what they get, not what was built: `输入框会报告生成速度` beats
  `新增生成速度指标`.
- A little wit is welcome when it stays literal: `只静音正在吵的那个标签`.
- 18 Chinese characters / 55 English characters are the practical ceiling; the
  card's measure wraps at roughly 24 Chinese characters.
- Do not repeat the tag (`新增` + `新增了…`), do not name a module, do not use
  `支持` as filler.

## Paragraphs

Two or three, each one or two sentences, ~70 Chinese characters / ~200 English
characters. They do different jobs, in this order:

1. **What you see now** — the concrete element and where it lives.
2. **How it behaves, and where the boundary is** — the limit, the count, what it
   deliberately does not do, where the state lives (and whether it is stored).
3. **The live control** — only when the card actually carries the real switches.

Shipped example (composer metrics, 0.25.0-beta.3):

> 空输入框的提示改成轮换的三句：插件快捷面板的快捷键、它的用途，以及 / 与 @ 语法。
> 一轮生成开始后，同一位置换成首字延迟与输出速度，发送按钮在同一格里换成停止按钮。
> 速度按四个字符估算，带 ≈ 标记，每秒最多刷新一次。

Why it works: the first paragraph says where to look, the second says what
happens while a turn runs, the third states the estimate's error and refresh
rate — exactly what a skeptical reader would ask.

Boundary paragraph example (browser tab mute):

> 静音属于这个标签——切走就看目标标签自己的状态，关掉即丢弃，不写进设置，也不提供给 Agent 的浏览器工具。

That one sentence prevents three wrong assumptions: that it is global, that it
persists, and that the agent can use it.

Rules:

- **Numbers over adjectives.** `每 24 个字符` beats `更平滑`; `每秒最多刷新一次`
  beats `高频刷新`.
- **Say what it does not do.** A stated boundary is what makes the copy
  trustworthy; silence reads as oversell.
- **No marketing.** `更流畅的体验`, `全新升级`, `强大` — delete.
- **No code, no paths, no identifiers.** `/remote`, `host-core`, `goalState` do
  not belong here.
- **Live controls:** if the card carries real switches, say it once, in the last
  paragraph — `这张卡顶部的开关就是真实设置：默认取你现在的值，点一下立即生效。`
  Never describe a control the card does not have.

## Credit

```ts
credit: {
  author: "@Tioit-Wang",
  authorUrl: "https://github.com/Tioit-Wang",
  label: "PR #2816",
  url: "https://github.com/vastsa/PI-Desktop/pull/2816",
  note: "修好了 #2690",        // optional
}
```

- `author` keeps the `@`; `url` and `authorUrl` are absolute `https:`.
- `label` is `PR #nnnn`, `Issue #nnnn`, or a plugin release (`文件管理器 0.14.0`).
- `note` holds the issue a feature closed, or the sibling PRs behind one card
  (`来自 #1995 与 #1856`). It is the only place a bug fix may appear.
- Attribution is not optional: every card names who landed the change.

## Destination

Exactly one `action`, and its label is the verb of that destination:

| Target | Label |
| --- | --- |
| `{ kind: "settings", tab, anchor }` | `去设置` / `Open settings` |
| `{ kind: "page", page }` | the page's own name, e.g. `打开对话` / `Open chat` |
| `{ kind: "plugin", ref }` | `打开浏览器` / `Open the browser` |
| `{ kind: "external", url: https://… }` | `查看改动` / `See the change` |

No action is better than a fake one: if the change has no destination, omit the
field rather than pointing somewhere unrelated.

## English

- Write it as its own sentence, not a calque. `The composer reports how fast the
  reply is`, not `The input box will report generation speed`.
- Same information density: do not drop the boundary sentence because it is
  awkward in English — rewrite it until it is not.
- Sentence case in the title, no terminal period; periods inside paragraphs.
- Keep product nouns literal (`Goal`, `Recent sessions`, `Show thinking`) and
  match the labels the UI really uses in `packages/i18n/src/locales/en`.

## Bad → good

| Draft | Why it fails | Rewrite |
| --- | --- | --- |
| 新增了生成速度显示 | restates the tag, no outcome | 输入框会报告生成速度 |
| 优化了思考过程的展示 | "优化" says nothing | 思考只在一行里滚动 |
| 支持更灵活的侧边栏 | unfalsifiable | 最近会话按你的侧边栏来 |
| 更快的响应体验 | marketing | 速度按四个字符估算，带 ≈ 标记 |
| 修复了若干问题 | a card about bug fixes | (no card) |
