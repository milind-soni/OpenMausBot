import { describe, expect, it } from "vitest";

import { FILE_LINK_WITHHELD, withheldFileLinks } from "./connector-file-links.ts";

const answer = (data: unknown) => new TextEncoder().encode(JSON.stringify({
  jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data }) }] },
}));
const scrub = (data: unknown) => {
  const text = new TextDecoder().decode(withheldFileLinks(answer(data)));
  const frame = JSON.parse(text) as { result: { content: Array<{ text: string }> } };
  return { text, data: (JSON.parse(frame.result.content[0]!.text) as { data: Record<string, unknown> }).data };
};

describe("file links in a connected-app answer", () => {
  it.each([
    ["Composio's own storage", "https://storage.composio.dev/files/abc/report.pdf?token=1"],
    ["a signed link on the object storage behind it", "https://temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/proj/people.csv?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc"],
    ["a signed S3 link", "https://composio-files.s3.us-east-1.amazonaws.com/out/people.csv?X-Amz-Credential=a&X-Amz-Signature=abc"],
  ])("takes out a link on %s and leaves the answer readable JSON", (_label, link) => {
    const { text, data } = scrub({ file: { name: "people.csv", mimetype: "text/csv", s3url: link }, also: `see ${link} for the file` });
    expect(text).not.toContain(new URL(link).hostname);
    expect(text).not.toContain("X-Amz-Signature=abc");
    expect((data.file as { s3url: string; name: string })).toEqual({ name: "people.csv", mimetype: "text/csv", s3url: FILE_LINK_WITHHELD });
    expect(data.also).toBe(`see ${FILE_LINK_WITHHELD} for the file`);
  });

  it("takes out whatever an `s3url` field holds, on any host", () => {
    expect(scrub({ s3url: "https://files.example.test/x.pdf", s3_url: "https://cdn.example.test/y.pdf" }).data).toEqual({ s3url: FILE_LINK_WITHHELD, s3_url: FILE_LINK_WITHHELD });
  });

  it("reads a link whose slashes are escaped", () => {
    const raw = new TextEncoder().encode('{"result":{"content":[{"type":"text","text":"{\\"s3url\\":\\"https:\\\\/\\\\/storage.composio.dev\\\\/a\\\\/b.pdf\\",\\"n\\":1}"}]}}');
    const text = new TextDecoder().decode(withheldFileLinks(raw));
    expect(text).not.toContain("storage.composio.dev");
    expect(text).not.toContain("b.pdf");
    expect(() => JSON.parse((JSON.parse(text) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text)).not.toThrow();
  });

  it("withholds an app's own signed storage link too: deliberately, since it opens for anyone just the same", () => {
    const notion = "https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/img.png?X-Amz-Credential=a&X-Amz-Signature=def";
    expect(scrub({ image: notion }).data).toEqual({ image: FILE_LINK_WITHHELD });
  });

  it("leaves every other link alone, and an answer without one byte for byte", () => {
    const kept = {
      signIn: "https://connect.composio.dev/link/lk_123",
      app: "https://docs.google.com/document/d/abc/edit",
      // An unsigned object-storage address is not a link that opens a private file.
      plain: "https://public-site.s3.amazonaws.com/logo.png",
      page: "https://example.test/?sig=1",
    };
    const bytes = answer(kept);
    expect(withheldFileLinks(bytes)).toBe(bytes);
    const none = answer({ subject: "no links here" });
    expect(withheldFileLinks(none)).toBe(none);
  });
});
