# Verified Windows updates

An installed NSIS build can ship a `pi-update-trust.json` resource with its GitHub owner, repository and Ed25519 public key (base64 DER SPKI). It must match the release source compiled into the app. Existing builds without this opt-in use their previous delivery policy.

The update offer still comes from electron-updater. The application requires a signed `pi-desktop-update.json` for the same version and compares the offered installer filename, architecture, size and SHA-512 before starting the NSIS download. Electron-updater retains its differential download and full-file fallback. On the signed route it cannot install on ordinary application quit.

Publish the same finalized NSIS installer, block map and electron-updater metadata alongside the signed manifest. Generate the manifest with `node scripts/sign-windows-update.mjs <release-dir> <version> <x64=installer.exe>`, sending the matching PKCS#8 key through standard input from protected local storage. The first release enabling this route must be installed using its verified Setup. Once installed, keep its signed release available as the recovery base for the next update.

When the user chooses **Restart to update**, the app verifies the new installer again and acquires the signed installer for the running version. If local work is active, installation waits for an explicit retry. The worker waits for the application exit, snapshots the active data directory, runs NSIS and waits for the updated window and local backend to open. On failure it reinstalls the verified previous version and restores the snapshot. It saves a result in the transaction directory and removes both staged installers once the update or rollback succeeds or the installation is refused. It keeps recovery material if the rollback itself fails. The failed profile is retained when it was moved aside during recovery.

A Windows upgrade repairs the target and icon of a retained Start menu shortcut. The installed shortcut and window use the same Windows application ID. Development sessions and explicit test profiles use separate IDs to keep them out of the installed app's taskbar group.

Run the manifest and updater tests with Node, and the installer transaction test with Windows PowerShell. The transaction test covers starting a new version, restoring the previous version and profile after a failed start, and skipping a package with the wrong digest.

## Distribution defaults

The stock build uses the stable channel of `vastsa/PI-Desktop`. It ships no trust file or signing key. To opt in, include the public trust file at the root of the packaged resources alongside the Windows worker, and publish signed manifests for both the current and target releases. A development checkout does not change the feed of an already installed application.
