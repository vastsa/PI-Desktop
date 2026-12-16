export async function driveDemand({ renderer, control, check, project, sessionId }) {
  const { run, until } = renderer;
  const plugin = "lab.demand";
  const button = '[data-pi-plugin="lab.demand"] button';
  const sheet = 'style[data-pi-plugin-style="lab.demand"]';
  await run((id) => window.piDesktop.invoke("pi-desktop/plugin/enable", id), plugin);
  await until((selector) => Boolean(document.querySelector(selector)), button, "host command button");
  await renderer.click(button);
  await until(() => document.body.innerText.includes("Demand command ran"), null, "host command toast");
  check("the host runs the declared command without loading the renderer", await run((selector) => !document.querySelector(selector), sheet));
  await run(() => {
    const input = document.querySelector(".composer-input");
    input.focus();
    getSelection().selectAllChildren(input);
    getSelection().collapseToEnd();
  });
  await renderer.type(" /demand");
  await until(() => [...document.querySelectorAll(".composer-ac-name")].some((node) => node.textContent === "Demand result"), null, "deferred trigger result");
  check("the first typed trigger activates the renderer and answers the same query", await run((selector) => Boolean(document.querySelector(selector)), sheet));
  const visible = () => Boolean(document.querySelector('[data-demand-loads="1"]') && Number(document.documentElement.dataset.demandActive) > 0);
  await until(visible, null, "visible lazy reply contribution");
  check("only code replies receive the lazy block and share one loader", await run(() =>
    [...document.querySelectorAll('[data-demand-loads]')].every((node) => node.dataset.demandLoads === "1" &&
      node.closest(".assistant-turn")?.querySelector('.code-block, [data-lab="blockRenderer"]')) &&
    !window.__labE2E.turn(-1).querySelector('[data-pi-plugin="lab.demand"]')));
  const created = await control.tool("pi_session_create", { title: "Empty pane", projectPath: project, mode: "agent" });
  const select = (id) => run((target) => window.__PI_DESKTOP__.selectSession(target), id);
  await select(created?.session?.id ?? created?.id);
  await until(() => document.documentElement.dataset.demandActive === "0" && !document.querySelector("[data-demand-loads]"), null, "hidden pane cleanup");
  await select(sessionId);
  await until(visible, null, "restored lazy contribution");
  check("switching sessions releases visible resources and reuses the loaded component on return", true);
  await run((id) => window.piDesktop.invoke("pi-desktop/plugin/disable", id), plugin);
  await until((selector) => !document.querySelector(selector) && !document.querySelector('[data-pi-plugin="lab.demand"]') &&
    document.documentElement.dataset.demandActive === "0", sheet, "demand teardown");
  check("disabling clears the host control, mounted components, styles and resources", true);
}
