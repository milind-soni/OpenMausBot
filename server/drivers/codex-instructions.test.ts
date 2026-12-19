import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { CODEX_CHATGPT_INSTRUCTION_LIMIT, CODEX_INJECTED_CHAR_LIMIT, CODEX_LINUX_SANDBOX_NOTE, codexDeveloperInstructions, codexInstructionLimit, codexSandboxNote, codexStableLayout, noteCodexCompaction, syncCodexInstructions } from "./codex-instructions.ts";
import { customApprovalParams, namedApprovalParams } from "./codex-approval-config.ts";
import { CodexRpcError } from "./codex-errors.ts";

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

  it("counts the launch block of a resumed thread whose receipt is missing or predates the count", async () => {
    const rules = "x".repeat(50_000);
    const missing = await syncCodexInstructions(randomUUID(), "native", `${rules}!`, "", true, vi.fn().mockResolvedValue({}));
    expect(missing.resetSession).toBe("instruction-overflow");

    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", rules, "", false, request);
    const path = receiptPath(key, "native");
    writeFileSync(path, JSON.parse(readFileSync(path, "utf8")).instructions, { mode: 0o600 });
    const legacy = await syncCodexInstructions(key, "native", `${rules}!`, "", true, request);
    expect(legacy.resetSession).toBe("instruction-overflow");
    expect(request).not.toHaveBeenCalled();
  });

  it("does not acknowledge an update that Codex rejected", async () => {
    const key = randomUUID();
    const rejected = vi.fn().mockRejectedValue(new Error("method not found"));
    await expect(syncCodexInstructions(key, "native", "rules", "", true, rejected, false, false)).rejects.toThrow("method not found");
    const accepted = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", "", true, accepted);
    await syncCodexInstructions(key, "native", "rules", "", true, accepted);
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it("counts an update whose delivery is unknown before sending it, and forgets one Codex refused", async () => {
    const key = randomUUID();
    const log = vi.fn();
    await syncCodexInstructions(key, "native", "rules", "", false, vi.fn());
    const lost = vi.fn().mockRejectedValue(new Error("codex thread/inject_items timed out after 30000ms"));
    await expect(syncCodexInstructions(key, "native", "rules v2", "", true, lost)).rejects.toThrow("timed out");
    const sent = (lost.mock.calls[0][1].items[0].content[0].text as string).length;
    const refused = vi.fn().mockRejectedValue(new CodexRpcError({ code: -32600, message: "thread not loaded" }));
    await expect(syncCodexInstructions(key, "native", "rules v3", "", true, refused)).rejects.toThrow("thread not loaded");
    await syncCodexInstructions(key, "native", "rules v4", "", true, vi.fn().mockResolvedValue({}), false, true, { log });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ instructions: "inject", injected: "rules".length + sent }));
  });

  it("asks for a Codex update when an older app-server rejects inject_items as an unknown variant and no reset is possible", async () => {
    const key = randomUUID();
    const rejected = vi.fn().mockRejectedValue(new Error("Invalid request: unknown variant `thread/inject_items`, expected one of `initialize`, `thread/start`, `thread/resume`"));
    await expect(syncCodexInstructions(key, "native", "rules", "", true, rejected, false, false)).rejects.toThrow("This Codex version cannot update bot instructions in a resumed session. Update Codex and retry");
  });

  it("moves a resumable thread to a fresh session when an older app-server rejects inject_items", async () => {
    const key = randomUUID();
    const rejected = vi.fn().mockRejectedValue(new Error("method not found"));
    const result = await syncCodexInstructions(key, "native", "rules", "", true, rejected, false, true);
    expect(result.resetSession).toBe("instruction-unsupported");
    expect(rejected).toHaveBeenCalledTimes(1);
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
    expect(tripped).toEqual({ deliverVolatile: false, hadVolatile: false, deliverRoster: false, hadRoster: false, commitVolatile: null, resetSession: "instruction-overflow" });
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
    expect(edited).toEqual({ deliverVolatile: false, hadVolatile: false, deliverRoster: false, hadRoster: false, commitVolatile: null, resetSession: "instruction-overflow" });
    expect(request).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(path, "utf8")).injected).toBe(CODEX_INJECTED_CHAR_LIMIT + 1);
  });

  it("starts a fresh session for a bot whose block alone is over the cap, so its thread never carries more than one block", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const rules = "x".repeat(CODEX_INJECTED_CHAR_LIMIT + 5_000);
    await syncCodexInstructions(key, "native", rules, "", false, request);
    const unchanged = await syncCodexInstructions(key, "native", rules, "", true, request);
    expect(unchanged.resetSession).toBe(false);
    const edited = await syncCodexInstructions(key, "native", `${rules}!`, "", true, request);
    expect(edited.resetSession).toBe("instruction-overflow");
    expect(request).not.toHaveBeenCalled();
    await syncCodexInstructions(key, "fresh", `${rules}!`, "", false, request);
    expect(JSON.parse(readFileSync(receiptPath(key, "fresh"), "utf8")).injected).toBeLessThanOrEqual(rules.length + 1);
  });

  it("allows the larger measured budget on the signed-in ChatGPT path and keeps the provider cap elsewhere", async () => {
    expect(codexInstructionLimit(true, "openai")).toBe(CODEX_CHATGPT_INSTRUCTION_LIMIT);
    expect(codexInstructionLimit(false, "openai")).toBe(CODEX_INJECTED_CHAR_LIMIT);
    expect(codexInstructionLimit(true, "openai_chatgpt_plan")).toBe(CODEX_INJECTED_CHAR_LIMIT);
    expect(codexInstructionLimit(true, "glm")).toBe(CODEX_INJECTED_CHAR_LIMIT);
    expect(codexInstructionLimit(true, null)).toBe(CODEX_INJECTED_CHAR_LIMIT);

    const request = vi.fn().mockResolvedValue({});
    const log = vi.fn();
    const limit = CODEX_CHATGPT_INSTRUCTION_LIMIT;
    const persona = "x".repeat(60_000);
    const small = randomUUID();
    await syncCodexInstructions(small, "native", persona, "", false, request, false, true, { limit });
    const kept = await syncCodexInstructions(small, "native", `${persona}!`, "", true, request, false, true, { limit, log });
    expect(kept.resetSession).toBe(false);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ instructions: "inject", limit }));

    const large = randomUUID();
    const big = "x".repeat(CODEX_INJECTED_CHAR_LIMIT + 35_000);
    await syncCodexInstructions(large, "native", big, "", false, request, false, true, { limit });
    const carried = await syncCodexInstructions(large, "native", `${big}!`, "", true, request, false, true, { limit });
    expect(carried.resetSession).toBe(false);

    const key = randomUUID();
    const rules = "x".repeat(120_000);
    await syncCodexInstructions(key, "native", rules, "", false, request, false, true, { limit });
    const path = receiptPath(key, "native");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), injected: limit }), { mode: 0o600 });
    const reset = await syncCodexInstructions(key, "native", `${rules}!!`, "", true, request, false, true, { limit, log });
    expect(reset.resetSession).toBe("instruction-overflow");
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ instructions: "reset", limit }));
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
});

