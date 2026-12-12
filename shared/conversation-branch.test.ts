import { describe, expect, it } from "vitest";
import { branchPath } from "./conversation-branch.ts";

type Row = { id: string; parentId?: string | null };
const rows: Row[] = [
  { id: "root", parentId: null },
  { id: "ask", parentId: "root" },
  { id: "reply", parentId: "ask" },
  { id: "edit", parentId: "root" },
  { id: "retry", parentId: "edit" },
];
const referencePath = (messages: readonly Row[], leaf: string): Row[] => {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const path: Row[] = [];
  for (let message = byId.get(leaf); message; message = message.parentId ? byId.get(message.parentId) : undefined) path.push(message);
  return path.reverse();
};

describe("branchPath", () => {
  it("selects each edited branch without copying or mutating its messages", () => {
    const frozen = Object.freeze(rows.map((row) => Object.freeze({ ...row })));
    for (const leaf of ["root", "ask", "reply", "edit", "retry"]) {
      const path = branchPath(frozen, leaf);
      expect(path).toEqual(referencePath(frozen, leaf));
      for (const message of path) expect(message).toBe(frozen.find((row) => row.id === message.id));
    }
  });

  it("stops at missing ancestors in a bounded history page", () => {
    expect(branchPath(rows.slice(1), "reply")).toEqual(rows.slice(1, 3));
    expect(branchPath([{ id: "root" }, { id: "child", parentId: "root" }], "child")).toHaveLength(2);
    for (const leaf of [null, undefined, "", "missing"]) expect(branchPath(rows, leaf)).toEqual([]);
    expect(branchPath([], "missing")).toEqual([]);
  });

  it("follows a late inserted parent and preserves earlier ancestors", () => {
    const messages = [
      { id: "root", parentId: null }, { id: "ask", parentId: "root" },
      { id: "reply", parentId: "artifact" }, { id: "followup", parentId: "reply" },
      { id: "artifact", parentId: "ask" },
    ];
    expect(branchPath(messages, "followup").map((row) => row.id)).toEqual(["root", "ask", "artifact", "reply", "followup"]);
  });

  it("matches indexed traversal for every leaf across reordered and partially loaded trees", () => {
    const tree: Row[] = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, parentId: i ? `m${Math.floor((i - 1) / 3)}` : null }));
    const reordered = [...tree].sort((a, b) => ((Number(a.id.slice(1)) * 73) % 211) - ((Number(b.id.slice(1)) * 73) % 211));
    for (const messages of [tree, reordered, reordered.slice(20)]) {
      for (const { id } of tree) expect(branchPath(messages, id)).toEqual(referencePath(messages, id));
    }
  });
});
