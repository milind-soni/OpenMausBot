import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { canonicalJson, parsePackageDocument } from "../shared/package-format.ts";
import { SHARE_FOLDER_MAX_BYTES, writeShareFolder } from "../shared/share-folder.ts";
import { fetchGithubTemplate, githubTemplateSource } from "./share-github.ts";
import { fetchLibraryTeam, TEAM_LIBRARY_RAW_ROOT } from "./team-library.ts";

const RAW = "https://raw.githubusercontent.com";
const team = parsePackageDocument(JSON.parse(readFileSync(join(import.meta.dirname, "..", "shared", "package-fixtures", "full-team.v2.json"), "utf8")));

/** A stand-in for raw.githubusercontent.com: the files of one folder, and the requests it was sent. */
function stubGithub(base: string, files: Record<string, string | Uint8Array>) {
  const asked: Array<{ url: string; redirect?: RequestInit["redirect"] }> = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    asked.push({ url, redirect: init?.redirect });
    const path = url.startsWith(`${base}/`) ? url.slice(base.length + 1) : null;
    const body = path === null ? undefined : files[path];
    if (body === undefined) return new Response("Not Found", { status: 404 });
    return new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
  }) as typeof fetch;
  return { fetcher, asked };
}

describe("GitHub template links", () => {
  it("reads repositories, folder links, bot.md and team.md links and older single files", () => {
    expect(githubTemplateSource("https://github.com/acme/teams/tree/3f81576/teams/sales-desk")).toEqual({
      kind: "folders", folders: [{ base: `${RAW}/acme/teams/3f81576/teams/sales-desk`, names: ["bot.md", "team.md"] }],
    });
    expect(githubTemplateSource("https://github.com/acme/teams")).toMatchObject({ kind: "folders", folders: [{ base: `${RAW}/acme/teams/main` }, { base: `${RAW}/acme/teams/master` }] });
    expect(githubTemplateSource("https://github.com/acme/teams/blob/main/teams/helper/bot.md")).toEqual({
      kind: "folders", folders: [{ base: `${RAW}/acme/teams/main/teams/helper`, names: ["bot.md"] }],
    });
    expect(githubTemplateSource(`${RAW}/acme/teams/main/packages/sales.md`)).toEqual({ kind: "file", url: `${RAW}/acme/teams/main/packages/sales.md`, name: "sales.md" });
  });

  it("refuses links that aren't public https GitHub, or that climb out of the repository", () => {
    for (const link of ["http://github.com/acme/teams", "https://user:pw@github.com/acme/teams", "https://github.com:8443/acme/teams",
      "https://gitlab.com/acme/teams", "https://github.com/acme/teams/tree/main/a%2F..%2Fb", "https://github.com/acme/teams/blob/main/run.sh", "not a link"]) {
      expect(() => githubTemplateSource(link), link).toThrow();
    }
  });

  it("fetches the manifest, then only the skills and pictures it names, without following redirects", async () => {
    const base = `${RAW}/acme/teams/abc123/teams/sales-desk`;
    const { fetcher, asked } = stubGithub(base, { ...writeShareFolder(team, "department"), "skills/extra/SKILL.md": "never asked for" });
    const folder = await fetchGithubTemplate("https://github.com/acme/teams/tree/abc123/teams/sales-desk", fetcher);
    expect(folder.kind === "package" && folder.scope).toBe("department");
    expect(folder.kind === "package" && folder.document.package.skills?.entries.map((skill) => skill.name)).toEqual(["pricing-policy", "research-brief", "objection-handling"]);
    expect(asked.map((call) => call.url.slice(base.length + 1))).toEqual(["bot.md", "team.md", "skills/pricing-policy/SKILL.md", "skills/research-brief/SKILL.md", "skills/objection-handling/SKILL.md", "avatars/lead.png"]);
    expect(asked.every((call) => call.redirect === "error")).toBe(true);
  });

  it.each(["references/C# examples.md", "references/URL%20encoding.md", "references/space in name.md", "references/中文指南.md"])("imports the complete template over HTTP when a skill file is named %s", async (path) => {
    const input = structuredClone(team);
    input.package.skills!.entries[0]!.files = [{ path, content: `# Reference\nRead ${path}.\n` }];
    const document = parsePackageDocument(input);
    const files = writeShareFolder(document, "department");
    const prefix = "/acme/teams/main/teams/helper/";
    const requested: string[] = [];
    const server = createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url!, "http://localhost").pathname);
      const relative = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "";
      requested.push(relative);
      const body = files[relative];
      if (body === undefined) { response.writeHead(404); response.end("Not Found"); return; }
      response.end(typeof body === "string" ? body : Buffer.from(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No fixture port");
      const origin = `http://127.0.0.1:${address.port}`;
      const fetcher = ((url: string, init?: RequestInit) => {
        expect(url.startsWith(`${RAW}/`)).toBe(true);
        return fetch(`${origin}${url.slice(RAW.length)}`, init);
      }) as typeof fetch;
      const folder = await fetchGithubTemplate("https://github.com/acme/teams/tree/main/teams/helper", fetcher);
      expect(folder.kind).toBe("package");
      if (folder.kind !== "package") throw new Error("Not a package");
      expect(canonicalJson(folder.document)).toBe(canonicalJson(document));
      expect(requested).toContain(`skills/pricing-policy/${path}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("falls back from main to master for a repository link and says so when nothing is there", async () => {
    const base = `${RAW}/acme/helper/master`;
    const { fetcher } = stubGithub(base, writeShareFolder(team, "department"));
    expect((await fetchGithubTemplate("https://github.com/acme/helper", fetcher)).kind).toBe("package");
    await expect(fetchGithubTemplate("https://github.com/acme/empty", stubGithub(`${RAW}/x`, {}).fetcher)).rejects.toThrow(/No bot.md or team.md/);
  });

  it("refuses a file larger than the cap even when GitHub doesn't say its size", async () => {
    const { fetcher } = stubGithub(`${RAW}/acme/big/main`, { "team.md": "x".repeat(1_100_000) });
    await expect(fetchGithubTemplate("https://github.com/acme/big/blob/main/team.md", fetcher)).rejects.toThrow(/larger than 4 MB/);
  });

  describe("a template with many files", () => {
    const link = "https://github.com/acme/teams/tree/main/teams/helper", base = `${RAW}/acme/teams/main/teams/helper`;
    const input = structuredClone(team);
    input.package.skills!.entries[0]!.files = Array.from({ length: 30 }, (_, i) => ({ path: `references/${i}.md`, content: `# ${i}\n` }));
    const document = parsePackageDocument(input), files = writeShareFolder(document, "department");
    const reference = (url: string) => Number(/references\/(\d+)\.md$/.exec(url)?.[1] ?? -1);
    type Answer = (url: string, signal: AbortSignal) => Response | Promise<Response> | undefined;
    const answering = (answer: Answer) => {
      const { fetcher } = stubGithub(base, files);
      return (async (url: string, init: RequestInit) => await answer(url, init.signal!) ?? fetcher(url, init)) as typeof fetch;
    };
    const untilStopped = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }));

    it("has them come sixteen at once and is the same as one by one", async () => {
      const { fetcher } = stubGithub(base, files);
      let now = 0, most = 0, open = () => {};
      const sixteen = new Promise<void>((resolve) => { open = resolve; });
      const folder = await fetchGithubTemplate(link, (async (url: string, init: RequestInit) => {
        most = Math.max(most, ++now);
        if (now === 16) open();
        try {
          if (!/(?:bot|team)\.md$/.test(url)) await sixteen;
          return await fetcher(url, init);
        } finally { now--; }
      }) as typeof fetch);
      expect(folder.kind === "package" && canonicalJson(folder.document)).toBe(canonicalJson(document));
      expect(most).toBe(16);
    });

    it("reports the first failure in order, not in time, asks for nothing more and leaves nothing running", async () => {
      let laterFailed = () => {};
      const later = new Promise<void>((resolve) => { laterFailed = resolve; });
      const running = new Set<AbortSignal>(), asked: string[] = [];
      const fetcher = answering((url, signal) => {
        asked.push(url);
        if (reference(url) === 2) return later.then(() => new Response("", { status: 503 }));
        if (reference(url) === 5) { laterFailed(); return new Response("", { status: 500 }); }
        if (reference(url) < 6) return undefined;
        running.add(signal);
        return untilStopped(signal);
      });
      await expect(fetchGithubTemplate(link, fetcher)).rejects.toThrow(/\(503\)/);
      expect(running.size).toBeGreaterThan(0);
      expect([...running].every((signal) => signal.aborted)).toBe(true);
      expect(asked).toHaveLength(18);
    });

    it("downloads no more than the cap together, though each file would fit", async () => {
      let sent = 0;
      const part = new Uint8Array(100_000);
      const large = () => {
        let parts = 0;
        return new Response(new ReadableStream({ pull: (body) => { if (parts++ === 9) body.close(); else { sent += part.length; body.enqueue(part); } } }, { highWaterMark: 0 }));
      };
      await expect(fetchGithubTemplate(link, answering((url) => reference(url) < 0 ? undefined : large()))).rejects.toThrow(/larger than 4 MB/);
      expect(sent).toBeLessThanOrEqual(SHARE_FOLDER_MAX_BYTES + 16 * part.length);
    });

    it("says GitHub can't be reached when the connection ends in the middle of a file", async () => {
      const broken = () => new Response(new ReadableStream({ start: (body) => body.enqueue(new Uint8Array(10)), pull: (body) => body.error(new TypeError("terminated")) }, { highWaterMark: 2 }));
      await expect(fetchGithubTemplate(link, answering((url) => reference(url) === 3 ? broken() : undefined))).rejects.toMatchObject({ status: 502, message: expect.stringContaining("Couldn't reach GitHub") });
    });

    it("stops reading a file that never ends", async () => {
      const stopped = vi.fn();
      const endless = () => new Response(new ReadableStream({ pull: (body) => body.enqueue(new Uint8Array(1_000_000)), cancel: stopped }));
      await expect(fetchGithubTemplate(link, answering((url) => reference(url) === 3 ? endless() : undefined))).rejects.toThrow(/larger than 4 MB/);
      expect(stopped).toHaveBeenCalledOnce();
    });
  });

  it("reads a gallery team from its template folder when the catalog names one", async () => {
    const folder = writeShareFolder(team, "department");
    const catalog = { format: "openmaus.catalog", version: 1, teams: [{ slug: "sales-desk", name: "Sales desk", summary: "Sales.", category: "Sales",
      manifest: "teams/sales-desk/team.mausteam.json", readme: "teams/sales-desk/README.md", members: 3, skills: [], requires: { apps: [] },
      folder: "teams/sales-desk", kind: "department", main: "teams/sales-desk/team.md" }] };
    const fetcher = (async (url: string) => {
      if (url === `${TEAM_LIBRARY_RAW_ROOT}/catalog.json`) return Response.json(catalog);
      const path = url.slice(`${TEAM_LIBRARY_RAW_ROOT}/teams/sales-desk/`.length);
      const body = url.startsWith(`${TEAM_LIBRARY_RAW_ROOT}/teams/sales-desk/`) ? folder[path] : undefined;
      return body === undefined ? new Response("", { status: 404 }) : new Response(typeof body === "string" ? body : new Uint8Array(body));
    }) as typeof fetch;
    const loaded = await fetchLibraryTeam("sales-desk", fetcher);
    expect("package" in loaded && loaded.package.skills?.entries).toHaveLength(3);
  });
});
