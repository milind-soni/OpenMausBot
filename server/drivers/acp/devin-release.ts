// Devin's own Linux builds, so a server can install the CLI from Settings: version 3000.18.13 from static.devin.ai, the
// host Devin's installer downloads from. Each archive SHA-256 equals the one Devin publishes; each size is the
// download's byte count, and each program SHA-256 is `sha256sum` of `bin/devin` unpacked from the same archive, on
// 2026-12-28. The program finds `libexec/` and `share/` beside `bin/` from where it really is, so the pin is a launcher.
// Run from here it says "Auto-update is not available for this installation", so nothing has to switch its updater off.
// macOS and Windows keep Devin's own installer, whose browser sign-in works there.
import type { StandaloneRelease } from "../../contracts.ts";

const VERSION = "3000.18.13";
const RELEASE = `https://static.devin.ai/cli/${VERSION}/devin-${VERSION}`;

export const DEVIN_STANDALONE: StandaloneRelease = {
  name: "Devin",
  engine: "devin",
  version: VERSION,
  hosts: ["static.devin.ai"],
  launcher: true,
  assets: {
    "linux-x64": { url: `${RELEASE}-x86_64-unknown-linux.tar.gz`, archive: "tar.gz", executable: "bin/devin", approxBytes: 103_548_961, sha256: "1edcb419fd3b1327624c2458d7d08db653a7619a6b57831076a7fe6c89f3589d", executableSha256: "92b228352c4caa87b16168442e81299760bf4ba5c94a67040a9e33cb1e2a59a7" },
    "linux-arm64": { url: `${RELEASE}-aarch64-unknown-linux.tar.gz`, archive: "tar.gz", executable: "bin/devin", approxBytes: 96_619_360, sha256: "b21fd1d1fb0f00bdc05adb81cd9e0ef535e96ae35ca8a3f7ade008b7391b400f", executableSha256: "4a91563468b31271ac3a5fa18faf397451672dfbee805783d77686bdc40d318d" },
  },
};
