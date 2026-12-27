// Asks the app's own server for every file of a page build, as a browser does, and names the ones it has no content
// type for. A browser refuses a module script or worker that arrives as plain bytes, and only a built app shows it:
// Vite's dev server sends types of its own.
//
//   pnpm exec vite build && node --experimental-strip-types scripts/check-built-file-types.ts [dist]
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { serveStatic } from "../server/static-files.ts";

/** Read as bytes by pdf.js; neither format has a type a browser acts on. */
const BYTES = new Set([".bcmap", ".pfb"]);
const SCRIPT = new Set([".js", ".mjs"]);

function problem(extension: string, type: string | null): string | null {
  if (SCRIPT.has(extension)) return type === "text/javascript" ? null : `a script sent as ${type}`;
  if (extension !== ".html" && type?.startsWith("text/html")) return "answered with the page instead of the file";
  if (BYTES.has(extension)) return null;
  return type && type !== "application/octet-stream" ? null : `no content type for ${extension || "a file without an extension"}`;
}

export async function wronglyTyped(dist: string): Promise<{ files: number; problems: string[] }> {
  const root = resolve(dist);
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, resolve(entry.parentPath, entry.name)).split(sep).join("/"));
  const server = createServer((req, res) => void serveStatic(res, decodeURIComponent(new URL(req.url!, "http://app").pathname), root, req));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const problems: string[] = [];
  try {
    for (const file of files) {
      const response = await fetch(`http://127.0.0.1:${port}/${file.split("/").map(encodeURIComponent).join("/")}`);
      await response.arrayBuffer();
      const found = response.ok ? problem(extname(file), response.headers.get("content-type")) : `answered ${response.status}`;
      if (found) problems.push(`${file}: ${found}`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  return { files: files.length, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dist = process.argv[2] ?? "dist";
  const { files, problems } = await wronglyTyped(dist);
  if (!files) throw new Error(`${dist} holds no build`);
  if (problems.length) {
    console.error(`The app's server sends ${problems.length} of ${files} built files wrongly. Add the type to MIME in server/static-files.ts:\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log(`${files} built files, each with a content type.`);
}
