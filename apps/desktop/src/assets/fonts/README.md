# Bundled fonts

This directory bundles **JetBrains Mono** in three weights — Regular 400,
Medium 500, and Bold 700 — shipped as `woff2` in the `latin` subset. The faces
are declared in `apps/desktop/src/styles/tokens.css` and are the default code
font (`--font-mono`). CJK code runs fall back to the platform monospace tier,
because JetBrains Mono has no CJK coverage.

JetBrains Mono, Copyright 2020 The JetBrains Mono Project Authors, SIL Open
Font License 1.1; the full license text is in `OFL.txt` in this directory.

When replacing the font, update both `OFL.txt` and the weight list above.
