import { existsSync } from "node:fs";
import { join } from "node:path";

// Never installs the package itself: stock Ubuntu 24.04 hands a .deb to App Center, which may not install a local one.

/** Resolved the way electron-updater resolves its installer: resources/package-type first, then the APPIMAGE env. */
export function linuxPackageType({
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  appImage = process.env.APPIMAGE,
  readMarker,
} = {}) {
  if (platform !== "linux") return null;
  if (typeof resourcesPath !== "string" || resourcesPath.length === 0) {
    return appImage ? "AppImage" : null;
  }
  try {
    const declared = readMarker(join(resourcesPath, "package-type"));
    if (declared) return declared.trim() || null;
  } catch {
  }
  return appImage ? "AppImage" : null;
}

// The manager each system package type is installed with. A host with none of them did not install this app through a
// package manager: the tree was unpacked by hand, or copied from a package built for another distribution. The hand-off
// command would then be unrunnable (a .deb tree on Arch was told to run `sudo apt-get install`), so say so instead.
const PACKAGE_MANAGERS = Object.freeze({
  deb: Object.freeze(["apt-get"]),
  // The rpm hand-off falls back to plain `rpm -Uvh` when none of the others is there.
  rpm: Object.freeze(["dnf", "yum", "zypper", "rpm"]),
  pacman: Object.freeze(["pacman"]),
});

/** The portable build that updates itself in place, for a host whose package manager cannot install this one. */
export const APPIMAGE_URL = "https://github.com/milind-soni/OpenMausBot/releases/latest/download/OpenMausBot.AppImage";

const BUILDERS = {
  // apt-get, never `dpkg -i`: only apt-get resolves dependencies, and Ubuntu satisfies ours through virtual Provides.
  deb: (file) => `sudo apt-get install -y ${file}`,
  // dnf (then yum, zypper), never bare `rpm -Uvh`: rpm installs nothing when a dependency is missing and leaves
  // the package out of the package manager's own database, so the next update conflicts. The same commands as
  // electron-updater's RpmUpdater; the file rides as $0 so the quoted path survives the inner shell too.
  rpm: (file) =>
    `sudo sh -c 'if command -v dnf >/dev/null 2>&1; then exec dnf install --nogpgcheck -y "$0"; ` +
    `elif command -v yum >/dev/null 2>&1; then exec yum install --nogpgcheck -y "$0"; ` +
    `elif command -v zypper >/dev/null 2>&1; then exec zypper --non-interactive --no-refresh install --allow-unsigned-rpm -f "$0"; ` +
    `else exec rpm -Uvh --replacepkgs --replacefiles "$0"; fi' ${file}`,
  pacman: (file) => `sudo pacman -U ${file}`,
};

export const HAND_OFF_PACKAGE_TYPES = Object.freeze(Object.keys(BUILDERS));

/** The manager this host runs for `packageType` (the first of its names on PATH), or null when it has none. */
export function packageManagerFor(packageType, { env = process.env, exists = existsSync } = {}) {
  const names = Object.hasOwn(PACKAGE_MANAGERS, packageType) ? PACKAGE_MANAGERS[packageType] : null;
  if (!names) return null;
  const directories = String(env?.PATH ?? "").split(":").filter((directory) => directory.length > 0);
  return names.find((name) => directories.some((directory) => exists(`${directory}/${name}`))) ?? null;
}

/** Why this host cannot install an update of `packageType`, or null when it can (and for an AppImage, which needs nothing). */
export function foreignPackageMessage(packageType, options) {
  if (!Object.hasOwn(PACKAGE_MANAGERS, packageType)) return null;
  if (packageManagerFor(packageType, options)) return null;
  return (
    `This computer has no ${PACKAGE_MANAGERS[packageType].join(", ")}, so it cannot install a ${packageType} package: ` +
    `OpenMausBot here was unpacked from one built for another distribution. Install the portable AppImage, which ` +
    `replaces itself on Restart: ${APPIMAGE_URL}`
  );
}

export function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function stagedInstallFile(files, exists = existsSync) {
  return files?.find((file) => typeof file === "string" && file.length > 0 && exists(file));
}

export function packageInstallCommand(packageType, file) {
  const build = Object.hasOwn(BUILDERS, packageType) ? BUILDERS[packageType] : undefined;
  if (!build) throw new Error(`No install command for package type ${JSON.stringify(packageType)}`);
  if (typeof file !== "string" || file.length === 0) {
    throw new Error("The downloaded package is no longer available. Try the update again.");
  }
  return build(shellQuote(file));
}
