import assert from "node:assert/strict";
import { test } from "vitest";
import {
  catalogs,
  en,
  flattenCatalog,
  listedLocales,
  resolveLocale,
  supportedLocales,
  zhCN,
  zhTW,
  ko,
  ptBR,
} from "../src/index.ts";

// Keep the braces: i18next fills only `{{name}}`, and a few native dialogs
// replace a literal `{name}` themselves, so the two are not interchangeable.
function placeholders(value) {
  return [...value.matchAll(/{{\s*([^},\s]+)[^}]*}}|{([A-Za-z_][A-Za-z0-9_]*)}/g)]
    .map((match) => (match[1] ? `{{${match[1]}}}` : `{${match[2]}}`))
    .sort();
}

const english = flattenCatalog(en);

test("offline storage maintenance has localized progress and recovery copy before renderer startup", () => {
  const fields = ["progressTitle", "progressHint", "failedTitle", "failedHint", "continueOriginal", "unavailableHint"];
  const stages = ["scanning", "copying", "verifying", "relocating", "cleaning", "complete", "failed"];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const copy = catalog.settings.storage;
    for (const field of fields) {
      assert.equal(typeof copy[field], "string", `${locale}: ${field}`);
      assert.ok(copy[field].trim(), `${locale}: ${field} must not be blank`);
    }
    assert.deepEqual(Object.keys(copy.stages).sort(), [...stages].sort(), locale);
    for (const stage of stages) assert.ok(copy.stages[stage].trim(), `${locale}: ${stage}`);
    if (locale !== "en") {
      assert.notEqual(copy.progressTitle, en.settings.storage.progressTitle, locale);
      assert.notEqual(copy.failedHint, en.settings.storage.failedHint, locale);
      assert.notEqual(copy.unavailableHint, en.settings.storage.unavailableHint, locale);
    }
  }
});

test("every shipped catalog matches English keys and interpolation variables", () => {
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    assert.deepEqual(Object.keys(flat).sort(), Object.keys(english).sort(), id);
    for (const key of Object.keys(english)) {
      assert.deepEqual(placeholders(flat[key]), placeholders(english[key]), `${id} ${key}`);
    }
  }
});

test("LAN pairing, public access and remote host guidance use each locale's own copy", () => {
  const keys = [
    "lan.enable", "lan.pairDescription", "lan.appDescription", "lan.publicWarning",
    "lan.web.back", "lan.errors.INVALID_PORT", "remote.projectFolder",
    "remote.pathForbidden", "remote.syncWarning", "remote.hostBootstrapFailed",
  ];
  const simplified = flattenCatalog(zhCN);
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of keys) {
      assert.ok(flat[key]?.trim(), `${id} ${key}`);
      if (id !== "en") assert.notEqual(flat[key], english[key], `${id} ${key}`);
      if (id === "zh-TW") assert.notEqual(flat[key], simplified[key], `${id} ${key}`);
    }
  }
});

test("Live Voice preparation and call recovery copy is localized in every shipped catalog", () => {
  const keys = [
    "prepareCall", "details", "workOptions", "allowWork", "noWorkSession",
    "playbackBlocked", "playbackFailed", "mediaReleaseUnconfirmed",
    "callActionFailed", "workNotConnected", "transcript", "transcriptEmpty",
    "userSpeaking", "assistantSpeaking", "muted", "resumePlayback",
    "selectWorkSession", "shareContext", "contextShared",
    "contextNotShared", "createWorkSession", "viewWorkSession", "enableDetail",
    "microphoneDenied", "microphoneUnavailable", "microphoneBusy",
    "phase.connecting", "phase.closing",
  ].map((key) => `liveVoice.${key}`);

  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of keys) {
      assert.equal(typeof flat[key], "string", `${id} ${key}`);
      assert.notEqual(flat[key].trim(), "", `${id} ${key}`);
      if (id !== "en") assert.notEqual(flat[key], english[key], `${id} ${key} must not fall back to English`);
    }
  }

  assert.match(english["liveVoice.enableDetail"], /current Composer session as the default work target/);
  assert.match(english["liveVoice.enableDetail"], /switch sessions by voice/);
});

