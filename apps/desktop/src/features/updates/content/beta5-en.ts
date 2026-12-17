import type { UpdateCard } from "../update-card-model";

const cards: readonly UpdateCard[] = [
  {
    id: "usage",
    tag: "New · Chat",
    title: "Where did this turn’s tokens go?",
    paragraphs: [
      "Hover over the token count below a finished reply or focus it with the keyboard.",
      "The breakdown covers this turn, not the whole chat. It separates input from output and shows the cache hit rate when available."
    ],
    preview: "usage",
    credit: {
      author: "@vastsa",
      authorUrl: "https://github.com/vastsa",
      label: "PR #2949",
      url: "https://github.com/vastsa/PI-Desktop/pull/2949"
    },
    action: {
      label: "See the change",
      target: {
        kind: "external",
        url: "https://github.com/vastsa/PI-Desktop/pull/2949"
      }
    }
  },
  {
    id: "archive",
    tag: "New · Sidebar",
    title: "Archive idle chats automatically",
    paragraphs: [
      "Choose 7, 14 or 30 days in settings. Idle chats move to the archive without losing their contents.",
      "Pinned, current and empty chats stay put, as do chats with unfinished work. Restoring a chat pauses the timer until new activity."
    ],
    preview: "archive",
    credit: {
      author: "@vastsa",
      authorUrl: "https://github.com/vastsa",
      label: "PR #2972",
      url: "https://github.com/vastsa/PI-Desktop/pull/2972"
    },
    action: {
      label: "Open settings",
      target: {
        kind: "settings",
        tab: "behavior"
      }
    }
  },
  {
    id: "context",
    tag: "New · Chat",
    title: "Choose how long chats are condensed",
    paragraphs: [
      "One setting applies to every chat. The Codex style keeps your recent messages ahead of the summary.",
      "If the strategy is unavailable or compression fails, the request stops instead of switching strategies."
    ],
    preview: "context",
    credit: {
      author: "@vastsa",
      authorUrl: "https://github.com/vastsa",
      label: "PR #2981",
      url: "https://github.com/vastsa/PI-Desktop/pull/2981"
    },
    action: {
      label: "Open settings",
      target: {
        kind: "settings",
        tab: "chat"
      }
    }
  },
  {
    id: "preview",
    tag: "New · Settings",
    title: "Choose whether to receive test builds",
    paragraphs: [
      "Join the preview program in About for early builds. Leaving keeps your installed build until the next stable release.",
      "Both channels share local data. A migration in a test build can prevent older versions from working."
    ],
    preview: "preview",
    credit: {
      author: "@Tioit-Wang",
      authorUrl: "https://github.com/Tioit-Wang",
      label: "PR #2855",
      url: "https://github.com/vastsa/PI-Desktop/pull/2855"
    },
    action: {
      label: "Open settings",
      target: {
        kind: "settings",
        tab: "about"
      }
    }
  },
  {
    id: "cookies",
    tag: "New · Browser",
    title: "Bring Chrome sign-ins to the browser on Mac",
    paragraphs: [
      "On macOS, choose a Chrome profile in System settings and click Import. Cookies are copied locally to the built-in browser.",
      "Clear removes every cookie in the built-in browser, not just the ones you imported."
    ],
    preview: "cookies",
    credit: {
      author: "@zszz3",
      authorUrl: "https://github.com/zszz3",
      label: "PR #2155",
      url: "https://github.com/vastsa/PI-Desktop/pull/2155"
    },
    action: {
      label: "Open settings",
      target: {
        kind: "settings",
        tab: "system"
      }
    }
  }
];

export default cards;
