import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { slotRegistry } from "../../src/plugins/renderer-slots/registry";
import { useAppStore } from "../../src/stores/app-store";
import { ComposerStatus } from "../../src/features/chat/composer/ComposerStatus";
import { ComposerToolbar } from "../../src/features/chat/composer/ComposerToolbar";
import { TOOLBAR_PROPS } from "../helpers/composer-toolbar.mjs";
import "../../src/styles/globals.css";

const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
function check(condition, message) {
  if (!condition) throw new Error(message);
}

function checkSingleLine(element, label) {
  const range = document.createRange();
  range.selectNodeContents(element);
  check(range.getClientRects().length === 1, `${label} wrapped ${element.className}`);
}

function checkButtons(container, label, singleRow) {
  const bounds = container.getBoundingClientRect();
  const buttons = [...container.querySelectorAll("button")];
  const boxes = buttons.map(button => button.getBoundingClientRect());
  for (const [index, box] of boxes.entries()) {
    const button = buttons[index];
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    check(button.contains(hit), `${label} unreachable ${button.className}`);
    check(box.left >= bounds.left && box.right <= bounds.right, `${label} outside ${button.className}`);
    for (const other of boxes.slice(index + 1)) {
      check(box.right <= other.left || other.right <= box.left || box.bottom <= other.top || other.bottom <= box.top,
        `${label} overlapping ${button.className}`);
    }
  }
  if (singleRow) {
    check(Math.max(...boxes.map(box => box.top)) < Math.min(...boxes.map(box => box.bottom)), `${label} split toolbar`);
  }
}

function checkToolbar(bar, label, withSlots) {
  checkButtons(bar, label, !withSlots);
  const chip = bar.querySelector(".composer-model-thinking-chip").getBoundingClientRect();
  const fast = bar.querySelector(".composer-model-thinking-fast").getBoundingClientRect();
  check(fast.width > 0 && fast.left >= chip.left && fast.right <= chip.right, `${label} clipped Fast mark`);
  if (bar.clientWidth === 768) check(chip.width > 220, `${label} model constrained by icon cap`);
  const mode = bar.querySelector(".composer-mode-chip-label");
  check(mode.scrollWidth <= mode.clientWidth, `${label} clipped built-in mode`);
  check(bar.querySelector(".composer-permission span").clientWidth > 0, `${label} missing permission label`);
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
      if (channel === IPC.invoke.liveVoiceStatus) return { ok: true, data: { enabled: true, bindings: [] } };
      if (channel === IPC.invoke.settingsGet) return { ok: true, data: {} };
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
  const transform = { pluginId: "demo", id: "enhance", title: "Enhance", undoTitle: "Undo" };
  for (const locale of ["en", "zh-CN"]) {
    await i18n.changeLanguage(locale);
    for (const [width, scale, revision, slots] of [
      [402, 1.5], [450, 1.5], [451, 1.25], [500, 1.5], [560, 1.15], [561, 1],
      [641, 1.5, true], [768, 0.8], [768, 0.85], [768, 1], [402, 1.5, false, true],
    ]) {
      const dispose = slots && slotRegistry.register("demo", {
        slot: "composerControl", positions: ["left", "right"], component: () => <button>Plugin control</button>,
      });
      document.documentElement.style.setProperty("--font-scale", String(scale));
      const render = tier => flushSync(() => root.render(
        <div className="composer-stack" style={{ width, transition: "none" }}>
          <ComposerStatus t={i18n.t} queuedPrompts={[]} droppedDirectories={[{ path: "/demo" }]} />
          <div className="composer-shell">
            <ComposerToolbar {...TOOLBAR_PROPS} t={i18n.t} modelLabel="Example Pro with a long name" workSessionId="demo"
              modelFastModeTier={tier} thinkingLevel="high" thinkingLabel="high" composerTransforms={[transform]}
              revisingPlan={revision} runActive={!revision} hasDraftContent value="follow up" submit={async () => { submitted = true; }}
              abort={async () => { aborted = true; }} />
          </div>
        </div>,
      ));
      render("ultrafast");
      await settle();
      checkToolbar(document.querySelector(".composer-toolbar"), `${locale} ${width}px ${scale}x ultrafast`, slots);
      render("fast");
      await settle();
      const status = document.querySelector(".computer-use-indicator");
      const bar = document.querySelector(".composer-toolbar");
      const label = `${locale} ${width}px ${scale}x`;
      check(status && bar.clientWidth === width, label + " missing grant or styles");
      check(bar.querySelector(".live-voice-control"), label + " missing voice control");
      if (slots) check(bar.querySelectorAll("[data-pi-slot='composerControl']").length === 2, label + " missing slots");
      checkToolbar(bar, label, slots);
      const drop = document.querySelector(".composer-directory-drop");
      checkButtons(drop, label, false);
      for (const action of drop.querySelectorAll(".composer-directory-drop-action")) checkSingleLine(action, label);
      for (const detail of status.querySelectorAll(".badge, .computer-use-indicator-budget, button")) checkSingleLine(detail, label);
      const bounds = bar.getBoundingClientRect();
      submitted = false;
      const sendSelector = revision ? ".composer-plan-revision" : ".send-btn";
      for (const selector of [".computer-use-indicator button", sendSelector]) {
        const button = document.querySelector(selector);
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        check(button.contains(hit), label + " unreachable " + selector);
        check(box.left >= bounds.left && box.right <= bounds.right, label + " outside composer " + selector);
        if (selector === sendSelector) hit.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      }
      check(submitted && !revoked && !aborted, label + " Send must only submit the draft");
      check(status.getBoundingClientRect().bottom <= bounds.top, label + " grant occupies toolbar");
      check(status.scrollWidth <= status.clientWidth, label + " grant overflows");
      dispose?.();
    }
  }
  document.querySelector(".computer-use-indicator button").click();
  await settle();
  check(revoked && aborted && !document.querySelector(".computer-use-indicator"), "Stop did not clear the grant");
  root.unmount();
};
