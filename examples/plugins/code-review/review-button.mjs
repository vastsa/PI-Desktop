import { createElement, useEffect, useRef, useState } from "react";

export function reviewButton(pi, prompt) {
  return function ReviewButton() {
    const lifetime = useRef(null);
    const [status, setStatus] = useState("");
    useEffect(() => {
      const scope = pi.slots.createScope();
      lifetime.current = scope;
      return scope.dispose;
    }, []);

    async function insert() {
      const scope = lifetime.current;
      if (!scope || scope.signal.aborted) return;
      setStatus("Adding…");
      try {
        await pi.dispatch("composer.insertText", { text: ` ${prompt} ` });
        if (!scope.signal.aborted) setStatus("Added to draft");
      } catch (error) {
        if (!scope.signal.aborted) setStatus(error?.code ?? "Could not insert prompt");
      }
      if (scope.signal.aborted) return;
      const timer = setTimeout(() => {
        release();
        setStatus("");
      }, 2000);
      const release = scope.add(() => clearTimeout(timer));
    }

    return createElement("span", { className: "review-code" },
      createElement("button", { type: "button", disabled: Boolean(status), onClick: insert }, "Insert review prompt"),
      createElement("span", { role: "status" }, status));
  };
}