test("MCP OAuth no-DCR recovery guidance is localized in every shipped catalog", () => {
  const key = "extensions.mcp.authDcrUnavailable";
  for (const [id, catalog] of Object.entries(catalogs)) {
    const value = flattenCatalog(catalog)[key];
    assert.equal(typeof value, "string", `${id} ${key}`);
    assert.notEqual(value.trim(), "", `${id} ${key}`);
    if (id !== "en") assert.notEqual(value, english[key], `${id} ${key} must not fall back to English`);
  }
});

test("canonical thinking levels are not translated catalog entries", () => {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const effortKeys = [
    "chat.effortOff",
    "chat.effortMinimal",
    "chat.effortLow",
    "chat.effortMid",
    "chat.effortHigh",
    "chat.effortXhigh",
    "chat.effortMax",
  ];

  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const level of levels) {
      assert.equal(flat[`thinkingLevel.${level}`], undefined, `${id} ${level}`);
    }
    for (const key of effortKeys) {
      assert.equal(flat[key], undefined, `${id} ${key}`);
    }
  }
});

test("settings subagent empty-state copy uses a non-conflicting key", () => {
  const chinese = flattenCatalog(zhCN);

  assert.equal(english["settings.subagentsEmpty"], "No subagents of your own yet");
  assert.equal(chinese["settings.subagentsEmpty"], "还没有你自己的子智能体");
  assert.equal(typeof english["settings.subagents"], "string");
  assert.equal(typeof english["extensions.subagents.empty"], "string");
});

test("creation-phase delegation copy is catalog-backed", () => {
  assert.equal(english["chat.subagentCreating"], "Starting subagent…");
  assert.equal(
    flattenCatalog(zhCN)["chat.subagentCreating"],
    "正在创建子智能体…",
  );
  for (const [id, catalog] of Object.entries(catalogs)) {
    assert.equal(
      typeof flattenCatalog(catalog)["chat.subagentCreating"],
      "string",
      id,
    );
  }
});

test("settings rail labels stay concise and parallel across locales", () => {
  const chinese = flattenCatalog(zhCN);
  const keys = [
    "appearance",
    "chat",
    "shortcuts",
    "voice",
    "behavior",
    "models",
    "instructions",
    "skills",
    "mcp",
    "subagents",
    "projects",
    "system",
    "sync",
    "remoteHosts",
    "info",
  ].map((key) => `settings.nav.${key}`);

  assert.deepEqual(
    keys.map((key) => english[key]),
    [
      "Appearance",
      "Conversation",
      "Shortcuts",
      "Voice",
      "Behavior",
      "Models",
      "Instructions",
      "Skills",
      "MCP",
      "Subagents",
      "Projects",
      "System",
      "Cloud sync",
      "Remote hosts",
      "Info",
    ],
  );
  assert.deepEqual(
    keys.map((key) => chinese[key]),
    [
      "外观",
      "对话",
      "快捷键",
      "语音",
      "行为",
      "模型",
      "指令",
      "技能",
      "MCP",
      "子智能体",
      "项目",
      "系统",
      "云同步",
      "远程主机",
      "信息",
    ],
  );
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of keys) {
      assert.equal(typeof flat[key], "string", `${id} ${key}`);
      assert.ok(flat[key].trim(), `${id} ${key} must not be blank`);
    }
    for (const retired of ["general", "ai", "import"]) {
      assert.equal(flat[`settings.nav.${retired}`], undefined, `${id} ${retired}`);
    }
  }
  assert.equal(english["settings.import"], undefined);
  assert.equal(chinese["settings.import"], undefined);
  assert.equal(english["settings.groupPreferences"], "Preferences");
  assert.equal(chinese["settings.groupPreferences"], "偏好");
  assert.equal(english["settings.groupSystem"], "System");
  assert.equal(chinese["settings.groupSystem"], "系统");
});

