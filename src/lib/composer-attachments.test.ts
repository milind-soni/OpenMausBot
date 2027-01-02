import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendPastedText,
  attachmentAudioUrl,
  attachmentBasename,
  attachmentImageUrl,
  clipboardFilesToAttach,
  clipboardHasImages,
  clipboardImageFiles,
  composeMessage,
  dataTransferFiles,
  dataTransferHasFiles,
  documentMime,
  FILE_MAX_BYTES,
  fileAttachment,
  fileAttachmentFromFile,
  handoffAttachmentImagePreview,
  IMAGE_MAX_BYTES,
  imageAttachmentFromFile,
  intakeFiles,
  instanceTakesImages,
  isImageFile,
  isPrivateAttachmentPath,
  optimisticImageAttachment,
  pasteAttachment,
  PREVIEW_MAX_BYTES,
  releaseAttachmentImagePreview,
  splitTranscriptAttachments,
  type ImageAttachment,
  composerShouldRefocus,
  composerTakesFocusOnOpen,
  replyTargetTakesFocus,
  dataContextFor,
  discardUnsentUpload,
} from "./composer-attachments";

describe("discardUnsentUpload", () => {
  it("asks the server to drop an uploaded file taken off the message, and nothing else", () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      discardUnsentUpload(fileAttachment("notes.txt", "/home/a/.openmausbot/attachments/0f1e2d3c-aaaa-4bbb-8ccc-123456789abc.txt", 3));
      discardUnsentUpload({ kind: "paste", id: "p", text: "hi", size: 2, lines: 1 });
      discardUnsentUpload({ kind: "image", id: "i", path: "", name: "x.png", size: 0, mime: "image/png", uploading: true });
      expect(fetchMock.mock.calls).toEqual([["/api/attachments/0f1e2d3c-aaaa-4bbb-8ccc-123456789abc.txt", { method: "DELETE" }]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("asks for a file kept at another place by the page's own name for it, so it is dropped there", () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      discardUnsentUpload(fileAttachment("brief.pdf", "cloud--6d1f0c2e-2222-4333-8444-955566667777.pdf", 3));
      expect(fetchMock.mock.calls).toEqual([["/api/attachments/cloud--6d1f0c2e-2222-4333-8444-955566667777.pdf", { method: "DELETE" }]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the viewed Data result and the words", () => {
  it("rides as its own field of the send (shared/data-context.ts), so the transcript keeps every typed line", () => {
    expect(dataContextFor("Use last month", { botId: "pepper", threadId: "task", cardId: "c_1" }, { botId: "pepper", threadId: "task" })).toEqual({ cardId: "c_1" });
    for (const typed of ['<data-context>{"cardId":"c_1"}</data-context>\nfix this', "<data-context>{bad}</data-context>", "```sql\nselect 1"]) {
      expect(splitTranscriptAttachments(typed)).toEqual({ display: typed, images: [], files: [] });
    }
  });
});

function appendPastedTextTests() {
  function addsPastedContentAfterDraft() {
    expect(appendPastedText("Keep this", "Edit this too")).toBe("Keep this\n\nEdit this too");
  }

  function preservesExistingTrailingNewline() {
    expect(appendPastedText("Keep this\n", "Edit this too")).toBe("Keep this\nEdit this too");
  }

  function insertsIntoEmptyDraft() {
    expect(appendPastedText("", "Edit this too")).toBe("Edit this too");
  }

  it("adds pasted content after an existing draft", addsPastedContentAfterDraft);
  it("does not add a second separator when the draft ends with a newline", preservesExistingTrailingNewline);
  it("uses the pasted content directly for an empty draft", insertsIntoEmptyDraft);
}

describe("appendPastedText", appendPastedTextTests);

it("keeps a Windows paste's line breaks as the chat box's own, so the shown words line up with the caret", () => {
  const paste = pasteAttachment("First line\r\n\r\nSecond line\rThird line\n");
  expect(paste.text).toBe("First line\n\nSecond line\nThird line\n");
  expect([paste.lines, paste.size]).toEqual([5, paste.text.length]);
});

function image(path: string): ImageAttachment {
  return {
    kind: "image",
    id: "i1",
    path,
    name: "shot.png",
    size: 1234,
    mime: "image/png",
  };
}

describe("composeMessage with images", () => {
  it("emits an attached-image tag carrying the server path and display name", () => {
    const prompt = composeMessage("what is this?", [image("/home/u/.openmausbot/attachments/abc.png")]);
    expect(prompt).toBe(
      'what is this?\n\n<attached-image path="/home/u/.openmausbot/attachments/abc.png" name="shot.png" />',
    );
  });

  it("escapes a hostile path the same way file paths are escaped", () => {
    const prompt = composeMessage("", [image('/x/")} onload="evil()')]);
    expect(prompt).toMatch(/<attached-image path="[^"]*" name="shot.png" \/>/);
    expect(prompt).toContain("&quot;");
  });

  it("keeps an escaped display name on file tags", () => {
    const prompt = composeMessage("", [
      fileAttachment('Project & "notes".pdf', "/store/123.pdf", 42),
    ]);
    expect(prompt).toBe(
      '<attached-file path="/store/123.pdf" name="Project &amp; &quot;notes&quot;.pdf" />',
    );
  });
});

describe("splitTranscriptAttachments", () => {
  it("splits tags out of a stored message and returns the paths", () => {
    const stored =
      'look at this\n\n<attached-image path="/a/b/one.png" />\n\n<attached-image path="/a/b/two.jpg" />';
    const { display, images, files } = splitTranscriptAttachments(stored);
    expect(display).toBe("look at this");
    expect(images).toEqual([
      { path: "/a/b/one.png", name: "one.png" },
      { path: "/a/b/two.jpg", name: "two.jpg" },
    ]);
    expect(files).toEqual([]);
  });

  it("unescapes attribute entities so the path round-trips", () => {
    const stored = '<attached-image path="/a/b/&amp;x.png" />';
    const { images } = splitTranscriptAttachments(stored);
    expect(images).toEqual([{ path: "/a/b/&x.png", name: "&x.png" }]);
  });

  it("keeps a safe original image name while accepting legacy unnamed tags", () => {
    const stored =
      '<attached-image path="/store/123.png" name="Holiday &amp; notes.png" />\n' +
      '<attached-image path="/store/456.webp" />';
    expect(splitTranscriptAttachments(stored).images).toEqual([
      { path: "/store/123.png", name: "Holiday & notes.png" },
      { path: "/store/456.webp", name: "456.webp" },
    ]);
  });

  it("hides file tags and uses their safe display names", () => {
    const stored =
      'review these\n\n<attached-file path="/tmp/one.pdf" name="Project &amp; plan.pdf" />\n\n' +
      '<attached-file path="C:\\saved\\generated.txt" name="folder\\notes&#10;final.txt" />';
    const { display, files } = splitTranscriptAttachments(stored);
    expect(display).toBe("review these");
    expect(files).toEqual([
      { path: "/tmp/one.pdf", name: "Project & plan.pdf" },
      { path: "C:\\saved\\generated.txt", name: "notes final.txt" },
    ]);
  });

  it("uses the saved basename for old file tags without a name", () => {
    const { display, files } = splitTranscriptAttachments(
      '<attached-file path="/home/me/.openmausbot/attachments/report.pdf" />',
    );
    expect(display).toBe("");
    expect(files).toEqual([
      { path: "/home/me/.openmausbot/attachments/report.pdf", name: "report.pdf" },
    ]);
  });

  it("marks only private-store UUID attachment names as actionable", () => {
    const privatePath = "/home/me/.openmausbot/attachments/123e4567-e89b-42d3-a456-426614174000.pdf";
    expect(splitTranscriptAttachments(`<attached-file path="${privatePath}" name="Report.pdf" />`).files[0])
      .toMatchObject({ path: privatePath, name: "Report.pdf", private: true });
    expect(splitTranscriptAttachments('<attached-file path="/Users/me/Desktop/report.pdf" />').files[0]?.private)
      .toBeUndefined();
  });

  it("marks a file kept at another place, its key in front of the name, as actionable the same way, and nothing else so prefixed", () => {
    const { images, files } = splitTranscriptAttachments(
      '<attached-image path="cloud--123e4567-e89b-42d3-a456-426614174000.png" name="Shot.png" />\n<attached-file path="s0a1b2c3d--123e4567-e89b-82d3-a456-426614174000.pdf" name="Lease.pdf" />\n<attached-file path="s0a1b2c3d--report.pdf" name="report.pdf" />',
    );
    expect(images).toEqual([{ path: "cloud--123e4567-e89b-42d3-a456-426614174000.png", name: "Shot.png", private: true }]);
    expect(files).toEqual([
      { path: "s0a1b2c3d--123e4567-e89b-82d3-a456-426614174000.pdf", name: "Lease.pdf", private: true },
      { path: "s0a1b2c3d--report.pdf", name: "report.pdf" },
    ]);
    expect(isPrivateAttachmentPath("cloud--123e4567-e89b-42d3-a456-426614174000.pdf")).toBe(true);
    for (const path of ["clouds--123e4567-e89b-42d3-a456-426614174000.pdf", "cloud---123e4567-e89b-42d3-a456-426614174000.pdf", "cloud-123e4567-e89b-42d3-a456-426614174000.pdf", "s0a1b2c3d--123e4567-e89b-42d3-a456-426614174000.pdf/evil.exe"]) {
      expect(isPrivateAttachmentPath(path), path).toBe(false);
    }
  });

  it("accepts every UUID version supported by the private attachment store", () => {
    const versionEight = "/private/123e4567-e89b-82d3-a456-426614174000.pdf";
    const versionNine = "/private/123e4567-e89b-92d3-a456-426614174000.pdf";
    expect(splitTranscriptAttachments(`<attached-file path="${versionEight}" />`).files[0]?.private).toBe(true);
    expect(splitTranscriptAttachments(`<attached-file path="${versionNine}" />`).files[0]?.private).toBeUndefined();
  });

  it("does not decode unsupported or repeatedly encoded entities", () => {
    const { files } = splitTranscriptAttachments(
      '<attached-file path="/tmp/a.pdf" name="&amp;quot;draft&apos;.pdf" />',
    );
    expect(files[0]?.name).toBe("&quot;draft&apos;.pdf");
  });

  it("leaves malformed attachment tags visible", () => {
    const stored = '<attached-file name="missing-path.pdf" />';
    expect(splitTranscriptAttachments(stored)).toEqual({ display: stored, images: [], files: [] });
  });

  it("leaves inline and non-self-closing attachment examples visible", () => {
    const stored =
      'Example: <attached-file path="/tmp/inline.pdf" />\n' +
      '<attached-image path="/tmp/not-self-closing.png">';
    expect(splitTranscriptAttachments(stored)).toEqual({ display: stored, images: [], files: [] });
  });

  it("recognises only exact unindented standalone transport tags", () => {
    const stored =
      'before\r\n<attached-image path="/tmp/shot.png" name="Screen shot.png" />  \r\n' +
      '<attached-file path="/tmp/brief.pdf" />\r\nafter';
    expect(splitTranscriptAttachments(stored)).toEqual({
      display: "before\r\nafter",
      images: [{ path: "/tmp/shot.png", name: "Screen shot.png" }],
      files: [{ path: "/tmp/brief.pdf", name: "brief.pdf" }],
    });
  });

  it("keeps attachment-looking lines inside backtick and tilde fences", () => {
    const stored = [
      "```xml",
      '<attached-file path="/tmp/backtick.pdf" />',
      "```",
      "~~~",
      '<attached-image path="/tmp/tilde.png" />',
      "~~~~",
      "```unclosed",
      '<attached-file path="/tmp/unclosed.pdf" />',
    ].join("\n");
    expect(splitTranscriptAttachments(stored)).toEqual({ display: stored, images: [], files: [] });
  });

  it("keeps indented attachment-looking lines as code", () => {
    const stored =
      'Code examples:\n    <attached-file path="/tmp/spaces.pdf" />\n' +
      '\t<attached-image path="/tmp/tab.png" />';
    expect(splitTranscriptAttachments(stored)).toEqual({ display: stored, images: [], files: [] });
  });

  it("keeps attachment-looking lines inside multiline HTML comments", () => {
    const stored = [
      "<!-- this is an example",
      '<attached-file path="/tmp/comment.pdf" />',
      "-->",
      '<attached-file path="/tmp/real.pdf" />',
    ].join("\n");
    const parsed = splitTranscriptAttachments(stored);
    expect(parsed.display).toBe([
      "<!-- this is an example",
      '<attached-file path="/tmp/comment.pdf" />',
      "-->",
    ].join("\n"));
    expect(parsed.files).toEqual([{ path: "/tmp/real.pdf", name: "real.pdf" }]);
    expect(parsed.images).toEqual([]);
  });

  it("keeps CommonMark block tags through the next blank line", () => {
    const stored = [
      '<div class="example">',
      '<attached-image path="/tmp/example.png" />',
      "</div>",
      '<attached-image path="/tmp/after-close.png" />',
      "",
      '<attached-image path="/tmp/real.png" />',
    ].join("\n");
    const parsed = splitTranscriptAttachments(stored);
    expect(parsed.display).toBe([
      '<div class="example">',
      '<attached-image path="/tmp/example.png" />',
      "</div>",
      '<attached-image path="/tmp/after-close.png" />',
    ].join("\n"));
    expect(parsed.images).toEqual([{ path: "/tmp/real.png", name: "real.png" }]);
    expect(parsed.files).toEqual([]);
  });

  it("keeps pre blocks through their closing tag even across blank lines", () => {
    const stored = [
      '<pre class="example">',
      '<attached-file path="/tmp/in-pre.md" />',
      "",
      "</pre>",
      '<attached-file path="/tmp/real.md" />',
    ].join("\n");
    const parsed = splitTranscriptAttachments(stored);
    expect(parsed.files).toEqual([{ path: "/tmp/real.md", name: "real.md" }]);
    expect(parsed.display).toContain('<attached-file path="/tmp/in-pre.md" />');
  });

  it("does not end table or nested section blocks at closing tags", () => {
    const stored = [
      "<table>",
      '<attached-file path="/tmp/in-table.csv" />',
      "</table>",
      "",
      '<section aria-label="example">',
      "<div>",
      '<attached-image path="/tmp/in-nested-div.png" />',
      "</div>",
      "</section>",
      '<attached-file path="/tmp/still-html.md" />',
      "",
      '<attached-file path="/tmp/real.md" />',
    ].join("\n");
    const parsed = splitTranscriptAttachments(stored);
    expect(parsed.images).toEqual([]);
    expect(parsed.files).toEqual([{ path: "/tmp/real.md", name: "real.md" }]);
    expect(parsed.display).toContain('<attached-file path="/tmp/in-table.csv" />');
    expect(parsed.display).toContain('<attached-image path="/tmp/in-nested-div.png" />');
    expect(parsed.display).toContain('<attached-file path="/tmp/still-html.md" />');
  });

  it("keeps processing instructions, CDATA, declarations, and generic HTML literal", () => {
    const stored = [
      "<?example",
      '<attached-file path="/tmp/in-pi.md" />',
      "?>",
      "<![CDATA[",
      '<attached-file path="/tmp/in-cdata.md" />',
      "]]>",
      "<!example",
      '<attached-file path="/tmp/in-declaration.md" />',
      ">",
      '<widget data-name="example">',
      '<attached-file path="/tmp/in-generic.md" />',
      "</widget>",
      "",
      '<attached-file path="/tmp/real.md" />',
    ].join("\n");
    const parsed = splitTranscriptAttachments(stored);
    expect(parsed.files).toEqual([{ path: "/tmp/real.md", name: "real.md" }]);
    for (const path of ["in-pi.md", "in-cdata.md", "in-declaration.md", "in-generic.md"]) {
      expect(parsed.display).toContain(path);
    }
  });

  it("keeps attachment-looking lines inside pasted-text blocks", () => {
    const stored = [
      '<pasted-text index="1">',
      '<attached-file path="/tmp/pasted.pdf" />',
      "</pasted-text>",
      '<attached-file path="/tmp/real.pdf" name="Actual.pdf" />',
    ].join("\n");
    const parsed = splitTranscriptAttachments(stored);
    expect(parsed.display).toBe('<attached-file path="/tmp/pasted.pdf" />');
    expect(parsed.files).toEqual([{ path: "/tmp/real.pdf", name: "Actual.pdf" }]);
    expect(parsed.images).toEqual([]);
  });

  it("leaves unsupported attributes and attribute order visible", () => {
    const stored = [
      '<attached-file path="/tmp/extra.pdf" extra="yes" />',
      '<attached-file name="First.pdf" path="/tmp/reordered.pdf" />',
      '<attached-file path="/tmp/duplicate.pdf" name="One.pdf" name="Two.pdf" />',
    ].join("\n");
    expect(splitTranscriptAttachments(stored)).toEqual({ display: stored, images: [], files: [] });
  });

  it("shows only what was pasted, not the wrapper the bot reads", () => {
    const stored = 'this is for 31/08/26\n\n<pasted-text index="1">\nWe, personally, been using it\n\nsecond paragraph\n</pasted-text>';
    const { display, images, files } = splitTranscriptAttachments(stored);
    expect(display).toBe("this is for 31/08/26\n\nWe, personally, been using it\n\nsecond paragraph");
    expect(images).toEqual([]);
    expect(files).toEqual([]);
  });

  it("hides every pasted block, and keeps a closing tag that belongs to the paste", () => {
    const stored = [
      '<pasted-text index="1">', "first", "</pasted-text>", "",
      '<pasted-text index="2">', "a literal </pasted-text> mention", "</pasted-text>",
    ].join("\n");
    expect(splitTranscriptAttachments(stored).display).toBe(["first", "", "a literal </pasted-text> mention", "</pasted-text>"].join("\n"));
  });

  it("keeps tags visible when they are not the exact wrapper lines, and for exports", () => {
    const inline = '<pasted-text index="1">hi</pasted-text>';
    expect(splitTranscriptAttachments(inline).display).toBe(inline);
    const stored = '<pasted-text index="1">\nhi\n</pasted-text>';
    expect(splitTranscriptAttachments(stored, false, false).display).toBe(stored);
  });
});

describe("attachmentBasename", () => {
  it("takes the final path segment on POSIX and Windows separators", () => {
    expect(attachmentBasename("/a/b/c.png")).toBe("c.png");
    expect(attachmentBasename("C:\\a\\b\\c.png")).toBe("c.png");
  });

  it("turns only generated image names into same-origin preview URLs", () => {
    expect(attachmentImageUrl("/a/b/123e4567-e89b-12d3-a456-426614174000.png")).toBe(
      "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png",
    );
    expect(attachmentImageUrl("C:\\a\\b\\photo.webp")).toBe("/api/attachments/photo.webp");
    expect(attachmentImageUrl("https://attacker.example/tracker.png?cookie=1")).toBeNull();
    expect(attachmentImageUrl("/a/b/payload.svg")).toBeNull();
    expect(attachmentImageUrl("/a/b/not%2Fan-image.png")).toBeNull();
  });

  it("turns only parked mp3 and wav names into same-origin audio sources", () => {
    expect(attachmentAudioUrl("/a/b/123e4567-e89b-12d3-a456-426614174000.mp3")).toBe(
      "/api/attachments/123e4567-e89b-12d3-a456-426614174000.mp3",
    );
    expect(attachmentAudioUrl("C:\\a\\b\\note.mp3")).toBe("/api/attachments/note.mp3");
    expect(attachmentAudioUrl("/a/b/note.wav")).toBe("/api/attachments/note.wav");
    expect(attachmentAudioUrl("/a/b/note.ogg")).toBeNull();
    expect(attachmentAudioUrl("/a/b/notes.mp3.txt")).toBeNull();
    expect(attachmentAudioUrl("https://attacker.example/clip.mp3?x=1")).toBeNull();
  });
});

describe("isImageFile", () => {
  it("accepts the served image mimes and rejects others", () => {
    expect(isImageFile({ type: "image/png", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/jpeg", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/webp", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/svg+xml", size: 10 })).toBe(false);
    expect(isImageFile({ type: "text/plain", size: 10 })).toBe(false);
  });
});

describe("instanceTakesImages", () => {
  const instance = (instanceId: string, images?: boolean) => ({ instanceId, capabilities: images === undefined ? {} : { images } });

  it("takes an unreadable engine list as unknown, so the server decides", () => {
    expect(instanceTakesImages([], "claude")).toBe(true);
  });

  it("follows the listed engine's own capability", () => {
    expect(instanceTakesImages([instance("claude", true)], "claude")).toBe(true);
    expect(instanceTakesImages([instance("claude", false)], "claude")).toBe(false);
    expect(instanceTakesImages([instance("other", true)], "claude")).toBe(false);
  });

  it("says no to a missing engine when the list itself is readable", () => {
    expect(instanceTakesImages([instance("other", true)], undefined)).toBe(false);
  });
});

function mockClipboardItem(kind: string, type: string, file: File | null = null) {
  function getAsFile() {
    return file;
  }
  return { kind, type, getAsFile };
}

describe("clipboardImageFiles", () => {
  it("returns empty array for empty or null clipboard", () => {
    expect(clipboardImageFiles(null)).toEqual([]);
    expect(clipboardImageFiles(undefined)).toEqual([]);
    expect(clipboardImageFiles({ files: [], items: [] })).toEqual([]);
  });

  it("extracts images from items when available", () => {
    const pngFile = new File([new Uint8Array([1])], "test.png", { type: "image/png" });
    const clipboardData = {
      items: [
        mockClipboardItem("string", "text/plain"),
        mockClipboardItem("file", "image/png", pngFile),
      ],
      files: [],
    };
    expect(clipboardImageFiles(clipboardData)).toEqual([pngFile]);
  });

  it("falls back to files when items has no image files", () => {
    const jpegFile = new File([new Uint8Array([2])], "test.jpg", { type: "image/jpeg" });
    const clipboardData = {
      items: [
        mockClipboardItem("string", "text/plain"),
      ],
      files: [jpegFile],
    };
    expect(clipboardImageFiles(clipboardData)).toEqual([jpegFile]);
  });

  it("ignores non-image files in fallback", () => {
    const txtFile = new File([new Uint8Array([3])], "test.txt", { type: "text/plain" });
    const clipboardData = {
      items: [],
      files: [txtFile],
    };
    expect(clipboardImageFiles(clipboardData)).toEqual([]);
  });

  it("does not duplicate images exposed through both clipboard collections", () => {
    const file = new File(["image"], "shot.png", { type: "image/png" });
    expect(clipboardImageFiles({ items: [mockClipboardItem("file", file.type, file)], files: [file] })).toEqual([file]);
  });

  it("falls back when an image item cannot produce a file", () => {
    const file = new File(["image"], "shot.png", { type: "image/png" });
    expect(clipboardImageFiles({ items: [mockClipboardItem("file", "image/png", null)], files: [file] })).toEqual([file]);
  });

  it("does not accept unsupported image formats or string items", () => {
    const svg = new File(["<svg/>"], "shot.svg", { type: "image/svg+xml" });
    const png = new File(["image"], "shot.png", { type: "image/png" });
    expect(clipboardImageFiles({ items: [mockClipboardItem("file", svg.type, svg), mockClipboardItem("string", png.type, png)], files: [svg] })).toEqual([]);
  });
});

describe("clipboardFilesToAttach", () => {
  it("attaches a copied archive or document, with any pictures copied beside it", () => {
    const zip = new File([new Uint8Array([0x50, 0x4b])], "Project.ZIP", { type: "application/x-zip-compressed" });
    const tarball = new File([new Uint8Array([0x1f, 0x8b])], "logs.tar.gz", { type: "" });
    const png = new File(["image"], "shot.png", { type: "image/png" });
    expect(clipboardFilesToAttach({ files: [zip] })).toEqual([zip]);
    expect(clipboardFilesToAttach({ files: [tarball, png] })).toEqual([tarball, png]);
  });

  it("leaves pictures alone and plain text to the text paste", () => {
    const png = new File(["image"], "shot.png", { type: "image/png" });
    expect(clipboardFilesToAttach({ files: [png] })).toEqual([]);
    expect(clipboardFilesToAttach({ files: [] })).toEqual([]);
    expect(clipboardFilesToAttach(null)).toEqual([]);
  });
});

describe("dataTransferHasFiles", () => {
  it("recognizes file drags from types, items, or files", () => {
    const zip = new File([new Uint8Array([0x50, 0x4b])], "archive.zip", { type: "application/zip" });
    expect(dataTransferHasFiles(null)).toBe(false);
    expect(dataTransferHasFiles(undefined)).toBe(false);
    expect(dataTransferHasFiles({ types: ["text/plain"], files: [], items: [mockClipboardItem("string", "text/plain")] })).toBe(false);
    expect(dataTransferHasFiles({ types: ["Files"], files: [], items: [] })).toBe(true);
    expect(dataTransferHasFiles({ types: [], files: [], items: [mockClipboardItem("file", "application/zip", zip)] })).toBe(true);
    expect(dataTransferHasFiles({ files: [zip] })).toBe(true);
  });
});

describe("dataTransferFiles", () => {
  it("returns empty array for missing or empty dataTransfer", () => {
    expect(dataTransferFiles(null)).toEqual([]);
    expect(dataTransferFiles(undefined)).toEqual([]);
    expect(dataTransferFiles({ files: [], items: [] })).toEqual([]);
  });

  it("extracts dropped files from items when dataTransfer.files is empty", () => {
    const zip = new File([new Uint8Array([0x50, 0x4b])], "bundle.zip", { type: "application/zip" });
    expect(dataTransferFiles({
      types: ["Files"],
      files: [],
      items: [
        mockClipboardItem("string", "text/plain"),
        mockClipboardItem("file", "application/zip", zip),
      ],
    })).toEqual([zip]);
  });

  it("deduplicates files exposed in both files and items and keeps extra items", () => {
    const zipFromFiles = new File([new Uint8Array([0x50, 0x4b])], "bundle.zip", { type: "application/zip", lastModified: 100 });
    const zipClone = new File([new Uint8Array([0x50, 0x4b])], "bundle.zip", { type: "application/zip", lastModified: 100 });
    const pdf = new File(["%PDF"], "spec.pdf", { type: "application/pdf", lastModified: 200 });
    expect(dataTransferFiles({
      files: [zipFromFiles],
      items: [
        mockClipboardItem("file", "application/zip", zipFromFiles),
        mockClipboardItem("file", "application/zip", zipClone),
        mockClipboardItem("file", "application/pdf", pdf),
        mockClipboardItem("file", "application/octet-stream", null),
      ],
    })).toEqual([zipFromFiles, pdf]);
  });
});

describe("clipboardHasImages", () => {
  it("detects images in items", () => {
    expect(clipboardHasImages({
      items: [{ kind: "file", type: "image/png" }],
      files: [],
    })).toBe(true);
  });

  it("detects images in files", () => {
    expect(clipboardHasImages({
      items: [],
      files: [{ type: "image/jpeg", size: 10 }],
    })).toBe(true);
  });

  it("returns false when no images exist", () => {
    expect(clipboardHasImages(null)).toBe(false);
    expect(clipboardHasImages({
      items: [{ kind: "string", type: "text/plain" }],
      files: [{ type: "text/plain", size: 10 }],
    })).toBe(false);
  });
});

describe("private document intake", () => {
  it.each([
    ["Voice note.opus", "", "audio/opus"],
    ["Voice note.opus", "audio/ogg; codecs=opus", "audio/ogg"],
    ["Recording.M4A", "application/octet-stream", "audio/mp4"],
    ["recording.wav", "audio/x-wav", "audio/x-wav"],
  ])("uploads %s as audio without a local path", async (name, type, mime) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      path: "/private/attachments/recording.opus", name, bytes: 3,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      const file = new File([new Uint8Array([1, 2, 3])], name, { type });
      await expect(fileAttachmentFromFile(file)).resolves.toMatchObject({
        kind: "file", name, path: "/private/attachments/recording.opus", size: 3,
      });
      expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/files\?/),
        expect.objectContaining({ method: "POST", body: file, headers: { "content-type": mime } }));
    } finally {
      fetch.mockRestore();
    }
  });

  /** A file that reports a size without holding the bytes in the test. */
  const sized = (name: string, type: string, size: number) => Object.defineProperty(new File([new Uint8Array(3)], name, { type }), "size", { value: size });

  it.each([["large.opus", "audio/opus"], ["large.DWG", ""]])("rejects oversized %s before uploading", async (name, type) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      await expect(fileAttachmentFromFile(sized(name, type, FILE_MAX_BYTES + 1))).rejects.toMatchObject({
        status: 413, problem: { kind: "too-large", name, limitMb: 100 },
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it.each([
    ["a host's own page", "<html><title>413</title></html>", { reason: "upload failed", tooBig: true }],
    ["a host's own JSON", JSON.stringify({ status: 413 }), { reason: "upload failed", tooBig: true }],
    ["this server", JSON.stringify({ error: "file exceeds 104857600 bytes" }), { reason: "file exceeds 104857600 bytes" }],
  ])("asks once and names the size when %s answers 413", async (_, body, problem) => {
    // HTTP/2 has no status text.
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body, { status: 413, statusText: "" }));
    try {
      const out = await intakeFiles([new File(["x"], "big.zip", { type: "application/zip" })], { allowImages: false, getPath: () => "", uploadImage: async () => null });
      expect(out.problems).toEqual([{ kind: "upload-failed", name: "big.zip", ...problem }]);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  });

  it("sends a file over the preview size: the composer takes what the server keeps", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      path: "/private/attachments/big.pdf", name: "Scan.pdf", bytes: PREVIEW_MAX_BYTES + 1,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      const file = sized("Scan.pdf", "application/pdf", PREVIEW_MAX_BYTES + 1);
      await expect(fileAttachmentFromFile(file)).resolves.toMatchObject({ kind: "file", name: "Scan.pdf", size: PREVIEW_MAX_BYTES + 1 });
      expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/files\?/), expect.objectContaining({ method: "POST", body: file }));
    } finally {
      fetch.mockRestore();
    }
  });

  it("keeps a file for a bot of another place at that place by upload, and knows it afterwards only by the page's own name", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const id = new URL(String(input), "http://x").searchParams.get("uploadId");
      return new Response(JSON.stringify({ path: `cloud--${id}.pdf`, name: "brief.pdf", bytes: 3 }), { status: 201, headers: { "content-type": "application/json" } });
    });
    try {
      const file = new File([new Uint8Array([1, 2, 3])], "brief.pdf", { type: "application/pdf" });
      const out = await intakeFiles([file], { allowImages: false, place: "cloud", getPath: () => "C:\\Users\\me\\brief.pdf", localPath: () => "C:\\Users\\me\\brief.pdf", uploadImage: async () => null });
      expect(out.problems).toEqual([]);
      expect(out.attachments).toEqual([{ kind: "file", id: expect.any(String), path: expect.stringMatching(/^cloud--[0-9a-f-]{36}\.pdf$/), name: "brief.pdf", size: 3 }]);
      expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/places\/cloud\/files\?name=brief\.pdf&uploadId=[0-9a-f-]{36}$/), expect.objectContaining({ method: "POST", body: file }));
    } finally {
      fetch.mockRestore();
    }
  });

  it("keeps a picture for a bot of another place at that place the same way, and takes no answer that names it otherwise", async () => {
    let answer = (path: string) => path;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const id = new URL(String(input), "http://x").searchParams.get("uploadId");
      return new Response(JSON.stringify({ path: answer(`cloud--${id}.png`), mime: "image/png", bytes: 3 }), { status: 201, headers: { "content-type": "application/json" } });
    });
    try {
      const picture = () => imageAttachmentFromFile(new File([new Uint8Array([1, 2, 3])], "flat.png", { type: "image/png" }), undefined, "cloud");
      await expect(picture()).resolves.toMatchObject({ kind: "image", path: expect.stringMatching(/^cloud--[0-9a-f-]{36}\.png$/), mime: "image/png", size: 3 });
      expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/places\/cloud\/attachments\?uploadId=[0-9a-f-]{36}$/), expect.objectContaining({ method: "POST" }));
      // The place's own path, or another place's name, is never taken for the file this page asked for.
      answer = (path) => path.replace(/^cloud--/, "/data/attachments/");
      await expect(picture()).rejects.toThrow("upload returned invalid image metadata");
      answer = (path) => path.replace(/^cloud--/, "s0a1b2c3d--");
      await expect(picture()).rejects.toThrow("upload returned invalid image metadata");
    } finally {
      fetch.mockRestore();
    }
  });

  it("for a bot of another place, a file past the upload size is left out and never named by where it lies on this computer", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 201 }));
    const localPath = vi.fn(() => "C:\\Users\\me\\huge.zip");
    try {
      const out = await intakeFiles([sized("huge.zip", "application/zip", FILE_MAX_BYTES + 1)], { allowImages: false, place: "cloud", getPath: () => "C:\\Users\\me\\huge.zip", localPath, uploadImage: async () => null });
      expect(out.problems).toMatchObject([{ kind: "too-large", name: "huge.zip" }]);
      expect(out.attachments).toEqual([]);
      expect(localPath).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("recognises supported documents by declared mime or filename", () => {
    expect(documentMime({ name: "notes.bin", type: "text/markdown; charset=utf-8" })).toBe("text/markdown");
    expect(documentMime({ name: "REPORT.PDF", type: "" })).toBe("application/pdf");
    expect(documentMime({ name: "archive.zip", type: "application/zip" })).toBeNull();
  });

  it.each([
    ["DWG", "image/vnd.dwg"],
    ["skp", ""],
    ["DXF", "text/plain"],
    ["rvt", "application/octet-stream"],
    ["3DM", ""],
  ])("uploads .%s drawings as files before trying a local path", async (ext, type) => {
    const name = `plan.${ext}`;
    const path = `/private/attachments/1.${ext.toLowerCase()}`;
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ path, name, bytes: 3 }));
    try {
      const file = new File(["cad"], name, { type });
      await expect(fileAttachmentFromFile(file)).resolves.toMatchObject({ kind: "file", path, name });
      expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/files\?/), expect.objectContaining({
        headers: { "content-type": `application/x-${ext.toLowerCase()}` }, body: file,
      }));
    } finally {
      fetch.mockRestore();
    }
  });

  it("uploads archives as plain files, typed by their filename", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
      path: "/private/attachments/1.zip", name: "x", bytes: 3,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      for (const [name, type, mime] of [
        ["Project.zip", "application/x-zip-compressed", "application/zip"],
        ["logs.TAR.GZ", "", "application/gzip"],
        ["src.tgz", "application/octet-stream", "application/x-compressed-tar"],
        ["dump.7z", "", "application/x-7z-compressed"],
      ] as const) {
        const file = new File([new Uint8Array([1, 2, 3])], name, { type });
        await expect(fileAttachmentFromFile(file)).resolves.toMatchObject({ kind: "file", path: "/private/attachments/1.zip" });
        expect(fetch).toHaveBeenLastCalledWith(expect.stringMatching(/^\/api\/files\?/), expect.objectContaining({ headers: { "content-type": mime } }));
      }
      await expect(fileAttachmentFromFile(new File([new Uint8Array([1])], "zip-renamed.bin", { type: "application/zip" }))).resolves.toBeNull();
    } finally {
      fetch.mockRestore();
    }
  });

  it("uses the server path and safe name returned by the private store", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      path: "/private/attachments/123.pdf",
      name: "Quarterly plan.pdf",
      bytes: 3,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      const file = new File([new Uint8Array([1, 2, 3])], "Quarterly plan.pdf", { type: "application/pdf" });
      await expect(fileAttachmentFromFile(file)).resolves.toMatchObject({
        kind: "file",
        path: "/private/attachments/123.pdf",
        name: "Quarterly plan.pdf",
        size: 3,
      });
      expect(fetch).toHaveBeenCalledWith(
        expect.stringMatching(
          /^\/api\/files\?name=Quarterly%20plan\.pdf&uploadId=[0-9a-f-]{36}$/,
        ),
        expect.objectContaining({ method: "POST", body: file }),
      );
    } finally {
      fetch.mockRestore();
    }
  });

  it("retries a transient document response once with the same upload id", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("temporarily unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        path: "/private/attachments/22222222-2222-4222-8222-222222222222.pdf",
        name: "Report.pdf",
        bytes: 3,
      }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      const file = new File([new Uint8Array([1, 2, 3])], "Report.pdf", { type: "application/pdf" });
      await expect(fileAttachmentFromFile(file)).resolves.toMatchObject({ name: "Report.pdf", size: 3 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[0]?.[0]).toBe(fetch.mock.calls[1]?.[0]);
    } finally {
      fetch.mockRestore();
    }
  });
});

