import { expect, it } from "vitest";
import { openBesideAction, openBesideOutcome, type OpenBesideState } from "./open-beside";

const state = (patch: Partial<OpenBesideState> = {}): OpenBesideState => ({
  activeView: "chat",
  selectedId: "bot",
  bots: [{ id: "bot", threadId: "open" }],
  forkPanel: null,
  ...patch,
});

it("opens a conversation beside the chat when the chat shows another one", () => {
  expect(openBesideOutcome(state(), "bot", "other")).toBe("beside");
  expect(openBesideOutcome(state({ selectedId: "room" }), "bot", "other")).toBe("beside");
  expect(openBesideOutcome(state({ activeView: "files" }), "bot", "open")).toBe("beside");
});

it("leaves the conversation the chat already shows where it is", () => {
  expect(openBesideOutcome(state(), "bot", "open")).toBe("in-chat");
  expect(openBesideOutcome(state({ bots: [{ id: "bot", threadId: "open", switchingTo: "next" }] }), "bot", "next")).toBe("in-chat");
  expect(openBesideOutcome(state(), "another-bot", "open")).toBe("beside");
});

it("opens the bot's stored conversation beside the chat while a blank new chat covers it", () => {
  expect(openBesideOutcome(state({ newChat: { botId: "bot" } }), "bot", "open")).toBe("beside");
  expect(openBesideOutcome(state({ newChat: { botId: "bot" }, forkPanel: { kind: "bot", ownerId: "bot", threadId: "open" } }), "bot", "open")).toBe("already-beside");
  expect(openBesideOutcome(state({ newChat: { botId: "other" } }), "bot", "open")).toBe("in-chat");
});

it("leaves the conversation the side panel already holds where it is", () => {
  const panel = { kind: "bot" as const, ownerId: "bot", threadId: "other" };
  expect(openBesideOutcome(state({ forkPanel: panel }), "bot", "other")).toBe("already-beside");
  expect(openBesideOutcome(state({ forkPanel: { ...panel, threadId: "third" } }), "bot", "other")).toBe("beside");
  expect(openBesideOutcome(state({ forkPanel: { kind: "group", ownerId: "bot", threadId: "other" } }), "bot", "other")).toBe("beside");
});

it("asks for an existing conversation in the side panel, with the cursor in its composer", () => {
  expect(openBesideAction("bot", "other")).toEqual({
    type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "other", focusComposer: true, beside: true,
  });
});
