import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ComposerToolbar } from "../../src/features/chat/composer/ComposerToolbar";
import { setModeCatalog } from "../../src/features/modes/modes-store";
import { TOOLBAR_PROPS } from "./composer-toolbar.mjs";

const builtin = (id, enabled = true) => ({ id, source: "builtin", available: true, enabled });
setModeCatalog({ modes: [builtin("agent", false), builtin("plan"), builtin("goal"),
  { id: "review", source: "user", available: true, enabled: true, label: "Review" },
  { id: "broken", source: "user", available: false, enabled: true, label: "Broken" },
], diagnostics: [] });

const calls = [];
function Harness({ blocked }) {
  const [mode, setMode] = useState("plan");
  const [permission, setPermission] = useState("ask");
  const [modeOpen, setModeOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  return <ComposerToolbar {...TOOLBAR_PROPS} localToolsAllowed={false} mode={mode} modeOpen={modeOpen} setModeOpen={setModeOpen}
    composerPermissionMode={permission} permissionOpen={permissionOpen} setPermissionOpen={setPermissionOpen}
    modelMenu={{ ...TOOLBAR_PROPS.modelMenu, open: modelOpen, setOpen: setModelOpen }}
    controlsBlocked={blocked} configureActiveSession={async (change) => {
      calls.push(change);
      setMode(change.mode);
      if (change.permissionMode) setPermission(change.permissionMode);
    }} />;
}

window.probe = () => {
  const root = createRoot(document.getElementById("root"));
  const mount = (blocked) => flushSync(() => root.render(<Harness blocked={blocked} />));
  const click = (node) => flushSync(() => node.click());
  const query = (selector) => document.querySelector(selector);
  const menus = () => [...document.querySelectorAll('[role="menu"]')].map((node) => node.ariaLabel);
  const rows = () => [...document.querySelectorAll('[role="menuitemradio"]')].map((node) => [node.textContent, node.ariaChecked]);
  mount(false);
  const mode = query(".composer-mode button");
  const permission = query(".composer-permission button");
  const chip = [mode.textContent, mode.ariaLabel, mode.ariaHasPopup, mode.ariaExpanded];
  const model = query(".composer-model-thinking button");
  click(model);
  const modelMenus = [menus()];
  click(mode);
  const opened = [menus(), mode.ariaExpanded, calls.length];
  const modes = rows();
  const broken = query('[data-mode-id="broken"]');
  const unavailable = broken.ariaDisabled;
  click(broken);
  const afterBroken = [menus(), calls.length];
  click(permission);
  const permissionOnly = menus();
  click(mode);
  const modeOnly = menus();
  click([...document.querySelectorAll('[role="menuitemradio"]')].find((item) => item.textContent === "settings.modeGoal"));
  const selected = [menus(), mode.textContent, calls.length];
  click(model);
  modelMenus.push(menus());
  click(permission);
  const permissions = rows();
  click([...document.querySelectorAll('[role="menuitemradio"]')].find((item) => item.textContent === "chat.permissionAuto"));
  const selectedPermission = [menus(), permission.textContent, permission.ariaLabel];
  mount(true);
  click(permission);
  click(mode);
  const blocked = [permission.disabled, mode.disabled, menus()];
  flushSync(() => root.unmount());
  return { chip, opened, modes, unavailable, afterBroken, selected, calls, permissions, selectedPermission, modelMenus, permissionOnly, modeOnly, blocked };
};
