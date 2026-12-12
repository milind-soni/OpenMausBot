import { mkdirSync, writeFileSync, symlinkSync, rmSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import type { SendTurnInput } from "../contracts.ts";
import { namedAntigravitySkills, approvedSkillCatalog, SKILL_READ_TOOL } from "./antigravity-skill-reader.ts";
import { stageAntigravitySkills, type StagedSkillSnapshot } from "./antigravity-skills.ts";

let counter = 0;
function fixture(name = "demo") {
  const root = join(DATA_DIR, "named-reader-" + counter++);
  const profile = join(root, "profile");
  const source = join(root, "source", name, "SKILL.md");
  mkdirSync(join(dirname(source), "references"), { recursive: true });
  mkdirSync(profile, { recursive: true });
  writeFileSync(source, `---\nname: ${name}\ndescription: Harmless qualification fixture\n---\nAPPROVED_MARKER\nRead references/guide.md.`);
  writeFileSync(join(dirname(source), "references", "guide.md"), "APPROVED_REFERENCE");
  const turn: SendTurnInput = { threadId: "synthetic-thread", botId: "synthetic-bot", text: "Read " + JSON.stringify(source), skillFiles: [source] };
  const snapshots: StagedSkillSnapshot[] = [];
  stageAntigravitySkills(turn, profile, one => snapshots.push(one));
  const catalog = approvedSkillCatalog(snapshots, profile);
  const id = [...catalog.entries.keys()][0]!;
  return { root, profile, source, turn, snapshots, catalog, id };
}
async function rpc(mount: { url: string; headers?: Record<string, string> }, method: string, params = {}, headers = mount.headers) {
  const response = await fetch(mount.url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: response.status, body: response.status === 200 ? await response.json() as { result: { capabilities: unknown; tools: unknown[]; content: Array<{ text: string }>; isError?: boolean } } : null! };
}

describe("approved named skills", () => {
  it("exposes the real schema and generated named instructions, serves selected skill/reference, denies missing authorization and revokes", async () => {
    const f = fixture();
    const mounted = await namedAntigravitySkills({ ...f.turn, system: f.turn.text, recoveryText: f.turn.text }, f.profile);
    const mount = mounted.turn.integrations!.custom!.approved_skills as { url: string; headers: Record<string, string> };
    try {
      expect(mounted.turn.text).toContain(`read_skill({"name":"${f.id}"})`);
      expect(mounted.turn.system).not.toContain("omb-skills");
      expect(mounted.turn.recoveryText).toContain("never invent mcp/.../instructions.md");
      expect(mounted.turn.text).not.toContain(f.source);
      expect(mounted.turn.text).not.toContain(f.snapshots[0]!.target);
      expect((await rpc(mount, "initialize")).body.result.capabilities).toEqual({ tools: {} });
      expect((await rpc(mount, "tools/list")).body.result.tools).toEqual([SKILL_READ_TOOL]);
      const read = await rpc(mount, "tools/call", { name: "read_skill", arguments: { name: f.id } });
      expect(read.body.result.content[0].text).toContain("APPROVED_MARKER");
      expect((await rpc(mount, "tools/call", { name: "read_skill", arguments: { name: f.id, file: "references/guide.md" } })).body.result.content[0].text).toBe("APPROVED_REFERENCE");
      expect((await rpc(mount, "tools/call", { name: "read_skill", arguments: { name: "absent@123456789abc" } })).body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Unknown or unselected") }] });
      expect((await rpc(mount, "tools/call", { name: "read_skill", arguments: JSON.stringify({ name: f.id }) })).body.result.isError).toBe(true);
      expect((await rpc(mount, "tools/list", {}, {})).status).toBe(403);
    } finally { mounted.close(); }
    await expect(rpc(mount, "tools/list")).rejects.toThrow();
  });
  it.each(["../demo", "/tmp/SKILL.md", "C:\\private", "demo", "demo@123", "demo@123456789abc/../x", ""])('rejects path-like or unqualified name %s', name => {
    expect(() => fixture().catalog.read({ name })).toThrow("Invalid skill name");
  });
  it.each(["../secret", "/etc/passwd", "references/../../secret", "references\\guide.md", ".env", "references/missing.md"])('rejects unapproved reference %s', file => {
    const f = fixture();
    expect(() => f.catalog.read({ name: f.id, file })).toThrow();
  });
  it("separates sources with the same name, bots/turns, and never silently substitutes a skill", () => {
    const a = fixture(), b = fixture();
    const both = approvedSkillCatalog([...a.snapshots, ...b.snapshots], a.profile);
    expect(both.entries.size).toBe(2);
    expect(a.id).not.toBe(b.id);
    expect(() => a.catalog.read({ name: b.id })).toThrow("Unknown or unselected");
    expect(() => b.catalog.read({ name: a.id })).toThrow("Unknown or unselected");
    expect(() => approvedSkillCatalog([...a.snapshots, ...a.snapshots], a.profile)).toThrow("ambiguous");
    const empty = approvedSkillCatalog([], a.profile);
    expect(() => empty.read({ name: a.id })).toThrow("Unknown or unselected");
  });
  it("keeps qualified identity stable across managed revisions", () => {
    const f = fixture();
    const one = { ...f.snapshots[0]!, source: join(f.root, "skills", ".revisions", "a".repeat(64), "SKILL.md") };
    const two = { ...one, source: one.source.replace("a".repeat(64), "b".repeat(64)) };
    expect([...approvedSkillCatalog([one], f.profile).entries.keys()]).toEqual([...approvedSkillCatalog([two], f.profile).entries.keys()]);
  });
  it.each(["mutation", "file-link", "parent-link", "extra", "missing"])("rejects %s after staging, returning no changed bytes", kind => {
    const f = fixture();
    const target = f.snapshots[0]!.target;
    const skill = join(target, "SKILL.md");
    if (kind === "mutation") writeFileSync(skill, "PRIVATE_MARKER");
    if (kind === "file-link") { rmSync(skill); symlinkSync(f.source, skill); }
    if (kind === "parent-link") {
      const root = dirname(target);
      renameSync(root, root + "-old");
      symlinkSync(root + "-old", root, process.platform === "win32" ? "junction" : "dir");
    }
    if (kind === "extra") writeFileSync(join(target, "unexpected"), "PRIVATE_MARKER");
    if (kind === "missing") rmSync(skill);
    expect(() => f.catalog.read({ name: f.id })).toThrow("snapshot changed or is unavailable");
  });
  it("honors scope and does not acquire authority from prompt-only or unselected paths", async () => {
    const f = fixture();
    for (const turn of [{ ...f.turn, skillFiles: [] }, { ...f.turn, toolScope: { deny: ["mcp:approved_skills:read_skill"] } }, { ...f.turn, toolScope: { allow: ["native:*"] } }]) {
      const reader = await namedAntigravitySkills(turn, f.profile);
      expect(reader.turn.integrations?.custom?.approved_skills).toBeUndefined();
      expect(reader.turn.text).not.toContain("Approved skill reader:");
      reader.close();
    }
  });
  it("rejects a conflicting server instead of taking over its identity", async () => {
    const f = fixture();
    await expect(namedAntigravitySkills({ ...f.turn, integrations: { custom: { approved_skills: { command: "untrusted", args: [], env: {} } } } }, f.profile)).rejects.toThrow("already mounted");
  });
});
