export function panelLocale(locale) {
  return /^zh(?:[-_]|$)/i.test(locale ?? "") ? "zh-CN" : "en";
}

const en = {
  title: "Official Enhancements",
  intro: "Everything here is saved as you change it: switches at once, instructions a moment after you stop typing.",
  on: "On",
  off: "Off",
  switchLabel: (title, state) => `${title}: ${state}`,
  instruction: "Instruction prompt",
  model: "Model",
  noModels: "No model is enabled yet; add one in Settings.",
  thinking: "Thinking level",
  noReasoning: "The selected model does not support reasoning.",
  thinkingDefault: "Model's own default",
  levels: { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Maximum" },
  loadError: (detail) => `Could not load settings: ${detail}`,
  retry: "Retry",
  loading: "Loading…",
  staleTitle: "The running plugin is older than this window.",
  staleHint: "Load the updated plugin folder again from Plugins and approve its permissions if prompted. Settings are read-only until then.",
  followSession: (name) => (name ? `Follow the session model (${name})` : "Follow the session model"),
  modelChainHint: (session, recent) => session
    ? "Uses the model this conversation answers with, so switching the conversation's model switches this too."
    : recent
      ? `No conversation is open, so the model the last session used (${recent}) answers.`
      : "No conversation is open yet; the first model a session selects will answer.",
  promptBlankHint: "Left blank, the built-in instruction comes back when you click away.",
  saving: "Saving…",
  suggestion: "Next-message suggestion",
  suggestionDescription: "After an assistant turn, suggest a likely next message. Use Tab to accept or Esc to dismiss.",
  suggestionHint: (n) => `At most ${n} suggestions per minute, written from the end of the conversation.`,
  suggestionUnsupported: "This version of PI-Desktop does not support Composer suggestions.",
  suggestionFailure: (detail) => `The host refused the last suggestion or conversation read (${detail}). If this is a permission error, reload the plugin folder to confirm access.`,
  suggestionPromptHint: "Sent as the system instruction. The conversation tail is sent as the message.",
  enhancement: "Prompt enhancement",
  enhancementDescription: "Rewrites a draft on request. The Composer action remains visible when off but does not send a model request.",
  testing: "Testing…",
  test: "Test model",
  enhancementPromptHint: "Sent as the system instruction. The draft is sent as the message.",
  titles: "Session titles",
  titlesDescription: "Names a session from its first exchange while it still has a placeholder title.",
  titlesHint: (n) => `Attempts after a completed turn, without overriding a manual title. Up to ${n} titles per minute.`,
  titleLength: "Title length",
  titleLengthHint: (min, max) => `From ${min} to ${max} characters.`,
  titlePromptHint: "Sent as the system instruction. The first user message, first reply, and character limit are sent as the message.",
  privacy: "Suggestions, prompt enhancement, and session titles send limited inputs to the selected model. Memory stays local until recalled into a conversation.",
  noModel: "No model is available.",

  /* Panel chrome */
  navSectionCapabilities: "Capabilities",
  navSectionWorkspace: "Workspace",
  navCapabilities: "Capabilities",
  navMemory: "Memory",
  navAbout: "About",
  statusOn: (n, total) => `${n} of ${total} on`,
  autoSave: "Saved as you change it — there is nothing to submit.",
  pageCapabilitiesCaption: "Suggestion, enhancement, and titles each have their own switch and model.",
  pageMemoryCaption: "Preferences and facts kept at user or project level.",

  /* Capability pages */
  modelSection: "Model",
  instructionSection: "Instruction",
  promptDisclosure: (chars, max) => `${chars} / ${max} characters`,
  modelTestSection: "Connection test",
  modelTestSectionHint: "Sends one small completion so a misconfigured provider shows up here rather than in the Composer.",
  testIdle: "Not tested in this window yet.",
  capabilityOffHint: "Turn this on to edit its model and instruction.",

  /* About page */
  aboutIntro: "What this plugin does, what it sends, and where it stores it.",
  aboutStorage: "Local storage",
  aboutStorageText: "Settings live in this plugin's own data folder. Memory entries stay on this machine and are only sent when the assistant recalls them into a conversation.",
  aboutSends: "What leaves this machine",
  aboutSendsText: "Suggestion uses the tail of the conversation; enhancement uses the draft alone; titles use the first user message and the first reply. When a memory level is full, one completion compacts the entries that are already there so the new one fits. Nothing else is sent, and each capability stops sending as soon as its switch is off.",
  aboutPermissions: "Permissions",
  permissionComplete: "Answer with the selected model",
  permissionComposer: "Add the Enhance prompt action to the Composer",
  permissionSuggest: "Offer one suggestion in the Composer placeholder",
  permissionSession: "Read the live session: its model and, for suggestions, its latest messages",
  permissionTitle: "Read a bounded first-turn excerpt and set the session title",
  permissionTool: "Register the memory tool the assistant can call",
  permissionPrompt: "Add the fixed memory guidance to the agent's instructions",
};

const zh = {
  title: "官方增强功能",
  intro: "此页所有改动都会自动保存：开关立即生效，指令提示词在停止输入后稍候保存。",
  on: "开启",
  off: "关闭",
  switchLabel: (title, state) => `${title}：${state}`,
  instruction: "指令提示词",
  model: "模型",
  noModels: "尚未启用模型，请先在设置中添加。",
  thinking: "推理强度",
  noReasoning: "所选模型不支持推理。",
  thinkingDefault: "模型自身默认",
  levels: { off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" },
  loadError: (detail) => `无法加载设置：${detail}`,
  retry: "重试",
  loading: "正在加载…",
  staleTitle: "正在运行的插件版本早于此窗口。",
  staleHint: "请在插件页重新加载更新后的插件目录，并在需要时授权。在此之前，设置为只读。",
  followSession: (name) => (name ? `跟随会话模型（${name}）` : "跟随会话模型"),
  modelChainHint: (session, recent) => session
    ? "使用当前会话正在回答的模型；切换会话的模型，这里也随之切换。"
    : recent
      ? `当前没有打开的会话，因此使用最近一次会话选用的模型（${recent}）。`
      : "当前没有打开的会话；此后首个会话选用的模型将用于这里。",
  promptBlankHint: "留空时，离开输入框后会恢复内置指令。",
  saving: "正在保存…",
  suggestion: "下一条消息建议",
  suggestionDescription: "助手完成一轮回复后，提供一条可能的后续消息。按 Tab 接受，按 Esc 关闭。",
  suggestionHint: (n) => `根据对话尾部生成。每分钟最多 ${n} 条。`,
  suggestionUnsupported: "此版本的 PI-Desktop 不支持输入框建议。",
  suggestionFailure: (detail) => `宿主拒绝了上次建议或对话读取（${detail}）。如果是权限问题，请重新加载插件目录并确认授权。`,
  suggestionPromptHint: "作为系统指令发送。近期对话作为消息发送。",
  enhancement: "提示词增强",
  enhancementDescription: "按需改写草稿。关闭后，输入框中的增强入口仍可见，但不会请求模型。",
  testing: "正在测试…",
  test: "测试模型",
  enhancementPromptHint: "作为系统指令发送。草稿作为消息发送。",
  titles: "自动会话标题",
  titlesDescription: "会话仍使用占位标题时，根据首轮对话生成标题。",
  titlesHint: (n) => `回合正常结束后尝试生成，不覆盖手动标题。每分钟最多生成 ${n} 个标题。`,
  titleLength: "标题长度",
  titleLengthHint: (min, max) => `${min} 至 ${max} 个字符。`,
  titlePromptHint: "作为系统指令发送。首条用户消息、首条回复和字数限制作为消息发送。",
  privacy: "消息建议、提示词增强和自动标题会将有限的输入发送至所选模型。记忆在召回到会话之前保存在本机。",
  noModel: "没有可用的模型。",
  pageMemoryCaption: "按用户级和项目级保存的偏好与事实。",
  pageCapabilitiesCaption: "消息建议、提示词增强和自动标题各有独立开关与模型。",

  /* Panel chrome */
  navSectionCapabilities: "能力",
  navSectionWorkspace: "工作区",
  navCapabilities: "能力概览",
  navMemory: "记忆",
  navAbout: "关于",
  statusOn: (n, total) => `${total} 项中已开启 ${n} 项`,
  autoSave: "改动会自动保存，无需提交。",

  /* Capability pages */
  modelSection: "模型",
  instructionSection: "指令",
  promptDisclosure: (chars, max) => `${chars} / ${max} 字符`,
  modelTestSection: "连通性测试",
  modelTestSectionHint: "发送一次很短的请求，让配置有误的服务商在这里暴露，而不是等到输入框里才失败。",
  testIdle: "本次窗口中尚未测试。",
  capabilityOffHint: "开启后才能编辑模型和指令。",

  /* About page */
  aboutIntro: "这个插件做什么、发送什么、把数据存在哪里。",
  aboutStorage: "本地存储",
  aboutStorageText: "设置保存在本插件自己的数据目录中。记忆条目只存在这台机器上，只有在助手把它召回进对话时才会送出。",
  aboutSends: "离开本机的内容",
  aboutSendsText: "消息建议使用对话尾部；提示词增强只使用草稿；自动标题使用首条用户消息和首条回复。记忆级别已满时，会用一次补全把已有条目压缩，以便写入新的一条。除此之外不会发送任何内容，关闭开关后立即停止发送。",
  aboutPermissions: "权限",
  permissionComplete: "用所选模型完成请求",
  permissionComposer: "在输入框中加入「增强提示词」操作",
  permissionSuggest: "在输入框占位处提供一条建议",
  permissionSession: "读取当前会话：其模型，以及建议所需的近期消息",
  permissionTitle: "读取有限的首轮内容并设置会话标题",
  permissionTool: "注册助手可调用的记忆工具",
  permissionPrompt: "把固定的记忆使用说明补充到 Agent 指令中",
};

export function panelCopy(locale) {
  return panelLocale(locale) === "zh-CN" ? zh : en;
}

export function panelError(copy, error) {
  if (error?.code === "ENHANCEMENT_NO_MODEL") return copy.noModel;
  if (error?.code === "ENHANCEMENT_DISABLED") return copy.enhancementOff;
  return error?.code ? `${copy.failed} (${error.code})` : copy.failed;
}
