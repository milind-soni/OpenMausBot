import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import type { Change, Run } from "../../packages/mausbot-sdk/src/index.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { openJournal, type Entry } from "./journal.ts";

/** A journal with finished chat runs of these subjects, in this order and three changes each, some at the same moment. */
function filled(subjects: string[]) {
  const home = mkdtempSync(join(tmpdir(), "omb-journal-"));
  openJournal(home, () => {}).close();
  const db = new DatabaseSync(join(home, "platform-v1", "runs.db"));
  db.exec("PRAGMA synchronous=OFF; BEGIN; INSERT INTO installations VALUES ('north','bot'),('south','other')");
  const run = db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?)"), change = db.prepare("INSERT INTO changes(runId,installation,status,at) VALUES (?,?,?,?)");
  const all = subjects.map((subject, index): Run => ({ id: `run-${index}`, kind: "message", subject, resource: "chat", status: "completed", createdAt: 1, updatedAt: Math.floor(index / 3) }));
  for (const each of all) {
    for (const installation of ["north", "south"]) {
      const { id, subject, resource, status, updatedAt } = { ...each, id: `${installation}-${each.id}` };
      run.run(id, installation, subject, resource, id, "digest", status, updatedAt, null, JSON.stringify({ run: { ...each, id } } satisfies Entry));
    }
  }
  for (const status of ["starting", "running", "completed"]) {
    for (const each of all) for (const installation of ["north", "south"]) change.run(`${installation}-${each.id}`, installation, status, each.updatedAt);
  }
  db.exec("COMMIT");
  db.close();
  const journal = openJournal(home, () => {});
  onTestFinished(async () => {
    journal.close();
    await removeTempDir(home);
  });
  return { journal, all };
}

it("gives a user their own changes and latest runs, with few runs or with many", () => {
  const { journal, all } = filled([...Array(1_000).fill(["desk", "ann"]).flat(), "desk", "bob", "bob"]);
  const everything = (read: (after: number) => Change[]) => {
    const found: Change[] = [];
    for (let page = read(0); page.length; page = read(page.at(-1)!.cursor)) found.push(...page);
    return found;
  };
  const feed = everything(after => journal.events("north", after));
  expect(feed).toHaveLength(all.length * 3);
  for (const [subject, runs] of [["desk", 1_001], ["ann", 1_000], ["bob", 2], ["cy", 0]] as const) {
    const scope = { subject, resource: "chat" };
    const own = all.filter(run => run.subject === subject).map(run => `north-${run.id}`);
    expect(own).toHaveLength(runs);
    expect(everything(after => journal.events("north", after, scope)), subject).toEqual(feed.filter(change => own.includes(change.runId)));
    expect(journal.recent("north", scope).map(entry => entry.run.id), subject).toEqual(own.toReversed().slice(0, 25));
    expect(journal.events("north", 0, { subject, resource: "other" })).toEqual([]);
  }
});

it("reads what one page asks for without going through everyone's runs, or all a busy user ever had", () => {
  const { journal } = filled([...Array.from({ length: 10_000 }, (_, index) => index % 2 ? "desk" : `user-${index % 100}`), "ann"]);
  const [ann, desk] = ["ann", "desk"].map(subject => ({ subject, resource: "chat" }));
  for (const [name, read, found] of [
    ["changes", () => journal.events("north", 0, ann), 3],
    ["changes of a busy user", () => journal.events("north", 0, desk), 100],
    ["latest runs", () => journal.recent("north", ann), 1],
    ["open runs", () => journal.active("north", desk), 0],
  ] as const) {
    const started = performance.now();
    for (let look = 0; look < 200; look++) expect(read()).toHaveLength(found);
    expect(performance.now() - started, name).toBeLessThan(150);
  }
});
