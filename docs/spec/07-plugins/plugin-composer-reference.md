# DS-04: Append a native composer reference

Accepting a chip must not replay a stale selection after subsequent input.
A non-breaking space inserted beside a chip is a slash and mention boundary;
the source draft itself is not rewritten.

Call synchronously during a trusted primary click in a visible work view
(docked or detached), once per click:

```js
await window.pluginBridge.invoke("composer.appendReference", {
  sessionId, label: "Selected frame", send: "Frame 42 at revision 7",
});
```

Main authenticates the registered top frame, loaded plugin and active project.
The manifest must have a renderer entry, `composer.replaceDraft` in
`rendererActions`, and both `renderer.extension` and `ui.view` declared and
granted. Widgets, standalone panels, standby, synthetic clicks and sync sends
are ineligible. Identity and gesture cannot be supplied in the payload.

Exactly three nonblank strings are required. The session must match both
Main's selection and the live shell composer. `label` is one line up to 64
Unicode code points; `send` is at most 32 KiB UTF-8. Neither may contain NUL,
U+E000–F8FF or U+FFFC. The host appends one native mark, preserving all text,
chips and attachments. No focus, selection replacement or submission occurs.
Only a later user send expands the label into the supplied model text.

The promise resolves to `{ ok: true }` after the shell confirms the append.
Invalid, stale, blocked, composing, focused or full targets reject. Main allows
32 outstanding requests and expires each after two seconds. A lost reply is
not proof of non-delivery; never retry automatically. No draft data returns.
