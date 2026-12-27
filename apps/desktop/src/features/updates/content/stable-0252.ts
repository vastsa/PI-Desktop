import type { UpdateCard } from "../update-card-model";

const sources = {
  tasks: ["vastsa", 3009],
  experts: ["vastsa", 3009],
  ptc: ["vastsa", 2977],
  model: ["jeffry88", 2772],
  usage: ["vastsa", 2949],
  context: ["Tioit-Wang", 2648],
  compression: ["vastsa", 2981],
  files: ["vastsa", 3038],
  pick: ["zszz3", 2696],
  mobile: ["vastsa", 2623],
  schedule: ["Woesch-Nich", 3023],
} as const;

export type StableTopic = keyof typeof sources;

type Copy = Record<StableTopic, Pick<UpdateCard, "title" | "tag" | "paragraphs">>;

const english: Copy = {
  tasks: {
    tag: "Improved · Chat",
    title: "Find Plan and Goal under +",
    paragraphs: [
      "Choose Plan to draft a plan or Goal to pursue an objective. Only one task can run at a time.",
      "Agent calls tools directly. PTC uses sandboxed scripts. Both remain in the mode menu.",
      "On upgrade: custom modes retire. Chats remain, but unfinished legacy tasks are archived, not resumed.",
    ],
  },
  experts: {
    tag: "New · Experts",
    title: "Choose an expert for a new chat",
    paragraphs: [
      "In a new local chat, open + → Summon expert. This option appears when an enabled plugin provides an expert.",
      "Hover over the expert in the toolbar to see its plugin and supported modes. After the first message, start a new chat to switch experts.",
    ],
  },
  ptc: {
    tag: "New · Execution mode",
    title: "Run several tool calls in one PTC script",
    paragraphs: [
      "Switch from Agent to PTC in the composer. To compare three reports, the model can read and filter them in a sandboxed script and return the summary.",
      "PTC runs regular task tools through scripts. Each call still has its own permission check and any required approval.",
    ],
  },
  model: {
    tag: "Improved · Models",
    title: "Switch models while a task runs",
    paragraphs: [
      "Use the composer to change the model or reasoning level during a desktop task without stopping it.",
      "The current request and its retries keep their original settings. The next model request uses your new selection.",
    ],
  },
  usage: {
    tag: "Improved · Usage",
    title: "How much did this turn cost?",
    paragraphs: [
      "Look below a reply for speed, tokens and available costs. Hover to see input, output and cache hits.",
      "≈ uses model list prices. ≥ is a lower bound when some prices are missing. Check your provider’s bill for actual charges.",
    ],
  },
  context: {
    tag: "New · Session context",
    title: "See what changed in this chat",
    paragraphs: [
      "Open session context at the top right of the chat to see the branch, commit history and files changed in this conversation.",
      "Select a file to review its snapshot or a subagent to read its execution log without scrolling through chat.",
    ],
  },
  compression: {
    tag: "New · Context",
    title: "Choose how long chats are compressed",
    paragraphs: [
      "In Settings → Conversation → Context management, keep the pi-desktop default or choose Codex style to preserve recent user messages in order before the summary.",
      "Trusted plugins can add strategies. Your choice applies to all chats. If it fails or becomes unavailable, the request stops instead of silently switching strategies.",
    ],
  },
  files: {
    tag: "New · Files",
    title: "Find the file from an earlier turn",
    paragraphs: [
      "Open Session artifacts in File Manager. Browse captured versions by turn and save a copy, even when filenames match.",
      "On upgrade: answer versions are gone. Confirming a regeneration, edited resend or error retry permanently removes that answer, later messages and their saved artifacts.",
    ],
  },
  pick: {
    tag: "New · Browser",
    title: "Bring part of a page into chat",
    paragraphs: [
      "Use the picker in the built-in browser, then click a button or region. Its HTML, including child elements, appears as a file in the composer.",
      "Add your request and send it. Picking an element alone never sends a message or edits the page.",
    ],
  },
  mobile: {
    tag: "New · WebUI",
    title: "Pick up the conversation on your phone",
    paragraphs: [
      "Enable LAN WebUI on your desktop and pair your phone to check progress or keep chatting. Keep the computer online.",
      "Authorized devices can review certain tool requests from their own turns. Expert chats are read-only on mobile.",
    ],
  },
  schedule: {
    tag: "Improved · Scheduled tasks",
    title: "Keep daily reports in one chat",
    paragraphs: [
      "Choose Reuse one conversation in the task editor, then select an existing chat. Each report can build on the previous discussion.",
      "Only regular chats with a matching workspace and mode appear. Leave the target on Auto to let the app choose.",
    ],
  },
};

