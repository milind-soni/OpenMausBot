import { describe, expect, it } from "vitest";

import { failedTurnTool } from "../../shared/failed-turn.ts";
import { TRIAL_CREDIT_REFUSED } from "../../shared/trial-credit.ts";
import { TurnAuthenticationRefusedError } from "../contracts.ts";
import type { Message, TaskRecord } from "../store.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { createCloudSignInRows, type CloudSignInRowsDeps } from "./cloud-sign-in-rows.ts";

function world(cloud = true, team: string | null = null) {
  const rows: Message[] = [];
  let id = 0;
  const add = (fields: Partial<Message>): Message => {
    const row = { id: `m${id++}`, at: id, role: "bot", kind: "activity", ...fields } as Message;
    rows.push(row);
    return row;
  };
  const store: CloudSignInRowsDeps["store"] = {
    taskByThread: (_botId: string, threadId: string) => (threadId === "t" ? { threadId } as TaskRecord : undefined),
    messagesFor: () => rows,
    patchMessage: (_threadId: string, messageId: string, patch: Partial<Message>) => {
      const at = rows.findIndex((row) => row.id === messageId);
      rows[at] = { ...rows[at]!, ...patch };
      return rows[at]!;
    },
  };
  const tool = (messageId: string) => rows.find((row) => row.id === messageId)!.tool!;
  return { rows, add, tool, signIn: createCloudSignInRows({ cloud, team, store, engineName: (instanceId) => (instanceId === "claude" ? "Claude" : instanceId) }) };
}
const signedOut = () => Object.assign(new TurnAuthenticationRefusedError("t", "Claude is signed out.", true), userErrorFields(userError("serverError.engine.signedOut", { name: "Claude" })));

