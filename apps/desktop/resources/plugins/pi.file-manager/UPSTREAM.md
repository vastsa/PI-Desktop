# Vendored File Manager

Desktop ships the ordinary runtime for `pi.file-manager` with the same ID,
permissions, workspace scope and view entry as upstream. Build and QA files
are not shipped.

| Field | Value |
| --- | --- |
| Repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Source tag | None; pinned upstream main commit |
| Source commit | `6466e52bfd329ba961e81d2537753522ce664fb7` |
| Bundled version | `0.13.0` |
| Distribution | Desktop build from the pinned commit; not a marketplace artifact |
| License | MIT; preserve Desktop's `LICENSE` and bundled PDF.js notices |

This snapshot adds document tabs with independent drafts, Git changes and
history with user-initiated repository operations, and responsive loading.
The SSH workspace stays read-only and uses scoped Host services, not local Git.
Desktop preserves an already-installed copy at the same or a newer version.

## Desktop differences and rebuild

1. Export the pinned commit as LF files and use its `views-src` lockfile.
2. Replay `patches/file-manager-runtime.patch` on `main.js` for trailing-dot
   rejection (#2184) and immediate Git deadlines (#1731). Upstream already
   returns canonical mutation metadata. Replay
   `patches/file-manager-directory-location.patch` on the view source for
   directory locations sent by Desktop (#2113). The rebuild also carries a
   local change for shallow clones (#2678): `git-history.js` no longer refuses
   a repository with a `.git/shallow` marker. The boundary is decided per
   commit: only a commit whose OID is listed in `<git-dir>/shallow` is treated
   as a shallow boundary and fails with `GIT_SHALLOW`, while a genuine root
   commit (parentless but not listed) keeps its real `--root` diff, and the
   view maps `GIT_SHALLOW` to a `git fetch --unshallow` hint. The
   `<git-dir>/shallow` metadata is a protected path: it is validated
   (ordinary in-repository regular file, size checked on the opened file
   descriptor, bounded read) before any Git history command runs, and the
   validated snapshot (OID set plus descriptor identity) is re-checked just
   before the boundary decision and before every Git command on the raw-diff
   and patch paths: metadata that changed mid-request fails closed with
   `GIT_STALE` before the command sees the repository, so no diff is ever
   collected against a boundary or shallow state that moved. The production
   adapter consumes that attestation: `panelCommand` re-attests the validated
   snapshot immediately before dispatching any attested Git read and fails
   closed with `GIT_STALE` when the read can no longer be proven to consume
   the validated state (#2691).
3. Run `pnpm typecheck`, `pnpm build` and `pnpm verify` in `views-src`.
   Copy `views/` from the build, never edit generated JavaScript by hand.
4. Run upstream's `node scripts/prepare-package.mjs`. Copy the runtime files,
   including all three Git modules. Keep Desktop's MIT license and CommonJS
   marker; add the license field and Desktop changelog prefix to the manifest.
5. Update the checksums and run the bundled plugin, Git deadline, file mutation,
   directory location, theme, and remote regressions against the shipped copy.

## Runtime checksums

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 37124 | `5dd1dc141c61e3013c53275bb282b6780dbca2a05c488863c2cc7492e69991cf` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 42505 | `fc28350ebd0b11de3ba23c46fc75f687d2ff1c8876c93e5a91da40c9a4b65ba9` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 15922 | `7b26835e64e35039b0b169611aba13c676819a1702c37302576cc0a9a9f5a14f` |
| `git-sync.js` | 20845 | `5cd653e600a31b7186c4542d0a70c6a8434c45f342732233af587539dd95b0aa` |
| `main.js` | 154064 | `8299cfc40cd3514b051c45e3fad7abeace947405997d0d3a5695bb874f28824b` |
| `manifest.json` | 3624 | `f91d4490a2d069ae36b72cd44d7ba10c5644199d8967a0aed53c2f4ba4019157` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4150 | `aa8526fcf30220f58f21b278fc2736de9a1d2abedab9d320462a936add77b79c` |
| `views/assets/index.js` | 6667112 | `9c0d4c01a5fd215c1000825698546b20050862981b87b21beacd6ae979e4d028` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
