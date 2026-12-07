import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SERVER_PORT_FILE, serverPortPath, writeServerPortFile } from "./port-file.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("the local port file", () => {
  it("writes the listening port for local clients", () => {
    const directory = mkdtempSync(join(tmpdir(), "omb-port-file-"));
    directories.push(directory);
    writeServerPortFile(directory, 18_799);
    expect(serverPortPath(directory)).toBe(join(directory, SERVER_PORT_FILE));
    expect(readFileSync(serverPortPath(directory), "utf8")).toBe("18799\n");
  });

  it.skipIf(process.platform === "win32")("keeps the file owner-only", () => {
    const directory = mkdtempSync(join(tmpdir(), "omb-port-file-"));
    directories.push(directory);
    writeServerPortFile(directory, 8799);
    expect(statSync(serverPortPath(directory)).mode & 0o777).toBe(0o600);
  });
});
