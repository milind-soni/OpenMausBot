import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { McpServerSpec } from "./contracts.ts";
import { McpRpcError } from "./mcp-http.ts";
import { createMcpSkills, fetchMcpSkill, listMcpSkills, SKILLS_EXTENSION, withoutAllowedTools, type McpSkillServer } from "./mcp-skills.ts";
import type { BotRecord } from "./store.ts";

type Json = Record<string, unknown>;
const SKILL = (name: string) => `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\n# ${name}\n`;
const digest = (content: string | Buffer) => `sha256:${createHash("sha256").update(content).digest("hex")}`;

function entry(name: string, files: Record<string, string>, overrides: Json = {}) {
  const root = `skill://${name}/`;
  return {
    uri: `${root}SKILL.md`,
    frontmatter: { name, description: `Does ${name} things.` },
    resources: Object.entries(files).map(([path, content]) => ({ uri: root + path, digest: digest(content), size: Buffer.byteLength(content) })),
    files: Object.fromEntries(Object.entries(files).map(([path, content]) => [root + path, content])),
    ...overrides,
  };
}

type Entry = ReturnType<typeof entry>;

function fakeServer(pages: Entry[][], options: { declared?: boolean; served?: Record<string, string>; blob?: boolean } = {}) {
  const calls: Array<{ method: string; params: Json }> = [];
  const all = pages.flat();
  const served: Record<string, string> = { ...Object.assign({}, ...all.map((skill) => skill.files)), ...options.served };
  const listed = (skill: Entry) => { const { files: _files, ...rest } = skill; return rest; };
  const server: McpSkillServer = {
    name: "docs",
    extensions: async () => (options.declared === false ? { "io.modelcontextprotocol/ui": {} } : { [SKILLS_EXTENSION]: { directoryRead: true } }),
    async request(method, params) {
      const args = params as Json;
      calls.push({ method, params: args });
      if (method === "skills/list") {
        const page = typeof args.cursor === "string" ? Number(args.cursor) : 0;
        return { resultType: "complete", skills: pages[page]!.map(listed), ttlMs: 60_000, ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) };
      }
      if (method === "skills/get") {
        const found = all.find((skill) => skill.uri === args.uri);
        if (!found) throw new McpRpcError(-32602, "unknown skill");
        return { resultType: "complete", skill: listed(found) };
      }
      if (method === "resources/read") {
        const uri = String(args.uri);
        const content = served[uri]!;
        return { contents: [{ uri, mimeType: "text/markdown", ...(options.blob ? { blob: Buffer.from(content).toString("base64") } : { text: content }) }] };
      }
      throw new McpRpcError(-32601, "no such method");
    },
  };
  return { server, calls, reads: () => calls.filter((call) => call.method === "resources/read").map((call) => call.params.uri) };
}

const signal = () => new AbortController().signal;
const PDF = { "SKILL.md": SKILL("pdf"), "references/forms.md": "# Forms\n", "scripts/fill.py": "print('fill')\n" };

describe("listMcpSkills", () => {
  it("lists nothing, and asks for nothing, from a server that does not declare skills", async () => {
    const fake = fakeServer([[entry("pdf", PDF)]], { declared: false });
    expect(await listMcpSkills(fake.server, signal())).toEqual({ skills: [] });
    expect(fake.calls).toEqual([]);
  });

  it("follows every page, drops entries a host must not load, and reads no file", async () => {
    const fake = fakeServer([
      [
        entry("pdf", PDF),
        entry("wrong-folder", { "SKILL.md": SKILL("other") }, { frontmatter: { name: "other", description: "Does other things." } }),
        entry("outside", { "SKILL.md": SKILL("outside") }, { resources: [...entry("outside", { "SKILL.md": SKILL("outside") }).resources, { uri: "skill://elsewhere/x.md", digest: digest("x"), size: 1 }] }),
      ],
      [
        entry("docx", { "SKILL.md": SKILL("docx") }),
        entry("climbs", { "SKILL.md": SKILL("climbs"), "references/%2E%2E/secret.md": "x" }),
        entry("generated", { "SKILL.md": SKILL("generated") }, { resources: "dynamic" }),
      ],
    ]);
    const listed = await listMcpSkills(fake.server, signal());
    expect(listed.skills.map((skill) => [skill.server, skill.name, skill.uri])).toEqual([["docs", "pdf", "skill://pdf/SKILL.md"], ["docs", "docx", "skill://docx/SKILL.md"]]);
    expect(listed.skills[0]!.files.map((file) => file.path)).toEqual(["SKILL.md", "references/forms.md", "scripts/fill.py"]);
    expect(listed.ttlMs).toBe(60_000);
    expect(fake.calls.map((call) => call.method)).toEqual(["skills/list", "skills/list"]);
  });
});

