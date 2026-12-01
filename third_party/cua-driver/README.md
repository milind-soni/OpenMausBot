# Cua Driver redistribution records

These files accompany the exact Cua Driver `0.63.3` Linux x64 runtime bundled by OpenMausBot. The upstream release archive omits its own license, the embedded Inter font license, a dependency notice, an SBOM, and artifact provenance, so they are preserved here and verified during packaging.

Trust anchor:

- upstream commit: `4d37ba81f116c42285254bfcd6c8bc0c784ec8e2`;
- archive: `cua-driver-rs-0.63.3-linux-x86_64-binary.tar.gz`;
- archive SHA-256: `b971e8a2ed66f731337e5a315b7c15e657a1aeb1bf9fadf31384c43f652b5d78`;
- driver SHA-256: `093ebb94fd15b6c0a1b2b39794279d3531a1d4cd20a2864e142455193329b3e7`;
- cursor-theme SHA-256: `d537a56473730abf25161d851e50ea2bfd816da74738b90ce6525605ddb9fcbf`;
- upstream `Cargo.lock` SHA-256: `e08b5e11ca901174a50b1f02fe3c8df2ad44d7bb89f399b28e9ce72008e68973`;
- embedded Inter `4.001` SHA-256: `29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031`.

`THIRD_PARTY_NOTICES.md`, `THIRD_PARTY_LICENSES.html`, and `SBOM.cdx.json` are generated from two root-scoped `cargo-about 0.8.4` JSON reports. Do not feed the virtual workspace's raw `cargo metadata` graph to the generator: Cargo unifies features enabled by unrelated workspace members, which overstates the two release binaries.

The 0.63.3 records were generated with the official [`cargo-about-0.8.4-aarch64-apple-darwin.tar.gz`](https://github.com/EmbarkStudios/cargo-about/releases/download/0.8.4/cargo-about-0.8.4-aarch64-apple-darwin.tar.gz) archive (SHA-256 `d5255ead3ac861a11c785bf19d4f70f16e59ac8b9519c312da61213d3d57351d`); the `--target` filter keeps the graph identical on any host. The upstream checkout must include the whole `libs/cua` workspace: the driver depends on its `cua-agent-setup`, `cua-home` and `cua-telemetry` crates, and Cargo reads every member manifest of that workspace. From the exact upstream checkout's `libs/cua-driver/rust` directory, run:

```bash
cargo-about generate \
  --locked \
  --target x86_64-unknown-linux-gnu \
  --manifest-path crates/cua-driver/Cargo.toml \
  --features portal-input \
  --config /path/to/OpenMausBot/third_party/cua-driver/about.toml \
  --format json \
  > cua-driver.cargo-about.json

cargo-about generate \
  --locked \
  --target x86_64-unknown-linux-gnu \
  --manifest-path crates/cursor-theme-cli/Cargo.toml \
  --config /path/to/OpenMausBot/third_party/cua-driver/about.toml \
  --format json \
  > cursor-theme.cargo-about.json

node /path/to/OpenMausBot/scripts/generate-cua-sbom.mjs \
  cua-driver.cargo-about.json \
  cursor-theme.cargo-about.json \
  Cargo.lock \
  /path/to/OpenMausBot/third_party/cua-driver
```

The generator fails unless the reports contain the reviewed root-scoped sets: 383 registry packages for the driver, 239 for the cursor-theme sidecar, and a 388-package union. The final CycloneDX inventory contains those 388 packages, eleven Cua packages (eight driver workspace crates plus `cua-agent-setup`, `cua-home` and `cua-telemetry` 0.31.1 from `libs/cua`), and the embedded Inter font. The MPL-2.0 set is exactly seven packages, and the LGPL set is exactly one: `wayland-protocols-plasma` 0.3.12. Regeneration is expected to produce a reviewed diff; no release process accepts new native inputs automatically.

OpenMausBot ships only the CLI and cursor-theme sidecar. The Linux SDK `.so`, Node `.node`, ABI header, and GNOME helper are not included in Phase 5 because the current runtime does not load them and must not silently install a Shell extension.
The app's npm Cua SDK is used by the separate macOS integration and may have a different version; it is not loaded by this Linux CLI-spawn runtime.

`wayland-protocols-plasma` 0.3.12 carries an extra notice. The crate declares MIT, but it compiles Rust bindings from the KDE Plasma Wayland protocol definitions it bundles, and 17 of those 29 files are LGPL-2.1-or-later, including `plasma_window_management`, the one the driver uses. `about.toml` accepts LGPL-2.1-or-later for that crate alone and clarifies it as `MIT AND LGPL-2.1-or-later` from the crate's `LICENSE.txt` and `plasma-wayland-protocols/COPYING.LIB` (both checksum-pinned), so regeneration reproduces the notice; the generator and the package verifier require it.
