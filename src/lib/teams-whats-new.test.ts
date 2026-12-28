import { describe, expect, it } from "vitest";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import { createTeamAction, startTeamsUrl } from "./teams-whats-new";
import { startTeamUrl } from "./whats-new";

const anywhere = { team: false, account: null, canAddCloud: false, branded: false, organization: false, promotions: true, remote: false };
const verified = { status: "connected", account: { id: "a", email: "ada@example.com" }, verifiedAt: Date.now(), verifiedUntil: Date.now() + 60_000 };
const ownPlan = { ...verified, entitlement: { plan: "pro", tier: "pro", status: "active", expiresAt: null, version: 1 } } as CloudAccountState;
const inTeam = { ...ownPlan, teams: [{ id: "t" }] } as unknown as CloudAccountState;

describe("the account menu's Create a team", () => {
  it("starts what What's new's Team slide starts, with its own tag: the website's checkout, or Add a Cloud for a plan of one's own here", () => {
    const web = { inApp: false, url: "https://cloud.openmausbot.com/pro/buy?plan=team&src=app_team_menu" };
    expect(createTeamAction(anywhere)).toEqual(web);
    expect(createTeamAction({ ...anywhere, account: ownPlan, canAddCloud: true })).toEqual({ inApp: true, source: "app_team_menu" });
    expect(createTeamAction({ ...anywhere, account: ownPlan, canAddCloud: false })).toEqual(web);
    expect(createTeamAction({ ...anywhere, account: { ...ownPlan, staging: true } as CloudAccountState, canAddCloud: false }))
      .toEqual({ inApp: false, url: "https://omb-cloud-staging.fly.dev/pro/buy?plan=team&src=app_team_menu" });
    expect(startTeamUrl(false), "What's new's Team slide keeps its tag").toBe("https://cloud.openmausbot.com/pro/buy?plan=team&src=app_whats_new_team");
    expect(startTeamsUrl(false), "and the Teams popup its own").toBe("https://cloud.openmausbot.com/pro/buy?plan=team&src=app_whats_new_teams");
  });

  it("is not offered to someone in a team, nor where What's new keeps the slide out", () => {
    for (const patch of [{ team: true }, { account: inTeam }, { branded: true }, { organization: true }, { organization: null }, { promotions: false }, { remote: true }]) {
      expect(createTeamAction({ ...anywhere, ...patch }), JSON.stringify(patch)).toBeNull();
    }
  });
});
