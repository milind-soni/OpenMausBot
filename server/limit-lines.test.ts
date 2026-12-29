import { describe, expect, it } from "vitest";

import { TEAM_LIMIT_ROW } from "../shared/setting-fixes.ts";
import de from "../src/locales/de.json" with { type: "json" };
import { failedTurnRow, limitLine, limitNews } from "./limit-lines.ts";
import { addServerLinePacks } from "./server-lines.ts";

const resetsAt = Date.UTC(2027, 0, 1);

describe("the words of a reached limit on a team", () => {
  it("says whose limit, and the day it starts again", () => {
    expect(limitLine({ period: "month", resetsAt })).toBe("The team's limit is reached. Bots start again on Jan 1.");
    expect(limitLine({ period: "day", resetsAt })).toBe("The team's limit is reached. Bots start again tomorrow.");
    expect(limitLine({ period: "month", resetsAt, automationsOnly: true })).toBe("The team's limit is reached. Automations start again on Jan 1.");
    expect(limitLine({ period: "day", resetsAt, bot: "Prod triage" })).toBe("Prod triage's limit is reached. It starts again tomorrow.");
  });

  it("tells someone who can raise it what has stopped, and where to raise it", () => {
    expect(limitNews({ period: "month", resetsAt })).toBe("The team's limit is reached, so bots have stopped. They start again on Jan 1, or when you raise it on the Team page.");
    expect(limitNews({ period: "month", resetsAt, automationsOnly: true })).toBe("The team's limit is reached, so automations have stopped. They start again on Jan 1, or when you raise it on the Team page.");
    expect(limitNews({ period: "day", resetsAt, bot: "Prod triage" })).toBe("Prod triage's limit is reached. It starts again tomorrow.");
  });

  it("marks the row of a turn a limit refused, in any language and behind a queued message's words, and no other", () => {
    addServerLinePacks({ de });
    for (const limit of [{ period: "month", resetsAt }, { period: "day", resetsAt, bot: "Prod triage" }] as const) {
      for (const language of ["en", "de"]) {
        const line = limitLine(limit, language);
        expect(failedTurnRow(line)).toMatchObject({ name: `error: ${line}`, ok: false, nameCode: TEAM_LIMIT_ROW });
        expect(failedTurnRow(`queued message could not start — ${line}`).nameCode).toBe(TEAM_LIMIT_ROW);
      }
    }
    expect(failedTurnRow("the computer is off", { setup: true })).toEqual({ name: "error: the computer is off", ok: false, setup: true });
  });
});
