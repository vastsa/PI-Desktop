# Vendored File Manager

Desktop ships the ordinary runtime for `pi.file-manager` with the same ID,
view entry and workspace scope as upstream; the permission set is recorded in
ADR 0348 and the session artifacts ADR. Build and QA files are not shipped.

| Field | Value |
| --- | --- |
| Repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Source tag | `v0.17.0` |
| Source commit | `5fbfd67465e52f0f7d7634a418ae660eb9458e06` |
| Bundled version | `0.17.0-pi.1` |
| Plugin Center submission SHA-256 (upstream, not this build) | `1deed45a463b974235b7a70455bcd7f1a55659e8140b3f4d4210b98d50a5d886` |
| Distribution | Desktop build from the pinned commit; not a marketplace artifact |
| License | MIT; preserve Desktop's `LICENSE` and bundled PDF.js notices |

This build adds watched filename search, deferred Git badges, inline tree
editing, multi-selection, Quick Open, document navigation, optional preview
tabs and windowed session artifacts. It keeps the same permissions, SSH
read-only access and positioned conversation-file support. Only the Desktop
rebuild advertises positioned opens; plain upstream releases retain the host
fallback. Desktop preserves an installed version that is at least as new.

## Desktop differences and rebuild

1. Export the pinned commit as LF files.
2. Replay `patches/file-manager-runtime.patch` on `main.js` for trailing-dot
   rejection (#2184) and immediate Git deadlines (#1731). Then replay
   `patches/file-manager-position-location.patch`, updated for this upstream
   base, for positioned host locations, MIME hints, draft-preserving document
   activation, external documents without a project, superseded root-write
   repair and the isolated host-open/position checks. It includes the combined
   `views-src/package.json` verification chain. The directory receiver joins
   upstream's pending lists and follows superseding reads without waiting for
   Git decorations. Session-directory reads use their own scope instead of
   waiting for project preference writes. A scope change clears the legacy
   path receipt without replaying requests that have explicit IDs.
   Do **not** replay the older
   `file-manager-directory-location.patch`, `file-manager-open-request.patch`,
   `file-manager-markdown-gfm.patch` or `file-manager-session-artifacts.patch`
   patches; their behavior is now upstreamed.
   Replay `patches/file-manager-project-primary.patch` to match project
   requests and the fallback preference key to the primary root exposed by
   the view (#3091), including the matching `verify-roots.mjs` check.
   Set the manifest version to `0.17.0-pi.1`, keep the permission set and
   safety notes, add the `MIT` license field, prepend the Desktop changelog
   entries and keep the English README file-location section.
3. Install from the upstream lockfile and run `pnpm typecheck`, `pnpm build`
   and `pnpm verify` in `views-src`; the chain starts with
   `verify-host-open.mjs` and `verify-position-location.mjs`. Copy `views/`
   from the build, never edit generated JavaScript by hand.
4. Run upstream's `node scripts/prepare-package.mjs`. Copy the runtime files,
   including all three Git modules. Keep Desktop's MIT license and CommonJS
   marker; add the license field and Desktop changelog prefix to the manifest.
5. Update the checksums and run the bundled plugin, Git deadline, file mutation,
   directory location, positioned-file Electron, host-open, theme, and remote
   regressions against the shipped copy. In the pinned upstream checkout run
   `node tests/electron/verify-workflow.cjs`, `node tests/electron/verify-session-routing.cjs` and
   `node tests/electron/verify-tab-navigation.cjs` with `PDF_PLUGIN_DIR` set
   to the absolute path of the Desktop copy and isolated QA dependencies as
   described in `tests/electron/README.md`.

The manifest's `safetyNotes` describe session-scoped historical file reads,
including files outside the workspace. Neither grant permits live file reads
by path or arbitrary writes. The host mediates reveal and native Save As.

The position envelope, MIME hints, type-scale tiers, context-card sync,
sidebar docking, upstream GFM Markdown and Session artifacts changes add no
permissions.

## Runtime checksums

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 45661 | `dc238f885d59e2f044c1f18bf60d9a1b3ed940594f7227c8b29dd79e743b9533` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 54467 | `4122bda7cebb39dd78777c3ff27c540a965174bcb3dfc6902f509ccdaed23257` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 17128 | `1c99225cf3d9abb24ec9dbe125c34e7f6df6f0b69533c28331a4bac395ea8154` |
| `git-sync.js` | 22038 | `7d77d52cd75c52c6b5820c01227dd86e4b77c481eaa85988f359aeb91b7fb256` |
| `main.js` | 178933 | `231cb39009df93edb66f50e05f1808cb49c7a9a523c19d177646973869e237ab` |
| `manifest.json` | 6593 | `16507b46463d3736b6b445d173dbf5537a0bc22db5b2890dce0aa0aa711e269c` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4092 | `824659ef3bf66a91b80519edf33c4d4b6c6df7055083e683750783c32ea8c484` |
| `views/assets/index.js` | 6958798 | `c666cfff871ea65d066cd8e2ea8fe2cf257a23b22b024cd7eb1b454111c01618` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
