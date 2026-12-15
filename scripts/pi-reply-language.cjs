const authorLanguage = `For the public reply only, determine the language of the original issue or PR from the author-written body, then the title. This overrides instructions to mirror the triggering request, reviewer or later comments. Ignore bilingual form labels, template checklists, linked issues, quotes, code and logs. Use the dominant language of the prose; Japanese is not Chinese just because it contains Han characters.`;

const replyLanguage = `For a Chinese post, reply in Chinese only. Otherwise write two concise, equally informative sections: Chinese first, then the original language (not always English). Label them 中文 and the native language name, for example Français for a French post. If the language is genuinely unknown, use Chinese and English. Keep the same conclusions, examples, evidence, uncertainty and next steps in both. Preserve literal paths, commands, links and identifiers. Do not repeat raw logs or code blocks.`;

function visibleProse(body) {
  const parts = [];
  const blocks = /<!--|```|~~~/g;
  let start = 0;
  for (let match = blocks.exec(body); match; match = blocks.exec(body)) {
    parts.push(body.slice(start, match.index));
    const delimiter = match[0] === "<!--" ? "-->" : match[0];
    const end = body.indexOf(delimiter, blocks.lastIndex);
    if (end === -1) return parts.join("\n");
    start = end + delimiter.length;
    blocks.lastIndex = start;
  }
  parts.push(body.slice(start));
  return parts.join("\n");
}

function staticLocale({ title, body }) {
  const prose = visibleProse(body ?? "").replace(/`[^`\n]+`/g, "")
    .replace(/^[ \t]*(?:#{1,6} |>|[-*] \[[ xX]\]|@pi +help\b).*$/gim, "")
    .replace(/^(?:(?:closes|fixes|refs|resolves) +#\d+|_No response_|https?:\/\/\S+)[ \t]*$/gim, "");
  const text = /\p{L}/u.test(prose) ? prose : title ?? "";
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Hangul}/u.test(text)) return "ko";
  return /\p{Script=Han}/u.test(text) ? "zh" : "en";
}

module.exports = { authorLanguage, replyLanguage, staticLocale };
