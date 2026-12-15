import { describe, expect, it } from "vitest";

import type { Attachment } from "@/lib/composer-attachments";
import { composerImagePreviews, composerPreviewIndex } from "./ComposerAttachments";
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

  it("selects a duplicate path by attachment id, not the first matching src", () => {
    const items = [
      { kind: "image", id: "first", name: "same.png", path: "/tmp/same.png", size: 20 },
      { kind: "image", id: "mid", name: "other.png", path: "/tmp/other.png", size: 20 },
      { kind: "image", id: "again", name: "same.png", path: "/tmp/same.png", size: 20 },
    ] as Attachment[];
    const images = composerImagePreviews(items);
    expect(images.map((image) => image.id)).toEqual(["first", "mid", "again"]);
    expect(composerPreviewIndex(images, "again")).toBe(2);
    expect(images[0]!.src).toBe(images[2]!.src);
  });

  it("drops a failed upload from the live queue so its revoked blob is not arrowable", () => {
    const open = composerImagePreviews([
      { kind: "image", id: "a", name: "a.png", path: "", size: 1, previewUrl: "blob:a" },
      { kind: "image", id: "b", name: "b.png", path: "/tmp/b.png", size: 1 },
      { kind: "image", id: "c", name: "c.png", path: "/tmp/c.png", size: 1 },
    ] as Attachment[]);
    expect(composerPreviewIndex(open, "b")).toBe(1);
    const afterFail = composerImagePreviews([
      { kind: "image", id: "b", name: "b.png", path: "/tmp/b.png", size: 1 },
      { kind: "image", id: "c", name: "c.png", path: "/tmp/c.png", size: 1 },
    ] as Attachment[]);
    expect(afterFail.map((image) => image.id)).toEqual(["b", "c"]);
    expect(composerPreviewIndex(afterFail, "a")).toBe(-1);
    expect(composerPreviewIndex(afterFail, "b")).toBe(0);
  });

  it("lets arrow keys move between several composer images", () => {
    expect(previewKeyAction("ArrowRight", 1)).toBeNull();
    expect(previewKeyAction("ArrowRight", 2)).toBe("next");
    expect(previewKeyAction("ArrowLeft", 2)).toBe("previous");
    expect(wrappedImageIndex(0, 1, 2)).toBe(1);
    expect(wrappedImageIndex(1, 1, 2)).toBe(0);
  });
});
