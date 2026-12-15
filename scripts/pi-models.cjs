const config = require("../.github/pi-models.json");

function profile(stage, source = config) {
  const item = Object.hasOwn(source.stages, stage) && source.stages[stage];
  if (!item || ![item.provider, item.model].every((value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(value)) ||
      !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(item.thinking)) {
    throw new Error("Invalid Pi configuration for " + stage);
  }
  const base = new URL(source.base_url);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash ||
      !["openai-completions", "openai-responses"].includes(source.api_style)) {
    throw new Error("Expected an HTTPS Pi endpoint and supported API style");
  }
  return { stage, provider: item.provider, model: item.model, thinking: item.thinking,
    base_url: source.base_url, api_style: source.api_style };
}

function mentionCommand(context) {
  const opened = context.eventName === "issues";
  const payload = context.payload ?? {};
  const text = opened ? payload.issue?.body : payload.comment?.body ?? payload.review?.body;
  const command = /(?:^|\s)@pi[\s\p{P}]+(help|refine|analyze|review)(?![\p{L}\p{M}\p{N}_])/iu.exec(text ?? "")?.[1].toLowerCase();
  return opened && command !== "help" ? "analyze" : command;
}

function mentionStage(context) {
  const command = mentionCommand(context);
  if (command === "help" || command === "refine") return command;
  return command ? "analysis" : "implementation";
}

function select(core, stage) {
  for (const [key, value] of Object.entries(profile(stage))) core.setOutput(key, value);
}

module.exports = { profile, select, mentionCommand, mentionStage };
