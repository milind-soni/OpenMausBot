// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, Message } from "@/state/store";
import { setTeamPeople } from "@/state/team-people";
import { botSpeaker, personSpeaker, runOpener, saidLines, SpeakerFace, voiceOf } from "./Said";

const says = (role: "user" | "bot", extra: Partial<Message> = {}) => ({ id: "m", role, kind: "text", at: 1, text: "hi", ...extra }) as Message;
const scout = { id: "scout", name: "Scout", color: "teal" } as Bot;
const chat = { viewer: "p_ada", bots: [scout], bot: { id: "triage", name: "Prod triage" } };

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); setTeamPeople(null); vi.unstubAllGlobals(); });

describe("whose words a line is", () => {
  it("is the reader's own, another person's, or a bot's", () => {
    expect(voiceOf(says("user", { sender: { id: "p_ada", name: "Ada" } }), chat)).toBe("own");
    expect(voiceOf(says("user", { sender: { id: "p_dan", name: "Dan" } }), chat)).toMatchObject({ key: "person:p_dan", name: "Dan" });
    expect(voiceOf(says("bot"), chat)).toMatchObject({ key: "bot:triage", name: "Prod triage" });
    expect(voiceOf(says("bot", { from: { botId: "scout", name: "Old name", color: "teal" } }), chat)).toMatchObject({ key: "bot:scout", name: "Scout" });
  });
  it("is nobody's in a group when no bot is named", () => {
    expect(voiceOf(says("bot"), { viewer: "p_ada", bots: [] })).toBeNull();
  });
});

describe("the first line of a run", () => {
  it("names a speaker again after someone else, or after a day", () => {
    const opens = runOpener(), dan = personSpeaker("Dan", "p_dan"), bot = botSpeaker(scout, { botId: "scout", name: "Scout" });
    expect([opens(dan, false), opens(dan, false), opens(bot, false), opens("own", false), opens(bot, false), opens(bot, true)]).toEqual([true, false, true, false, true, true]);
  });
  it("draws the name once, and nothing around the reader's own line", () => {
    const said = saidLines(true), dan = personSpeaker("Dan", "p_dan");
    act(() => root.render([said(dan, false, "one"), said(dan, false, "two"), said("own", false, createElement("p", null, "mine"))].map((line, key) => createElement("section", { key }, line))));
    expect([...host.querySelectorAll("[data-said-name]")].map((one) => one.textContent)).toEqual(["Dan"]);
    expect(host.querySelectorAll("[data-said]")).toHaveLength(2);
    expect(host.querySelector("p")!.closest("[data-said]")).toBeNull();
  });
  it("leaves a private conversation as it is", () => {
    act(() => root.render(createElement("div", null, saidLines(false)(botSpeaker(scout, { botId: "scout", name: "Scout" }), true, "hello"))));
    expect(host.querySelector("[data-said]")).toBeNull();
  });
});

it("finds a person's picture by a name only one teammate has", () => {
  const person = (email: string, name: string) => ({ email, name, role: "member", pictureUrl: `/pictures/${email}` });
  setTeamPeople({ people: [person("dan@acme.test", "Dan"), person("eve@acme.test", "Eve"), person("eve2@acme.test", "Eve")], me: null, admin: false, needsYou: [] });
  act(() => root.render(createElement("div", null, createElement(SpeakerFace, { who: personSpeaker("Dan", "p_dan") }), createElement(SpeakerFace, { who: personSpeaker("Eve", "p_eve") }))));
  expect([...host.querySelectorAll("img")].map((one) => one.dataset.personPicture)).toEqual(["dan@acme.test"]);
});
