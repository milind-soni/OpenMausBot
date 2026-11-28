import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type UserConfig } from "vite";

function inlinePluginAssets(): Plugin {
  return {
    name: "openmausbot-inline-plugin",
    enforce: "post",
    generateBundle(_options, bundle) {
      const htmlEntry = Object.values(bundle).find(
        (item) => item.type === "asset" && item.fileName.endsWith(".html"),
      );
      if (!htmlEntry || htmlEntry.type !== "asset" || typeof htmlEntry.source !== "string") {
        return;
      }

      let html = htmlEntry.source;
      const toDelete: string[] = [];

      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type === "chunk" && fileName.endsWith(".js")) {
          const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const scriptTag = new RegExp(
            `<script\\b[^>]*\\bsrc=["'](?:\\.\\/|/)?${escaped}["'][^>]*><\\/script>`,
            "i",
          );
          if (scriptTag.test(html)) {
            const safeCode = item.code.replace(/<\/script/gi, "<\\/script");
            html = html.replace(scriptTag, () => `<script type="module">${safeCode}</script>`);
            toDelete.push(fileName);
          }
        } else if (item.type === "asset" && fileName.endsWith(".css") && typeof item.source === "string") {
          const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const linkTag = new RegExp(
            `<link\\b[^>]*\\bhref=["'](?:\\.\\/|/)?${escaped}["'][^>]*\\/?>`,
            "i",
          );
          if (linkTag.test(html)) {
            const safeCss = item.source.replace(/<\/style/gi, "<\\/style");
            html = html.replace(linkTag, () => `<style>${safeCss}</style>`);
            toDelete.push(fileName);
          }
        }
      }

      htmlEntry.source = html;
      for (const fileName of toDelete) {
        delete bundle[fileName];
      }
    },
  };
}

export function defineUiPluginConfig(pluginDir: string): UserConfig {
  return defineConfig({
    root: pluginDir,
    base: "./",
    plugins: [react(), tailwindcss(), inlinePluginAssets()],
    build: {
      outDir: resolve(pluginDir, "dist"),
      emptyOutDir: true,
      assetsInlineLimit: 100_000_000,
      cssCodeSplit: false,
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });
}