test("import, project, and temporary-session copy is catalog-backed", () => {
  for (const key of [
    "nav.temporarySessions",
    "nav.newTemporarySession",
    "settings.importGroupByPath",
    "settings.importNoProject",
    "settings.importSourceClaudeCode",
    "project.selectProject",
    "project.openActions",
    "project.sessions",
  ]) {
    assert.equal(typeof english[key], "string", key);
    assert.notEqual(english[key], "");
  }
});

test("locale resolution maps variants onto shipped catalogs and falls back to English", () => {
  assert.equal(resolveLocale("zh-CN"), "zh-CN");
  assert.equal(resolveLocale("zh-TW"), "zh-TW");
  assert.equal(resolveLocale("zh-Hant"), "zh-TW");
  assert.equal(resolveLocale("zh_Hant_TW"), "zh-TW");
  assert.equal(resolveLocale("zh-HK"), "zh-TW");
  assert.equal(resolveLocale("zh"), "zh-CN");
  assert.equal(resolveLocale("en-US"), "en");
  assert.equal(resolveLocale("tr"), "tr");
  assert.equal(resolveLocale("tr-TR"), "tr");
  assert.equal(resolveLocale("tr_TR"), "tr");
  assert.equal(resolveLocale("es-MX"), "es");
  assert.equal(resolveLocale("fr-CA"), "fr");
  assert.equal(resolveLocale("de-DE"), "de");
  assert.equal(resolveLocale("ko"), "ko");
  assert.equal(resolveLocale("ko-KR"), "ko");
  assert.equal(resolveLocale("ko_KR"), "ko");
  assert.equal(resolveLocale("pt"), "pt-BR");
  assert.equal(resolveLocale("pt-BR"), "pt-BR");
  assert.equal(resolveLocale("pt_BR"), "pt-BR");
  assert.equal(resolveLocale("pt-PT"), "pt-BR");
  assert.equal(resolveLocale("ru"), "ru");
  assert.equal(resolveLocale("ru-RU"), "ru");
  assert.equal(resolveLocale("ru_RU"), "ru");
  assert.equal(resolveLocale(), "en");
});

test("the locale registry lists English first, then other locales by English name", () => {
  assert.deepEqual(
    supportedLocales.map((locale) => locale.id),
    ["en", "zh-CN", "zh-TW", "de", "es", "tr", "fr", "ko", "pt-BR", "ru"],
  );
  assert.deepEqual(
    listedLocales().map((locale) => locale.id),
    ["en", "zh-CN", "zh-TW", "fr", "de", "ko", "pt-BR", "ru", "es", "tr"],
  );
  assert.equal(localeInfoNative("de"), "Deutsch");
  assert.equal(localeInfoNative("es"), "Español");
  assert.equal(localeInfoNative("fr"), "Français");
  assert.equal(localeInfoNative("tr"), "Türkçe");
  assert.equal(localeInfoNative("ko"), "한국어");
  assert.equal(localeInfoNative("pt-BR"), "Português (Brasil)");
  assert.equal(localeInfoNative("ru"), "Русский");
  assert.equal(english["settings.languageSearchPlaceholder"], "Search languages…");
  assert.equal(english["settings.themeSearchPlaceholder"], "Search themes…");
  assert.equal(english["settings.languageAutoDesc"], "Currently {{state}}");
  const turkish = flattenCatalog(catalogs.tr);
  const traditional = flattenCatalog(zhTW);
  assert.equal(turkish["settings.language"], "Dil");
  assert.equal(turkish["settings.languageAuto"], "Sistem dilini kullan");
  assert.equal(turkish["settings.languageSearchPlaceholder"], "Dil ara…");
  assert.notEqual(turkish["app.tagline"], english["app.tagline"]);
  assert.equal(traditional["settings.language"], "語言");
  assert.equal(traditional["settings.languageAuto"], "跟隨系統");
  assert.equal(traditional["nav.projects"], "專案");
  assert.equal(traditional["nav.temporarySessions"], "臨時對話");
  assert.match(traditional["app.tagline"], /程式設計/);
  assert.equal(flattenCatalog(catalogs.es)["settings.language"], "Idioma");
  assert.equal(flattenCatalog(catalogs.fr)["settings.language"], "Langue");
  assert.equal(flattenCatalog(catalogs.de)["settings.language"], "Sprache");
  assert.equal(flattenCatalog(ko)["settings.language"], "언어");
  assert.equal(flattenCatalog(ko)["settings.languageAuto"], "시스템 언어 사용");
  assert.equal(flattenCatalog(ko)["nav.projects"], "프로젝트");
  assert.equal(flattenCatalog(ko)["nav.temporarySessions"], "임시 대화");
  assert.notEqual(flattenCatalog(ko)["app.tagline"], english["app.tagline"]);
  const brazilian = flattenCatalog(catalogs["pt-BR"]);
  assert.equal(brazilian["settings.language"], "Idioma");
  assert.equal(brazilian["settings.languageAuto"], "Usar idioma do sistema");
  assert.equal(brazilian["nav.projects"], "Projetos");
  assert.equal(brazilian["nav.temporarySessions"], "Conversas temporárias");
  assert.notEqual(brazilian["app.tagline"], english["app.tagline"]);
  const russian = flattenCatalog(catalogs.ru);
  assert.equal(russian["settings.language"], "Язык");
  assert.equal(russian["settings.languageAuto"], "Как в системе");
  assert.equal(russian["nav.projects"], "Проекты");
  assert.equal(russian["nav.temporarySessions"], "Временные чаты");
  assert.notEqual(russian["app.tagline"], english["app.tagline"]);
});

