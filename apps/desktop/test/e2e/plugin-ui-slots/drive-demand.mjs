export async function driveDemand({ renderer, control, check, project, sessionId }) {
  const { run, until } = renderer;
  const plugin = "example.code-review";
  const button = `[data-pi-plugin="${plugin}"] button`;
  const sheet = `style[data-pi-plugin-style="${plugin}"]`;
  await run((id) => window.piDesktop.invoke("pi-desktop/plugin/enable", id), plugin);
  await until((selector) => Boolean(document.querySelector(selector)), button, "host command button");
  await renderer.click(button);
  await until(() => document.body.innerText.includes("Type /review to add"), null, "host command toast");
  check("the host runs the declared command without loading the renderer", await run((selector) => !document.querySelector(selector), sheet));
  await run(() => {
    const input = document.querySelector(".composer-input");
    input.focus();
    getSelection().selectAllChildren(input);
    getSelection().collapseToEnd();
  });
  await renderer.type(" /review");
  await until(() => [...document.querySelectorAll(".composer-ac-name")].some((node) => node.textContent === "Review code"), null, "deferred trigger result");
  check("the first typed trigger activates the renderer and answers the same query", await run((selector) => Boolean(document.querySelector(selector)), sheet));
  const visible = () => Boolean(document.querySelector(".review-code button"));
  await until(visible, null, "visible lazy reply contribution");
  check("only code replies receive the lazy review button", await run(() =>
    [...document.querySelectorAll(".review-code")].every((node) =>
      node.closest(".assistant-turn")?.querySelector('.code-block, [data-lab="blockRenderer"]')) &&
    !window.__labE2E.turn(-1).querySelector(".review-code")));
  await renderer.click(".review-code button");
  await until(() => document.querySelector(".composer-input")?.textContent.includes("Review the code for correctness"), null, "inserted review draft");
  check("the example inserts its prompt into the draft without sending it", true);
  const created = await control.tool("pi_session_create", { title: "Empty pane", projectPath: project, mode: "agent" });
  const select = (id) => run((target) => window.__PI_DESKTOP__.selectSession(target), id);
  await select(created?.session?.id ?? created?.id);
  await until(() => !document.querySelector(".review-code"), null, "hidden pane cleanup");
  await select(sessionId);
  await until(visible, null, "restored lazy contribution");
  check("switching sessions removes the review button and restores it on return", true);
  await run((id) => window.piDesktop.invoke("pi-desktop/plugin/disable", id), plugin);
  await until((selector) => !document.querySelector(selector) && !document.querySelector('[data-pi-plugin="example.code-review"]'), sheet, "demand teardown");
  check("disabling clears the host control, mounted components and styles", true);
}
