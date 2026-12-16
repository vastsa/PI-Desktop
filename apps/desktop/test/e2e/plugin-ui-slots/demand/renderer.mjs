import { createElement, useEffect } from "react";

export function onLoad(pi) {
  pi.ui.injectStyle(".demand { display: block; }");
  pi.slots.register({ slot: "composerTrigger", trigger: "/", items: () => [{ label: "Demand result" }] });
  let loads = 0;
  let active = 0;
  pi.slots.register({
    id: "code",
    slot: "entryExtra",
    when: { hasCode: true },
    visibility: "visible",
    load: async () => {
      loads++;
      return function DemandBlock() {
        useEffect(() => {
          const scope = pi.slots.createScope();
          const state = document.documentElement.dataset;
          state.demandActive = String(++active);
          scope.add(() => { state.demandActive = String(--active); });
          return scope.dispose;
        }, []);
        return createElement("span", { className: "demand", "data-demand-loads": loads }, "Code present");
      };
    },
  });
}