function localeInfoNative(id) {
  return supportedLocales.find((locale) => locale.id === id)?.nativeName;
}

test("inline review cards expose localized accessible labels", () => {
  const chinese = flattenCatalog(zhCN);

  assert.equal(
    english["chat.reviewChangeShow"],
    "Show {{status}} changes for {{path}} ({{additions}} additions, {{deletions}} deletions)",
  );
  assert.equal(
    english["chat.reviewChangeHide"],
    "Hide {{status}} changes for {{path}} ({{additions}} additions, {{deletions}} deletions)",
  );
  assert.equal(
    chinese["chat.reviewChangeShow"],
    "显示 {{path}} 的{{status}}改动（新增 {{additions}} 行，删除 {{deletions}} 行）",
  );
  assert.equal(
    chinese["chat.reviewChangeHide"],
    "隐藏 {{path}} 的{{status}}改动（新增 {{additions}} 行，删除 {{deletions}} 行）",
  );
  assert.equal(
    english["chat.reviewChangeCounts"],
    "{{additions}} additions, {{deletions}} deletions",
  );
  assert.equal(
    chinese["chat.reviewChangeCounts"],
    "新增 {{additions}} 行，删除 {{deletions}} 行",
  );
  assert.equal(english["panel.review.filesChanged_one"], "1 file changed");
  assert.equal(
    english["panel.review.filesChanged_other"],
    "{{count}} files changed",
  );
  assert.equal(english["panel.review.changes_one"], "1 recorded change");
  assert.equal(
    chinese["panel.review.rollbackConflict"],
    "该文件在此消息之后又发生了变化，已跳过回退。",
  );
});

test("Session Expert capability, permission, error, and loop-guard copy is localized in every shipped catalog", () => {
  const keys = [
    "plugins.capabilities.experts",
    "plugins.permissions.agent.expert",
    "plugins.permissionHelp.agent.expert",
    "errors.MODES_RETIRED",
    "errors.EXPERT_CHECK_FAILED",
    "errors.EXPERT_REVISION_REQUIRED",
    "errors.PLAN_EXITED_KEEP_FILE",
    "errors.EPOCH_MIGRATED",
    "experts.loopGuardTitle",
    "experts.loopGuardSummary",
    "experts.loopGuardContinue",
    "experts.loopGuardStop",
    "experts.dismissInterrupted",
    "experts.remoteDraftCleared",
    "experts.taskSlotBusyHint",
  ];
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of keys) {
      assert.equal(typeof flat[key], "string", `${id} ${key}`);
      assert.notEqual(flat[key].trim(), "", `${id} ${key}`);
      if (id !== "en") {
        assert.notEqual(flat[key], english[key], `${id} ${key} must not fall back to English`);
      }
    }
  }
});
