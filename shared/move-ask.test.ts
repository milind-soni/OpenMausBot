import { describe, expect, it } from "vitest";

import en from "../src/locales/en.json" with { type: "json" };
import { liveCardKind, liveDecisionRefusal } from "./live-approval.ts";
import { MOVE_ASK_TOOL, MOVE_ASK_WORDS, matchMovePlace, moveAskOutcome, suggestMovePlace, type MovePlace } from "./move-ask.ts";
import { outlivesTurn, personWait } from "./person-wait.ts";
import type { OptionCardData } from "./wire.ts";

const cloud: MovePlace = { key: "cloud", kind: "my-cloud", name: "My Cloud", state: "ready" };
const vps: MovePlace = { key: "s11111111", kind: "own-server", name: "hetzner-1", state: "ready" };
const mini: MovePlace = { key: "s22222222", kind: "home-computer", name: "Mac mini", state: "ready" };
const studio: MovePlace = { key: "s33333333", kind: "home-computer", name: "Studio", state: "ready" };
const here: MovePlace = { key: "computer", kind: "this-computer", name: "This computer", state: "ready" };

describe("the place a person's words name", () => {
  it.each([
    ["my cloud", cloud], ["the cloud", cloud], ["My Cloud", cloud],
    ["my VPS", vps], ["my server", vps], ["Hetzner-1", vps], ["the hetzner 1 box", vps],
    ["the Mac mini", mini], ["my home computer", mini], ["mac mini at home", mini],
    ["this computer", here], ["back to my laptop", here], ["my computer", here],
  ])("%s", (said, place) => {
    expect(matchMovePlace(said, [cloud, vps, mini, here])).toBe(place);
  });

  it("is nobody's when none or several fit, so the person picks from the list", () => {
    expect(matchMovePlace("my home computer", [cloud, mini, studio])).toBeNull();
    expect(matchMovePlace("the moon", [cloud, vps, mini])).toBeNull();
    expect(matchMovePlace("server or home", [cloud, vps, mini])).toBeNull();
    const box = (name: string, key: string): MovePlace => ({ ...vps, name, key });
    expect(matchMovePlace("my server", [box("Studio server", "s44444444"), box("Berlin", "s55555555")]), "a kind in one's name picks neither").toBeNull();
    expect(matchMovePlace("studio", [box("Studio server", "s44444444"), box("Berlin", "s55555555")])?.key).toBe("s44444444");
    expect(matchMovePlace("", [cloud])).toBeNull();
    expect(matchMovePlace("???", [cloud])).toBeNull();
  });

  it("is never chosen while it can't take the bot, and nothing is guessed in its place", () => {
    expect(suggestMovePlace("my server", [cloud, { ...vps, state: "offline" }])).toBeNull();
    expect(suggestMovePlace("the moon", [cloud, vps])).toBeNull();
  });
});

describe("a better machine, with none named", () => {
  it("is one that can take the bot now and keeps running: My Cloud, a server, then another computer", () => {
    expect(suggestMovePlace(undefined, [here, mini, vps, cloud])).toBe(cloud);
    expect(suggestMovePlace(undefined, [here, mini, vps, { ...cloud, state: "setup" }])).toBe(vps);
    expect(suggestMovePlace(undefined, [here, mini, { ...vps, state: "shared" }])).toBe(mini);
    expect(suggestMovePlace(undefined, [here, { ...mini, state: "offline" }])).toBeNull();
  });
});

describe("the card", () => {
  const card = (moveAsk: OptionCardData["moveAsk"]): OptionCardData => ({ title: "Move Scout?", subtitle: "", options: ["Cancel"], requestId: "r1", tool: MOVE_ASK_TOOL, moveAsk });

  it("mirrors the app's English, so every client reads the same words", () => {
    for (const [key, words] of Object.entries(MOVE_ASK_WORDS)) expect((en as Record<string, string>)[key], key).toBe(words);
  });

  it("is answered on screen, never by voice, and still waits on the person once the turn ended", () => {
    const asking = card({ state: "asking", note: "Go on" });
    expect(liveCardKind(asking)).toBe("review");
    expect(liveDecisionRefusal(asking)).toBe("This request is reviewed on screen.");
    const wait = personWait({ id: "m1", at: 1, kind: "options", card: asking });
    expect(wait && outlivesTurn(wait)).toBe(true);
    expect(liveCardKind({ ...asking, dismissed: true })).toBeNull();
  });

  it("says how it ended: that the bot moved, never that it still lives there", () => {
    expect(moveAskOutcome({ state: "asking" })).toBeNull();
    expect(moveAskOutcome({ state: "moved", place: cloud })).toBe("moveAsk.moved");
    expect(moveAskOutcome({ state: "moved", place: here })).toBe("moveAsk.moved");
    expect(moveAskOutcome({ state: "overtaken" })).toBe("moveAsk.overtaken");
  });
});