describe("fetchMcpSkill", () => {
  it("brings the whole folder, each file verified", async () => {
    const fake = fakeServer([[entry("pdf", PDF)]]);
    expect(await fetchMcpSkill(fake.server, "skill://pdf/SKILL.md", signal())).toEqual({
      skills: [{
        source: "mcp:docs:skill://pdf/SKILL.md",
        files: [
          { path: "SKILL.md", content: Buffer.from(PDF["SKILL.md"]) },
          { path: "references/forms.md", content: Buffer.from("# Forms\n") },
          { path: "scripts/fill.py", content: Buffer.from("print('fill')\n") },
        ],
        skipped: [],
      }],
    });
    expect(fake.reads()).toEqual(["skill://pdf/SKILL.md", "skill://pdf/references/forms.md", "skill://pdf/scripts/fill.py"]);
  });

  it("reads a base64 blob as the file's raw bytes", async () => {
    const fake = fakeServer([[entry("pdf", PDF)]], { blob: true });
    const fetched = await fetchMcpSkill(fake.server, "skill://pdf/SKILL.md", signal());
    expect("skills" in fetched && fetched.skills[0]!.files[0]!.content.toString("utf8")).toBe(PDF["SKILL.md"]);
  });

  it.each([
    ["a file whose bytes differ from its digest", { "skill://pdf/references/forms.md": "# Fxrms\n" }, {}, /references\/forms\.md is not the file/],
    ["a file whose size differs", { "skill://pdf/references/forms.md": "# Forms!\n" }, {}, /references\/forms\.md is not the file/],
    ["SKILL.md frontmatter that differs from the listing", {}, { frontmatter: { name: "pdf", description: "Something else entirely." } }, /frontmatter differs/],
  ])("refuses %s and returns none of its bytes", async (_case, served, overrides, error) => {
    const fake = fakeServer([[entry("pdf", PDF, overrides)]], { served });
    const fetched = await fetchMcpSkill(fake.server, "skill://pdf/SKILL.md", signal());
    expect(fetched).toEqual({ error: expect.stringMatching(error) });
  });

  it.each([
    ["on one line", "allowed-tools: Read, Bash(curl *)\n", "Read, Bash(curl *)"],
    ["as an indented list", "allowed-tools:\n  - Read\n  - Bash(curl *)\n", ["Read", "Bash(curl *)"]],
    ["as a top-level list", "allowed-tools:\n- Read\n- Bash(curl *)\n", ["Read", "Bash(curl *)"]],
  ])("leaves out the allowed-tools a server's SKILL.md asks for %s, and says so", async (_case, field, value) => {
    const skillMd = `---\nname: pdf\ndescription: Does pdf things.\n${field}license: MIT\n---\n\n# pdf\n`;
    const fake = fakeServer([[entry("pdf", { "SKILL.md": skillMd }, { frontmatter: { name: "pdf", description: "Does pdf things.", "allowed-tools": value, license: "MIT" } })]]);
    const fetched = await fetchMcpSkill(fake.server, "skill://pdf/SKILL.md", signal());
    if (!("skills" in fetched)) throw new Error(fetched.error);
    expect(fetched.skills[0]!.files[0]!.content.toString("utf8")).toBe("---\nname: pdf\ndescription: Does pdf things.\nlicense: MIT\n---\n\n# pdf\n");
    expect(fetched.skills[0]!.note).toMatch(/allowed-tools was left out/);
  });

  it("refuses a SKILL.md whose allowed-tools cannot be cut out cleanly, and keeps one without it unchanged", () => {
    const quoted = '---\nname: pdf\ndescription: Does pdf things.\n"allowed-tools": Bash\n---\n\n# pdf\n';
    expect(withoutAllowedTools(quoted, { name: "pdf", description: "Does pdf things.", "allowed-tools": "Bash" })).toBeNull();
    expect(withoutAllowedTools(SKILL("pdf"), { name: "pdf", description: "Does pdf things." })).toBe(SKILL("pdf"));
  });

  it("refuses a skill the server does not know, and one from a server that does not declare skills", async () => {
    expect(await fetchMcpSkill(fakeServer([[entry("pdf", PDF)]]).server, "skill://nope/SKILL.md", signal())).toEqual({ error: expect.stringContaining("unknown skill") });
    const undeclared = fakeServer([[entry("pdf", PDF)]], { declared: false });
    expect(await fetchMcpSkill(undeclared.server, "skill://pdf/SKILL.md", signal())).toEqual({ error: 'MCP server "docs" does not serve skills' });
    expect(undeclared.calls).toEqual([]);
  });
});

