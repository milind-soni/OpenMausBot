import { expect, it } from "vitest";

import { modelSwitchRow, noteModelSwitch } from "./model-switch-row.ts";

const neon = { instanceId: "muse", model: "4-neon" }, opus = { instanceId: "claude", model: "opus-5-5" };
const name = (ranOn: { model: string }) => ranOn.model;

it("writes one row when the thread's next turn runs on another model", () => {
  expect(modelSwitchRow(neon, opus, name)).toEqual({
    role: "bot", kind: "activity", modelSwitch: { from: neon, to: opus },
    tool: { ok: true, name: "notice: Context handoff: 4-neon → opus-5-5", nameCode: "chat.notice.modelSwitch", nameParams: { from: "4-neon", to: "opus-5-5" } },
  });
});

it("writes a row for another model on the same engine", () => {
  expect(modelSwitchRow(opus, { ...opus, model: "sonnet-5-5" }, name)?.modelSwitch?.to.model).toBe("sonnet-5-5");
});

it("writes nothing on a thread's first turn or when the model is unchanged", () => {
  expect(modelSwitchRow(undefined, opus, name)).toBeNull();
  expect(modelSwitchRow(opus, { ...opus }, name)).toBeNull();
});

it("remembers the first turn's model quietly, then writes one row per change", () => {
  let ranOn: { instanceId: string; model: string } | undefined;
  const rows: unknown[] = [];
  const store = {
    taskByThread: () => ({ ranOn }),
    appendMessage: (_threadId: string, row: unknown) => { rows.push(row); },
    patchTask: (_botId: string, _threadId: string, patch: { ranOn?: typeof ranOn }) => { ranOn = patch.ranOn; },
  } as unknown as Parameters<typeof noteModelSwitch>[0];
  noteModelSwitch(store, "bot", "thread", neon, name);
  noteModelSwitch(store, "bot", "thread", neon, name);
  expect(rows).toHaveLength(0);
  expect(ranOn).toEqual(neon);
  noteModelSwitch(store, "bot", "thread", opus, name);
  noteModelSwitch(store, "bot", "thread", opus, name);
  expect(rows).toHaveLength(1);
  expect(ranOn).toEqual(opus);
});