describe("a Cloud's failed turn that wants its AI signed in there", () => {
  it("shows the engine's own sentence for the vendor's words, which only the person's own computer shows", () => {
    const shared = { message: "GitHub Copilot refused this request.", text: { key: "chat.notice.copilotAccountRefused" } };
    const failure = { type: "runtime.error", threadId: "t", message: "acme-example turned this off for octocat.", setup: true, shared } as Parameters<ReturnType<typeof world>["signIn"]["failureWords"]>[0];
    expect(failedTurnTool(...world().signIn.failureWords(failure))).toEqual({ name: "error: GitHub Copilot refused this request.", ok: false, setup: true, nameCode: "chat.notice.copilotAccountRefused" });
    expect(failedTurnTool(...world(false).signIn.failureWords(failure))).toEqual({ name: "error: acme-example turned this off for octocat.", ok: false, setup: true });
  });

  it("is stored in the Cloud's words when the turn is refused before it starts, keeping the row's other facts", () => {
    const { signIn } = world();
    const stored = signIn.refusedAtStart(failedTurnTool("Claude is signed out.", { setup: true, unsent: true, text: { key: "chat.notice.engineSignedOut", params: { name: "Claude" } } }), signedOut(), "claude");
    expect(stored).toEqual({ name: "error: Claude isn't signed in on My Cloud yet.", ok: false, setup: true, unsent: true, nameCode: "chat.notice.cloudNotSignedIn", nameParams: { name: "Claude" } });
  });

  it("keeps today's row on a computer, for a team member's own Claude sign-in, an account out of credits and any other refusal", () => {
    const plain = failedTurnTool("Claude is signed out.", { setup: true });
    expect(world(false).signIn.refusedAtStart(plain, signedOut(), "claude")).toBe(plain);
    const { signIn } = world();
    const own = Object.assign(new TurnAuthenticationRefusedError("t", "x", true), userErrorFields(userError("serverError.engine.ownSignIn", { name: "Claude" })));
    expect(signIn.refusedAtStart(plain, own, "claude")).toBe(plain);
    const credits = new TurnAuthenticationRefusedError("t", "Your Anthropic account is out of credits. Add credits with Anthropic, then run it again.");
    expect(signIn.refusedAtStart(plain, credits, "claude")).toBe(plain);
    expect(signIn.refusedAtStart(plain, new Error("boom"), "claude")).toBe(plain);
  });

  it("rewords the failed row of a turn its AI stopped for want of a sign-in, never a trial credit's refusal or an earlier turn's row", () => {
    const w = world();
    const earlier = w.add({ tool: failedTurnTool("Not logged in", { setup: true }) });
    w.add({ role: "user", kind: "text", text: "Draft the plan" });
    const failed = w.add({ tool: failedTurnTool("Not logged in · Please run /login", { setup: true }) });
    w.add({ kind: "digest", text: "turn failed" });
    w.signIn.turnEnded("t", "claude");
    expect(w.tool(failed.id)).toMatchObject({ name: "error: Claude isn't signed in on My Cloud yet.", nameCode: "chat.notice.cloudNotSignedIn", setup: true });
    expect(w.tool(earlier.id).nameCode).toBeUndefined();

    const trial = world();
    const refused = trial.add({ tool: failedTurnTool(TRIAL_CREDIT_REFUSED.used_up, { setup: true }) });
    trial.signIn.turnEnded("t", "trial-credit");
    expect(trial.tool(refused.id).name).toBe(`error: ${TRIAL_CREDIT_REFUSED.used_up}`);

    const computer = world(false);
    const own = computer.add({ tool: failedTurnTool("Not logged in", { setup: true }) });
    computer.signIn.turnEnded("t", "claude");
    expect(computer.tool(own.id).name).toBe("error: Not logged in");
  });

  it("says the message goes again by itself only while the Cloud holds it", () => {
    const w = world();
    const asked = w.add({ role: "user", kind: "text", text: "Draft the plan" });
    const failed = w.add({ tool: w.signIn.refusedAtStart(failedTurnTool("Claude is signed out.", { setup: true }), signedOut(), "claude") });
    const wait = { botId: "kai", threadId: "t", messageId: asked.id };
    w.signIn.waitRecorded(wait);
    expect(w.tool(failed.id)).toMatchObject({
      name: "error: Claude isn't signed in on My Cloud yet. Once you sign in, your message is sent again by itself.",
      nameCode: "chat.notice.cloudNotSignedInResends", nameParams: { name: "Claude" }, setup: true,
    });
    w.signIn.waitDropped(wait);
    expect(w.tool(failed.id)).toMatchObject({ name: "error: Claude isn't signed in on My Cloud yet.", nameCode: "chat.notice.cloudNotSignedIn" });
  });

  it("leaves a row it did not word alone when a message is held", () => {
    const w = world();
    const asked = w.add({ role: "user", kind: "text", text: "Draft the plan" });
    const failed = w.add({ tool: failedTurnTool("Not logged in", { setup: true }) });
    w.signIn.waitRecorded({ botId: "kai", threadId: "t", messageId: asked.id });
    expect(w.tool(failed.id).name).toBe("error: Not logged in");
  });

  it("goes back to the plain words on its own row when a later message's wait replaces it, never touching the later row", () => {
    const w = world();
    const refused = () => w.add({ tool: w.signIn.refusedAtStart(failedTurnTool("Claude is signed out.", { setup: true }), signedOut(), "claude") });
    const first = w.add({ role: "user", kind: "text", text: "Draft the plan" });
    const firstRow = refused();
    w.signIn.waitRecorded({ botId: "kai", threadId: "t", messageId: first.id });
    const second = w.add({ role: "user", kind: "text", text: "And the budget" });
    const secondRow = refused();
    w.signIn.waitDropped({ botId: "kai", threadId: "t", messageId: first.id });
    w.signIn.waitRecorded({ botId: "kai", threadId: "t", messageId: second.id });
    expect(w.tool(firstRow.id).name).toBe("error: Claude isn't signed in on My Cloud yet.");
    expect(w.tool(secondRow.id).name).toBe("error: Claude isn't signed in on My Cloud yet. Once you sign in, your message is sent again by itself.");
  });

  it("names the AI the turn ran on, which an image turn may have routed away from the bot's own", () => {
    const w = world();
    w.add({ role: "user", kind: "text", text: "What is in this picture?" });
    const failed = w.add({ tool: failedTurnTool("Not logged in", { setup: true }) });
    w.signIn.ran("t", "gemini");
    w.signIn.turnEnded("t", "claude");
    expect(w.tool(failed.id).nameParams).toEqual({ name: "gemini" });
  });

  it("keeps a plan the account lacks as its own refusal", () => {
    const w = world();
    const paid = w.add({ tool: failedTurnTool("Grok Build needs a paid plan. Upgrade this account or sign in with a different one.", { setup: true, text: { key: "chat.notice.grokBuildPaidPlan" } }) });
    w.signIn.turnEnded("t", "grokBuild");
    expect(w.tool(paid.id).nameCode).toBe("chat.notice.grokBuildPaidPlan");
  });

  it("never promises to send again a line from a call, which is never sent again", () => {
    const w = world();
    const spoken = w.add({ role: "user", kind: "text", text: "Draft the plan", via: "call" } as Partial<Message>);
    const failed = w.add({ tool: w.signIn.refusedAtStart(failedTurnTool("Claude is signed out.", { setup: true }), signedOut(), "claude") });
    w.signIn.waitRecorded({ botId: "kai", threadId: "t", messageId: spoken.id });
    expect(w.tool(failed.id).nameCode).toBe("chat.notice.cloudNotSignedIn");
  });

  it("names a Team Cloud by its own name, never My Cloud, and keeps it when the row says the message goes again", () => {
    const w = world(true, "Northwind");
    const asked = w.add({ role: "user", kind: "text", text: "Draft the plan" });
    const failed = w.add({ tool: w.signIn.refusedAtStart(failedTurnTool("Claude is signed out.", { setup: true }), signedOut(), "claude") });
    expect(w.tool(failed.id)).toMatchObject({ name: "error: Claude isn't signed in on Northwind yet.", nameCode: "chat.notice.teamCloudNotSignedIn", nameParams: { name: "Claude", team: "Northwind" }, setup: true });
    w.signIn.waitRecorded({ botId: "kai", threadId: "t", messageId: asked.id });
    expect(w.tool(failed.id)).toMatchObject({ name: "error: Claude isn't signed in on Northwind yet. Once you sign in, your message is sent again by itself.", nameCode: "chat.notice.teamCloudNotSignedInResends" });
    w.signIn.waitDropped({ botId: "kai", threadId: "t", messageId: asked.id });
    expect(w.tool(failed.id).name).toBe("error: Claude isn't signed in on Northwind yet.");
    const late = w.add({ tool: failedTurnTool("Not logged in", { setup: true }) });
    w.signIn.turnEnded("t", "claude");
    expect(w.tool(late.id).nameParams).toEqual({ name: "Claude", team: "Northwind" });
  });

  it("never promises to send the message again once a backup AI took the conversation on", () => {
    const w = world();
    const asked = w.add({ role: "user", kind: "text", text: "Draft the plan" });
    const failed = w.add({ tool: w.signIn.refusedAtStart(failedTurnTool("Claude is signed out.", { setup: true }), signedOut(), "claude") });
    w.add({ tool: { name: "notice: continuing on Codex while Claude is signed out", ok: true, nameCode: "chat.notice.backupContinuingSignedOut", nameParams: { name: "Codex", engine: "Claude" } } });
    w.signIn.waitRecorded({ botId: "kai", threadId: "t", messageId: asked.id });
    expect(w.tool(failed.id).nameCode).toBe("chat.notice.cloudNotSignedIn");
    const couldNot = world();
    const again = couldNot.add({ role: "user", kind: "text", text: "Draft the plan" });
    const row = couldNot.add({ tool: couldNot.signIn.refusedAtStart(failedTurnTool("Claude is signed out.", { setup: true }), signedOut(), "claude") });
    couldNot.add({ tool: { name: "notice: could not continue on Codex: down", ok: false, nameCode: "chat.notice.backupCouldNotContinue", nameParams: { name: "Codex", error: "down" } } });
    couldNot.signIn.waitRecorded({ botId: "kai", threadId: "t", messageId: again.id });
    expect(couldNot.tool(row.id).nameCode, "no backup carried it, so the Cloud holds it").toBe("chat.notice.cloudNotSignedInResends");
  });

  it("forgets the AI a turn ran on once that turn ends, so a later turn's row names its own", () => {
    const w = world();
    w.signIn.ran("t", "gemini");
    w.signIn.turnEnded("t", null);
    w.add({ role: "user", kind: "text", text: "Draft the plan" });
    const failed = w.add({ tool: failedTurnTool("Not logged in", { setup: true }) });
    w.signIn.turnEnded("t", "claude");
    expect(w.tool(failed.id).nameParams).toEqual({ name: "Claude" });
  });

  it("reads nothing of a conversation that is gone", () => {
    const w = world();
    let read = 0;
    const signIn = createCloudSignInRows({ cloud: true, engineName: () => "Claude", store: {
      taskByThread: () => undefined, messagesFor: () => { read += 1; return []; }, patchMessage: () => null,
    } as CloudSignInRowsDeps["store"] });
    signIn.waitDropped({ botId: "kai", threadId: "gone", messageId: "m" });
    expect(read).toBe(0);
    expect(w.rows).toEqual([]);
  });
});
