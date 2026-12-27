import { describe, expect, it } from "vitest";
import { changeAlertName, changeAlertPrompt, changeSources } from "./change-alert";

describe("change alerts", () => {
  it("keeps the public links, with no surrounding chat or link labels", () => {
    const urls = changeSources("My address is me@home.com. [private notes](https://WWW.APPLE.COM/iphone/)\nhttps://www.apple.com/iphone/ and <https://www.nasa.gov>.");
    expect(urls).toEqual(["https://www.apple.com/iphone/", "https://www.nasa.gov/"]);
    expect(changeAlertName(urls.slice(0, 1))).toBe("Watch apple.com");
    const prompt = changeAlertPrompt(urls);
    expect(prompt).toContain(urls.join("\n"));
    expect(prompt).toContain("NOTHING NEW");
    expect(prompt).toContain("preserve its last good baseline");
    expect(prompt).not.toMatch(/me@home|private notes/i);
  });

  it("excludes ambiguous destinations, private tokens, quoted text, images and code", () => {
    for (const url of [
      "http://nasa.gov", "https://localhost", "https://127.0.0.1", "https://[::1]/", "https://192.168.1.1.nip.io/",
      "https://someone:pw@host.net", "https://host.net:8080", "https://box.local/data", "https://box.internal/",
      "https://host.net/private/x", "https://host.net/secret", "https://host.net/a/../b",
      "https://host.net/campaign?token=x", "https://host.net/path#key", "https://host.net/%61", "https://host.net/123456789",
      "> https://www.nasa.gov/", "![photo](https://www.nasa.gov/a.png)", "`https://www.nasa.gov`",
      "<!-- https://www.nasa.gov -->", "~~~\nhttps://www.nasa.gov\n~~~",
    ]) expect(changeSources(url), url).toEqual([]);
  });

  it("bounds the source list and never scans oversized messages", () => {
    expect(changeSources(Array.from({ length: 20 }, (_, i) => "https://www.nasa.gov/news/" + i).join(" "))).toHaveLength(5);
    expect(changeSources("https://www.nasa.gov " + "a".repeat(40_000))).toEqual([]);
  });
});
