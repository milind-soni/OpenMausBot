import { describe, expect, it } from "vitest";

import { layerId, memberAudience, roomAudience } from "../audience.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createAskedBy } from "./asked-by.ts";

const ADA = "ada@acme.test", ada = personKey({ id: "", email: ADA });
const session = { kind: "session", scopes: ["client"], session: { id: "s", email: ADA } } as unknown as RequestAuth;
const setup = (team = true) => createAskedBy({ people: () => (team ? [{ email: ADA }] : null), privateTo: (threadId) => (threadId === "adas" ? ada : null) });

describe("who a bot's background work is done for", () => {
  it("is the person who asked, whose conversation it is, or whose own notes are kept", () => {
    const by = setup();
    expect([by.request(session), by.conversation("adas"), by.memory(layerId("payroll", memberAudience(ada))), by.memory("payroll", ada)]).toEqual([ADA, ADA, ADA, ADA]);
  });

  it("is nobody for what several people share, for someone who left, and off a team", () => {
    const by = setup();
    expect([by.request({ kind: "loopback", scopes: ["admin"] }), by.conversation("a-group"), by.memory("payroll"), by.memory(layerId("payroll", roomAudience("r"))), by.memory(layerId("payroll", memberAudience("p_gone")))])
      .toEqual([undefined, undefined, undefined, undefined, undefined]);
    const solo = setup(false);
    expect([solo.request(session), solo.conversation("adas"), solo.memory(layerId("payroll", memberAudience(ada)), ada)]).toEqual([undefined, undefined, undefined]);
  });
});
