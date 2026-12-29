// A personal build never asks the project's releases for an update: without app-update.yml beside app.asar the updater stays
// off (electron/updater.mjs, releaseBuild), so an official installer never replaces this build and its changes. This file and
// the electron-builder.yml line that names it live on a personal branch only, never in an upstream pull request.
import { rm } from "node:fs/promises";
import path from "node:path";
import afterPack from "./after-pack.mjs";

export default async function afterPackPersonal(context) {
  await afterPack(context);
  await rm(path.join(context.appOutDir, "resources", "app-update.yml"), { force: true });
}