describe("Codex instruction update records", () => {
  type Layout = Array<[string, number]>;
  const block = (parts: Array<[string, string]>) => ({
    text: parts.map(([, text]) => text).join(""),
    layout: parts.map(([id, text]): [string, number] => [id, text.length]),
  });
  const sync = (key: string, resumed: boolean, next: { text: string; layout?: Layout }, log: (record: unknown) => void, extra: { roster?: string; configUpdated?: boolean } = {}, canReset = true) =>
    syncCodexInstructions(key, "native", next.text, "", resumed, vi.fn().mockResolvedValue({}), false, canReset, { ...extra, layout: next.layout, log });

  it("names the stable sections whose text changed, appeared or disappeared, with the budget it was checked against", async () => {
    const key = randomUUID();
    const log = vi.fn();
    const first = block([["persona", "You are Kiwi."], ["soul", " Be brief."], ["skills", " Skills: a."]]);
    await sync(key, false, first, log);
    expect(log).not.toHaveBeenCalled();

    const edited = block([["persona", "You are Kiwi."], ["soul", " Be brief."], ["skills", " Skills: a, b."]]);
    await sync(key, true, edited, log);
    const replacement = await replacementLength(edited.text);
    expect(log).toHaveBeenLastCalledWith({ instructions: "inject", changed: ["skills"], length: replacement, injected: first.text.length, limit: CODEX_INJECTED_CHAR_LIMIT });

    await sync(key, true, block([["persona", "You are Fig."], ["soul", " Be brief."], ["skills", " Skills: a, b, c."]]), log);
    expect(log.mock.lastCall?.[0]).toMatchObject({ changed: ["persona", "skills"] });
    await sync(key, true, block([["persona", "You are Fig."], ["soul", " Be brief."], ["setup", " Setup."], ["skills", " Skills: a, b, c."]]), log);
    expect(log.mock.lastCall?.[0]).toMatchObject({ changed: ["setup"] });
    await sync(key, true, block([["persona", "You are Fig."], ["setup", " Setup."], ["skills", " Skills: a, b, c."]]), log);
    expect(log.mock.lastCall?.[0]).toMatchObject({ changed: ["soul"] });
    await sync(key, true, block([["persona", "You are Fig."], ["skills", " Skills: a, b, c."], ["setup", " Setup."]]), log);
    expect(log.mock.lastCall?.[0]).toMatchObject({ changed: ["order"] });
    expect(log).toHaveBeenCalledTimes(5);
  });

  it("leaves the roster out, names codex's native rules, and says unknown when it cannot tell", async () => {
    const key = randomUUID();
    const log = vi.fn();
    const rosterV1 = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
    const rosterV2 = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\n[/TEAM ROSTER]";
    await sync(key, false, block([["persona", "You are Kiwi."], ["roster", rosterV1]]), log, { roster: rosterV1 });
    await sync(key, true, block([["persona", "You are Kiwi."], ["roster", rosterV2]]), log, { roster: rosterV2 });
    expect(log).not.toHaveBeenCalled();

    const bot = block([["persona", "You are Kiwi."], ["roster", rosterV2]]);
    await sync(key, true, { text: codexDeveloperInstructions({ developer_instructions: "Native rules." }, bot.text), layout: bot.layout }, log, { roster: rosterV2 });
    expect(log.mock.lastCall?.[0]).toMatchObject({ instructions: "inject", changed: ["native-rules"] });

    await sync(key, true, { text: "You are Fig.", layout: [["persona", 40]] }, log);
    expect(log.mock.lastCall?.[0]).toMatchObject({ instructions: "inject", changed: ["unknown"] });
    await sync(key, true, { text: "You are Ash." }, log);
    expect(log.mock.lastCall?.[0]).toMatchObject({ instructions: "inject", changed: ["unknown"] });
  });

  it.each<[string, Layout]>([
    ["shorter than the bot's block", [["soul", 1]]],
    ["empty", []],
    ["negative", [["soul", -1], ["skills", 4]]],
    ["fractional", [["soul", 1.5], ["skills", 1.5]]],
  ])("says unknown, not native-rules, for a layout that is %s", async (_name, layout) => {
    const key = randomUUID();
    const log = vi.fn();
    await sync(key, false, { text: "abc", layout: [["soul", 3]] }, log);
    await sync(key, true, { text: "abd", layout }, log);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ changed: ["unknown"] }));
  });

  it("keeps a turn's layout only when it covers that turn's stable text exactly", () => {
    const layout: Layout = [["persona", 4], ["soul", 3]];
    expect(codexStableLayout("Kiwi Be", layout)).toBe(layout);
    expect(codexStableLayout("Kiwi Be brief.", layout)).toBeUndefined();
    expect(codexStableLayout("Kiwi", layout)).toBeUndefined();
    expect(codexStableLayout("Kiwi Be", undefined)).toBeUndefined();
  });

  it("records an inject only after codex accepted the block, and names no sections after a send of unknown outcome", async () => {
    const key = randomUUID();
    const log = vi.fn();
    const first = block([["soul", "Be brief."]]);
    const next = block([["soul", "Be thorough."]]);
    await sync(key, false, first, log);
    const rejected = syncCodexInstructions(key, "native", next.text, "", true, vi.fn().mockRejectedValue(new Error("injection rejected")), false, true, { layout: next.layout, log });
    await expect(rejected).rejects.toThrow("injection rejected");
    expect(log).not.toHaveBeenCalled();
    await sync(key, true, next, log);
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ instructions: "inject", changed: ["unknown"] }));
  });

  it("says unknown for a receipt written before section digests existed", async () => {
    const key = randomUUID();
    const log = vi.fn();
    await syncCodexInstructions(key, "native", "You are Kiwi.", "", false, vi.fn().mockResolvedValue({}));
    await sync(key, true, block([["persona", "You are Fig."]]), log);
    expect(log.mock.lastCall?.[0]).toMatchObject({ instructions: "inject", changed: ["unknown"] });
  });

  it("names sections against the launch block after compaction, and stays quiet when compaction changed nothing", async () => {
    const key = randomUUID();
    const log = vi.fn();
    const a = block([["persona", "You are Kiwi."], ["soul", " Be brief."], ["skills", " Skills: a."]]);
    const b = block([["persona", "You are Kiwi."], ["soul", " Be thorough."], ["skills", " Skills: a."]]);
    await sync(key, false, a, log);
    await sync(key, true, b, log, { configUpdated: false });
    expect(log.mock.lastCall?.[0]).toMatchObject({ instructions: "inject", changed: ["soul"] });
    noteCodexCompaction(key, "native");
    await sync(key, true, b, log, { configUpdated: false });
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.lastCall?.[0]).toMatchObject({ instructions: "inject", changed: ["soul"], injected: a.text.length });

    const quiet = randomUUID();
    const none = vi.fn();
    await sync(quiet, false, a, none);
    noteCodexCompaction(quiet, "native");
    await sync(quiet, true, a, none, { configUpdated: false });
    expect(none).not.toHaveBeenCalled();
  });

  it.each([["ASCII", "x"], ["accented", "\u1ec7"], ["emoji", "\u{1F600}"]])("measures the 85,000 budget in UTF-16 units for %s text", async (_name, unit) => {
    const prefix = (await replacementLength("")) - "No OpenMausBot bot-specific instructions remain.".length;
    const fill = (length: number) => unit.repeat(Math.floor(length / unit.length)) + "x".repeat(length % unit.length);
    const start = fill(30_000);
    for (const [total, action] of [[84_999, "inject"], [85_000, "inject"], [85_001, "reset"]] as const) {
      const key = randomUUID();
      const log = vi.fn();
      await sync(key, false, block([["soul", start]]), log);
      const edit = fill(total - start.length - prefix);
      const result = await sync(key, true, block([["soul", edit]]), log);
      expect(start.length + prefix + edit.length).toBe(total);
      expect(result.resetSession).toBe(action === "reset" ? "instruction-overflow" : false);
      expect(log).toHaveBeenCalledWith({ instructions: action, changed: ["soul"], length: total - start.length, injected: start.length, limit: CODEX_INJECTED_CHAR_LIMIT });
    }
  });

  it("logs the reset that replaces an injection near the cap", async () => {
    const key = randomUUID();
    const log = vi.fn();
    const rules = "x".repeat(40_000);
    await sync(key, false, block([["soul", rules]]), log);
    await sync(key, true, block([["soul", `${rules}!`]]), log);
    const result = await sync(key, true, block([["soul", `${rules}!!`]]), log);
    expect(result.resetSession).toBe("instruction-overflow");
    expect(log.mock.lastCall?.[0]).toMatchObject({ instructions: "reset", changed: ["soul"] });
    expect(log.mock.lastCall?.[0].injected + log.mock.lastCall?.[0].length).toBeGreaterThan(CODEX_INJECTED_CHAR_LIMIT);
  });
});

