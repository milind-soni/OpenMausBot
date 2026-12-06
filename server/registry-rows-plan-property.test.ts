// A property test of registry-rows.ts plan() (from the stage (b) review): random held lists and next lists, ops
// applied to a model table with the real statements' owner conditions; the owner's rows must be the first occurrence of
// each id of `next`, in list order (strictly increasing seq), with next's texts.
import { describe, expect, it } from "vitest";

import type { OwnerText } from "./bots-text.ts";
import { plan } from "./registry-rows.ts";
import { seededRandom } from "./testing/registry-diff.ts";

type Row = { owner: string; seq: number; record: string };

function apply(table: Map<string, Row>, ops: ReturnType<typeof run>["ops"]) {
  for (const op of ops) {
    if (op.op === "upsert") table.set(op.id, { owner: op.owner, seq: op.seq, record: op.record });
    else if (op.op === "seq") { const r = table.get(op.id); if (r && r.owner === op.owner) r.seq = op.seq; }
    else if (op.op === "delete") { const r = table.get(op.id); if (r && r.owner === op.owner) table.delete(op.id); }
    else if (op.op === "deleteOwner") { for (const [id, r] of table) if (r.owner === op.owner) table.delete(id); }
    else table.clear();
  }
}

function run(held: Parameters<typeof plan>[2], next: OwnerText) {
  const ops: Parameters<typeof plan>[4] = [];
  const seqs = plan("bot", "o", held, next, ops, { duplicates: 0 });
  return { ops: ops as { op: string; id: string; owner: string; seq: number; record: string }[], seqs };
}

describe("plan() keeps the rows equal to the list", () => {
  it("keeps the rows equal to next's first occurrences in order, across 20,000 random transitions", () => {
    const rnd = seededRandom(12345).next;
    const pick = (n: number) => Math.floor(rnd() * n);
    for (let trial = 0; trial < 2000; trial++) {
      const table = new Map<string, Row>();
      let held: { ids: (string | undefined)[]; texts: string[]; seqs: (number | undefined)[] } | undefined;
      for (let step = 0; step < 10; step++) {
        const n = pick(9);
        let ids: (string | undefined)[] = [], tasks: string[] = [];
        const pool = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
        for (let i = 0; i < n; i++) {
          const r = rnd();
          ids.push(r < 0.08 ? undefined : pool[pick(pool.length)]);
          tasks.push(`{"v":${pick(3)}}`);
        }
        // Half the time, the shapes the fast paths take: a few new threads prepended or appended, or a run deleted.
        if (held && rnd() < 0.5) {
          const fresh = pool.filter((id) => !held!.ids.includes(id)).slice(0, 1 + pick(3));
          const shape = pick(3), text = () => `{"v":${pick(3)}}`;
          if (shape === 0) { ids = [...fresh, ...held.ids]; tasks = [...fresh.map(text), ...held.texts.map((t) => rnd() < 0.2 ? text() : t)]; }
          else if (shape === 1) { ids = [...held.ids, ...fresh]; tasks = [...held.texts.map((t) => rnd() < 0.2 ? text() : t), ...fresh.map(text)]; }
          else { const at = pick(held.ids.length + 1), d = pick(3); ids = [...held.ids.slice(0, at), ...held.ids.slice(at + d)]; tasks = [...held.texts.slice(0, at), ...held.texts.slice(at + d)]; }
        }
        const next: OwnerText = { id: "o", head: "", tail: "", split: true, tasks, ids, objects: [] };
        const trusted = held && rnd() < 0.3; // texts undefined: trusted to equal next where ids match
        const { ops, seqs } = run(held && { ids: held.ids, texts: trusted ? undefined : held.texts, seqs: held.seqs }, next);
        if (trusted) {
          // the trusted path never rewrites texts, so model what it assumes: the table already holds next's texts for kept ids
          for (let i = 0; i < ids.length; i++) { const id = ids[i]; if (id !== undefined && table.has(id) && ids.indexOf(id) === i) table.get(id)!.record = tasks[i]!; }
        }
        apply(table, ops);
        const expected: [string, string][] = [];
        const seen = new Set<string>();
        ids.forEach((id, i) => { if (id !== undefined && !seen.has(id)) { seen.add(id); expected.push([id, tasks[i]!]); } });
        const actual = [...table.entries()].filter(([, r]) => r.owner === "o").sort((x, y) => x[1].seq - y[1].seq);
        const ctx = JSON.stringify({ trial, step, held, ids, tasks, ops });
        expect(actual.map(([id, r]) => [id, r.record]), ctx).toEqual(expected);
        for (let k = 1; k < actual.length; k++) expect(actual[k]![1].seq, ctx).toBeGreaterThan(actual[k - 1]![1].seq);
        // seqs returned for the held record match the table
        ids.forEach((id, i) => { if (id !== undefined && seqs[i] !== undefined) expect(table.get(id)?.seq, ctx).toBe(seqs[i]); });
        held = { ids, texts: tasks, seqs };
      }
    }
  });
});
