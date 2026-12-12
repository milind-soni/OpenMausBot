import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { copiedBots, copiedRoute, recordCopied } from "./cloud-send-lineage.ts";
import type { RouteContext } from "./routes/table.ts";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-lineage-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const mac = { environmentId: "env-mac", label: "Amit's Mac" }, pc = { environmentId: "env-pc", label: "Office PC" };

it("keeps where each bot was copied from and when: the first time stays, the latest moves, and a second place is kept beside the first", () => {
  expect(copiedBots(dir)).toEqual({});
  expect(recordCopied(dir, mac, ["nova", "ember"], [], 100)).toBe(2);
  expect(recordCopied(dir, { ...mac, label: "Amit's MacBook" }, [], ["nova", "juno"], 200), "a later copy notes the time for a bot it brought before, and nothing for one this place had by itself").toBe(1);
  expect(recordCopied(dir, pc, ["nova"], [], 300)).toBe(1);
  expect(copiedBots(dir)).toEqual({
    nova: [{ environmentId: "env-mac", label: "Amit's MacBook", first: 100, at: 200 }, { environmentId: "env-pc", label: "Office PC", first: 300, at: 300 }],
    ember: [{ environmentId: "env-mac", label: "Amit's Mac", first: 100, at: 100 }],
  });
  expect(recordCopied(dir, mac, [], [], 400)).toBe(0);
  writeFileSync(join(dir, "cloud-copied.json"), "not json");
  expect(copiedBots(dir), "a file it cannot read is nothing copied").toEqual({});
});

/** One request to the route; what it answered. */
async function ask(method: string, body: unknown, { owner = true, path = "/api/cloud-send/copied" } = {}) {
  const answered: { status?: number; body?: any } = {};
  const context = { req: { resume() {} }, res: { setHeader() {} }, path, method, auth: {}, json: (_res: unknown, status: number, value: unknown) => { answered.status = status; answered.body = value; },
    readBody: async () => body } as unknown as RouteContext;
  const taken = await copiedRoute({ dataDir: dir, hasBot: (id) => id !== "ghost", owner: () => (owner ? { person: "p_1" } : null) }, context);
  return { taken, ...answered };
}

it("only My Cloud's owner records a copy, only for bots that are there, and anyone the route lets in can read it", async () => {
  expect((await ask("GET", null, { path: "/api/cloud-send/kind" })).taken).toBe(false);
  expect(await ask("POST", { v: 1, from: mac, bots: ["nova"] }, { owner: false })).toMatchObject({ status: 403 });
  expect(await ask("POST", { v: 1, from: { environmentId: "", label: "x" }, bots: ["nova"] })).toMatchObject({ status: 400 });
  expect(await ask("POST", { v: 1, from: mac, bots: ["nova", "ghost"], seen: ["ember"] })).toMatchObject({ status: 200, body: { v: 1, recorded: 1 } });
  expect(Object.keys(JSON.parse(readFileSync(join(dir, "cloud-copied.json"), "utf8")).bots)).toEqual(["nova"]);
  expect((await ask("GET", null, { owner: false })).body.bots.nova).toMatchObject([{ environmentId: "env-mac", label: "Amit's Mac" }]);
  expect(await ask("DELETE", null)).toMatchObject({ status: 405 });
});
