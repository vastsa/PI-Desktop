# Vendored File Manager

Desktop ships the ordinary runtime for `pi.file-manager` with the same ID,
view entry and workspace scope as upstream; the permission set is recorded in
ADR 0348. Build and QA files are not shipped.

| Field | Value |
| --- | --- |
| Repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Source tag | None; pinned upstream main commit |
| Source commit | `ffabf503ebcde305da8c89a5dee89d15edceddeb` |
| Bundled version | `0.14.0-pi.4` |
| Distribution | Desktop build from the pinned commit; not a marketplace artifact |
| License | MIT; preserve Desktop's `LICENSE` and bundled PDF.js notices |

This snapshot tracks upstream main through PR #23, adding host interface
type-scale tiers (#19), context-card workspace event sync and history caching
(#22), left/right sidebar docking with a compact bottom activity bar (#23,
superseding #20), and upstream `react-markdown` + `remark-gfm` Markdown
previews (#23, superseding #21). The existing 0.14.0 behavior is preserved:
CommonMark 0–3 space block indentation, `shell.openExternal` links, editable
`.env` / `.env.*`, session commit-history context card, Composer drag
references, Git changes/history surfaces, and read-only SSH workspaces.
Desktop preserves an already-installed copy at the same or a newer version.

## Desktop differences and rebuild

1. Export the pinned commit as LF files.
2. Replay `patches/file-manager-runtime.patch` on `main.js` for trailing-dot
   rejection (#2184) and immediate Git deadlines (#1731). Then replay
   `patches/file-manager-position-location.patch`, the cumulative source patch
   for directory locations, pi.1 request identity, source positions, MIME hints,
   receiver regression checks and draft-preserving document activation. It
   replaces the directory-location and open-request patches; do not replay those
   older patches as well. When replaying on top of upstream #19, keep
   `verify-type-scale.mjs` in `views-src/package.json`'s `verify` chain
   alongside `verify-host-open.mjs` and `verify-position-location.mjs`.
   Do **not** replay `patches/file-manager-markdown-gfm.patch`; the
   CommonMark/GFM renderer and lockfile are now upstreamed in PR #23.
   Set the manifest version to `0.14.0-pi.4`, prepend the Desktop changelog
   entries and keep the English README file-location section.
3. Install from the upstream lockfile and run `pnpm typecheck`, `pnpm build`
   and `pnpm verify` in `views-src`; the chain starts with `verify:host-open`
   and `verify:position`. Copy `views/` from the build, never edit generated
   JavaScript by hand.
4. Run upstream's `node scripts/prepare-package.mjs`. Copy the runtime files,
   including all three Git modules. Keep Desktop's MIT license and CommonJS
   marker; add the license field and Desktop changelog prefix to the manifest.
5. Update the checksums and run the bundled plugin, Git deadline, file mutation,
   directory location, positioned-file Electron, host-open, theme, and remote
   regressions against the shipped copy.

The manifest's `safetyNotes` describe the two permissions added in 0.14.0
(`ui.contextCards` and `shell.openExternal`) and the credential exclusions that
remain, so the permission prompt matches the shipped behavior.

The position envelope, MIME hints, type-scale tiers, context-card sync,
sidebar docking, and upstream GFM Markdown changes add no permissions.

## Runtime checksums

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 41335 | `439c0bcb1423c5d6ee0323ee9fca512519e5b04f2f49a6a990e17c0f8a460c97` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 50923 | `a5d707441e6b82d8cb0187d29d72e29be8f4d59a8e0187697a6382c338e36594` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 13044 | `cbd9973c43861b29a86ee9e8f41f3459bcf39c9fb3320cc18a632685cb617c54` |
| `git-sync.js` | 22038 | `7d77d52cd75c52c6b5820c01227dd86e4b77c481eaa85988f359aeb91b7fb256` |
| `main.js` | 163368 | `3f5d03c1cf1d9d54c15ef99a6254ec58ce929e3e8ce472245626f6f7a02af122` |
| `manifest.json` | 5363 | `bff6c0a8d441a1ea6505a2e96e2c05158cb4d8f46206ff032eb57740056dfe62` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4150 | `aa8526fcf30220f58f21b278fc2736de9a1d2abedab9d320462a936add77b79c` |
| `views/assets/index.js` | 6874491 | `5afae1c19ea6f61aaf91c9102b058c5139727f15ecf30a7f5f8c569ae2780f22` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
