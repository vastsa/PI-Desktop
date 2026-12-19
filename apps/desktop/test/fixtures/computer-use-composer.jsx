import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { useAppStore } from "../../src/stores/app-store";
import { ComposerToolbar } from "../../src/features/chat/composer/ComposerToolbar";
import { TOOLBAR_PROPS } from "../helpers/composer-toolbar.mjs";
import "../../src/styles/globals.css";

const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
function check(condition, message) {
  if (!condition) throw new Error(message);
}

window.checkComposerGrant = async () => {
  await i18n.use(initReactI18next).init({
    lng: "en", resources: { en: { translation: catalogs.en }, "zh-CN": { translation: catalogs["zh-CN"] } },
  });
  let revoked = false;
  let aborted = false;
  let submitted = false;
  const grant = { state: "active", sessionId: "demo", targetLabel: "Demo", capture: "a11y-and-pixels", remainingBudget: 25 };
  window.piDesktop = {
    platform: "darwin", on: () => () => {},
    invoke: async channel => {
      if (channel === IPC.invoke.computerGrantDescribe) return { ok: true, data: { grant } };
      if (channel === IPC.invoke.computerGrantRevoke) {
        revoked = true;
        return { ok: true, data: { revoked: true } };
      }
      throw new Error("Unexpected IPC " + channel);
    },
  };
  useAppStore.setState({ settings: { computerUse: { enabled: true } } });
  const root = createRoot(document.getElementById("root"));
  for (const locale of ["en", "zh-CN"]) {
    await i18n.changeLanguage(locale);
    for (const width of [500, 450, 768]) {
      document.documentElement.style.setProperty("--font-scale", width === 768 ? "1" : "1.5");
      flushSync(() => root.render(
        <div className="composer-stack" style={{ width, transition: "none" }}>
          <div className="composer-shell">
            <ComposerToolbar {...TOOLBAR_PROPS} t={i18n.t} modelLabel="Example Pro" workSessionId="demo"
              runActive hasDraftContent value="follow up" submit={async () => { submitted = true; }}
              abort={async () => { aborted = true; }} />
          </div>
        </div>,
      ));
      await settle();
      const status = document.querySelector(".computer-use-indicator");
      const bar = document.querySelector(".composer-toolbar");
      const label = locale + " " + width;
      check(status && bar.clientWidth === width, label + " missing grant or styles");
      const bounds = bar.getBoundingClientRect();
      submitted = false;
      for (const selector of [".computer-use-indicator button", ".send-btn"]) {
        const button = document.querySelector(selector);
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        check(button.contains(hit), label + " unreachable " + selector);
        check(box.left >= bounds.left && box.right <= bounds.right, label + " outside composer " + selector);
        if (selector === ".send-btn") hit.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      }
      check(submitted && !revoked && !aborted, label + " Send must only submit the draft");
      check(status.getBoundingClientRect().bottom <= bounds.top, label + " grant occupies toolbar");
      check(status.scrollWidth <= status.clientWidth, label + " grant overflows");
    }
  }
  document.querySelector(".computer-use-indicator button").click();
  await settle();
  check(revoked && aborted && !document.querySelector(".computer-use-indicator"), "Stop did not clear the grant");
  root.unmount();
};
