import { afterEach, describe, expect, it, vi } from "vitest";

import { POINT_LIMITS } from "../../shared/app-frame/point";
import { anchorIn, locateQuote, type FileComment } from "../../shared/file-comment";
import { addFileComment, addPointedChip, fileCommentsFor, forgetPointedChips, queueFileComments, reattachFileComments, setFileCommentStatus, takePointedChips } from "./pointed-chips";

const SOURCE = "# Plan\n\nWe ship on Friday.\n\n- The installer is slow.\n- Support has no runbook.\n";

function comment(quote: string, note: string): FileComment {
  const { ambiguous: _ambiguous, ...placed } = anchorIn(SOURCE, quote, "", "")!;
  return { kind: "file", threadId: "t", path: "/w/notes.md", quote, note, ...placed };
}

const statuses = (threadId: string) => {
  const taken = takePointedChips(threadId);
  taken?.restore();
  return taken;
};

afterEach(() => forgetPointedChips());

describe("comments on files", () => {
  it("go with the next send as soon as they are saved, and come back to the composer when the send fails", () => {
    addFileComment("t", comment("installer is slow", "Which laptops?"));
    const taken = takePointedChips("t");
    expect(taken?.comments).toEqual([expect.objectContaining({ quote: "installer is slow", note: "Which laptops?", anchor: expect.objectContaining({ startLine: 5, endLine: 5 }) })]);
    expect(takePointedChips("t")).toBeNull();
    taken!.restore();
    expect(takePointedChips("t")?.comments).toHaveLength(1);
  });

  it("leave a comment on a page, a cell or a Word passage where it was put when a text file changes", () => {
    const fixed = (anchor: FileComment["anchor"], path: string): FileComment => ({ kind: "file", threadId: "t", path, quote: "slow", note: "", before: "", after: "", anchor });
    addFileComment("t", fixed({ kind: "page", page: 2 }, "/w/a.pdf"));
    addFileComment("t", fixed({ kind: "cells", sheet: "Visits", cells: "C4" }, "/w/b.xlsx"));
    addFileComment("t", fixed({ kind: "passage" }, "/w/c.docx"));
    for (const path of ["/w/a.pdf", "/w/b.xlsx", "/w/c.docx"]) reattachFileComments("t", path, "nothing here");
    expect(takePointedChips("t")!.comments.map((each) => each.anchor)).toEqual([{ kind: "page", page: 2 }, { kind: "cells", sheet: "Visits", cells: "C4" }, { kind: "passage" }]);
  });

  it("come back after a reload, with their place in the message box, until they are resolved", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
    try {
      addFileComment("t", comment("installer is slow", "Which laptops?"));
      addFileComment("t", comment("Support has no runbook.", "Add a link."));
      queueFileComments("t", "/w/notes.md");
      setFileCommentStatus("t", fileCommentsFor("t")[1]!.id, "resolved");
      vi.resetModules();
      const reloaded = await import("./pointed-chips");
      expect(reloaded.fileCommentsFor("t")).toEqual([expect.objectContaining({ quote: "installer is slow", note: "Which laptops?", status: "queued" })]);
      expect(reloaded.takePointedChips("t")?.comments).toHaveLength(1);
      reloaded.forgetPointedChips();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stay in their file's list, out of the next send, once taken out of the composer, until put back", () => {
    addFileComment("t", comment("installer is slow", ""));
    setFileCommentStatus("t", fileCommentsFor("t")[0]!.id, "open");
    expect(takePointedChips("t")).toBeNull();
    queueFileComments("t", "/w/notes.md");
    expect(takePointedChips("t")?.comments).toHaveLength(1);
  });

  it("stay out of a room send", () => {
    addFileComment("t", comment("installer is slow", ""));
    queueFileComments("t", "/w/notes.md");
    expect(takePointedChips("t", { files: false })).toBeNull();
    expect(statuses("t")?.comments).toHaveLength(1);
  });

  it("follow their quote after an edit and resolve when it is gone", () => {
    addFileComment("t", comment("installer is slow", ""));
    addFileComment("t", comment("Support has no runbook.", ""));
    for (const each of fileCommentsFor("t")) setFileCommentStatus("t", each.id, "open");
    reattachFileComments("t", "/w/notes.md", "# Plan\n\n> Draft 2\n\nWe ship on Friday.\n\n- The installer is slow.\n");
    queueFileComments("t", "/w/notes.md");
    const sent = takePointedChips("t")!.comments;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ quote: "installer is slow", anchor: { startLine: 7 } });
  });

  it("wait in the message box, marked gone, when a new version drops their quote before the send", () => {
    addFileComment("t", comment("Support has no runbook.", "Add a link."));
    queueFileComments("t", "/w/notes.md");
    reattachFileComments("t", "/w/notes.md", "# Plan\n\nWe ship on Friday.\n");
    expect(fileCommentsFor("t")[0]).toMatchObject({ status: "queued", gone: true });
    const sent = takePointedChips("t")!.comments;
    expect(sent).toEqual([expect.objectContaining({ quote: "Support has no runbook.", note: "Add a link." })]);
    expect(sent[0]).not.toHaveProperty("gone");
    reattachFileComments("t", "/w/notes.md", "# Plan\n\nWe ship on Friday.\n");
    expect(fileCommentsFor("t")[0]!.status).toBe("resolved");
  });

  it("attach to the copy the person selected when the quote repeats, even past the 500th copy", () => {
    const source = "ok.\n".repeat(600);
    expect(locateQuote(source, "ok.", "", "", source.length - 2)).toMatchObject({ start: 599 * 4, ambiguous: true });
    expect(locateQuote(source, "ok.", "", "", 29)).toMatchObject({ start: 28 });
  });

  it("are flagged to check when an edit leaves two copies that fit equally", () => {
    const { ambiguous: _ambiguous, ...placed } = anchorIn("a\n\nfix this\n\nb\n", "fix this", "", "")!;
    addFileComment("t", { kind: "file", threadId: "t", path: "/w/x.md", quote: "fix this", note: "", ...placed, before: "", after: "" });
    reattachFileComments("t", "/w/x.md", "top\n\nfix this\n\nmiddle\n\nfix this\n");
    expect(fileCommentsFor("t")).toEqual([expect.objectContaining({ moved: true, anchor: expect.objectContaining({ startLine: 3 }) })]);
    queueFileComments("t", "/w/x.md");
    expect(takePointedChips("t")!.comments[0]).not.toHaveProperty("moved");
  });

  it("are flagged when an edit adds a second copy without moving the first, and the flag clears when the copy goes", () => {
    const first = anchorIn("fix this\n", "fix this", "", "")!;
    addFileComment("t", { kind: "file", threadId: "t", path: "/w/x.md", quote: "fix this", note: "", anchor: first.anchor, before: first.before, after: first.after });
    reattachFileComments("t", "/w/x.md", "fix this\n\nfix this\n");
    expect(fileCommentsFor("t")[0]).toMatchObject({ moved: true, anchor: expect.objectContaining({ start: 0 }) });
    reattachFileComments("t", "/w/x.md", "fix this\n");
    expect(fileCommentsFor("t")[0]).toMatchObject({ moved: false });
  });

  it("keep one comment in a send whose page chips fill the message, so a send of comments alone still goes", () => {
    for (let index = 0; index < POINT_LIMITS.perMessage; index += 1) {
      addPointedChip("t", { appId: "m-page", rev: 0, tag: "li", role: "", text: `row ${index}`, selector: `li:nth-child(${index + 1})`, html: "", title: "List" });
    }
    addFileComment("t", comment("installer is slow", ""));
    const taken = takePointedChips("t")!;
    expect(taken.comments).toHaveLength(1);
    expect(taken.pointed.length + taken.comments.length).toBe(POINT_LIMITS.perMessage);
    expect(takePointedChips("t")!.pointed).toHaveLength(1);
  });

  it("go back to the message box when a send fails after an edit took their quote away, still marked gone", () => {
    addFileComment("t", comment("installer is slow", "Which laptops?"));
    const taken = takePointedChips("t")!;
    reattachFileComments("t", "/w/notes.md", "# Plan\n\nWe ship on Friday.\n");
    expect(fileCommentsFor("t")[0]).toMatchObject({ status: "resolved", gone: true });
    taken.restore();
    expect(fileCommentsFor("t")[0]).toMatchObject({ status: "queued", gone: true, note: "Which laptops?" });
  });
});
