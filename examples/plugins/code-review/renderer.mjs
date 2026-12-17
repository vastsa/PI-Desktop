const prompt = "Review the code for correctness, edge cases and missing tests. Suggest a minimal fix.";

export function onLoad(pi) {
  if (!pi.slots.batch) return;
  pi.ui.injectStyle(`
    .review-code { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; }
    .review-code button { border: 1px solid currentColor; border-radius: 6px; padding: 3px 9px; cursor: pointer; }
    .review-code button:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
  `);
  pi.slots.batch(() => {
    pi.slots.register({
      slot: "composerTrigger",
      trigger: "/",
      items: ({ query }) => "review".startsWith(query.toLowerCase())
        ? [{ label: "Review code", detail: prompt, send: prompt }] : [],
    });
    pi.slots.register({
      id: "review",
      slot: "entryExtra",
      when: { hasCode: true },
      visibility: "visible",
      load: async (signal) => {
        const { reviewButton } = await import("./review-button.mjs");
        signal.throwIfAborted();
        return reviewButton(pi, prompt);
      },
    });
  });
}
