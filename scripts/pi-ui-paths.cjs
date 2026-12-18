const surfaces = {
  appearance: ["Settings → Appearance", "设置 → 外观"],
  chat: ["Settings → Conversation", "设置 → 对话"],
  behavior: ["Settings → Behavior", "设置 → 行为"],
  system: ["Settings → System", "设置 → 系统"],
  sidebar: ["Workspace → Sidebar", "工作区 → 侧边栏"],
  composer: ["Workspace → Composer", "工作区 → 输入框"],
};

const routes = {
  appearance: /^(?:features\/settings\/pages\/AppearanceSettings|components\/settings\/(?:ThemeRow|LanguageRow|FontFamilyRow|FontSizeRow|SidebarModulesSettings|StartupAnimationRows|RadialMenuSettings))\.tsx$/,
  chat: /^(?:features\/settings\/pages\/ConversationSettings|components\/settings\/(?:ShowThinkingRow|TranscriptDisplayModeRow|TranscriptFoldingRows))\.tsx$/,
  behavior: /^features\/settings\/pages\/AgentBehaviorSettings\.tsx$/,
  system: /^(?:features\/settings\/(?:pages\/SystemSettings|StorageSettingsSection|BrowserCookiesSection|developer-sections)|components\/settings\/NetworkProxySection)\.tsx$/,
  sidebar: /^(?:components\/Sidebar(?:Navigation)?|features\/sidebar\/.+)\.tsx$/,
  composer: /^(?:components\/Composer|features\/chat\/composer\/.+)\.tsx$/,
};

function isDesktopUI(path) {
  return typeof path === "string" && /^(?:apps\/desktop\/(?:src|resources|public)\/|packages\/i18n\/|apps\/desktop\/electron\/main\/window-)/.test(path) &&
    /\.(?:[cm]?[jt]sx?|css|scss|html|svg|png|webp|json|rs)$/i.test(path) && !/\.(?:test|spec)\.[jt]sx?$/.test(path);
}

function changedLines(patch) {
  const lines = [];
  for (const hunk of (patch ?? "").split(/^@@.*@@.*$/m)) {
    const changed = hunk.split("\n").filter(line => /^[+-]/.test(line)).map(line => line.slice(1));
    lines.push(...changed);
    if (changed.some(line => /^\s*(?:checked|value|disabled|selected)=/.test(line))) {
      lines.push(...hunk.split("\n").filter(line => /^\s+.*\b(?:title|label|labelKey)=/.test(line)));
    }
  }
  return lines;
}

function planUI(files) {
  const targets = {};
  let visual = false;
  for (const { filename, previous_filename, patch } of files) {
    const paths = [filename, previous_filename].filter(isDesktopUI);
    if (!paths.length) continue;
    const lines = changedLines(patch);
    if (paths.some(path => /\.(?:css|scss|html|svg|png|webp)$/.test(path) || path.startsWith("packages/i18n/")) ||
        !patch || lines.some(line => /(?:^|[\s(>{])<\/?[A-Za-z][\w.:-]*(?:[\s/>]|$)|\b(?:className|style|placeholder|title|labelKey|aria-label)\s*=|\bt\(["']/.test(line))) visual = true;
    for (const path of paths) {
      const relative = path.replace(/^apps\/desktop\/src\//, "");
      const route = Object.keys(routes).find(name => routes[name].test(relative));
      const sharedSetting = /^(?:components|features)\/settings\/.+\.tsx$/.test(relative);
      const candidates = route ? [route] : sharedSetting ? ["appearance", "chat", "behavior", "system"] : [];
      if (!candidates.length) continue;
      for (const line of lines) {
        for (const match of line.matchAll(/\b(?:t\(\s*|labelKey=)["']([a-zA-Z][\w.]{1,100})["']/g)) {
          for (const surface of candidates) {
            const keys = targets[surface] ??= [];
            if (!keys.includes(match[1]) && keys.length < 32) keys.push(match[1]);
          }
        }
      }
    }
  }
  return { visual: visual || Object.keys(targets).length > 0, targets };
}

module.exports = { isDesktopUI, planUI, surfaces };