describe("private image intake", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  beforeEach(() => {
    vi.spyOn(crypto, "randomUUID").mockReturnValue(id);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["headers", "body", "error body"])("bounds a stalled upload waiting for %s without a second send", async (phase) => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (phase === "headers") return new Promise<Response>(() => {});
      return new Response(new ReadableStream(), { status: phase === "body" ? 201 : 413 });
    });
    const file = new File(["abc"], "image.png", { type: "image/png" });
    const outcome = vi.fn();
    void imageAttachmentFromFile(file).catch(outcome);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(outcome).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives a big picture the time a slow line needs for it", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    const outcome = vi.fn();
    void imageAttachmentFromFile(new File([new Uint8Array(IMAGE_MAX_BYTES)], "big.png", { type: "image/png" })).catch(outcome);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(outcome).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }));
  });

  it.each([
    { path: "/att/22222222-2222-4222-8222-222222222222.png", bytes: 3, mime: "image/png" },
    { path: `/att/${id}.png`, bytes: 2, mime: "image/png" },
    { path: `/att/${id}.jpg`, bytes: 3, mime: "image/jpeg" },
  ])("rejects a receipt for a different upload %j", async (receipt) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(receipt));
    await expect(imageAttachmentFromFile(new File(["abc"], "x.png", { type: "image/png" }))).rejects.toThrow("invalid image metadata");
  });

  it("accepts a Windows path for the requested image", async () => {
    const path = `C:\\data\\attachments\\${id}.png`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ path, bytes: 3, mime: "image/png" }));
    await expect(imageAttachmentFromFile(new File(["abc"], "x.png", { type: "image/png" }))).resolves.toMatchObject({ path });
  });

  it("creates local pixels immediately and keeps their identity through upload", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:instant-preview");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      path: "/private/attachments/11111111-1111-4111-8111-111111111111.png",
      mime: "image/png",
      bytes: 3,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      const file = new File([new Uint8Array([1, 2, 3])], "setup.png", { type: "image/png" });
      const optimistic = optimisticImageAttachment(file)!;
      expect(optimistic).toMatchObject({
        kind: "image",
        path: "",
        previewUrl: "blob:instant-preview",
        uploading: true,
      });
      const completed = await imageAttachmentFromFile(file, optimistic);
      expect(completed).toMatchObject({
        id: optimistic.id,
        path: "/private/attachments/11111111-1111-4111-8111-111111111111.png",
        previewUrl: "blob:instant-preview",
      });
      expect(completed).not.toHaveProperty("uploading");
      expect(createObjectURL).toHaveBeenCalledWith(file);
    } finally {
      fetch.mockRestore();
      createObjectURL.mockRestore();
    }
  });

  it("hands local pixels to the transcript until the server preview takes over", () => {
    const path = "/private/attachments/22222222-2222-4222-8222-222222222222.png";
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const attachment = { ...image(path), previewUrl: "blob:handoff" };
    try {
      handoffAttachmentImagePreview(path, attachment.previewUrl);
      expect(attachmentImageUrl(path)).toBe("blob:handoff");
      releaseAttachmentImagePreview(attachment);
      expect(attachmentImageUrl(path)).toBe(
        "/api/attachments/22222222-2222-4222-8222-222222222222.png",
      );
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:handoff");
    } finally {
      revokeObjectURL.mockRestore();
    }
  });

  it("retries a lost response with one upload id and canonicalises the display extension", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("connection closed"))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        path: "/private/attachments/11111111-1111-4111-8111-111111111111.png",
        mime: "image/png",
        bytes: 3,
      }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      const file = new File([new Uint8Array([1, 2, 3])], "setup.exe", { type: "image/png" });
      await expect(imageAttachmentFromFile(file)).resolves.toMatchObject({
        kind: "image",
        path: "/private/attachments/11111111-1111-4111-8111-111111111111.png",
        name: "setup.png",
        size: 3,
        mime: "image/png",
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      const firstUrl = String(fetch.mock.calls[0]?.[0]);
      expect(firstUrl).toMatch(/^\/api\/attachments\?uploadId=[0-9a-f-]{36}$/);
      expect(fetch.mock.calls[1]?.[0]).toBe(fetch.mock.calls[0]?.[0]);
    } finally {
      fetch.mockRestore();
    }
  });

  it("bounds repeated network failures to one recovery attempt", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    try {
      const file = new File([new Uint8Array([1])], "photo.png", { type: "image/png" });
      await expect(imageAttachmentFromFile(file)).rejects.toThrow("offline");
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1]?.[0]).toBe(fetch.mock.calls[0]?.[0]);
    } finally {
      fetch.mockRestore();
    }
  });

  it("rejects inconsistent image metadata instead of surfacing a misleading filename", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      path: "/private/attachments/11111111-1111-4111-8111-111111111111.jpg",
      mime: "image/png",
      bytes: 3,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    try {
      const file = new File([new Uint8Array([1, 2, 3])], "photo.exe", { type: "image/png" });
      await expect(imageAttachmentFromFile(file)).rejects.toThrow("invalid image metadata");
    } finally {
      fetch.mockRestore();
    }
  });
});

