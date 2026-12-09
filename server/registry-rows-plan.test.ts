import { describe, expect, it } from "vitest";

import type { OwnerText } from "./bots-text.ts";
import { plan } from "./registry-rows.ts";

const text = (ids: (string | undefined)[], texts = ids.map((id) => `{"threadId":"${id}"}`)): OwnerText => ({ id: "o", head: "", tail: "", split: true, tasks: texts, ids, objects: ids });
const held = (ids: string[], seqs: number[], texts = ids.map((id) => `{"threadId":"${id}"}`)) => ({ ids, seqs, texts });

function run(was: ReturnType<typeof held> | undefined, next: OwnerText) {
  const ops: Parameters<typeof plan>[4] = [], counts = { duplicates: 0 };
  const seqs = plan("bot", "o", was, next, ops, counts);
  return { seqs, ops: ops.map((op) => `${op.op}:${"id" in op ? op.id : ""}${"seq" in op ? `@${op.seq}` : ""}`), counts };
}

describe("the ops that bring one owner's rows to its new list", () => {
  it("writes only the changed text when the list kept its order", () => {
    expect(run(held(["a", "b"], [0, 1]), text(["a", "b"], ['{"threadId":"a"}', '{"threadId":"b","x":1}']))).toMatchObject({ seqs: [0, 1], ops: ["upsert:b@1"] });
  });
  it("a prepend counts down from the first row, an append up from the last, a deletion leaves a gap", () => {
    expect(run(held(["a", "b", "c"], [0, 1, 2]), text(["n", "a", "c", "m"]))).toMatchObject({ seqs: [-1, 0, 2, 3], ops: ["upsert:n@-1", "upsert:m@3", "delete:b"] });
  });
  it("any other change of order numbers the owner again", () => {
    expect(run(held(["a", "b", "c"], [0, 1, 2]), text(["c", "a", "b"]))).toMatchObject({ seqs: [0, 1, 2], ops: ["seq:c@0", "seq:a@1", "seq:b@2"] });
    expect(run(held(["a", "b"], [0, 1]), text(["a", "n", "b"])).seqs).toEqual([0, 1, 2]);
  });
  it("a repeated id has no row of its own, and an entry that is not a thread none at all", () => {
    expect(run(undefined, text(["a", "a", undefined, "b"]))).toMatchObject({ seqs: [0, undefined, undefined, 3], ops: ["upsert:a@0", "upsert:b@3"], counts: { duplicates: 1 } });
  });
  it("trusted rows (no texts known) are rewritten only where the order says so", () => {
    expect(run({ ids: ["a", "b"], seqs: [5, 6], texts: undefined as never }, text(["a", "b"])).ops).toEqual([]);
  });
});