describe("Codex section updates", () => {
  const hint = " Full access is on: carry on without asking.";
  const layoutOf = (parts: Array<[string, string, string]>): Array<[string, number, string]> => parts.map(([id, label, text]) => [id, text.length, label]);
  const turn = (parts: Array<[string, string, string]>) => ({ text: parts.map(([, , text]) => text).join(""), layout: layoutOf(parts) });
  const persona = "You are Kiwi. ".repeat(4_300);
  const bot = (access: string, skills: string, roster = ""): Array<[string, string, string]> => [
    ["persona", "Identity", persona], ["just-do-it", "Full access", access], ["roster", "Team roster", roster], ["skills", "Skills index", skills],
  ];
  const run = async (key: string, resumed: boolean, parts: Array<[string, string, string]>, request = vi.fn().mockResolvedValue({}), roster = "") => {
    const next = turn(parts);
    const log = vi.fn();
    const result = await syncCodexInstructions(key, "native", next.text, "", resumed, request, false, true, { layout: next.layout, roster, log });
    return { result, request, log, sent: request.mock.calls.at(-1)?.[1].items[0].content[0].text as string | undefined };
  };

  it("sends only a changed skills index, so a bot near the cap keeps its session", async () => {
    const key = randomUUID();
    await run(key, false, bot(hint, " Skills: a at rev 1."));
    const { result, sent, log } = await run(key, true, bot(hint, " Skills: a at rev 2."));
    expect(persona.length).toBeGreaterThan(CODEX_INJECTED_CHAR_LIMIT / 2);
    expect(result.resetSession).toBe(false);
    expect(sent).toContain('## "Skills index" section: the earlier text that began "Skills: a at rev 1." is replaced and now reads:\nSkills: a at rev 2.');
    expect(sent).not.toContain("You are Kiwi.");
    expect(sent).not.toContain("Full access is on");
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ instructions: "inject", changed: ["skills"], length: sent!.length }));
  });

  it("withdraws a Full access section by quoting the earlier text and adds it back by its own text", async () => {
    const key = randomUUID();
    await run(key, false, bot(hint, " Skills: a."));
    const off = await run(key, true, bot("", " Skills: a."));
    expect(off.result.resetSession).toBe(false);
    expect(off.sent).toContain('## "Full access" section is withdrawn: the earlier text that began "Full access is on: carry on without asking." no longer applies. Disregard it.');
    const on = await run(key, true, bot(hint, " Skills: a."));
    expect(on.result.resetSession).toBe(false);
    expect(on.sent).toContain('## "Full access" section, new:\nFull access is on: carry on without asking.');
    const same = await run(key, true, bot(hint, " Skills: a."));
    expect(same.request).not.toHaveBeenCalled();
  });

  it("sends the whole current block after an update whose delivery is unknown, so a Full access line it may have added is replaced", async () => {
    const small = (access: string): Array<[string, string, string]> => [["persona", "Identity", "You are Kiwi. ".repeat(200)], ["just-do-it", "Full access", access], ["skills", "Skills index", " Skills: a."]];
    const lost = () => vi.fn().mockRejectedValue(new Error("codex thread/inject_items timed out after 30000ms"));
    const key = randomUUID();
    await run(key, false, small(""));
    await expect(run(key, true, small(hint), lost())).rejects.toThrow("timed out");
    const back = await run(key, true, small(""));
    expect(back.result.resetSession).toBe(false);
    expect(back.sent).toMatch(/^The following replaces the previous developer instruction block/);
    expect(back.sent).not.toContain(hint.trim());
    const settled = await run(key, true, small(""));
    expect(settled.request).not.toHaveBeenCalled();

    const near = randomUUID();
    await run(near, false, bot("", " Skills: a."));
    await expect(run(near, true, bot(hint, " Skills: a."), lost())).rejects.toThrow("timed out");
    const fresh = await run(near, true, bot("", " Skills: a."));
    expect(fresh.result.resetSession).toBe("instruction-overflow");
  });

  it("quotes a section that left the prompt by the label and opening it had, and quotes only the opening of a long one", async () => {
    const key = randomUUID();
    const long = ` Full access is on: ${"keep going without stopping to ask. ".repeat(10)}`;
    await run(key, false, bot(long, " Skills: a."));
    const dropped: Array<[string, string, string]> = [["persona", "Identity", persona], ["roster", "Team roster", ""], ["skills", "Skills index", " Skills: a."]];
    const { sent, result } = await run(key, true, dropped);
    expect(result.resetSession).toBe(false);
    expect(sent).toMatch(/^## "Full access" section is withdrawn: the earlier text that began "Full access is on: keep going[^"]{1,90}" no longer applies\. Disregard it\.$/m);
    expect(sent).not.toContain(long.trim());
  });

  it("sends the whole block when the receipt cannot quote the earlier text of a changed section", async () => {
    const key = randomUUID();
    const small = (access: string, skills: string): Array<[string, string, string]> => [["persona", "Identity", "You are Kiwi. ".repeat(200)], ["just-do-it", "Full access", access], ["skills", "Skills index", skills]];
    await run(key, false, small(hint, " Skills: a."));
    const path = receiptPath(key, "native");
    const { openings: _dropped, ...older } = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify(older), { mode: 0o600 });
    const { sent } = await run(key, true, small("", " Skills: a."));
    expect(sent).toMatch(/^The following replaces the previous developer instruction block/);
    const next = await run(key, true, small("", " Skills: b."));
    expect(next.sent).toMatch(/^The following updates the developer instruction block/);
  });

  it("still fuses many updates at the cap once their own total crosses it", async () => {
    const key = randomUUID();
    await run(key, false, bot(hint, " Skills: rev 0."));
    let resets = 0;
    for (let rev = 1; rev <= 200; rev++) {
      const { result } = await run(key, true, bot(rev % 2 ? "" : hint, ` Skills: rev ${rev}. ${"s".repeat(500)}`));
      if (result.resetSession) { resets++; break; }
    }
    expect(resets).toBe(1);
  });

  it("delivers a roster change in-turn alongside a section update", async () => {
    const key = randomUUID();
    const rosterV1 = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
    const rosterV2 = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\n[/TEAM ROSTER]";
    const first = await run(key, false, bot(hint, " Skills: a.", rosterV1), undefined, rosterV1);
    first.result.commitVolatile?.();
    const next = await run(key, true, bot(hint, " Skills: b.", rosterV2), undefined, rosterV2);
    expect(next.sent).not.toContain("Bot B");
    expect(next.result).toMatchObject({ deliverRoster: true, resetSession: false });
  });

  it("sends the whole block when sections moved, the native rules changed, or nothing unchanged would be left out", async () => {
    const key = randomUUID();
    await run(key, false, bot(hint, " Skills: a."));
    const moved: Array<[string, string, string]> = [["skills", "Skills index", " Skills: b."], ["persona", "Identity", persona], ["just-do-it", "Full access", hint], ["roster", "Team roster", ""]];
    const prefix = (await replacementLength("")) - "No OpenMausBot bot-specific instructions remain.".length;
    const reordered = await run(key, true, moved);
    expect(reordered.result.resetSession).toBe("instruction-overflow");
    expect(reordered.log).toHaveBeenCalledWith(expect.objectContaining({ instructions: "reset", length: prefix + turn(moved).text.length }));

    const native = randomUUID();
    const parts = bot(hint, " Skills: a.");
    const plain = turn(parts);
    await syncCodexInstructions(native, "native", plain.text, "", false, vi.fn(), false, true, { layout: plain.layout });
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(native, "native", codexDeveloperInstructions({ developer_instructions: "Native rules." }, turn(bot(hint, " Skills: b.")).text), "", true, request, false, false, { layout: plain.layout });
    expect(request.mock.calls[0][1].items[0].content[0].text).toContain("The following replaces the previous developer instruction block");

    const lone = randomUUID();
    await run(lone, false, [["soul", "Rules", "Be brief."]]);
    expect((await run(lone, true, [["soul", "Rules", "Be thorough."]])).sent).toContain("The following replaces the previous developer instruction block");
  });
});

async function replacementLength(instructions: string): Promise<number> {
  const request = vi.fn().mockResolvedValue({});
  const key = randomUUID();
  await syncCodexInstructions(key, "native", "seed", "", false, request);
  await syncCodexInstructions(key, "native", instructions, "", true, request);
  return (request.mock.calls[0][1].items[0].content[0].text as string).length;
}
