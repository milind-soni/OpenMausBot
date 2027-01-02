import { expect, it } from "vitest";
import { OPEN_TEAM_RULES } from "../../shared/team-rules";
import { configStatusFromFrame, type ConfigStatusFrame } from "./config-status-frame";

const baseFrame: ConfigStatusFrame = {
  composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 10 }, localVm: { mode: "shared", maxInstances: 1 },
};

it("keeps the selected Grok video provider and its settings through a config broadcast", () => {
  const videoGen = { provider: "xai", model: "grok-imagine-video-1.5", ready: true, auto: false, maxPerTurn: 2, dailyUsd: 7 } as const;
  expect(configStatusFromFrame({ ...baseFrame, videoGen }).videoGen).toEqual(videoGen);
});

it("keeps person-paused bots and departments through a config broadcast", () => {
  const frame = { ...baseFrame, pausedByPerson: { bots: ["ada"], departments: ["Sales"] }, heldBots: ["ada", "bo"] };
  expect(configStatusFromFrame(frame)).toMatchObject({ pausedByPerson: frame.pausedByPerson, heldBots: frame.heldBots });
});

it("keeps empty pause lists after the person resumes the last bot or department", () => {
  const frame = { ...baseFrame, pausedByPerson: { bots: [], departments: [] }, heldBots: [] };
  expect(configStatusFromFrame(frame)).toMatchObject({ pausedByPerson: frame.pausedByPerson, heldBots: [] });
});

it("leaves older servers' missing pause fields absent and keeps plan pauses separate", () => {
  const config = configStatusFromFrame({ ...baseFrame, awakeLimit: 3, pausedBots: ["plan-limited"] });
  expect(config).not.toHaveProperty("pausedByPerson");
  expect(config).not.toHaveProperty("heldBots");
  expect(config).toMatchObject({ awakeLimit: 3, pausedBots: ["plan-limited"] });
});

it("follows a team's reached limit, and forgets it once a frame no longer has it", () => {
  const stopped = configStatusFromFrame({ ...baseFrame, newBots: undefined, teamLimit: { resetsAt: 1 } } as never);
  expect(stopped).toMatchObject({ teamLimit: { resetsAt: 1 } });
  expect(configStatusFromFrame({ ...baseFrame, waitingForRoom: false } as never, stopped)).not.toHaveProperty("teamLimit");
});

it("carries a member's own-profile mark, so a live frame does not send their saves to the server's one profile", () => {
  expect(configStatusFromFrame({ ...baseFrame, ownProfile: true, profile: { name: "Jo", email: "jo@example.invalid", aboutMe: "Jo keeps bees." } }))
    .toMatchObject({ ownProfile: true, profile: { name: "Jo", email: "jo@example.invalid", aboutMe: "Jo keeps bees." } });
  expect(configStatusFromFrame(baseFrame), "the owner's own server, and every older server").not.toHaveProperty("ownProfile");
});

it("takes a team's rules from a config broadcast, so an open page follows an admin's change", () => {
  const teamRules = { ...OPEN_TEAM_RULES, makeBots: "admins" as const };
  expect(configStatusFromFrame({ ...baseFrame, teamRules }, configStatusFromFrame({ ...baseFrame, teamRules: OPEN_TEAM_RULES })).teamRules).toEqual(teamRules);
  expect(configStatusFromFrame(baseFrame)).not.toHaveProperty("teamRules");
});

it("keeps Cloud Home and hosted-workspace flags from a config broadcast", () => {
  expect(configStatusFromFrame({ ...baseFrame, cloudHome: true, hostedWorkspace: true }))
    .toMatchObject({ cloudHome: true, hostedWorkspace: true });
  expect(configStatusFromFrame(baseFrame)).not.toHaveProperty("hostedWorkspace");
  expect(configStatusFromFrame(baseFrame)).not.toHaveProperty("cloudHome");
});

it("keeps Hindsight's switch, key status and save-all-chats choice through a config broadcast, so its Settings group stays up", () => {
  const hindsight = { enabled: true, configured: true, last4: "ghij", saveAllChats: true as const, rejected: true as const };
  expect(configStatusFromFrame({ ...baseFrame, hindsight })).toMatchObject({ hindsight });
});

it("keeps the Customers page through a config broadcast, and gives it to nobody the server leaves out", () => {
  expect(configStatusFromFrame({ ...baseFrame, customers: true })).toMatchObject({ customers: true });
  expect(configStatusFromFrame(baseFrame)).not.toHaveProperty("customers");
});