describe("composerShouldRefocus", () => {
  // No DOM here: plain objects stand in for the few Element members the rule reads.
  type Fake = { name: string; parent?: Fake; closest: (sel: string) => Fake | null; contains: (el: unknown) => boolean };
  const node = (name: string, parent?: Fake): Fake => {
    const self: Fake = {
      name,
      parent,
      closest: (sel) => {
        for (let cur: Fake | undefined = self; cur; cur = cur.parent) {
          if (sel === "[data-tour=composer]" && cur.name === "composer") return cur;
        }
        return null;
      },
      contains: (el) => {
        for (let cur = el as Fake | undefined; cur; cur = cur.parent) if (cur === self) return true;
        return false;
      },
    };
    return self;
  };
  const html = node("html");
  const body = node("body", html);
  const composer = node("composer", body);
  const paperclip = node("paperclip", composer);
  const sidebar = node("sidebar", body);
  const input = Object.assign(node("textarea", composer), {
    ownerDocument: { body, documentElement: html },
  });
  const el = (fake: Fake | null) => fake;

  it("refocuses when focus is on the input, gone, or on the page itself", () => {
    expect(composerShouldRefocus(input, input)).toBe(true);
    expect(composerShouldRefocus(null, input)).toBe(true);
    expect(composerShouldRefocus(el(body), input)).toBe(true);
    expect(composerShouldRefocus(el(html), input)).toBe(true);
  });

  it("refocuses from a control inside the composer, such as the attach button", () => {
    expect(composerShouldRefocus(el(paperclip), input)).toBe(true);
  });

  it("leaves focus alone when the writer moved elsewhere", () => {
    expect(composerShouldRefocus(el(sidebar), input)).toBe(false);
  });
});

