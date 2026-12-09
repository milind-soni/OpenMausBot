import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { writeSkillRenameRecovery, skillRenameRecoveryPending } from "./skill-rename-recovery.ts";
import { skillsLibraryRoot } from "./skill-library.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

it.each([false, true])("replays a retained rename at server boot with the library flag %s", async (enabled) => {
  const fixture = await launchRestartableServer();
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.ok, `${method} ${path}`).toBe(true);
    return await response.json() as any;
  };
  try {
    await api("PATCH", "/api/config", { features: { skillsLibrary: true } });
    const { bot } = await api("POST", "/api/bots", { name: "Rename restart fixture" });
    const text = "---\nname: old-name\ndescription: Review a change.\n---\n# old-name\nReview it.\n";
    const { skill } = await api("POST", "/api/skills-library", { text });
    await api("PUT", `/api/bots/${bot.id}/skills-library`, { skills: ["old-name"] });
    const root = skillsLibraryRoot(fixture.dataDir);
    const indexPath = join(root, "index.json");
    const beforeIdentity = JSON.stringify(JSON.parse(readFileSync(indexPath, "utf8"))["old-name"]);
    await api("PATCH", "/api/skills-library/old-name", { rename: "new-name", sha256: skill.sha256 });
    const afterIdentity = JSON.stringify(JSON.parse(readFileSync(indexPath, "utf8"))["new-name"]);
    if (!enabled) await api("PATCH", "/api/config", { features: { skillsLibrary: false } });
    await fixture.stop();
    const botsPath = join(fixture.dataDir, "bots.json");
    const bots = JSON.parse(readFileSync(botsPath, "utf8"));
    const saved = bots.find((record: { id: string }) => record.id === bot.id);
    saved.assignedSkills = ["old-name"];
    writeFileSync(botsPath, JSON.stringify(bots));
    const pending = join(root, "pending-assignments.json");
    const before = JSON.stringify({ [bot.id]: ["old-name"] });
    const after = `${JSON.stringify({ [bot.id]: ["new-name"] }, null, 2)}\n`;
    writeFileSync(pending, before);
    writeSkillRenameRecovery(root, {
      version: 1, from: "old-name", to: "new-name", beforeIdentity, afterIdentity,
      references: [{ file: "pending-assignments.json", before, after }],
      assignments: [{ id: bot.id, createdAt: saved.createdAt, before: ["old-name"], after: ["new-name"] }],
    });
    await fixture.start();
    expect(skillRenameRecoveryPending(root)).toBe(false);
    expect(JSON.parse(readFileSync(botsPath, "utf8")).find((record: { id: string }) => record.id === bot.id).assignedSkills).toEqual(["new-name"]);
    if (enabled) expect((await api("GET", `/api/bots/${bot.id}/skills`)).assignedSkills).toEqual(["new-name"]);
    expect(Object.keys(JSON.parse(readFileSync(indexPath, "utf8")))).toEqual(["new-name"]);
    await fixture.stop();
    await fixture.start();
    expect(JSON.parse(readFileSync(botsPath, "utf8")).find((record: { id: string }) => record.id === bot.id).assignedSkills).toEqual(["new-name"]);
    if (enabled) expect((await api("GET", `/api/bots/${bot.id}/skills`)).assignedSkills).toEqual(["new-name"]);
    console.info(JSON.stringify({ dataDir: fixture.dataDir, logPath: fixture.logPath, enabled, recovered: true }));
  } finally { await fixture.close(); }
}, hostTimeout(90_000));
