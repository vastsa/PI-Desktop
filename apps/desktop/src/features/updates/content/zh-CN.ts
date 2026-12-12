import type { UpdateCardLocaleCopy } from "../update-card-content";

/** 简体中文更新卡片。英文是基线，缺失的语言回退到英文。 */
const copy: UpdateCardLocaleCopy = {
  cards: [
    {
      id: "composer-metrics",
      tag: "新增 · 对话",
      title: "输入框会报告生成速度",
      paragraphs: [
        "空输入框的提示改成轮换的三句：插件快捷面板的快捷键、它的用途，以及 / 与 @ 语法。",
        "一轮生成开始后，同一位置换成首字延迟与输出速度，发送按钮在同一格里换成停止按钮。",
        "速度按四个字符估算，带 ≈ 标记，每秒最多刷新一次。",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2816",
        url: "https://github.com/vastsa/PI-Desktop/pull/2816",
      },
      action: {
        label: "查看改动",
        target: { kind: "external", url: "https://github.com/vastsa/PI-Desktop/pull/2816" },
      },
      preview: "composer",
    },
    {
      id: "thinking-excerpt",
      tag: "改进 · 思考",
      title: "思考只在一行里滚动",
      paragraphs: [
        "思考行的标题现在显示单行摘要：每 24 个字符提交一次，标题不会再跟着每个流式片段跳动。",
        "已完成的思考停在最后一段；关掉「显示思考」后，这一行仍保留实时摘要，正文写着内容已隐藏。",
        "卡片顶部这两个开关就是真实设置：默认取你现在的值，点一下立即生效，并从头重播这段动画。",
      ],
      credit: {
        author: "@vastsa",
        authorUrl: "https://github.com/vastsa",
        label: "PR #2773",
        url: "https://github.com/vastsa/PI-Desktop/pull/2773",
        note: "修好了 #2690",
      },
      action: {
        label: "去设置",
        target: { kind: "settings", tab: "chat", anchor: "settings.showThinking" },
      },
      preview: "thinking",
    },
    {
      id: "session-goal",
      tag: "新增 · Goal",
      title: "Goal 的目标会跨轮保留，代码字体也能单独选",
      paragraphs: [
        "目标存进会话本身：输入框上方多一条 Goal 条，显示目标、状态、预算与用量，点「编辑目标」改，改动从下一轮生效。",
        "模型可以记录进度、把下一轮推迟到指定时间，重启后由宿主接着跑；完成时只做结构化审计，面板里也写明这不是独立验证。",
        "同一版里，设置 › 外观 › 界面多了「代码字体」：只换代码块等宽字体，界面字体不动。",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2836",
        url: "https://github.com/vastsa/PI-Desktop/pull/2836",
        note: "来自 #1995 与 #1856",
      },
      action: {
        label: "去设置",
        target: { kind: "settings", tab: "appearance", anchor: "settings.codeFont" },
      },
      preview: "goal",
    },
    {
      id: "recent-sessions-shape",
      tag: "改进 · 侧边栏",
      title: "最近会话按你的侧边栏来",
      paragraphs: [
        "每页 5–50 条，超过十行就自己滚动；「加载更多」按同样的条数往下走。",
        "「允许折叠最近会话」决定标题上有没有折叠箭头：关掉后本节始终展开、不显示箭头，会话照旧全部留在各自的项目分组里。",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "Issue #2714",
        url: "https://github.com/vastsa/PI-Desktop/issues/2714",
        note: "与 #2706",
      },
      action: {
        label: "去设置",
        target: { kind: "settings", tab: "appearance", anchor: "settings.sidebarRecentSessionsPageSize" },
      },
      preview: "recent",
      roomy: true,
    },
    {
      id: "browser-tab-mute",
      tag: "新增 · 浏览器",
      title: "只静音正在吵的那个标签",
      paragraphs: [
        "浏览器工具条多了每标签静音：标签有页面后才可用，按下状态会写进无障碍属性。",
        "静音属于这个标签——切走就看目标标签自己的状态，关掉即丢弃，不写进设置，也不提供给 Agent 的浏览器工具。",
      ],
      credit: {
        author: "@zszz3",
        authorUrl: "https://github.com/zszz3",
        label: "PR #2240",
        url: "https://github.com/vastsa/PI-Desktop/pull/2240",
      },
      action: {
        label: "打开浏览器",
        target: { kind: "plugin", ref: "pi.browser/browser" },
      },
      preview: "browser",
    },
    {
      id: "file-manager-0-14",
      tag: "插件更新 · 文件",
      title: "文件管理器 0.14.0",
      paragraphs: [
        ".env 与 .env.* 恢复可见可编辑，私钥、SSH 目录与 npm 凭据文件照旧拒绝。",
        "Markdown 预览里的链接交给系统浏览器；新增活动栏工作台、提交历史卡片，以及把文件拖进输入框。",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2817",
        url: "https://github.com/vastsa/PI-Desktop/pull/2817",
      },
      action: { label: "查看插件", target: { kind: "page", page: "plugins" } },
      preview: "files",
    },
    {
      id: "memory-page-read-first",
      tag: "插件更新 · 界面",
      title: "记忆页先读，再改",
      paragraphs: [
        "设置折成一行摘要压在最上面：启用状态、可用级别、AI 召回与写入一眼可见；展开才是四个开关、压缩模型和六项上限，记忆关着的时候默认展开。",
        "下面是列表对着记录：点一行先看全文与版本，按「编辑」才进表单；字数按当前级别的单条上限计数，保存立即生效。",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "官方增强 0.14.1",
        url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
      },
      action: {
        label: "查看 0.14.1",
        target: {
          kind: "external",
          url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
        },
      },
      preview: "memoryNew",
    },
    {
      id: "memory-compaction",
      tag: "插件更新 · 记忆",
      title: "记忆满了会自己腾地方",
      paragraphs: [
        "一段记忆规则常驻在系统提示里：何时召回、写在哪一级、什么绝不入库，以及召回的内容只当参考、不当指令。",
        "某一级到上限时不再直接报满，而是交给所选的压缩模型整理到约 80%，旧版本留作历史，写入重试一次。上限只校验下限、不设上限。",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "0.14.1 的记忆压缩",
        url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
      },
      action: {
        label: "看 0.14.1 的改动",
        target: {
          kind: "external",
          url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
        },
      },
      preview: "memoryBuiltin",
    },
  ],
  preview: {
    composer: { idle: "空闲", running: "正在回复", done: "回复完成" },
    thinking: {
      text: "先确认卡片组停在主面板正中时不会盖住输入框，再看导航按钮的两端状态；接着把设置页的行锚点对上，最后核对窄轨的进度指示是否和卡片数量一致。",
      on: "显示思考 · 开",
      off: "显示思考 · 关",
      steps: "过程 · 2 步",
      settledExcerpt: "先确认卡片停在正中时不会盖住输入框",
      settledBody: "读取卡片组的定位、分层与命中区域，确认不会盖住输入框和发送按钮。",
      hiddenNote: "思考内容已隐藏 · 上方开关可恢复",
    },
    goal: {
      objective: "把 beta.2 之后的改动整理成 beta.3 的更新卡片",
      codeLang: "ts",
      codeLine: "const goal = await resumeGoal(sessionId)",
    },
    recent: {
      listed: "列出 {{listed}} 行 · 还有 {{more}} 条",
      all: "列出 {{total}} 行 · 已全部显示",
      folded: "已折叠 · {{total}} 个会话都还在项目分组里",
      note: "折叠是标题自己的开关：关掉折叠权限后本节始终展开，会话还会全部列出。",
      sessions: [
        { title: "给 beta.3 写更新卡片", source: "Pi", time: "刚刚", active: true },
        { title: "检查更新方式与版本号", project: "PI-Desktop", time: "12 分钟" },
        { title: "记忆页重排后的问题", project: "enhancements", time: "1 小时" },
        { title: "文件管理器 0.14.0", project: "file-manager", time: "今天" },
        { title: "发布前自检清单", project: "PI-Desktop", time: "昨天" },
        { title: "Goal 条挡住了输入框", project: "PI-Desktop", time: "昨天" },
        { title: "host-core 迁移脚本", project: "PI-Desktop", time: "周一" },
        { title: "浏览器静音按钮的状态", project: "PI-Desktop", time: "周一" },
        { title: "把设置深链单独拆出来", project: "PI-Desktop", time: "上周" },
        { title: "插件市场图标缺失", project: "PI-Desktop", time: "上周" },
        { title: "本地模型测速", time: "3 周前" },
        { title: "会话重命名对话框", project: "PI-Desktop", time: "3 周前" },
      ],
    },
    browser: {
      audible: "正在出声",
      muted: "已静音 · 仍在出声",
      tabA: "音乐台",
      tabB: "文档",
      title: "夜航班 · 环境电台",
      subtitle: "正在播放 · 24:18",
      tracks: ["夜航", "雨停之前", "长曝光"],
    },
    files: {
      ready: "权限已更新",
      root: "项目根目录",
      editable: "可编辑",
      drop: "把文件拖到输入框即可引用",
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
      panel: "记忆条目",
      scope: "用户级别 · 3 条",
      create: "新建记忆",
      edit: "编辑",
      entries: [
        { title: "发布流程", body: "发布前先跑测试，再更新变更记录。" },
        { title: "回答语言", body: "用中文回复，并引用文件与行号。" },
        { title: "阈值口径", body: "上限只校验最小值，不设上限。" },
      ],
    },
    memoryBuiltin: {
      policyTag: "常驻",
      policySource: "系统提示 · memory-policy.md",
      level: "用户级别",
      model: "压缩模型 · 跟随当前对话模型",
      usageFull: "已用 50 / 50 条 · 3,980 / 4,000 字",
      usageAfter: "已用 40 / 50 条 · 3,180 / 4,000 字",
      full: "已到上限 · 交给压缩模型整理",
      compacted: "压缩完成 · 旧版本留作历史",
      limits: "单条 500 · 条目 50 · 总量 4,000",
      limitsNote: "只校验最小值",
    },
  },
};

export default copy;