const chinese: Copy = {
  tasks: {
    tag: "改进 · 对话",
    title: "Plan 和 Goal 搬到了「＋」里",
    paragraphs: [
      "点输入框左下角的「＋」，选「规划」先拟计划，或选「目标」持续推进。一次只能运行一种任务。",
      "Agent 和 PTC 仍在模式菜单里，分别直接调用工具或通过沙箱脚本调用。",
      "升级提醒：旧自定义模式已停用。历史对话保留，旧版未完成的任务会归档，不会自动续跑。",
    ],
  },
  experts: {
    tag: "新增 · 会话专家",
    title: "为新对话选一位专家",
    paragraphs: [
      "在本地新对话里，点「＋ → 召唤专家」。启用的插件提供专家时，才会看到这个入口。",
      "选中后，把鼠标移到工具栏的专家头像上，查看来源和支持的模式。发出第一条消息后，要换专家就得新建对话。",
    ],
  },
  ptc: {
    tag: "新增 · 执行模式",
    title: "用 PTC 串起多步工具调用",
    paragraphs: [
      "在输入框左下角，把「智能体」切换为 PTC。比如汇总三份周报，模型可以在沙箱脚本里依次读取、筛选，再把汇总结果带回对话。",
      "PTC 用脚本调用常规任务工具。每次调用仍单独检查权限，需要确认的操作仍会询问你。",
    ],
  },
  model: {
    tag: "改进 · 模型",
    title: "任务还在跑，也能换模型",
    paragraphs: [
      "在桌面端任务运行时，用输入框下方的选择器更换模型或思考强度，不用先停止任务。",
      "当前请求及其重试仍用原配置。下一次模型请求才会采用新选择。",
    ],
  },
  usage: {
    tag: "改进 · 对话统计",
    title: "这轮对话花了多少钱？",
    paragraphs: [
      "回复下方能看到输出速度、Token 总量和可用的费用信息。悬停展开明细，查看输入、输出和缓存命中率。",
      "「≈」表示按模型目录单价估算；「≥」表示部分请求缺少价格，只计入了已知费用。实际扣费以服务商账单为准。",
    ],
  },
  context: {
    tag: "新增 · 会话上下文",
    title: "看看这次对话改了什么",
    paragraphs: [
      "打开对话右上角的会话上下文面板，查看当前分支、提交历史和本次会话的文件改动。",
      "点改动文件查看审阅快照，点子代理查看执行记录。不必翻回之前的消息。",
    ],
  },
  compression: {
    tag: "新增 · 上下文管理",
    title: "长对话怎么压缩，由你选",
    paragraphs: [
      "在「设置 → 对话 → 上下文管理」选择压缩策略。默认使用 pi-desktop 压缩；Codex 风格会在摘要前按顺序保留最近的用户消息。",
      "受信任的插件也能提供自定义策略。选项对所有会话生效；策略不可用或运行失败时，请求会停止，不会自动切回默认策略。",
    ],
  },
  files: {
    tag: "新增 · 文件",
    title: "按对话轮次找回生成的文件",
    paragraphs: [
      "打开文件管理器的「会话产物」，按轮次查看已留存的版本。即使文件同名，也能找到上一次的结果并另存为。",
      "升级提醒：回答不再保留多个版本。确认重新生成、编辑重发或错误重试后，当前回答、后续消息及相关留存产物会永久移除。",
    ],
  },
  pick: {
    tag: "新增 · 浏览器",
    title: "点选网页元素，带进对话",
    paragraphs: [
      "在内置浏览器里点选择工具，再点页面上的按钮或区域。它和子元素的 HTML 会作为附件加入输入框。",
      "补上你的要求，再点发送。选择元素本身不会发送消息，也不会修改网页。",
    ],
  },
  mobile: {
    tag: "新增 · WebUI",
    title: "离开电脑，用手机接着聊",
    paragraphs: [
      "在桌面端开启局域网 WebUI，手机配对后就能查看进度、继续对话。电脑需要保持在线。",
      "经桌面端授权，手机还能处理自己发起的部分工具请求。专家会话在手机上只能查看。",
    ],
  },
  schedule: {
    tag: "改进 · 定时任务",
    title: "让日报回到同一个对话",
    paragraphs: [
      "编辑定时任务时，选择「复用同一会话」，再指定已有对话。每天的结果就能接在之前的讨论后面。",
      "列表只显示工作区和模式匹配的普通会话。不指定时，仍由系统自动选择。",
    ],
  },
};

export function stableCards(zh: boolean): UpdateCard[] {
  const copy = zh ? chinese : english;
  return (Object.keys(sources) as StableTopic[]).map((topic) => {
    const [author, pr] = sources[topic];
    const url = `https://github.com/vastsa/PI-Desktop/pull/${pr}`;
    return {
      ...copy[topic],
      id: topic,
      preview: { topic, zh },
      credit: {
        author: `@${author}`, authorUrl: `https://github.com/${author}`, label: `PR #${pr}`, url,
      },
      action: topic === "schedule"
        ? { label: zh ? "打开定时任务" : "Open scheduled tasks", target: { kind: "page", page: "scheduled" } }
        : topic === "compression"
          ? { label: zh ? "打开对话设置" : "Open chat settings", target: { kind: "settings", tab: "chat" } }
          : { label: zh ? "查看改动" : "View change", target: { kind: "external", url } },
    };
  });
}