describe("replyTargetTakesFocus", () => {
  it("focuses the draft when a message is chosen to reply to, or the target changes", () => {
    expect(replyTargetTakesFocus(null, "m1")).toBe(true);
    expect(replyTargetTakesFocus(undefined, "m1")).toBe(true);
    expect(replyTargetTakesFocus("m1", "m2")).toBe(true);
  });
  it("leaves focus alone when the reply is cleared or the same target renders again", () => {
    expect(replyTargetTakesFocus("m1", null)).toBe(false);
    expect(replyTargetTakesFocus(null, null)).toBe(false);
    expect(replyTargetTakesFocus("m1", "m1")).toBe(false);
  });
});

describe("composerTakesFocusOnOpen", () => {
  type Fake = {
    parent?: Fake;
    role?: string;
    tagName?: string;
    isContentEditable?: boolean;
    closest: (sel: string) => Fake | null;
    contains: (el: unknown) => boolean;
  };
  const node = (props: Omit<Fake, "closest" | "contains">): Fake => {
    const self: Fake = {
      ...props,
      closest: (sel) => {
        for (let cur: Fake | undefined = self; cur; cur = cur.parent) {
          if (sel === "[data-tour=composer]" && cur.role === "composer") return cur;
          if (sel.includes("[role=dialog]") && cur.role === "dialog") return cur;
        }
        return null;
      },
      contains: (el) => {
        for (let cur = el as Fake | undefined; cur; cur = cur.parent) if (cur === self) return true;
        return false;
      },
    };
    return self;
  };
  const html = node({ tagName: "HTML" });
  const body = node({ tagName: "BODY", parent: html });
  const composer = node({ tagName: "DIV", role: "composer", parent: body });
  const sidebar = node({ tagName: "NAV", parent: body });
  const input = Object.assign(node({ tagName: "TEXTAREA", parent: composer }), {
    ownerDocument: { body, documentElement: html },
  });

  it("takes focus from the thread row or New thread button that opened the thread", () => {
    expect(composerTakesFocusOnOpen(node({ tagName: "DIV", parent: sidebar }), input)).toBe(true);
    expect(composerTakesFocusOnOpen(node({ tagName: "BUTTON", parent: sidebar }), input)).toBe(true);
  });

  it("takes focus when nothing else holds it", () => {
    expect(composerTakesFocusOnOpen(null, input)).toBe(true);
    expect(composerTakesFocusOnOpen(body, input)).toBe(true);
  });

  it("leaves another text field alone, such as the sidebar search or a rename", () => {
    expect(composerTakesFocusOnOpen(node({ tagName: "INPUT", parent: sidebar }), input)).toBe(false);
    expect(composerTakesFocusOnOpen(node({ tagName: "TEXTAREA", parent: sidebar }), input)).toBe(false);
    expect(composerTakesFocusOnOpen(node({ tagName: "DIV", isContentEditable: true, parent: sidebar }), input)).toBe(false);
  });

  it("leaves an open dialog alone", () => {
    const dialog = node({ tagName: "DIV", role: "dialog", parent: body });
    expect(composerTakesFocusOnOpen(node({ tagName: "BUTTON", parent: dialog }), input)).toBe(false);
  });
});