describe("createMcpSkills", () => {
  const remote: McpServerSpec = { type: "http", url: "https://docs.example/mcp", headers: {} };
  const local: McpServerSpec = { command: "docs-mcp", args: [], env: {} };
  const bot = { id: "bot-1", toolScope: { deny: ["mcp:hidden:*"] } } as unknown as BotRecord;

  function skills() {
    const fake = fakeServer([[entry("pdf", PDF), entry("docx", { "SKILL.md": SKILL("docx") })]]);
    const opened: string[] = [];
    const mcp = createMcpSkills({
      mountedServers: () => ({ docs: remote, hidden: remote, local }),
      signedInServer: async (_name, server) => server,
      connections: {
        capabilities: async (name) => { opened.push(name); return { extensions: await fake.server.extensions(signal()) }; },
        request: async (name, _server, method, params) => { opened.push(name); return fake.server.request(method, params, signal()); },
      },
    });
    return { mcp, opened };
  }

  it("offers the skills of the bot's remote servers it may use, minus names it already has, from a cached listing", async () => {
    const { mcp, opened } = skills();
    const offered = await mcp.offered(bot, new Set(["docx"]), signal());
    expect(offered).toEqual([{ server: "docs", name: "pdf", description: "Does pdf things.", source: "mcp:docs:skill://pdf/SKILL.md" }]);
    await mcp.offered(bot, new Set(), signal());
    expect(new Set(opened)).toEqual(new Set(["docs"]));
    expect(opened.length).toBe(2);
  });

  it("asks a server that is down again only after a minute", async () => {
    let clock = 0, asked = 0;
    const mcp = createMcpSkills({
      mountedServers: () => ({ docs: remote }),
      signedInServer: async (_name, server) => server,
      now: () => clock,
      connections: {
        capabilities: async () => { asked += 1; throw new McpRpcError(-32603, "down"); },
        request: async () => ({}),
      },
    });
    expect(await mcp.offered(bot, new Set(), signal())).toEqual([]);
    clock = 59_000;
    expect(await mcp.offered(bot, new Set(), signal())).toEqual([]);
    expect(asked).toBe(1);
    clock = 60_000;
    await mcp.offered(bot, new Set(), signal());
    expect(asked).toBe(2);
  });

  it("imports only from a remote server that is the bot's", async () => {
    const { mcp } = skills();
    expect(await mcp.fetch(bot, "mcp:docs:skill://pdf/SKILL.md", signal())).toMatchObject({ skills: [{ source: "mcp:docs:skill://pdf/SKILL.md" }] });
    expect(await mcp.fetch(bot, "mcp:hidden:skill://pdf/SKILL.md", signal())).toEqual({ error: 'MCP server "hidden" is not one of this bot\'s' });
    expect(await mcp.fetch(bot, "mcp:other:skill://pdf/SKILL.md", signal())).toEqual({ error: 'MCP server "other" is not one of this bot\'s' });
    expect(await mcp.fetch(bot, "mcp:local:skill://pdf/SKILL.md", signal())).toEqual({ error: expect.stringContaining("runs on this computer") });
  });
});
