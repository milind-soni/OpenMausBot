import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { expect, it, onTestFinished } from "vitest";

import config from "../vite.config.ts";
import { serveStatic } from "./static-files.ts";

it("serves the built PDF worker as JavaScript, so that the browser starts it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omb-static-build-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const worker = createRequire(import.meta.url).resolve("pdfjs-dist/build/pdf.worker.min.mjs").replaceAll("\\", "/");
  writeFileSync(join(root, "entry.js"), `import url from ${JSON.stringify(`${worker}?url`)};\nconsole.log(url);\n`);
  await build({
    configFile: false,
    root,
    logLevel: "silent",
    build: { rollupOptions: { input: join(root, "entry.js"), output: config.build?.rollupOptions?.output } },
  });

  const dist = join(root, "dist");
  const emitted = readdirSync(join(dist, "assets")).filter((name) => name.includes("pdf.worker"));
  expect(emitted).toHaveLength(1);
  let headers: Record<string, string | number> = {};
  const res = {
    writeHead(_status: number, sent: typeof headers) { headers = sent; },
    end() {},
    getHeader: () => undefined,
  } as unknown as ServerResponse;
  expect(serveStatic(res, `/assets/${emitted[0]}`, dist)).toBe(true);
  expect(headers["content-type"]).toBe("text/javascript");
});
