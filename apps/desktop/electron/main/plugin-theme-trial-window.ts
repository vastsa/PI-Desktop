import { app, BrowserWindow } from "electron";

const messages = {
  en: { question: "Keep this theme?", revert: "Revert", keep: "Keep", countdown: "Auto-revert in" },
  zh: { question: "保留此主题？", revert: "恢复", keep: "保留", countdown: "自动恢复倒计时" },
};

// No plugin input, app preload, shared DOM, or global IPC handler. Only this
// window's own top-level link navigations can answer the prompt.
const keepUrl = "https://theme-trial.invalid/keep";
const revertUrl = "https://theme-trial.invalid/revert";

function documentUrl(locale: string, seconds: number) {
  const language = /^zh\b/i.test(locale) ? "zh" : "en";
  const text = messages[language];
  const html = `<!doctype html><html lang="${language}"><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>${text.question}</title>
    <style>
      body { margin:0; height:100vh; background:#192231; color:white; font:15px system-ui;
        display:flex; align-items:center; justify-content:space-evenly }
      small { display:block; margin-top:4px; color:#d1deef; font-variant-numeric:tabular-nums }
      .clock { display:inline-block; height:1.25em; overflow:hidden; vertical-align:bottom }
      .digits { display:block; line-height:1.25em; animation:tick ${seconds}s steps(${seconds}) forwards }
      @keyframes tick { to { transform:translateY(-${seconds * 1.25}em) } }
      a { padding:9px 16px; border-radius:7px; background:#374760; color:white; text-decoration:none }
      a:last-child { background:#b4e3ff; color:#102338 }
      a:focus-visible { outline:3px solid #ffda77; outline-offset:3px }
    </style></head><body>
    <div><strong>${text.question}</strong><small>${text.countdown} <span class="clock" role="timer"><span class="digits">${Array.from({ length: seconds + 1 }, (_, i) => `${seconds - i}s`).join("<br>")}</span></span></small></div>
    <a href="${revertUrl}">${text.revert}</a><a href="${keepUrl}">${text.keep}</a>
    </body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function openTrialWindow(
  seconds: number,
  locale: string | undefined,
  answer: (keep: boolean) => void,
  fail: (error: unknown) => void,
) {
  const url = documentUrl(locale ?? app.getLocale(), seconds);
  const window = new BrowserWindow({
    show: false, width: 420, height: 82, useContentSize: true,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    alwaysOnTop: true, skipTaskbar: true, autoHideMenuBar: true,
    backgroundColor: "#192231",
    webPreferences: {
      sandbox: true, nodeIntegration: false, contextIsolation: true,
      javascript: false, devTools: false, partition: "theme-trial",
    },
  });
  function destroy() {
    if (!window.isDestroyed()) window.destroy();
  }
  try {
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => {
      const target = event.url;
      event.preventDefault();
      if (target === keepUrl || target === revertUrl) answer(target === keepUrl);
    });
    window.once("closed", () => answer(false));
    contents.once("render-process-gone", () => fail(new Error("Theme trial window crashed")));
    window.once("unresponsive", () => fail(new Error("Theme trial window unresponsive")));
    const ready = window.loadURL(url);
    return { ready, show: () => window.show(), destroy };
  } catch (error) {
    fail(error);
    destroy();
    throw error;
  }
}
