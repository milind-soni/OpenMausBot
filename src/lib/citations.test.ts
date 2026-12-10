import { afterEach, describe, expect, it, vi } from "vitest";
import { composeMessage, isAttachment } from "./composer-attachments";
import {
  citationAttachment,
  citationFallback,
  citationPreviewText,
  createCitationTextSelector,
  findCitationText,
  serializeCitation,
  splitTranscriptCitations,
  withCitationComment,
  withoutCitationMarkers,
  withoutCutCitationMarker,
} from "./citations";
import { citationShortcutHint, citationTabShortcut, findCitationSource, highlightCitationSource, isCitationShortcut } from "./citations-dom";

const source = { ownerType: "bot" as const, ownerId: "bot-1", threadId: "thread-1", messageId: "message-1" };

describe("selected-text citations", () => {
  it("round-trips multiline Unicode and code without changing the immutable quote", () => {
    const text = "Before\nconst greeting = \"G'day 🐭\";\n  return greeting;\nAfter";
    const start = text.indexOf("const");
    const selector = createCitationTextSelector(text, start, text.indexOf("\nAfter"))!;
    const original = citationAttachment(source, selector, "Explain the indentation");
    const edited = withCitationComment(original, "  Check Unicode too  ");
    const stored = composeMessage("Please review", [edited]);
    const parsed = splitTranscriptCitations(stored);

    expect(parsed.display).toBe("Please review");
    expect(parsed.citations).toEqual([edited]);
    expect(parsed.citations[0]!.quote).toBe("const greeting = \"G'day 🐭\";\n  return greeting;");
    expect(parsed.citations[0]!.source).toEqual(original.source);
    expect(parsed.citations[0]!.comment).toBe("Check Unicode too");
    expect(stored).toContain(citationFallback(edited));
    expect(stored).toContain(">   return greeting;");
  });

  it("keeps each citation readable and ordered in the exact prompt used by sends, queues, and steers", () => {
    const first = citationAttachment(source, createCitationTextSelector("alpha beta", 0, 5)!, "first note");
    const second = citationAttachment({ ...source, messageId: "message-2" }, createCitationTextSelector("γamma delta", 0, 5)!);
    const prompt = composeMessage("Compare these", [first, second]);
    expect(prompt.indexOf("Compare these")).toBeLessThan(prompt.indexOf("> alpha"));
    expect(prompt.indexOf("> alpha")).toBeLessThan(prompt.indexOf("> γamma"));
    expect(prompt).toContain("Comment:\nfirst note");
    expect(splitTranscriptCitations(prompt).citations).toEqual([first, second]);
    expect(citationPreviewText(prompt)).toBe("Compare these alpha — first note γamma");
  });

  it("leaves malformed or altered serialized data visible instead of trusting it", () => {
    const citation = citationAttachment(source, createCitationTextSelector("quoted text", 0, 11)!);
    const serialized = serializeCitation(citation);
    expect(splitTranscriptCitations(serialized.replace("Quoted message", "Changed message"))).toEqual({
      display: serialized.replace("Quoted message", "Changed message"),
      citations: [],
    });
    expect(splitTranscriptCitations("<!--omb-citation-v1:not-json-->\n> Quoted message:\n> unsafe")).toEqual({
      display: "<!--omb-citation-v1:not-json-->\n> Quoted message:\n> unsafe",
      citations: [],
    });
    expect(isAttachment({ ...citation, quote: "" })).toBe(false);
  });

  it("previews the words as typed, with citations folded in and nothing hidden", () => {
    const citation = citationAttachment(source, createCitationTextSelector("quoted text", 0, 11)!, "Check this");
    const text = "Compare [earlier task](omb://thread/bot-1/thread-2)";
    expect(citationPreviewText(text)).toBe(text);
    expect(citationPreviewText(composeMessage(text, [citation]))).toBe(`${text} quoted text — Check this`);
    const typed = '<data-context>{"cardId":"c_1"}</data-context>\nDo not hide this';
    expect(citationPreviewText(typed)).toBe(typed);
  });

  it("does not parse a serialized citation nested inside quoted or comment content", () => {
    const inner = citationAttachment(source, createCitationTextSelector("inner quote", 0, 11)!);
    const outer = citationAttachment(
      { ...source, messageId: "outer" },
      createCitationTextSelector("outer quote", 0, 11)!,
      serializeCitation(inner),
    );
    expect(splitTranscriptCitations(serializeCitation(outer))).toEqual({ display: "", citations: [outer] });
  });

  it("resolves one repeated quote only with unique context and never guesses an ambiguous occurrence", () => {
    const text = "left repeated right; other repeated ending";
    const start = text.lastIndexOf("repeated");
    const selector = createCitationTextSelector(text, start, start + "repeated".length)!;
    expect(findCitationText(text, selector)).toEqual({ start, end: start + 8 });
    expect(findCitationText("repeated and repeated", { text: "repeated", start: 99, end: 107, prefix: "", suffix: "" })).toBeNull();
    expect(findCitationText("source was deleted", selector)).toBeNull();
  });

  it("finds the same visible message after its bot or thread changes", () => {
    const citation = citationAttachment(source, createCitationTextSelector("quoted text", 0, 11)!);
    const unrelated = { dataset: { citationSource: "other", citationOwnerType: "bot" } } as unknown as HTMLElement;
    const moved = { dataset: { citationSource: source.messageId, citationOwnerType: "bot", citationOwner: "bot-2", citationThread: "thread-2" } } as unknown as HTMLElement;
    const document = { querySelectorAll: () => [unrelated, moved] } as unknown as Document;
    expect(findCitationSource(document, citation)).toBe(moved);
    expect(findCitationSource({ querySelectorAll: () => [unrelated] } as unknown as Document, citation)).toBeNull();
  });

  it("moves the first forward Tab from a selection to the cite action and leaves later Tabs alone", () => {
    const tab = (shiftKey = false, key = "Tab") => ({ key, shiftKey, preventDefault: vi.fn() });
    const action = (disabled: boolean) => ({ disabled, focus: vi.fn() }) as unknown as HTMLButtonElement;
    const shortcut = citationTabShortcut();
    const enabled = action(false);

    for (const event of [tab(true), tab(false, "ArrowDown")]) {
      expect(shortcut.handle(event, enabled)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }

    const first = tab();
    expect(shortcut.handle(first, enabled)).toBe(true);
    expect(first.preventDefault).toHaveBeenCalledOnce();
    expect(enabled.focus).toHaveBeenCalledWith({ preventScroll: true });

    const next = tab();
    expect(shortcut.handle(next, enabled)).toBe(false);
    expect(next.preventDefault).not.toHaveBeenCalled();
    expect(enabled.focus).toHaveBeenCalledOnce();

    shortcut.reset();
    expect(shortcut.handle(tab(), enabled)).toBe(true);
  });

  it("leaves Tab alone when an oversized selection disables the cite action", () => {
    const shortcut = citationTabShortcut();
    const disabled = { disabled: true, focus: vi.fn() } as unknown as HTMLButtonElement;
    const event = { key: "Tab", shiftKey: false, preventDefault: vi.fn() };
    expect(shortcut.handle(event, disabled)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(disabled.focus).not.toHaveBeenCalled();
    expect(shortcut.handle(event, null)).toBe(false);
  });

  it("drops every encoded marker, readable or not, and keeps the quote as written", () => {
    const citation = citationAttachment(
      { ownerType: "bot", ownerId: "bot-1", threadId: "thread-1", messageId: "message-1" },
      createCitationTextSelector("The relay failed.", 0, 17)!,
      "see this",
    );
    const forged = `<!--omb-citation-v1:${btoa(JSON.stringify({ comment: "secret" })).replace(/=+$/, "")}-->`;
    expect(withoutCitationMarkers(`${serializeCitation(citation)}\n\n${forged}\nhello`))
      .toBe(`${citationFallback(citation)}\n\nhello`);
  });

  it("drops a quote a clip cut short, inside its code or after it, and keeps a whole one", () => {
    const citation = citationAttachment(
      { ownerType: "bot", ownerId: "bot-1", threadId: "thread-1", messageId: "message-1" },
      createCitationTextSelector("The relay failed.", 0, 17)!,
    );
    const block = serializeCitation(citation);
    const markerEnd = block.indexOf("-->") + 3;
    expect(withoutCutCitationMarker(`See this\n${block.slice(0, 30)}`)).toBe("See this\n");
    expect(withoutCutCitationMarker(`See this\n${block.slice(0, markerEnd)}`)).toBe("See this\n");
    expect(withoutCutCitationMarker(`See this\n${block.slice(0, markerEnd + 12)}`)).toBe("See this\n");
    expect(withoutCutCitationMarker(`See this\n${block}`)).toBe(`See this\n${block}`);
    expect(withoutCutCitationMarker("Plain <!-- note --> text")).toBe("Plain <!-- note --> text");
  });

  it("drops a cut quote that itself holds an HTML comment before the cut", () => {
    const citation = citationAttachment(
      { ownerType: "bot", ownerId: "bot-1", threadId: "thread-1", messageId: "message-1" },
      createCitationTextSelector("Keep <!-- note --> this line and the rest.", 0, 42)!,
    );
    const block = serializeCitation(citation);
    const cut = block.indexOf("this line");
    expect(withoutCutCitationMarker(`See this\n${block.slice(0, cut)}`)).toBe("See this\n");
    expect(withoutCutCitationMarker(`See this\n${block}`)).toBe(`See this\n${block}`);
  });

  it("drops a marker too long to decode", () => {
    expect(withoutCitationMarkers(`<!--omb-citation-v1:${"A".repeat(100_001)}-->\nhello`)).toBe("hello");
  });
});

describe("cite shortcut (Cmd+L / Ctrl+L)", () => {
  const key = (init: Partial<KeyboardEvent>) => ({ key: "l", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, defaultPrevented: false, ...init });

  it("is Cmd+L on Mac and Ctrl+L elsewhere", () => {
    expect(isCitationShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isCitationShortcut(key({ metaKey: true, key: "L" }), true)).toBe(true);
    expect(isCitationShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isCitationShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isCitationShortcut(key({ metaKey: true }), false)).toBe(false);
  });

  it("leaves other keys and chords alone", () => {
    for (const event of [
      key({}),
      key({ ctrlKey: true, key: "k" }),
      key({ ctrlKey: true, shiftKey: true }),
      key({ ctrlKey: true, altKey: true }),
      key({ ctrlKey: true, metaKey: true }),
      key({ ctrlKey: true, isComposing: true }),
      key({ ctrlKey: true, defaultPrevented: true }),
    ]) expect(isCitationShortcut(event, false)).toBe(false);
  });

  it("shows the shortcut for the platform", () => {
    expect(citationShortcutHint(true)).toBe("⌘L");
    expect(citationShortcutHint(false)).toBe("Ctrl+L");
  });
});

describe("citation source highlight cleanup", () => {
  const text = "quoted text in the source";
  const citation = citationAttachment(source, createCitationTextSelector(text, 0, 11)!);

  const stubDom = (css: object) => {
    const node = { nodeType: 3, data: text, length: text.length };
    const root = {
      nodeType: 1,
      tagName: "DIV",
      matches: () => false,
      childNodes: [node],
      dataset: { citationSource: source.messageId, citationOwnerType: "bot" },
      scrollIntoView: vi.fn(),
      ownerDocument: {
        createRange: () => ({
          setStart(container: unknown, offset: number) { Object.assign(this, { startContainer: container, startOffset: offset }); },
          setEnd(container: unknown, offset: number) { Object.assign(this, { endContainer: container, endOffset: offset }); },
        }),
      },
    };
    const ranges: unknown[] = [];
    const selection = {
      get rangeCount() { return ranges.length; },
      getRangeAt: (index: number) => ranges[index],
      addRange: (range: unknown) => ranges.push(range),
      removeAllRanges: vi.fn(() => { ranges.length = 0; }),
    };
    vi.useFakeTimers();
    vi.stubGlobal("Node", { TEXT_NODE: 3, ELEMENT_NODE: 1 });
    vi.stubGlobal("document", { querySelectorAll: () => [root] });
    vi.stubGlobal("CSS", css);
    vi.stubGlobal("window", {
      setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
      clearTimeout: (id: number) => clearTimeout(id),
      getSelection: () => selection,
    });
    return { node, ranges, selection };
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps text the user selects after the highlight instead of clearing it", async () => {
    const { node, ranges, selection } = stubDom({});
    expect(await highlightCitationSource(citation)).toBe(true);
    expect(ranges).toHaveLength(1);
    ranges[0] = { startContainer: node, startOffset: 12, endContainer: node, endOffset: 16 };
    vi.advanceTimersByTime(2_500);
    expect(selection.removeAllRanges).toHaveBeenCalledOnce();
    expect(ranges).toHaveLength(1);
  });

  it("clears the highlight selection it installed once it expires", async () => {
    const { ranges } = stubDom({});
    await highlightCitationSource(citation);
    vi.advanceTimersByTime(2_500);
    expect(ranges).toHaveLength(0);
  });

  it("does not let an earlier highlight's timer delete a later one", async () => {
    const highlights = { set: vi.fn(), delete: vi.fn() };
    stubDom({ highlights });
    vi.stubGlobal("Highlight", class {});
    await highlightCitationSource(citation);
    vi.advanceTimersByTime(1_000);
    await highlightCitationSource(citation);
    vi.advanceTimersByTime(1_500);
    expect(highlights.delete).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(highlights.delete).toHaveBeenCalledOnce();
  });
});
