import { describe, expect, it } from "vitest";

import type { Attachment } from "@/lib/composer-attachments";
import { composerImagePreviews } from "./ComposerAttachments";
import { previewKeyAction, wrappedImageIndex } from "./AttachmentPreview";

describe("composer image preview queue", () => {
  it("lists only image chips, keeps order, and skips files that have no preview yet", () => {
    const items = [
      { kind: "file", id: "f1", name: "notes.txt", path: "/tmp/notes.txt", size: 12 },
      { kind: "image", id: "i1", name: "a.png", path: "/tmp/a.png", size: 20, previewUrl: "blob:a" },
      { kind: "paste", id: "p1", text: "hello" },
      { kind: "image", id: "i2", name: "b.png", path: "", size: 20 },
      { kind: "image", id: "i3", name: "c.png", path: "/tmp/c.png", size: 20, previewUrl: "blob:c" },
    ] as Attachment[];
    expect(composerImagePreviews(items).map((image) => image.name)).toEqual(["a.png", "c.png"]);
  });

  it("lets arrow keys move between several composer images", () => {
    expect(previewKeyAction("ArrowRight", 1)).toBeNull();
    expect(previewKeyAction("ArrowRight", 2)).toBe("next");
    expect(previewKeyAction("ArrowLeft", 2)).toBe("previous");
    expect(wrappedImageIndex(0, 1, 2)).toBe(1);
    expect(wrappedImageIndex(1, 1, 2)).toBe(0);
  });
});
