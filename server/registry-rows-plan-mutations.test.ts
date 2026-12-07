// A property test of registry-rows.ts plan() (from the stage (b) review's second round), near the fast paths: held lists
// mutated by prepends, appends, deleted runs, inserts and swaps, and random lists; ops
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

describe("plan() keeps the rows equal to the list near its fast paths", () => {
  it("keeps the rows equal to next's first occurrences in order, across 60,000 random transitions", () => {
    const rnd = seededRandom(12345).next;
    const pick = (n: number) => Math.floor(rnd() * n);
    for (let trial = 0; trial < 5000; trial++) {
      const table = new Map<string, Row>();
      let held: { ids: (string | undefined)[]; texts: string[]; seqs: (number | undefined)[] } | undefined;
      for (let step = 0; step < 12; step++) {
        const pool = Array.from({ length: 14 }, (_, i) => `t${i}`);
        let ids: (string | undefined)[] = [], tasks: string[] = [];
        const fresh = () => (rnd() < 0.06 ? undefined : rnd() < 0.15 && held?.ids.length ? held.ids[pick(held.ids.length)] : pool[pick(pool.length)]);
        if (!held || rnd() < 0.25) {
          const n = pick(12);
          for (let i = 0; i < n; i++) { ids.push(fresh()); tasks.push(`{"v":${pick(3)}}`); }
        } else {
          // near the fast paths: mutate the held list
          ids = held.ids.slice(); tasks = held.texts.slice();
          const k = 1 + pick(5), at = pick(ids.length + 1), r = rnd();
          if (r < 0.2) for (let i = 0; i < k; i++) { ids.unshift(fresh()); tasks.unshift(`{"v":${pick(3)}}`); }
          else if (r < 0.4) for (let i = 0; i < k; i++) { ids.push(fresh()); tasks.push(`{"v":${pick(3)}}`); }
          else if (r < 0.6) { ids.splice(at, k); tasks.splice(at, k); }
          else if (r < 0.7) { ids.splice(at, k); tasks.splice(at, k); ids.splice(pick(ids.length + 1), 0, fresh()); tasks.splice(0, 0, "{}"); tasks.length = ids.length; for (let i = 0; i < ids.length; i++) tasks[i] ??= "{}"; }
          else if (r < 0.8) { ids.splice(at, 0, fresh()); tasks.splice(at, 0, "{}"); }
          else if (r < 0.9 && ids.length > 1) { const a = pick(ids.length), b = pick(ids.length); [ids[a], ids[b]] = [ids[b], ids[a]]; }
          for (let i = 0; i < tasks.length; i++) if (rnd() < 0.2) tasks[i] = `{"v":${pick(3)}}`;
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
