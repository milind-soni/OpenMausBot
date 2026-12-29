import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

const SKILL = (name: string) =>
  `---\nname: ${name}\ndescription: Orphan HTTP recovery test.\n---\n\n# ${name}\n\nFollow the checklist.\n`;

describe("orphaned skill recovery routes through an isolated HTTP fixture", () => {
  let fixture: VerificationServer;
  let botId: string;

  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };

  beforeAll(async () => {
    fixture = await launchVerificationServer();
    botId = (await api("POST", "/api/bots", { name: "Orphan fixture" })).body.bot.id;
  });

  afterAll(async () => {
    await fixture?.close();
  });

  it("omits orphans when clean, lists orphans when present, and recovers them via archive or reimport-disabled", async () => {
    const clean = await api("GET", `/api/bots/${botId}/skills`);
    expect(clean.status).toBe(200);
    expect("orphans" in clean.body).toBe(false);

    const skillsRoot = join(fixture.info.dataDir, "workspaces", botId, "skills");
    mkdirSync(join(skillsRoot, "orphan-archive"), { recursive: true });
    writeFileSync(join(skillsRoot, "orphan-archive", "SKILL.md"), SKILL("orphan-archive"));
    mkdirSync(join(skillsRoot, "orphan-reimport"), { recursive: true });
    writeFileSync(join(skillsRoot, "orphan-reimport", "SKILL.md"), SKILL("orphan-reimport"));
    mkdirSync(join(skillsRoot, "orphan-mismatch"), { recursive: true });
    writeFileSync(join(skillsRoot, "orphan-mismatch", "SKILL.md"), SKILL("other-name"));

    const withOrphans = await api("GET", `/api/bots/${botId}/skills`);
    expect(withOrphans.status).toBe(200);
    expect(withOrphans.body.orphans).toEqual([
      { name: "orphan-archive", hasSkillMd: true, fileCount: 1, unsafe: false },
      { name: "orphan-mismatch", hasSkillMd: true, fileCount: 1, unsafe: false },
      { name: "orphan-reimport", hasSkillMd: true, fileCount: 1, unsafe: false },
    ]);

    expect((await api("POST", `/api/bots/${botId}/skills/orphans/orphan-archive/recover`, { action: "invalid" })).status).toBe(400);
    expect((await api("POST", `/api/bots/${botId}/skills/orphans/no-such-skill/recover`, { action: "archive" })).status).toBe(404);

    const mismatch = await api("POST", `/api/bots/${botId}/skills/orphans/orphan-mismatch/recover`, { action: "reimport-disabled" });
    expect(mismatch.status).toBe(422);
    expect(String(mismatch.body.error)).not.toContain(fixture.info.dataDir);
    expect((await api("POST", `/api/bots/${botId}/skills/orphans/orphan-mismatch/recover`, { action: "archive" })).status).toBe(200);

    const archived = await api("POST", `/api/bots/${botId}/skills/orphans/orphan-archive/recover`, { action: "archive" });
    expect(archived).toMatchObject({ status: 200, body: { ok: true, archived: true } });
    expect("archivedTo" in archived.body).toBe(false);

    const reimported = await api("POST", `/api/bots/${botId}/skills/orphans/orphan-reimport/recover`, { action: "reimport-disabled" });
    expect(reimported.status).toBe(201);
    expect(reimported.body.skill).toMatchObject({ name: "orphan-reimport", enabled: false, source: "Recovered orphan" });
    expect(reimported.body.archivedOriginal).toBe(true);
    expect("archivedTo" in reimported.body).toBe(false);

    const finalList = await api("GET", `/api/bots/${botId}/skills`);
    expect(finalList.status).toBe(200);
    expect("orphans" in finalList.body).toBe(false);
    expect(finalList.body.skills).toEqual(expect.arrayContaining([expect.objectContaining({ name: "orphan-reimport", enabled: false })]));
  });
});
