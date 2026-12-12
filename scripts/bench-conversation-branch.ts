import { deepStrictEqual } from "node:assert/strict";
import { branchPath } from "../shared/conversation-branch.ts";

type Row = { id: string; parentId: string | null };
const baseline = (messages: Row[], leaf: string): Row[] => {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const path: Row[] = [];
  let current = byId.get(leaf);
  while (current) { path.push(current); current = current.parentId ? byId.get(current.parentId) : undefined; }
  return path.reverse();
};
const measure = (read: () => Row[]) => {
  for (let i = 0; i < 20; i++) read();
  const samples: number[] = [];
  for (let i = 0; i < 101; i++) {
    const start = performance.now();
    read();
    samples.push(performance.now() - start);
  }
  return Number(samples.sort((a, b) => a - b)[50]!.toFixed(4));
};
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
  scope: "Synthetic branch derivation shared by server and renderer; excludes model, network, React rendering and existing UI cache hits." }));
for (const count of [100, 1_000, 10_000, 50_000]) {
  const linear: Row[] = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, parentId: i ? `m${i - 1}` : null }));
  const branched = [...linear, { id: "edit", parentId: linear[Math.floor(count / 2)]!.id }, { id: "retry", parentId: "edit" }];
  const inserted = linear.map((row) => ({ ...row }));
  inserted[count - 1]!.parentId = "artifact";
  inserted.push({ id: "artifact", parentId: linear[count - 2]!.id });
  for (const [shape, messages, leaf] of [
    ["linear", linear, `m${count - 1}`], ["edited", branched, "retry"],
    ["bounded page", linear.slice(Math.floor(count / 2)), `m${count - 1}`], ["late insert", inserted, `m${count - 1}`],
  ] as const) {
    deepStrictEqual(branchPath(messages, leaf), baseline(messages, leaf));
    console.log(JSON.stringify({ messages: messages.length, shape,
      beforeMedianMs: measure(() => baseline(messages, leaf)), afterMedianMs: measure(() => branchPath(messages, leaf)) }));
  }
}
