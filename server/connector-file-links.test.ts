import { describe, expect, it } from "vitest";

import { FILE_LINK_WITHHELD, linksIn, replacedLinks, stagedFileUrl, withheldFileLinks } from "./connector-file-links.ts";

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
    ["a signed S3 link in a bucket named for it", "https://composio-files.s3.us-east-1.amazonaws.com/out/people.csv?X-Amz-Credential=a&X-Amz-Signature=abc"],
  ])("takes out a link on %s and leaves the answer readable JSON", (_label, link) => {
    const { text, data } = scrub({ file: { name: "people.csv", mimetype: "text/csv", s3url: link }, also: `see ${link} for the file` });
    expect(text).not.toContain(new URL(link).hostname);
    expect(text).not.toContain("X-Amz-Signature=abc");
    expect((data.file as { s3url: string; name: string })).toEqual({ name: "people.csv", mimetype: "text/csv", s3url: FILE_LINK_WITHHELD });
    expect(data.also).toBe(`see ${FILE_LINK_WITHHELD} for the file`);
  });

  it("takes out whatever an `s3url` field holds, on any host", () => {
    expect(scrub({ s3url: "https://files.example.test/x.pdf", s3_url: "https://cdn.example.test/y.pdf?a=1\\u0026b=2" }).data).toEqual({ s3url: FILE_LINK_WITHHELD, s3_url: FILE_LINK_WITHHELD });
  });

  it("reads a link whose slashes are escaped", () => {
    const raw = new TextEncoder().encode('{"result":{"content":[{"type":"text","text":"{\\"s3url\\":\\"https:\\\\/\\\\/storage.composio.dev\\\\/a\\\\/b.pdf\\",\\"n\\":1}"}]}}');
    const text = new TextDecoder().decode(withheldFileLinks(raw));
    expect(text).not.toContain("storage.composio.dev");
    expect(text).not.toContain("b.pdf");
    expect(() => JSON.parse((JSON.parse(text) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text)).not.toThrow();
  });

  it.each([
    ["\\u0026 as some JSON writers put it", (link: string) => link.replaceAll("&", "\\u0026")],
    ["&amp; as in a mail's HTML", (link: string) => link.replaceAll("&", "&amp;")],
    ["&#38; as HTML numbers it", (link: string) => link.replaceAll("&", "&#38;")],
    ["&#x26; as HTML numbers it in hex", (link: string) => link.replaceAll("&", "&#x26;")],
    ["&#X0026; with leading zeros", (link: string) => link.replaceAll("&", "&#X0026;")],
  ])("takes out a signed link whose & is written %s", (_label, write) => {
    const link = "https://temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/proj/people.csv?X-Amz-Algorithm=AWS4&X-Amz-Credential=cred&X-Amz-Signature=abc";
    const raw = `{"result":{"content":[{"type":"text","text":"<a href='${write(link)}'>file</a> and ${write(link)} end"}]}}`;
    const text = new TextDecoder().decode(withheldFileLinks(new TextEncoder().encode(raw)));
    expect(text).not.toContain("r2.cloudflarestorage.com");
    expect(text).not.toContain("X-Amz-Signature");
    expect((JSON.parse(text) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toBe(`<a href='${FILE_LINK_WITHHELD}'>file</a> and ${FILE_LINK_WITHHELD} end`);
  });

  it("leaves an app's own signed storage link in place: it is that app's answer, not a copy Composio staged", () => {
    const own = { image: "https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/img.png?X-Amz-Credential=a&X-Amz-Signature=def", about: "see composio.dev" };
    const bytes = answer(own);
    expect(withheldFileLinks(bytes)).toBe(bytes);
  });

  // Text an outside party wrote (a mail body) reaches these patterns on the server's one thread. Quadratic matching on
  // 4 MB would take hours; linear takes milliseconds, so two seconds is a bound with room for a slow machine.
  it.each([
    ["backslashes", "\\".repeat(4_000_000)],
    ["backslashes after an s3url field", `"s3url${"\\".repeat(2_000_000)}`],
    ["quotes and backslashes", '\\"'.repeat(1_500_000)],
    ["s3url fields that never close", '"s3url" '.repeat(400_000)],
    ["white space after an s3url field", `"s3url"${" ".repeat(3_000_000)}x`],
    ["link starts", "https://".repeat(500_000)],
    ["links ending in backslash runs", `https://composio.dev/a${"\\".repeat(64)} `.repeat(40_000)],
    ["escaped slashes that never end", `https:${"\\/".repeat(1_300_000)}`],
    ["ampersand starts", `https://storage.composio.dev/a?${"&amp".repeat(900_000)}`],
    ["unicode-escape starts", `https://storage.composio.dev/a?${"\\u002".repeat(600_000)}`],
  ])("scrubs megabytes of %s in time that grows with the text, not its square", (_label, hostile) => {
    const body = new TextEncoder().encode(`{"t":"https://storage.composio.dev/x s3url composio ${hostile}"}`);
    const started = performance.now();
    withheldFileLinks(body);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  // The shape that froze the normalising step: one link, a long backslash run with no slash after it, then u0026.
  it("normalises a link that ends in a long backslash run closed by u0026 without rescanning the run", () => {
    for (const close of ["u0026", "/", "u0026x=1&X-Amz-Signature=1"]) {
      for (const size of [4_000, 250_000, 3_000_000]) {
        const body = new TextEncoder().encode(`{"subject":"composio","body":"https://example.test/a${"\\".repeat(size)}${close} "}`);
        const started = performance.now();
        withheldFileLinks(body);
        expect(performance.now() - started, `${size} backslashes then ${close}`).toBeLessThan(2_000);
      }
    }
  });

  it("withholds a padded link whole when it names the storage, and leaves one that names none, reading neither", () => {
    const pad = "a".repeat(20_000);
    const signed = "X-Amz-Credential=a&X-Amz-Signature=def";
    expect(scrub({ link: `https://files.s3.amazonaws.com/composio/${pad}?${signed}` }).data).toEqual({ link: FILE_LINK_WITHHELD });
    expect(scrub({ link: `https://x.r2.cloudflarestorage.com/${pad}?${signed}` }).data).toEqual({ link: FILE_LINK_WITHHELD });
    const own = answer({ link: `https://prod-files-secure.s3.us-west-2.amazonaws.com/${pad}?${signed}`, about: "composio" });
    expect(withheldFileLinks(own)).toBe(own);
  });

  // Every character the patterns treat specially, as a long run before, inside and after a link, closed by each thing
  // a pattern waits for, with and without the words that make the answer worth scanning. 1 MB each; all of them
  // together take well under a second when every step is linear, and any quadratic step takes hours.
  it("stays linear on long runs of every special character around and inside a link", () => {
    const units = ["\\", "/", "\\/", '\\"', "&", "&amp", "&#38", "&#x26", "\\u0026", "\\u002", "u0026", "?", "=", "%", ":", " ", "https:", "https://", '"s3url"', '"s3url":"', "composio", "X-Amz-Signature="];
    const closers = ["", "/", "u0026", "&amp;", '"', " "];
    const link = "https://example.test/f?X-Amz-Credential=a";
    let slowest = { ms: 0, shape: "" };
    for (const marker of ["", " composio s3url r2.cloudflarestorage.com "]) {
      for (const unit of units) {
        const run = unit.repeat(Math.ceil(1_000_000 / unit.length));
        for (const closer of closers) {
          for (const [place, text] of [["before", `${run}${closer}${link}`], ["inside", `${link}${run}${closer}&X-Amz-Signature=1`], ["after", `${link} ${run}${closer}`]] as const) {
            const body = new TextEncoder().encode(`{"t":"${marker}${text}"}`);
            const started = performance.now();
            withheldFileLinks(body);
            const ms = performance.now() - started;
            if (ms > slowest.ms) slowest = { ms, shape: `${JSON.stringify(unit)} ${place} the link, closed by ${JSON.stringify(closer)}${marker ? ", with the markers" : ""}` };
          }
        }
      }
    }
    expect(slowest.ms, slowest.shape).toBeLessThan(2_000);
  }, 120_000);

  it("does not scan an answer that names none of the storage it looks for", () => {
    const bytes = new TextEncoder().encode(`{"t":"https://example.test/a ${"\\".repeat(1_000_000)}"}`);
    expect(withheldFileLinks(bytes)).toBe(bytes);
  });

  it("leaves every other link alone, and an answer without one byte for byte", () => {
    const kept = {
      signIn: "https://connect.composio.dev/link/lk_123",
      app: "https://docs.google.com/document/d/abc/edit",
      // An unsigned object-storage address is not a link that opens a private file.
      plain: "https://composio-public.s3.amazonaws.com/logo.png",
      page: "https://example.test/?sig=1",
    };
    const bytes = answer(kept);
    expect(withheldFileLinks(bytes)).toBe(bytes);
    const none = answer({ subject: "no links here" });
    expect(withheldFileLinks(none)).toBe(none);
  });
});

describe("the links the server saves in place of withholding", () => {
  const signed = "https://temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/a.pdf?X-Amz-Signature=s";

  it("reads a staged link as the URL it stands for, however it is escaped, and nothing else", () => {
    expect(stagedFileUrl(signed.replace("&", "\\u0026").replaceAll("/", "\\/"))?.href).toBe(signed);
    expect(stagedFileUrl("https://storage.composio.dev/x")?.hostname).toBe("storage.composio.dev");
    expect(stagedFileUrl("https://example.com/a.pdf?X-Amz-Signature=s")).toBeNull();
    expect(stagedFileUrl(`${signed}${"a".repeat(9_000)}`)).toBeNull();
  });

  it("replaces only the links it was given, and an s3url field keeps a note the server put there", () => {
    const text = JSON.stringify({ s3url: signed, page: "https://example.com/help" });
    const found = linksIn(text, stagedFileUrl);
    expect([...found.keys()]).toEqual([signed]);
    const note = "OpenMausBot saved this file at /data/f.pdf (1 KB). There is no link to it; read it from there.";
    const replaced = replacedLinks(text, new Map([[signed, note]]));
    expect(JSON.parse(replaced)).toEqual({ s3url: note, page: "https://example.com/help" });
    const bytes = new TextEncoder().encode(`${replaced} s3url composio http`);
    expect(new TextDecoder().decode(withheldFileLinks(bytes, new Set([note])))).toContain(note);
    expect(new TextDecoder().decode(withheldFileLinks(bytes))).toContain(FILE_LINK_WITHHELD);
  });
});
