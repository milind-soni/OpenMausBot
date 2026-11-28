import { fileURLToPath } from "node:url";
import { defineUiPluginConfig } from "../vite.plugin.ts";

export default defineUiPluginConfig(fileURLToPath(new URL(".", import.meta.url)));
