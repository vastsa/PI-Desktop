# A gallery of eight decisions, not eight templates

Build the bundled gallery from the repository root with the desktop dependencies available. The generated HTML plays offline without a server or install:

    S=.agents/skills/release-update-cards
    OUT="${PI_SCRATCH_DIR:-${TMPDIR:-/tmp}}/release-card-gallery"
    node "$S/scripts/build-review.mjs" --spec "$S/demos/cards.json" --out "$OUT/review"
    node "$S/scripts/visual-qa.mjs" "$OUT/review/cards-review.html" "$OUT/qa"

Open cards-review.html. Arrows walk the real product stack; L changes language, I opens the shot plan, R restarts the current performance. The card, not an unrelated desktop background, carries the explanation. This is a **reference gallery**, not a release: fixture copy and numbers are not claims or PR attributions.

| Choose when… | Example / layout & crop | What to reuse | What not to copy |
|---|---|---|---|
| A single visible fact needs no sequence | **Static feature:** the shipping file-list preview, with its badge attached to the file | One concrete label, enough neighboring rows to locate it | A needless tour of each row |
| A small element is hard to identify | **Close-up:** real reasoning slider, then its selected tick | Preserve the whole scale; compare levels in the same coordinate system | This set of levels on a model that does not support them |
| A cause and its result must be seen in order | **Interaction:** composer → typed question → send → partial/complete answer → first-token line → wide | Gate the send on complete readable input; keep output visible while explaining timing | These sample timings as performance measurements; any host or provider call |
| Two numbers have different meanings | **Metric:** same composer shell; one fixed latency, one changing estimate | Keep units and approximation marker with their number | A chart or counter detached from its actual location |
| A routing boundary matters | **Plugin handoff:** launcher tile → actual bundled browser document in a sandbox, address bar + idle page | Show both entry and identifiable destination | An invented plugin-to-plugin API; an offline document is not a native browsing session |
| A key chord changes behavior | **Shortcut:** crop Settings to the real recorder row and its neighbors; record a chord and read it back | Show the actual keys, new state and reset; identify the platform | Saving to the user's Settings, or claiming a global shortcut actually fired |
| A relationship spans more than one control | **Multi-target:** pan across launcher cells and the pin | Retain direction of travel and the selected cell | Zooming back to wide between every adjacent item |
| The hierarchy is the content | **Information:** real Markdown heading and two short actions, static in both languages | A clear heading and short ordered text | Streaming a paragraph just to make an informational card move |

The composer uses the real editable, text painter, metric formatter, translations, icons and Markdown renderer. A local adapter drives send/stop and sample output, not the production request pipeline. Keyboard settings write to a local mirror. The plugin handoff renders the registered browser document without a host bridge; it cannot open live sites. The demo illustrates the nearest supported boundary rather than inventing a plugin-to-plugin workflow.

Scene data is [cards.json](cards.json); the only contract is [Scene v1](../schemas/scene.v1.json). The table above is for choice; the executable scenes and browser traces are for timing. When the feature, real components, locale or viewport changes, plan and verify the crop again.
