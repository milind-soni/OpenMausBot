import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("returns whole Unicode characters at search snippet edges through the HTTP route", async () => {
  const fixture = await launchVerificationServer();
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Unicode search fixture", "--url", fixture.info.url]) as {
      bot: { activeTaskId: string };
    };
    const text = `prefix🐭${"x".repeat(59)}needle${"y".repeat(89)}𠮷suffix`;
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,1,'user','text',?,?)")
        .run(bot.activeTaskId, "unicode-snippet", text, JSON.stringify({ id: "unicode-snippet", at: 1, role: "user", kind: "text", text }));
    } finally { db.close(); }
    const response = await fetch(`${fixture.info.url}/api/search?q=needle&threadId=${bot.activeTaskId}`);
    expect(response.status).toBe(200);
    const { hits } = await response.json() as { hits: { snippet: string; matchStart: number; matchLength: number }[] };
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.snippet).toBe(`…🐭${"x".repeat(59)}needle${"y".repeat(89)}𠮷…`);
    expect(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)).toBe("needle");
  } finally { await fixture.close(); }
}, 30_000);
