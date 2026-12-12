import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { LOCAL_APP_VERSIONS } from "../../shared/local-apps.ts";
import { keptVersions, localAppDocRefs, localAppsFile, LocalAppsStore, withLocalAppDocs } from "./store.ts";

const doc = (n: number) => n.toString(16).padStart(64, "0");
const versions = (count: number) => Array.from({ length: count }, (_, rev) => ({ rev, doc: doc(rev + 1), at: rev }));

describe("local apps store", () => {
  it.each(["missing", "malformed", "mixed", "unsupported", "directory"])("handles a %s catalog without losing references", (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-catalog-"));
    const file = localAppsFile(dir);
    const app = { id: "la_1234567890123456", name: "Board", botId: "b", threadId: "t", messageId: "m", versions: versions(1), manifest: { name: "Board" }, createdAt: 1, updatedAt: 1 };
    try {
      if (kind === "directory") mkdirSync(file);
      if (kind === "malformed") writeFileSync(file, "{");
      if (kind === "mixed") writeFileSync(file, JSON.stringify({ version: 1, apps: [app, null] }));
      if (kind === "unsupported") writeFileSync(file, JSON.stringify({ version: 2, apps: [] }));
      const store = new LocalAppsStore(dir);
      if (kind === "missing") {
        expect(withLocalAppDocs(dir)()).toEqual([]);
        store.append([app]);
        expect(withLocalAppDocs(dir)()).toEqual([doc(1)]);
        return;
      }
      const before = kind === "directory" ? null : readFileSync(file, "utf8");
      expect(withLocalAppDocs(dir)).toThrow(/local-apps\.json/);
      expect(() => store.add(app)).toThrow(/local-apps\.json/);
      expect(() => store.append([app])).toThrow(/local-apps\.json/);
      expect(() => store.update(app.id, () => app)).toThrow(/local-apps\.json/);
      expect(() => store.remove(app.id)).toThrow(/local-apps\.json/);
      expect(store.list()).toEqual([]);
      if (before !== null) expect(readFileSync(file, "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the newest versions, and the pinned one among them", () => {
    expect(keptVersions(versions(LOCAL_APP_VERSIONS + 5)).map((one) => one.rev)).toEqual(Array.from({ length: LOCAL_APP_VERSIONS }, (_, at) => at + 5));
    const pinned = keptVersions(versions(LOCAL_APP_VERSIONS + 5), 2);
    expect(pinned).toHaveLength(LOCAL_APP_VERSIONS);
    expect(pinned[0]!.rev).toBe(2);
    expect(pinned.at(-1)!.rev).toBe(LOCAL_APP_VERSIONS + 4);
  });

  it("writes one file another store reads back, and names every kept document", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-local-apps-"));
    const store = new LocalAppsStore(dir);
    const app = store.add({ name: "Board", botId: "b1", threadId: "t1", messageId: "m1", versions: versions(2), manifest: { name: "Board" } });
    expect(new LocalAppsStore(dir).get(app.id)).toMatchObject({ name: "Board", versions: [{ rev: 0 }, { rev: 1 }] });
    expect(localAppDocRefs(dir)).toEqual([doc(1), doc(2)]);
    const pinned = store.update(app.id, (record) => ({ ...record, pinnedRev: 7 }));
    expect(pinned?.pinnedRev).toBeUndefined();
  });

  it("starts empty on a file it can't read", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-local-apps-"));
    writeFileSync(localAppsFile(dir), "{not json");
    expect(new LocalAppsStore(dir).list()).toEqual([]);
    writeFileSync(localAppsFile(dir), JSON.stringify({ version: 1, apps: [{ id: "la_short", name: "x" }] }));
    expect(localAppDocRefs(dir)).toEqual([]);
  });
});
