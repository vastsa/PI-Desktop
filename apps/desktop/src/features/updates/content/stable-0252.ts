import type { UpdateCard } from "../update-card-model";

const sources = {
  tasks: ["vastsa", 3009],
  find: ["vastsa", 3210],
  experts: ["vastsa", 3009],
  budget: ["vastsa", 3184],
  schedule: ["Woesch-Nich", 3023],
} as const;

export type StableTopic = keyof typeof sources;

type Copy = Record<StableTopic, Pick<UpdateCard, "title" | "tag" | "paragraphs">>;

const english: Copy = {
  tasks: {
    tag: "Improved · Chat",
    title: "Find Plan and Goal under +",
    paragraphs: [
      "In a local chat, open + at the bottom left. Pick Plan to outline the work or Goal to keep working toward an objective. Only one can run at a time.",
      "Your chats stay intact. Custom modes are retired, and unfinished plans and goals from the old version are archived rather than resumed.",
    ],
  },
  find: {
    tag: "New · Chat",
    title: "Find a message in this conversation",
    paragraphs: [
      "Press ⌘F on Mac or Ctrl+F on Windows and Linux, then type a keyword. Enter moves to the next match and Shift+Enter goes back.",
      "Search covers your messages and replies already loaded in this chat. Use the find bar to load earlier messages if you need to go further back.",
    ],
  },
  experts: {
    tag: "New · Experts",
    title: "Choose an expert for a new chat",
    paragraphs: [
      "Open + in a new local chat and choose Summon Expert. You’ll see this option when an enabled plugin provides an expert.",
      "Hover over the avatar to see the plugin and supported modes. Once you send the first message, start a new chat to switch experts.",
    ],
  },
  budget: {
    tag: "New · Models",
    title: "Set a context limit for each model",
    paragraphs: [
      "In the model picker, drag an adjustable context size or use the scroll wheel. You can cut one model from 256K to 128K without changing the others.",
      "The minimum you can set is 128K. The app saves the percentage per provider and model. Double-click the number to restore 100%.",
    ],
  },
  schedule: {
    tag: "Improved · Scheduled tasks",
    title: "Keep daily reports in one chat",
    paragraphs: [
      "In the task editor, choose Reuse one conversation. Pick an existing chat under Target session to send each daily report there.",
      "Only regular chats with the same workspace and mode appear. Leave the target on Auto to let the app choose.",
    ],
  },
};

const chinese: Copy = {
  tasks: {
    tag: "改进 · 对话",
    title: "在「＋」里选规划或目标",
    paragraphs: [
      "在本地对话里，点输入框左下角的「＋」。选「规划」先拟计划，或选「目标」持续推进。同一时间只能选一种。",
      "升级后，历史对话会保留。旧版自定义模式不再可用，未完成的旧规划和目标会归档，不会自动继续。",
    ],
  },
  find: {
    tag: "新增 · 对话",
    title: "在当前对话里找一句话",
    paragraphs: [
      "按 ⌘F（Windows 和 Linux 用 Ctrl+F），输入关键词。按 Enter 跳到下一条，按 Shift+Enter 回到上一条。",
      "只查找当前已加载的提问和回复。要找更早的内容，可以在查找栏里加载之前的消息。",
    ],
  },
  experts: {
    tag: "新增 · 会话专家",
    title: "给新对话选一位专家",
    paragraphs: [
      "如果已启用的插件提供专家，新建本地对话时就能从「＋」里选择「召唤专家」。",
      "把鼠标移到专家头像上，查看来源和可用模式。发出第一条消息后，想换专家就要新建对话。",
    ],
  },
  budget: {
    tag: "新增 · 模型",
    title: "单独调整模型的上下文上限",
    paragraphs: [
      "打开输入框里的模型列表，左右拖动可调的上下文数字，或用滚轮微调。比如把 256K 调到 128K，不会影响其他模型。",
      "上限不能调到 128K 以下。应用会按服务商和模型分别记住比例，双击数字即可恢复到 100%。",
    ],
  },
  schedule: {
    tag: "改进 · 定时任务",
    title: "让每份日报都发到同一对话",
    paragraphs: [
      "编辑定时任务时，选「复用同一会话」，再从「目标会话」里选一个已有对话。每天的报告就会发到那里。",
      "列表只显示工作区和模式都匹配的普通对话。保留「自动」则由系统选择。",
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
        : { label: zh ? "查看改动" : "See the change", target: { kind: "external", url } },
    };
  });
}
