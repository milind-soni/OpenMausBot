import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { CODEX_INJECTED_CHAR_LIMIT, CODEX_LINUX_SANDBOX_NOTE, codexDeveloperInstructions, codexSandboxNote, noteCodexCompaction, syncCodexInstructions } from "./codex-instructions.ts";
import { customApprovalParams, namedApprovalParams } from "./codex-approval-config.ts";

const receiptPath = (key: string, nativeThreadId: string) =>
  join(DATA_DIR, "codex-instructions", `${createHash("sha256").update(JSON.stringify([key, nativeThreadId])).digest("hex")}.sha256`);

describe("Codex effective developer instructions", () => {
  it("preserves native rules after bot rules, including when bot rules are removed", () => {
    const config = { developer_instructions: "Native rules." };
    expect(codexDeveloperInstructions(config, "Bot rules.")).toBe("Bot rules.\n\nNative rules.");
    expect(codexDeveloperInstructions(config, "")).toBe("No OpenMausBot bot-specific instructions remain.\n\nNative rules.");
    expect(codexDeveloperInstructions({}, "Bot rules.")).toBe("Bot rules.");
    expect(codexDeveloperInstructions({ developer_instructions: null }, "")).toBe("");
  });

  it("appends a sandbox note after bot instructions and before native rules without altering 2-arg output", () => {
    const config = { developer_instructions: "Native rules." };
    expect(codexDeveloperInstructions(config, "Bot rules.", CODEX_LINUX_SANDBOX_NOTE)).toBe(
      `Bot rules.\n\n${CODEX_LINUX_SANDBOX_NOTE}\n\nNative rules.`,
    );
    expect(codexDeveloperInstructions(config, "", CODEX_LINUX_SANDBOX_NOTE)).toBe(
      `No OpenMausBot bot-specific instructions remain.\n\n${CODEX_LINUX_SANDBOX_NOTE}\n\nNative rules.`,
    );
    expect(codexDeveloperInstructions({}, "", CODEX_LINUX_SANDBOX_NOTE)).toBe(
      `No OpenMausBot bot-specific instructions remain.\n\n${CODEX_LINUX_SANDBOX_NOTE}`,
    );
    expect(codexDeveloperInstructions({}, "Bot rules.", "")).toBe("Bot rules.");
  });

  it("explains Linux sandbox UID mapping only for sandboxed Linux turns", () => {
    for (const mode of ["ask", "auto", "edits"] as const) {
      const note = codexSandboxNote(namedApprovalParams(mode), "linux");
      expect(note).toBe(CODEX_LINUX_SANDBOX_NOTE);
      expect(note).toContain("/etc/ssh/");
      expect(note).toContain("nobody");
    }
    expect(codexSandboxNote(namedApprovalParams("full"), "linux")).toBe("");
    // In the bot box Codex runs no sandbox of its own, so its uid mapping never applies.
    expect(codexSandboxNote(namedApprovalParams("ask", true), "linux")).toBe("");
    expect(codexSandboxNote(namedApprovalParams("ask"), "darwin")).toBe("");
    expect(codexSandboxNote(namedApprovalParams("auto"), "win32")).toBe("");

    expect(codexSandboxNote(customApprovalParams({ sandbox_mode: "workspace-write" }), "linux")).toBe(CODEX_LINUX_SANDBOX_NOTE);
    expect(codexSandboxNote(customApprovalParams({ sandbox_mode: "read-only" }), "linux")).toBe(CODEX_LINUX_SANDBOX_NOTE);
    expect(codexSandboxNote(customApprovalParams({ sandbox_mode: "danger-full-access" }), "linux")).toBe("");
    // Active `permissions` profiles hide the effective sandbox from OpenMausBot, so never guess from inactive fallback config or add a stale thread.sandbox override.
    expect(codexSandboxNote(customApprovalParams({ default_permissions: "restricted", sandbox_mode: "workspace-write" }), "linux")).toBe("");
    expect(codexSandboxNote(customApprovalParams({ default_permissions: "unrestricted" }), "linux")).toBe("");
    expect(codexSandboxNote({ thread: { sandbox: "danger-full-access" }, turn: { sandboxPolicy: { type: "workspaceWrite" } } }, "linux")).toBe(CODEX_LINUX_SANDBOX_NOTE);
  });

  it.each([undefined, null, [], { developer_instructions: 42 }])("rejects unknown native configuration: %j", (config) => {
    expect(() => codexDeveloperInstructions(config, "Bot rules.")).toThrow("cannot safely update bot instructions");
  });
});

