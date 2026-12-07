import { describe, expect, it } from "vitest";

import { DEV_PREVIEW_MAX_LINKS, DEV_PREVIEW_SCAN_CHARS, devPreviewLink, devPreviewLinks } from "./dev-preview";

describe("devPreviewLink", () => {
  it("takes loopback web addresses with their port", () => {
    expect(devPreviewLink("http://localhost:5173/")).toEqual({ url: "http://localhost:5173/", port: 5173 });
    expect(devPreviewLink("http://127.0.0.1:8080/app?x=1#top")).toEqual({ url: "http://127.0.0.1:8080/app?x=1#top", port: 8080 });
    expect(devPreviewLink("https://[::1]:4443/")).toEqual({ url: "https://[::1]:4443/", port: 4443 });
    expect(devPreviewLink("http://127.4.5.6:3000")).toEqual({ url: "http://127.4.5.6:3000/", port: 3000 });
    expect(devPreviewLink("http://localhost/")).toEqual({ url: "http://localhost/", port: 80 });
    expect(devPreviewLink("https://localhost/")).toEqual({ url: "https://localhost/", port: 443 });
  });

  it("reads a server listening on every address as localhost", () => {
    expect(devPreviewLink("http://0.0.0.0:3000/")).toEqual({ url: "http://localhost:3000/", port: 3000 });
    expect(devPreviewLink("http://[::]:4321/docs")).toEqual({ url: "http://localhost:4321/docs", port: 4321 });
  });

  it("refuses anything that is not this machine's loopback over http or https", () => {
    for (const raw of [
      "http://example.com:5173/", "http://192.168.1.4:5173/", "http://10.0.0.2:3000/", "http://localhost.example.com:5173/",
      "http://128.0.0.1:5173/", "ftp://localhost:21/", "file:///tmp/index.html", "javascript:alert(1)", "http://user:pw@localhost:5173/",
      "http://localhost:0/", "http://localhost:70000/", "not a url", "",
    ]) expect(devPreviewLink(raw), raw).toBeNull();
  });
});

describe("devPreviewLinks", () => {
  it("finds a dev server's printed address through its terminal colours", () => {
    const vite = "\u001b[32m\u001b[1mVITE\u001b[22m v6.0.0\u001b[39m  ready in 312 ms\n\n  ➜  \u001b[1mLocal\u001b[22m:   \u001b[36mhttp://localhost:\u001b[1m5174\u001b[22m/\u001b[39m\n  ➜  Network: use --host to expose";
    expect(devPreviewLinks(vite)).toEqual([{ url: "http://localhost:5174/", port: 5174 }]);
  });

  it("keeps the first address per port, in order, without trailing punctuation or Markdown", () => {
    const text = "The app runs at **http://localhost:3000**. Its API is on [the API](http://127.0.0.1:8787/api), and http://localhost:3000/about too.";
    expect(devPreviewLinks(text)).toEqual([
      { url: "http://localhost:3000/", port: 3000 },
      { url: "http://127.0.0.1:8787/api", port: 8787 },
    ]);
  });

  it("ignores public and private-network addresses, and names that only start like loopback", () => {
    expect(devPreviewLinks("Deployed to https://my-app.netlify.app and http://192.168.0.9:5173/")).toEqual([]);
    expect(devPreviewLinks("See http://localhost.example.com:5173/ or http://127.0.0.1.nip.io:8080/ or http://localhost-dev:3000/")).toEqual([]);
    expect(devPreviewLinks("Port too long: http://localhost:123456/")).toEqual([]);
  });

  it("ends an address at the sentence around it", () => {
    expect(devPreviewLinks("Open http://localhost:5173.")).toEqual([{ url: "http://localhost:5173/", port: 5173 }]);
    expect(devPreviewLinks("(http://localhost:8000)")).toEqual([{ url: "http://localhost:8000/", port: 8000 }]);
  });

  it("bounds what one text yields and how much of it is read", () => {
    const many = Array.from({ length: 10 }, (_, n) => `http://localhost:${5000 + n}/`).join(" ");
    expect(devPreviewLinks(many)).toHaveLength(DEV_PREVIEW_MAX_LINKS);
    expect(devPreviewLinks(`${"x".repeat(DEV_PREVIEW_SCAN_CHARS)} http://localhost:5173/`)).toEqual([]);
  });
});
