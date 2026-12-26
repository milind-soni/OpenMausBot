import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Change, Scope } from "../../packages/mausbot-sdk/src/index.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { openJournal, type Journal } from "./journal.ts";

/** Every change of the installation after the cursor, each with its run looked up: slow, and right by its plainness. */
const PLAIN = "SELECT c.cursor,c.runId,c.status,c.at FROM changes c JOIN runs r ON r.id=c.runId WHERE c.installation=? AND c.cursor>?" +
  " AND r.subject=? AND r.resource=? ORDER BY c.cursor LIMIT 100";
const RUNS: Record<string, { scope: Scope; runs: number }[]> = {
  shop: [
    { scope: { subject: "ann", resource: "order-1" }, runs: 7 },
    { scope: { subject: "ann", resource: "order-2" }, runs: 60 },
    { scope: { subject: "ben", resource: "order-1" }, runs: 500 },
    { scope: { subject: "eve", resource: "order-1" }, runs: 501 },
  ],
  dock: [{ scope: { subject: "ann", resource: "order-1" }, runs: 90 }, { scope: { subject: "ben", resource: "order-2" }, runs: 40 }],
};
const nobody = { subject: "zoe", resource: "order-1" };

let home: string, journal: Journal, db: DatabaseSync;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "omb-journal-"));
  journal = openJournal(home, () => {});
  db = new DatabaseSync(join(home, "platform-v1", "runs.db"));
  const addRun = db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?)");
  const addChange = db.prepare("INSERT INTO changes(runId,installation,status,at) VALUES (?,?,?,?)");
  const left = Object.entries(RUNS).flatMap(([installation, scopes]) => {
    journal.activate(`${installation}-bot`, installation, "generation");
    return scopes.map(({ scope, runs }) => ({ installation, scope, runs }));
  });
  db.exec("BEGIN");
  // Everyone's runs mixed, and each run's changes spread among those of the runs after it.
  const open: { id: string; installation: string; statuses: string[] }[] = [];
  for (let at = 1; open.length || left.some(({ runs }) => runs); at++) {
    const next = left.filter(({ runs }) => runs)[at * 7 % Math.max(1, left.filter(({ runs }) => runs).length)];
    if (next) {
      const id = `${next.installation}-${at}`;
      addRun.run(id, next.installation, next.scope.subject, next.scope.resource, id, "digest", "completed", at, null, "{}");
      open.push({ id, installation: next.installation, statuses: ["starting", "running", "completed"] });
      next.runs--;
    }
    for (const run of open.filter((_, index) => (at + index) % 3 === 0 || !next)) addChange.run(run.id, run.installation, run.statuses.shift()!, at);
    open.splice(0, open.length, ...open.filter(({ statuses }) => statuses.length));
  }
  db.exec("COMMIT");
});

afterAll(async () => {
  db.close();
  journal.close();
  await removeTempDir(home);
});

/** The cursor that has `newer` of the installation's changes after it. */
const cursorBefore = (installation: string, newer: number) =>
  Number(db.prepare("SELECT cursor FROM changes WHERE installation=? ORDER BY cursor DESC LIMIT 1 OFFSET ?").get(installation, newer)!.cursor);

/** What a read answers, and the steps the database takes for it. */
function read(installation: string, after: number, scope?: Scope): { events: Change[]; steps: string[] } {
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const events = journal.events(installation, after, scope), sql = prepare.mock.calls.at(-1)![0];
  prepare.mockRestore();
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(installation, after, ...(scope ? [scope.subject, scope.resource] : []));
  return { events, steps: plan.map(({ detail }) => String(detail)) };
}

it("answers the same changes in the same order as a read of everyone's, for every user, cursor and installation", () => {
  const starts = new Set<string>();
  for (const [installation, scopes] of Object.entries(RUNS)) {
    const all = Number(db.prepare("SELECT count(*) n FROM changes WHERE installation=?").get(installation)!.n);
    const cursors = [0, ...[1, 2, 5, 9].map(tenth => cursorBefore(installation, Math.floor(all * tenth / 10))),
      ...[501, 500, 0].filter(newer => newer < all).map(newer => cursorBefore(installation, newer)), 1e9];
    for (const scope of [...scopes.map(({ scope }) => scope), nobody]) for (const after of cursors) {
      const plain = db.prepare(PLAIN).all(installation, after, scope.subject, scope.resource);
      const { events, steps } = read(installation, after, scope);
      expect(events, JSON.stringify({ installation, scope, after })).toEqual(plain);
      starts.add(steps[0]!.split(" ")[1]!);
    }
  }
  expect([...starts].sort()).toEqual(["c", "r"]);
});

it("reads page after page until nothing is left", () => {
  for (const { scope, runs } of RUNS.shop!) {
    const seen: Change[] = [];
    for (;;) {
      const page = journal.events("shop", seen.at(-1)?.cursor ?? 0, scope);
      if (!page.length) break;
      seen.push(...page);
    }
    const own = db.prepare("SELECT c.cursor FROM changes c JOIN runs r ON r.id=c.runId WHERE r.installation='shop' AND r.subject=? AND r.resource=? ORDER BY c.cursor").all(scope.subject, scope.resource);
    expect(seen.map(({ cursor }) => cursor)).toEqual(own.map(({ cursor }) => cursor));
    expect(seen.length).toBe(runs * 3);
  }
});

it("starts from the user's own runs unless they are many or little is new", () => {
  const [few, , most, many] = RUNS.shop!.map(({ scope }) => scope);
  const ownRuns = [expect.stringMatching(/^SEARCH r USING INDEX \S+ \(installation=\? AND subject=\? AND resource=\?\)$/),
    expect.stringMatching(/^SEARCH c USING INDEX by_run \(runId=\? AND rowid>\?\)$/), "USE TEMP B-TREE FOR ORDER BY"];
  const changes = [expect.stringMatching(/^SEARCH c USING INDEX feed \(installation=\? AND cursor>\?\)$/),
    expect.stringMatching(/^SEARCH r USING .*\(id=\?\)$/)];
  for (const scope of [nobody, few, most]) expect(read("shop", 0, scope).steps).toEqual(ownRuns);
  expect(read("shop", 0, many).steps).toEqual(changes);
  expect(read("shop", cursorBefore("shop", 501), nobody).steps).toEqual(ownRuns);
  expect(read("shop", cursorBefore("shop", 500), nobody).steps).toEqual(changes);
  expect(read("shop", 0).steps).toEqual(changes);
});