describe("Codex instruction receipts", () => {
  it("does not repeat unchanged rules, but persists edits and removal", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "old", "", false, request);
    await syncCodexInstructions(key, "native", "old", "", true, request);
    expect(request).not.toHaveBeenCalled();
    await syncCodexInstructions(key, "native", "new", "", true, request);
    await syncCodexInstructions(key, "native", "new", "", true, request);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].items[0]).toMatchObject({ role: "developer" });
    expect(request.mock.calls[0][1].items[0].content[0].text).toContain("new");
    await syncCodexInstructions(key, "native", "", "", true, request);
    await syncCodexInstructions(key, "native", "", "", true, request);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1].items[0].content[0].text).toContain("No OpenMausBot bot-specific instructions remain.");
  });

  it("adopts an existing native session once without replaying user history", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "pre-fix", "current rules", "", true, request);
    await syncCodexInstructions(key, "pre-fix", "current rules", "", true, request);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe("thread/inject_items");
    expect(request.mock.calls[0][1].threadId).toBe("pre-fix");
    expect(request.mock.calls[0][1].items).toHaveLength(1);
  });

  it("does not acknowledge an update that Codex rejected", async () => {
    const key = randomUUID();
    const rejected = vi.fn().mockRejectedValue(new Error("method not found"));
    await expect(syncCodexInstructions(key, "native", "rules", "", true, rejected)).rejects.toThrow("method not found");
    const accepted = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", "", true, accepted);
    await syncCodexInstructions(key, "native", "rules", "", true, accepted);
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it("asks for a Codex update when an older app-server rejects inject_items as an unknown variant", async () => {
    const key = randomUUID();
    const rejected = vi.fn().mockRejectedValue(new Error("Invalid request: unknown variant `thread/inject_items`, expected one of `initialize`, `thread/start`, `thread/resume`"));
    await expect(syncCodexInstructions(key, "native", "rules", "", true, rejected)).rejects.toThrow("This Codex version cannot update bot instructions in a resumed session. Update Codex and retry");
  });

  it("keeps native sessions independent even for one OpenMausBot task", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "first", "rules", "", false, request);
    await syncCodexInstructions(key, "second", "rules", "", true, request);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("delivers a changed volatile half without touching developer rules", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", "memory v1", false, request);
    first.commitVolatile?.();
    expect(first).toMatchObject({ deliverVolatile: true, hadVolatile: false });
    const unchanged = await syncCodexInstructions(key, "native", "rules", "memory v1", true, request);
    expect(unchanged).toMatchObject({ deliverVolatile: false, hadVolatile: true });
    const changed = await syncCodexInstructions(key, "native", "rules", "memory v2", true, request);
    changed.commitVolatile?.();
    expect(changed).toMatchObject({ deliverVolatile: true, hadVolatile: true });
    expect(request).not.toHaveBeenCalled();
    const cleared = await syncCodexInstructions(key, "native", "rules", "", true, request);
    cleared.commitVolatile?.();
    expect(cleared).toMatchObject({ deliverVolatile: true, hadVolatile: true });
  });

  it("treats a legacy bare-fingerprint receipt as unknown volatile context", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", "", false, request);
    const path = receiptPath(key, "native");
    const fingerprint = JSON.parse(readFileSync(path, "utf8")).instructions;
    writeFileSync(path, fingerprint, { mode: 0o600 });
    const legacy = await syncCodexInstructions(key, "native", "rules", "memory v1", true, request);
    expect(legacy).toMatchObject({ deliverVolatile: true, hadVolatile: false });
    expect(request).not.toHaveBeenCalled();
  });

  it("delivers mention context on every tagged turn even when the volatile half is unchanged", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", "Tagged: @Testy", false, request);
    first.commitVolatile?.();
    const untagged = await syncCodexInstructions(key, "native", "rules", "Tagged: @Testy", true, request);
    expect(untagged.deliverVolatile).toBe(false);
    const tagged = await syncCodexInstructions(key, "native", "rules", "Tagged: @Testy", true, request, true);
    expect(tagged.deliverVolatile).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the volatile digest pending until the provider accepts the turn", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", "memory v1", true, request);
    expect(first.deliverVolatile).toBe(true);
    const path = receiptPath(key, "native");
    const pending = JSON.parse(readFileSync(path, "utf8"));
    expect(pending).toEqual({ instructions: expect.any(String), injected: expect.any(Number) });
    const retry = await syncCodexInstructions(key, "native", "rules", "memory v1", true, request);
    expect(retry.deliverVolatile).toBe(true);
    expect(first.commitVolatile).toBeTypeOf("function");
    first.commitVolatile?.();
    const committed = JSON.parse(readFileSync(path, "utf8"));
    expect(committed).toEqual({ instructions: pending.instructions, volatile: expect.any(String), injected: pending.injected });
    const after = await syncCodexInstructions(key, "native", "rules", "memory v1", true, request);
    expect(after.deliverVolatile).toBe(false);
    expect(after.commitVolatile).toBeNull();
  });

  it("counts each thread's developer blocks and fuses edits near the provider cap instead of growing the history unbounded", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const rules = "x".repeat(40_000);
    await syncCodexInstructions(key, "native", rules, "", false, request);
    const path = receiptPath(key, "native");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ injected: rules.length });
    let resets = 0;
    for (let edit = 1; edit <= 10; edit++) {
      const result = await syncCodexInstructions(key, "native", `${rules}${"!".repeat(edit)}`, "", true, request);
      resets += result.resetSession ? 1 : 0;
    }
    // One ~40k edit still fits under the 85,000-character provider bound; each later one would cross it.
    expect(request).toHaveBeenCalledTimes(1);
    expect(resets).toBe(9);
    const injected = request.mock.calls[0][1].items[0].content[0].text as string;
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    expect(receipt).toMatchObject({
      instructions: createHash("sha256").update(`${rules}!`).digest("hex"),
      injected: rules.length + injected.length,
      launchedLength: rules.length,
    });
    // A tripped sync acknowledges nothing, so the fresh session's own receipt starts from its initial block.
    const tripped = await syncCodexInstructions(key, "native", `${rules}??`, "", true, request);
    expect(tripped).toEqual({ deliverVolatile: false, hadVolatile: false, deliverRoster: false, hadRoster: false, commitVolatile: null, resetSession: true });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps a thread past the provider cap while its block is unchanged, and asks for a fresh session at the next edit", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", "", false, request);
    const path = receiptPath(key, "native");
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...receipt, injected: CODEX_INJECTED_CHAR_LIMIT + 1 }), { mode: 0o600 });
    const unchanged = await syncCodexInstructions(key, "native", "rules", "", true, request);
    expect(unchanged.resetSession).toBe(false);
    const edited = await syncCodexInstructions(key, "native", "rules v2", "", true, request);
    expect(edited).toEqual({ deliverVolatile: false, hadVolatile: false, deliverRoster: false, hadRoster: false, commitVolatile: null, resetSession: true });
    expect(request).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(path, "utf8")).injected).toBe(CODEX_INJECTED_CHAR_LIMIT + 1);
  });

  it("injects the edit as before when the conversation has no history to start a fresh session from", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", "", false, request);
    const path = receiptPath(key, "native");
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...receipt, injected: CODEX_INJECTED_CHAR_LIMIT + 1 }), { mode: 0o600 });
    const result = await syncCodexInstructions(key, "native", "rules v2", "", true, request, false, false);
    expect(result.resetSession).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("delivers team roster changes in-turn without injecting developer blocks or tripping the cap", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const baseRules = "x".repeat(40_000);
    const rosterV1 = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
    const first = await syncCodexInstructions(key, "native", `${baseRules}${rosterV1}`, "", false, request, false, true, { roster: rosterV1, configUpdated: true });
    expect(first).toMatchObject({ deliverRoster: false, hadRoster: false, resetSession: false });
    first.commitVolatile?.();
    const initialInjected = JSON.parse(readFileSync(receiptPath(key, "native"), "utf8")).injected as number;

    // Repeated roster edits must never call thread/inject_items or grow injected past the cap.
    for (let i = 2; i <= 6; i++) {
      const nextRoster = `\n[TEAM ROSTER]\nBot A [id: a]\nBot ${i} [id: b${i}]\n[/TEAM ROSTER]`;
      const update = await syncCodexInstructions(key, "native", `${baseRules}${nextRoster}`, "", true, request, false, true, { roster: nextRoster, configUpdated: false });
      expect(update).toMatchObject({ deliverRoster: true, hadRoster: true, resetSession: false });
      // Before commit, a retry redelivers the roster update.
      const retry = await syncCodexInstructions(key, "native", `${baseRules}${nextRoster}`, "", true, request, false, true, { roster: nextRoster, configUpdated: false });
      expect(retry.deliverRoster).toBe(true);
      update.commitVolatile?.();
      const unchanged = await syncCodexInstructions(key, "native", `${baseRules}${nextRoster}`, "", true, request, false, true, { roster: nextRoster, configUpdated: false });
      expect(unchanged.deliverRoster).toBe(false);
    }
    expect(request).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(receiptPath(key, "native"), "utf8")).injected).toBe(initialInjected);

    // Clearing the roster reports hadRoster=true without injecting developer blocks.
    const cleared = await syncCodexInstructions(key, "native", baseRules, "", true, request, false, true, { roster: "", configUpdated: false });
    expect(cleared).toMatchObject({ deliverRoster: true, hadRoster: true, resetSession: false });
    cleared.commitVolatile?.();
    expect(request).not.toHaveBeenCalled();

    // A non-roster rule edit injects the full instructions (including the latest roster) and skips a duplicate roster note.
    const rosterV7 = "\n[TEAM ROSTER]\nBot 7 [id: b7]\n[/TEAM ROSTER]";
    const ruleEdit = await syncCodexInstructions(key, "native", `${baseRules}!${rosterV7}`, "", true, request, false, true, { roster: rosterV7, configUpdated: false });
    expect(ruleEdit).toMatchObject({ deliverRoster: false, resetSession: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].items[0].content[0].text).toContain("Bot 7 [id: b7]");
  });

  it("adopts a legacy receipt without injecting when the full block including roster is unchanged", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const roster = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
    const full = `Standing rules.${roster}`;
    const path = receiptPath(key, "native");
    writeFileSync(path, JSON.stringify({ instructions: createHash("sha256").update(full).digest("hex"), volatile: createHash("sha256").update("").digest("hex"), injected: full.length }), { mode: 0o600 });
    const migrated = await syncCodexInstructions(key, "native", full, "", true, request, false, true, { roster, configUpdated: false });
    expect(migrated).toMatchObject({ deliverRoster: false, deliverVolatile: false, resetSession: false });
    expect(request).not.toHaveBeenCalled();
    migrated.commitVolatile?.();
    const nextRoster = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\n[/TEAM ROSTER]";
    const updated = await syncCodexInstructions(key, "native", `Standing rules.${nextRoster}`, "", true, request, false, true, { roster: nextRoster, configUpdated: false });
    expect(updated).toMatchObject({ deliverRoster: true, hadRoster: true, resetSession: false });
    expect(request).not.toHaveBeenCalled();
  });

  it("resets accumulated developer block counts and re-anchors volatile and warm-updated roster after compaction", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const rules = "x".repeat(40_000);
    const rosterV1 = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
    const rosterV2 = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\n[/TEAM ROSTER]";
    const first = await syncCodexInstructions(key, "native", `${rules}${rosterV1}`, "memory v1", false, request, false, true, { roster: rosterV1, configUpdated: true });
    first.commitVolatile?.();
    // Cold resume edits rules once (~80k injected, right below the 85k cap) and updates the thread config.
    const edit1 = await syncCodexInstructions(key, "native", `${rules}!${rosterV1}`, "memory v1", true, request, false, true, { roster: rosterV1, configUpdated: true });
    edit1.commitVolatile?.();
    expect(request).toHaveBeenCalledTimes(1);
    // Warm turn updates only the roster in-turn (thread config still holds rosterV1).
    const warmRoster = await syncCodexInstructions(key, "native", `${rules}!${rosterV2}`, "memory v1", true, request, false, true, { roster: rosterV2, configUpdated: false });
    expect(warmRoster).toMatchObject({ deliverRoster: true, deliverVolatile: false });
    warmRoster.commitVolatile?.();

    // Native compaction drops superseded developer blocks and summarizes user-turn notes.
    noteCodexCompaction(key, "native");
    const afterCompact = JSON.parse(readFileSync(receiptPath(key, "native"), "utf8"));
    expect(afterCompact.injected).toBe(`${rules}!${rosterV1}`.length);
    expect(afterCompact.volatile).toBeUndefined();

    // Next turn re-delivers volatile and the warm roster update, and a second ~40k rule edit fits instead of resetting.
    const next = await syncCodexInstructions(key, "native", `${rules}!${rosterV2}`, "memory v1", true, request, false, true, { roster: rosterV2, configUpdated: false });
    expect(next).toMatchObject({ deliverVolatile: true, deliverRoster: true, resetSession: false });
    next.commitVolatile?.();
    const edit2 = await syncCodexInstructions(key, "native", `${rules}!!${rosterV2}`, "memory v1", true, request, false, true, { roster: rosterV2, configUpdated: true });
    expect(edit2.resetSession).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not let commitVolatile overwrite a compaction reset that occurred before turn acceptance", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const rules = "x".repeat(40_000);
    const rosterV1 = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
    const rosterV2 = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\n[/TEAM ROSTER]";
    const first = await syncCodexInstructions(key, "native", `${rules}${rosterV1}`, "memory v1", false, request, false, true, { roster: rosterV1, configUpdated: true });
    first.commitVolatile?.();

    // Warm turn edits rules + roster + volatile; compaction arrives before turn/start resolves and calls commitVolatile.
    const edited = await syncCodexInstructions(key, "native", `${rules}!${rosterV2}`, "memory v2", true, request, false, true, { roster: rosterV2, configUpdated: false });
    expect(edited.commitVolatile).toBeTypeOf("function");
    noteCodexCompaction(key, "native");
    const afterCompact = JSON.parse(readFileSync(receiptPath(key, "native"), "utf8"));

    edited.commitVolatile?.();
    const persisted = JSON.parse(readFileSync(receiptPath(key, "native"), "utf8"));
    expect(persisted).toEqual(afterCompact);
    expect(persisted.instructions).toBe(createHash("sha256").update(rules).digest("hex"));
    expect(persisted.roster).toBe(createHash("sha256").update(rosterV1).digest("hex"));
    expect(persisted.injected).toBe(`${rules}${rosterV1}`.length);
    expect(persisted.volatile).toBeUndefined();
  });

  it("keeps a large-instruction session when the per-turn Full access line disappears on a follow-up turn", async () => {
    const { buildSystemPrompt, JUST_DO_IT_PROMPT } = await import("../system-prompt.ts");
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const largeSoul = "r".repeat(50_000);
    const turn1 = buildSystemPrompt("You are Coordinator.", largeSoul, [
      { id: "just-do-it", label: "Full access", text: JUST_DO_IT_PROMPT },
    ]);
    const turn2 = buildSystemPrompt("You are Coordinator.", largeSoul, [
      { id: "just-do-it", label: "Full access", text: "" },
    ]);

    const first = await syncCodexInstructions(key, "native", turn1.stable, turn1.volatile, false, request);
    first.commitVolatile?.();
    const followUp = await syncCodexInstructions(key, "native", turn2.stable, turn2.volatile, true, request);

    expect(followUp.resetSession).toBe(false);
    expect(followUp.deliverVolatile).toBe(true);
    expect(followUp.hadVolatile).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
});
