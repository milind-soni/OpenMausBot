import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { moveFilesRoute, type BotFile } from "./cloud-send-files.ts";
import { json, readBody } from "./harness/http.ts";
import { removeTempDir } from "./testing/cleanup.ts";

vi.mock("node:fs/promises", async (actual) => ({ ...await actual<typeof import("node:fs/promises")>() }));

afterEach(() => vi.restoreAllMocks());

describe("the files a move must list", () => {
  it.each([
    { operation: "readdir", excluded: false },
    { operation: "lstat", excluded: false },
    { operation: "lstat", excluded: true },
  ] as const)("handles $operation failures without omitting carried files (excluded: $excluded)", async ({ operation, excluded }) => {
    const dataDir = await fs.mkdtemp(join(tmpdir(), "omb-move-inventory-"));
    const folder = join(dataDir, "workspaces", "b1", "reports");
    const file = join(folder, "report.txt");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(join(dataDir, "workspaces", "b1", "first.txt"), "first");
    await fs.writeFile(file, "report");
    const excludedFolder = join(dataDir, "workspaces", "b1", "node_modules");
    await fs.mkdir(excludedFolder);
    await fs.writeFile(join(excludedFolder, "package.js"), "not carried");
    const failure = Object.assign(new Error("fixture filesystem read failed"), { code: "EACCES" });
    const blockedPath = excluded ? excludedFolder : operation === "readdir" ? folder : file;
    let blocked = true;
    let attempts = 0;
    if (operation === "readdir") {
      const real = fs.readdir;
      vi.spyOn(fs, "readdir").mockImplementation(((...args: Parameters<typeof fs.readdir>) => {
        if (String(args[0]) === blockedPath) {
          attempts++;
          if (blocked) return Promise.reject(failure);
        }
        return real(...args);
      }) as typeof fs.readdir);
    } else {
      const real = fs.lstat;
      vi.spyOn(fs, "lstat").mockImplementation(((...args: Parameters<typeof fs.lstat>) => {
        if (String(args[0]) === blockedPath) {
          attempts++;
          if (blocked) return Promise.reject(failure);
        }
        return real(...args);
      }) as typeof fs.lstat);
    }
    const deps = { dataDir, bots: () => [{ id: "b1" }, { id: "b2" }], owner: () => null };
    const server = createServer((req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      void moveFilesRoute(deps, { req, res, url, path: url.pathname, method: "GET", auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody })
        .catch((error: unknown) => json(res, 500, { error: error instanceof Error ? error.message : String(error) }));
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cloud-send/files`;
      const failed = await fetch(url);
      if (excluded) {
        expect(failed.status).toBe(200);
        expect(attempts).toBe(0);
        expect((await failed.json() as { files: BotFile[] }).files.map((entry) => entry.path)).toEqual([
          "workspaces/b1/first.txt", "workspaces/b1/reports/report.txt",
        ]);
      } else {
        expect(failed.status).toBe(500);
        expect(await failed.json()).toEqual({ error: failure.message });
      }

      blocked = false;
      const retry = await fetch(url);
      expect(retry.status).toBe(200);
      const body = await retry.json() as { files: BotFile[] };
      const expected = (path: string, contents: string) => ({ path, size: contents.length, sha256: createHash("sha256").update(contents).digest("hex") });
      expect(body.files).toEqual([
        expected("workspaces/b1/first.txt", "first"),
        expected("workspaces/b1/reports/report.txt", "report"),
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await removeTempDir(dataDir);
    }
  });
});
