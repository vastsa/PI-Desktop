import type { UpdateCard } from "../update-card-model";

const cards: readonly UpdateCard[] = [
  {
    id: "usage",
    tag: "新增 · 对话",
    title: "这一轮用了多少 Token？",
    paragraphs: [
      "回复结束后，把鼠标移到回复下方的用量数字上，或用键盘聚焦它，就能展开明细。",
      "这里统计的是这一轮，不是整个会话。输入和输出分开列出，有缓存数据时还能看到命中率。"
    ],
    preview: "usage",
    credit: {
      author: "@vastsa",
      authorUrl: "https://github.com/vastsa",
      label: "PR #2949",
      url: "https://github.com/vastsa/PI-Desktop/pull/2949"
    },
    action: {
      label: "查看改动",
      target: {
        kind: "external",
        url: "https://github.com/vastsa/PI-Desktop/pull/2949"
      }
    }
  },
  {
    id: "archive",
    tag: "新增 · 侧边栏",
    title: "让闲置会话自动归档",
    paragraphs: [
      "在设置里选 7、14 或 30 天。超过这段时间没动过的会话会自动归档，内容不会删除。",
      "置顶、当前、空白和仍有任务或待处理操作的会话会保留。手动恢复后，有新活动才会重新计时。"
    ],
    preview: "archive",
    credit: {
      author: "@vastsa",
      authorUrl: "https://github.com/vastsa",
      label: "PR #2972",
      url: "https://github.com/vastsa/PI-Desktop/pull/2972"
    },
    action: {
      label: "去设置",
      target: {
        kind: "settings",
        tab: "behavior"
      }
    }
  },
  {
    id: "context",
    tag: "新增 · 对话",
    title: "选择长对话的压缩方式",
    paragraphs: [
      "在对话设置里选择压缩策略，所有会话都用这项设置。选用 Codex 风格时，最近的用户消息会保留在摘要前。",
      "如果所选策略不可用或压缩失败，本次请求会停止，不会自动换用其他策略。"
    ],
    preview: "context",
    credit: {
      author: "@vastsa",
      authorUrl: "https://github.com/vastsa",
      label: "PR #2981",
      url: "https://github.com/vastsa/PI-Desktop/pull/2981"
    },
    action: {
      label: "去设置",
      target: {
        kind: "settings",
        tab: "chat"
      }
    }
  },
  {
    id: "preview",
    tag: "新增 · 设置",
    title: "自己决定是否接收测试版",
    paragraphs: [
      "在「关于」里加入预览体验计划，就能优先收到测试版。退出后不会立即降级，已装的测试版会保留到下个正式版发布。",
      "两个版本共用本地数据。测试版一旦迁移了数据，旧版可能就无法再使用。"
    ],
    preview: "preview",
    credit: {
      author: "@Tioit-Wang",
      authorUrl: "https://github.com/Tioit-Wang",
      label: "PR #2855",
      url: "https://github.com/vastsa/PI-Desktop/pull/2855"
    },
    action: {
      label: "去设置",
      target: {
        kind: "settings",
        tab: "about"
      }
    }
  },
  {
    id: "cookies",
    tag: "新增 · 浏览器",
    title: "在 Mac 上沿用 Chrome 登录状态",
    paragraphs: [
      "在系统设置里选一个 Chrome 配置文件，点击「导入」，将 Cookie 复制到内置浏览器。仅限 macOS，数据保存在本机。",
      "「清除」会删除内置浏览器的全部 Cookie，不只删除这次导入的部分。"
    ],
    preview: "cookies",
    credit: {
      author: "@zszz3",
      authorUrl: "https://github.com/zszz3",
      label: "PR #2155",
      url: "https://github.com/vastsa/PI-Desktop/pull/2155"
    },
    action: {
      label: "去设置",
      target: {
        kind: "settings",
        tab: "system"
      }
    }
  }
];

export default cards;
