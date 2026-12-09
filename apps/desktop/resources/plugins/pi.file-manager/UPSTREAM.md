# Vendored File Manager

Desktop ships the ordinary runtime for `pi.file-manager` with the same ID,
view entry and workspace scope as upstream; the permission set is recorded in
ADR 0348. Build and QA files are not shipped.

| Field | Value |
| --- | --- |
| Repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Source tag | None; pinned upstream main commit |
| Source commit | `f60a62b04e43223ad6cf99141205c0e0df1d9fee` |
| Bundled version | `0.14.0-pi.1` |
| Distribution | Desktop build from the pinned commit; not a marketplace artifact |
| License | MIT; preserve Desktop's `LICENSE` and bundled PDF.js notices |

This snapshot takes upstream 0.14.0, which resolves the three open plugin
issues: Markdown block structure now follows CommonMark's 0–3 space
indentation and multi-token info strings (#7), preview links open in the system
browser through the host's `shell.openExternal` gate (#2), and `.env` /
`.env.*` are ordinary editable files instead of blocked credential paths (#14).
It also carries the unreleased panel work: the activity rail workbench, the
session commit-history context card, Composer drag references, and the Git
changes/history surfaces. The SSH workspace stays read-only and uses scoped
Host services, not local Git. Desktop preserves an already-installed copy at
the same or a newer version.

## Desktop differences and rebuild

1. Export the pinned commit as LF files and use its `views-src` lockfile.
2. Replay `patches/file-manager-runtime.patch` on `main.js` for trailing-dot
   rejection (#2184) and immediate Git deadlines (#1731). Replay
   `patches/file-manager-directory-location.patch` on the view source for
   directory locations sent by Desktop (#2113). Replay
   `patches/file-manager-open-request.patch` for request identity, receiver
   regression checks and draft-preserving document activation. Set the manifest
   version to `0.14.0-pi.1`, prepend the Desktop entry to its changelog and add
   the corresponding English README/CHANGELOG entry before packaging.
3. Run `pnpm typecheck`, `pnpm build` and `pnpm verify` in `views-src`; the
   chain now starts with `verify:host-open`. Copy `views/` from the build,
   never edit generated JavaScript by hand.
4. Run upstream's `node scripts/prepare-package.mjs`. Copy the runtime files,
   including all three Git modules. Keep Desktop's MIT license and CommonJS
   marker; add the license field and Desktop changelog prefix to the manifest.
5. Update the checksums and run the bundled plugin, Git deadline, file mutation,
   directory location, host-open, theme, and remote regressions against the
   shipped copy.

The manifest's `safetyNotes` describe the two permissions this release adds
(`ui.contextCards` and `shell.openExternal`) and the credential exclusions that
remain, so the permission prompt matches the shipped behavior.

## Runtime checksums

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 38926 | `642fc84fcbd8b4ca3c96d5dd53a51f951c8053f22ed1a0fa78b2c0cc99c6094a` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 45557 | `f80a5a1c99ef5388758dc702a8f178dabdc2f0dab0a627fbb3c42d7becd45a07` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 8916 | `02e51c58144dde8152b26737421fcb1d7124dbe71dfa4d0b40a7a8906f1f0f4d` |
| `git-sync.js` | 21840 | `af4a43da4fe9cb9636d4c0739e27c401f15a9bbba8ea552b6e13bf20767c30cf` |
| `main.js` | 159741 | `fbf7f21484bd18284e5975bca95ecfc10868d5a830ec725ce7936848031049f9` |
| `manifest.json` | 4829 | `1f356880ea94a0daa2f7f7bafdb5f9a8d7e35c32d8748b63299dfca59e28c3f0` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4150 | `aa8526fcf30220f58f21b278fc2736de9a1d2abedab9d320462a936add77b79c` |
| `views/assets/index.js` | 6700668 | `849254f5c9df239da9553922bdc435c4c7cfbcdfe560650a60403171cdd80bc4` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
