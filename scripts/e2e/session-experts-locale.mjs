import { isDeepStrictEqual } from "node:util";

// Suite G exercises the same bundled Expert before and after its first send.
const copy = {
  en: {
    language: "English",
    auditor: "Security Auditor",
    chip: "Secur…",
    description: "Reviews authentication, dependency vulnerabilities, and security compliance.",
    source: "From Chinese Expert Studio",
    helper: "Code Assistant",
    monogram: "C",
  },
  "zh-CN": {
    language: "简体中文",
    auditor: "安全审计专家",
    chip: "安全审计专…",
    description: "专注于鉴权、依赖漏洞与安全合规审计。",
    source: "来自 中文专家套件",
    helper: "代码助手",
    monogram: "代",
  },
};

export async function switchAppLanguage(renderer, locale) {
  await renderer.click('[data-nav="settings"]');
  await renderer.until(() => {
    const items = document.querySelectorAll('[data-surface="settings-dialog"] .settings-nav-label');
    const appearance = [...items].find((el) => /^(Appearance|外观)$/.test(el.textContent.trim()));
    const button = appearance?.closest("button");
    button?.click();
    return Boolean(button);
  }, null, "Settings → Appearance");
  await renderer.click(".settings-language-trigger");
  const { language } = copy[locale];
  await renderer.until((name) => {
    const options = document.querySelectorAll(".settings-language-option-native");
    const button = [...options].find((el) => el.textContent.trim() === name)?.closest("button");
    button?.click();
    return Boolean(button);
  }, language, `choose ${locale}`);
  await renderer.until((name) => document.querySelector(".settings-language-trigger-label")?.textContent === name,
    language, `selected ${locale}`);
  await renderer.click('[data-nav="close-settings"]');
  await renderer.until(() => !document.querySelector('[data-surface="settings-dialog"]'), null, "settings closed");
}

// Leave the submenu open so the caller can select once, then inspect without reselecting.
export async function checkExpertMenu(renderer, check, locale) {
  await renderer.click('[data-testid="composer-plus-summon-expert"]');
  const menu = await renderer.until(() => {
    const option = (id) => document.querySelector(`[data-expert-option="${id}"]`);
    const auditor = option("pi.expert-cn-studio:cn-sec-auditor");
    const helper = option("pi.expert-cn-studio:cn-code-helper");
    const untranslated = option("example.sec-ops:sec-ops");
    if (!auditor || !helper || !untranslated) return null;
    const avatar = helper.querySelector(".expert-avatar");
    return {
      auditor: auditor.textContent,
      description: auditor.title,
      image: Boolean(auditor.querySelector(
        '[data-avatar-kind="image"] .expert-avatar-img[src^="data:image/svg+xml;base64,"]',
      )),
      helper: helper.textContent,
      monogram: avatar?.dataset.avatarKind === "fallback" ? avatar.textContent.trim() : null,
      original: untranslated.textContent,
      originalDescription: untranslated.title,
    };
  }, null, `Expert submenu (${locale})`);
  const expected = copy[locale];
  check(
    `6b. ${locale} menu shows translated names, tooltip, image and monogram`,
    menu.auditor.includes(expected.auditor) && menu.description === expected.description && menu.image &&
      menu.helper.includes(expected.helper) && menu.monogram === expected.monogram,
    JSON.stringify(menu),
  );
  check(
    `6b. ${locale} keeps the untranslated Expert's original label and description`,
    menu.original.includes("SecOps Commander") &&
      menu.originalDescription === "Multi-subagent security operations expert (v1/v2/v3)",
  );
}

export async function checkExpertCard(renderer, check, hoverExpertChip, status, locale) {
  const selector = status === "draft"
    ? '[data-testid="composer-expert-draft-badge"]'
    : '[data-testid="composer-expert-locked"]';
  const { auditor, chip, description, source } = copy[locale];
  await renderer.until(
    ({ selector, label }) => document.querySelector(selector)?.ariaLabel?.includes(label),
    { selector, label: auditor },
    `${status} chip refreshed to ${auditor}`,
  );
  await hoverExpertChip(renderer, selector);
  const actual = await renderer.run((selector) => {
    const chip = document.querySelector(selector);
    const card = document.querySelector('[data-testid="composer-expert-card"].is-open');
    const image = '.expert-avatar-img[src^="data:image/svg+xml;base64,"]';
    const text = (key) => card.querySelector(`[data-testid="composer-expert-card-${key}"]`)?.textContent;
    return {
      chip: chip.querySelector('[data-testid="composer-expert-chip-name"]')?.textContent,
      images: chip.querySelector(image)?.complete && Boolean(card.querySelector(image)),
      status: card.dataset.expertStatus,
      name: text("name"),
      version: text("version"),
      description: text("desc"),
      source: card.querySelector(".composer-expert-card-plugin")?.textContent,
      modes: card.querySelectorAll(".composer-expert-card-mode-pill").length,
    };
  }, selector);
  const expected = { chip, images: true, status, name: auditor, version: "v1.0.0", description, source, modes: 2 };
  const matches = isDeepStrictEqual(actual, expected);
  check(
    `6c. ${locale} ${status} chip and card show the localized Expert and source plugin`,
    matches,
    JSON.stringify(matches ? actual : { expected, actual }),
  );
}
