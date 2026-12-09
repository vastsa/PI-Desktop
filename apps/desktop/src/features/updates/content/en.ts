import type { UpdateCardLocaleCopy } from "../update-card-content";

/**
 * English release cards. English is the baseline every other locale falls back
 * to, so a release that ships cards must ship this file.
 *
 * Copy rules: one card per user-visible change, the title says what the user
 * gets, the body explains it in short paragraphs, and the credit names the pull
 * request that landed it. A card that carries live switches says so, because
 * clicking one writes the real setting.
 */
const copy: UpdateCardLocaleCopy = {
  cards: [
    {
      id: "composer-metrics",
      tag: "New · Chat",
      title: "The composer reports how fast the reply is",
      paragraphs: [
        "The empty composer now rotates through three hints: the plugin panel shortcut, what that panel does, and the / and @ syntax.",
        "While a turn streams, the same slot shows time to first token and current tokens per second, and the send button becomes the stop button in the same slot.",
        "Speed is estimated from four characters per token, marked with ≈, and refreshed at most once a second.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2816",
        url: "https://github.com/vastsa/PI-Desktop/pull/2816",
      },
      action: {
        label: "See the change",
        target: { kind: "external", url: "https://github.com/vastsa/PI-Desktop/pull/2816" },
      },
      preview: "composer",
    },
    {
      id: "thinking-excerpt",
      tag: "Improved · Reasoning",
      title: "Thinking scrolls one line instead of whole paragraphs",
      paragraphs: [
        "A thinking row keeps a single-line excerpt in its header and commits it every 24 characters, so the header no longer jumps on every streaming delta.",
        "Finished reasoning settles on its last excerpt. With Show thinking off, the live row keeps that excerpt and the body says the content is hidden.",
        "Both switches at the top of this card are the real settings: they start at your current values, apply the moment you click, and replay this run.",
      ],
      credit: {
        author: "@vastsa",
        authorUrl: "https://github.com/vastsa",
        label: "PR #2773",
        url: "https://github.com/vastsa/PI-Desktop/pull/2773",
        note: "fixes #2690",
      },
      action: {
        label: "Open settings",
        target: { kind: "settings", tab: "chat", anchor: "settings.showThinking" },
      },
      preview: "thinking",
    },
    {
      id: "session-goal",
      tag: "New · Goal",
      title: "A goal outlives the turn, and the code font is its own setting",
      paragraphs: [
        "The objective is stored with the session. A goal bar above the composer shows the objective, its state, the budget and the usage, and Edit goal applies a change from the next turn.",
        "The model can record progress and defer the next turn to a given time; the host resumes it after a restart. Completion is audited structurally — the panel says so, because that is not an independent verification.",
        "The same release adds Settings › Appearance › code font: it swaps the monospace face used by code and leaves the interface font alone.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2836",
        url: "https://github.com/vastsa/PI-Desktop/pull/2836",
        note: "from #1995 and #1856",
      },
      action: {
        label: "Open settings",
        target: { kind: "settings", tab: "appearance", anchor: "settings.codeFont" },
      },
      preview: "goal",
    },
    {
      id: "recent-sessions-shape",
      tag: "Improved · Sidebar",
      title: "Recent sessions follow your sidebar",
      paragraphs: [
        "Five to fifty rows per page, and the list scrolls once it passes ten; Load more steps by the same amount.",
        "Allow folding Recent sessions keeps the fold control in the heading. Turn it off and the section stays expanded with no chevron — every session stays in its project group.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "Issue #2714",
        url: "https://github.com/vastsa/PI-Desktop/issues/2714",
        note: "with #2706",
      },
      action: {
        label: "Open settings",
        target: { kind: "settings", tab: "appearance", anchor: "settings.sidebarRecentSessionsPageSize" },
      },
      preview: "recent",
      roomy: true,
    },
    {
      id: "browser-tab-mute",
      tag: "New · Browser",
      title: "Mute only the tab that is making noise",
      paragraphs: [
        "The browser toolbar gains a per-tab mute toggle next to Open externally. It enables once the tab has a page, and its pressed state is reported to assistive technology.",
        "Mute belongs to that tab: switching tabs shows the destination tab's own state, closing the tab drops it, and nothing is written to settings or exposed to the agent's browser tool.",
      ],
      credit: {
        author: "@zszz3",
        authorUrl: "https://github.com/zszz3",
        label: "PR #2240",
        url: "https://github.com/vastsa/PI-Desktop/pull/2240",
      },
      action: {
        label: "Open browser",
        target: { kind: "plugin", ref: "pi.browser/browser" },
      },
      preview: "browser",
    },
    {
      id: "file-manager-0-14",
      tag: "Plugin · Files",
      title: "File Manager 0.14.0",
      paragraphs: [
        ".env and .env.* are ordinary editable project files again. Private keys, .ssh, .npmrc and the other credential paths stay refused.",
        "Markdown preview links open in the system browser, and the release adds an activity-bar workbench, a commit-history card, and dropping files into the composer.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2817",
        url: "https://github.com/vastsa/PI-Desktop/pull/2817",
      },
      action: { label: "Open plugin market", target: { kind: "page", page: "plugins" } },
      preview: "files",
    },
    {
      id: "memory-page-read-first",
      tag: "Plugin · Memory UI",
      title: "The memory page reads before it edits",
      paragraphs: [
        "Settings fold into one summary line at the top: enabled state, available levels, AI recall and writing. Expanding it reveals the four switches, the compaction model and the six limits; with memory off it opens expanded.",
        "The list below faces the records: a row shows the full entry and its versions, and Edit is the only way into the form. The counter follows the level's per-entry limit, and saving applies immediately.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "Enhancements 0.14.1",
        url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
      },
      action: {
        label: "Read 0.14.1",
        target: {
          kind: "external",
          url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
        },
      },
      preview: "memoryNew",
    },
    {
      id: "memory-compaction",
      tag: "Plugin · Memory",
      title: "A full memory level makes room for itself",
      paragraphs: [
        "A memory policy now lives in the system prompt: when to recall, which level to write to, what never gets stored, and that recalled text is reference rather than instruction.",
        "A level that reaches its cap is no longer reported as full: the chosen compaction model rewrites it down to about 80%, the previous version stays as history, and the write retries once. Caps check the minimum only.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "0.14.1 compaction",
        url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
      },
      action: {
        label: "Read the changelog",
        target: {
          kind: "external",
          url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
        },
      },
      preview: "memoryBuiltin",
    },
  ],
  preview: {
    composer: { idle: "Idle", running: "Replying", done: "Done" },
    thinking: {
      text: "Check where the card group lands before touching the rail, then confirm the two end states, then match the settings row anchor, and finally re-check the segments against the number of cards.",
      on: "Show thinking · On",
      off: "Show thinking · Off",
      steps: "Process · 2 steps",
      settledExcerpt: "Confirm the card lands centred without covering the composer",
      settledBody:
        "Read the positioning, layering and hit area of the card group, and confirm it never covers the composer or the send button.",
      hiddenNote: "Thinking content is hidden · restore it with the switch above",
    },
    goal: {
      objective: "Turn everything after beta.2 into the beta.3 update cards",
      codeLang: "ts",
      codeLine: "const goal = await resumeGoal(sessionId)",
    },
    recent: {
      listed: "Showing {{listed}} · {{more}} more",
      all: "Showing all {{total}}",
      folded: "Folded · {{total}} sessions stay in their project groups",
      note: "Folding is the heading's own control: turn the permission off and the section stays expanded, with every session still listed.",
      sessions: [
        { title: "Write the beta.3 update cards", source: "Pi", time: "Now", active: true },
        { title: "Check how updates are found", project: "PI-Desktop", time: "12 min" },
        { title: "Memory page after the reorder", project: "enhancements", time: "1 h" },
        { title: "File Manager 0.14.0", project: "file-manager", time: "Today" },
        { title: "Pre-release checklist", project: "PI-Desktop", time: "Yesterday" },
        { title: "The goal bar covers the composer", project: "PI-Desktop", time: "Yesterday" },
        { title: "host-core migration script", project: "PI-Desktop", time: "Mon" },
        { title: "Browser mute button state", project: "PI-Desktop", time: "Mon" },
        { title: "Split the settings deep links", project: "PI-Desktop", time: "Last week" },
        { title: "Plugin market icons are missing", project: "PI-Desktop", time: "Last week" },
        { title: "Local model speed test", time: "3 weeks ago" },
        { title: "Session rename dialog", project: "PI-Desktop", time: "3 weeks ago" },
      ],
    },
    browser: {
      audible: "Playing audio",
      muted: "Muted · still playing",
      tabA: "Radio",
      tabB: "Docs",
      title: "Night flight · ambient radio",
      subtitle: "Now playing · 24:18",
      tracks: ["Night flight", "Before the rain stops", "Long exposure"],
    },
    files: {
      ready: "Permissions updated",
      root: "Project root",
      editable: "Editable",
      drop: "Drop a file into the composer to reference it",
      rows: [
        { name: "src", kind: "folder" },
        { name: "package.json", kind: "file" },
        { name: ".env.local", kind: "file", note: "editable" },
        { name: ".env.example", kind: "file" },
        { name: "README.md", kind: "file" },
        { name: ".gitignore", kind: "file" },
      ],
    },
    memoryNew: {
      panel: "Memory entries",
      scope: "User level · 3 entries",
      create: "New memory",
      edit: "Edit",
      entries: [
        { title: "Release flow", body: "Run the tests first, then update the changelog." },
        { title: "Answer language", body: "Reply in Chinese and cite files with line numbers." },
        { title: "Limit semantics", body: "Caps check the minimum only, never a maximum." },
      ],
    },
    memoryBuiltin: {
      policyTag: "Always on",
      policySource: "System prompt · memory-policy.md",
      level: "User level",
      model: "Compaction model · follows the chat model",
      usageFull: "50 / 50 entries · 3,980 / 4,000 chars",
      usageAfter: "40 / 50 entries · 3,180 / 4,000 chars",
      full: "At the cap · handed to the compaction model",
      compacted: "Compacted · the previous version stays as history",
      limits: "500 per entry · 50 entries · 4,000 total",
      limitsNote: "only the minimum is enforced",
    },
  },
};

export default copy;
