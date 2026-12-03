import { beforeEach, describe, expect, it, vi } from "vitest";

import { EMAIL_READ_TOOL_NAMES, EMAIL_TOOL_NAMES } from "../../shared/email.ts";
import { listedRole, moveMessages, openGuard, specialUseFolder } from "./client.ts";
import type { EmailAccount } from "./store.ts";
import { EMAIL_TOOLS, emailToolCallProblem } from "./tools.ts";

const imap = vi.hoisted(() => ({
  capabilities: new Map<string, boolean | number>(),
  enabled: new Set<string>(),
  boxes: [] as Array<{ path: string; specialUse?: string; specialUseSource?: string }>,
  search: vi.fn(),
  move: vi.fn(),
  lock: vi.fn(),
  release: vi.fn(),
  logout: vi.fn(async () => {}),
}));

vi.mock("imapflow", () => ({
  ImapFlow: class {
    capabilities = imap.capabilities;
    enabled = imap.enabled;
    on() {}
    async connect() {}
    async getMailboxLock(...args: unknown[]) { imap.lock(...args); return { release: imap.release }; }
    async list() { return imap.boxes; }
    search = imap.search;
    messageMove = imap.move;
    logout = imap.logout;
    close() {}
  },
}));

const account: EmailAccount = {
  address: "me@example.test", username: "me", password: "fixture-only", connectedAt: 0,
  imap: { host: "imap.example.test", port: 993, secure: true },
};

beforeEach(() => {
  imap.capabilities = new Map([["MOVE", true]]);
  imap.enabled = new Set();
  imap.boxes = [
    { path: "INBOX" },
    { path: "Kunden/2026" },
    { path: "Papierkorb", specialUse: "\\Trash", specialUseSource: "extension" },
    { path: "Spam", specialUse: "\\Junk", specialUseSource: "extension" },
    { path: "Archiv", specialUse: "\\Archive", specialUseSource: "extension" },
  ];
  imap.search.mockReset().mockResolvedValue([1, 2]);
  imap.move.mockReset().mockResolvedValue({ path: "INBOX", destination: "Archiv" });
  imap.lock.mockReset();
  imap.release.mockReset();
  imap.logout.mockReset().mockResolvedValue(undefined);
});

describe("moving messages", () => {
  it("moves the uids that are in the folder by uid, and reports the ones that are not", async () => {
    const result = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1, 2, 9], to: "Kunden/2026" });
    expect(result).toEqual({ to: "Kunden/2026", moved: [1, 2], notMoved: [9] });
    expect(imap.lock).toHaveBeenCalledWith("INBOX");
    expect(imap.search).toHaveBeenCalledWith({ uid: "1,2,9" }, { uid: true });
    expect(imap.move).toHaveBeenCalledWith("1,2", "Kunden/2026", { uid: true });
    expect(imap.release).toHaveBeenCalledOnce();
  });

  it("finds the trash, junk and archive folders by their special-use flag", async () => {
    for (const [role, path] of [["trash", "Papierkorb"], ["junk", "Spam"], ["archive", "Archiv"]] as const) {
      imap.move.mockClear();
      const result = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], role });
      expect(result.to, role).toBe(path);
      expect(imap.move, role).toHaveBeenCalledWith("1", path, { uid: true });
    }
  });

  it("refuses a role the server does not advertise, and names the tool that lists folders", async () => {
    imap.boxes = [{ path: "INBOX" }];
    const failed = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], role: "trash" }).catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "not-found", message: expect.stringContaining("EMAIL_LIST_MAILBOXES") });
    expect(imap.search).not.toHaveBeenCalled();
    expect(imap.move).not.toHaveBeenCalled();
  });

  it("does not trust a folder matched only by its localized name", () => {
    expect(specialUseFolder([{ path: "Papierkorb", specialUse: "\\Trash", specialUseSource: "name" }], "trash")).toBeUndefined();
    expect(specialUseFolder([{ path: "Papierkorb", specialUse: "\\Trash", specialUseSource: "extension" }], "trash")).toBe("Papierkorb");
  });

  it("lists a move role only when the server flags it, the same rule the move follows", () => {
    for (const flag of ["\\Trash", "\\Junk", "\\Archive"]) {
      expect(listedRole({ specialUse: flag, specialUseSource: "name" }), flag).toBeUndefined();
      expect(listedRole({ specialUse: flag, specialUseSource: "extension" }), flag).toBe(flag.slice(1).toLowerCase());
    }
    // Other roles, such as Drafts, still help the model even when the server only named the folder.
    expect(listedRole({ specialUse: "\\Drafts", specialUseSource: "name" })).toBe("drafts");
  });

  it("refuses when the server can neither MOVE nor delete only the chosen uids", async () => {
    imap.capabilities = new Map([["IMAP4rev1", true]]);
    const failed = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archiv" }).catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "refused" });
    expect(imap.search).not.toHaveBeenCalled();
    expect(imap.move).not.toHaveBeenCalled();
  });

  it("allows a move when only UIDPLUS is advertised", async () => {
    imap.capabilities = new Map([["UIDPLUS", true]]);
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archiv" })).resolves.toEqual({ to: "Archiv", moved: [1], notMoved: [] });
    expect(imap.move).toHaveBeenCalledWith("1", "Archiv", { uid: true });
  });

  it("reads MOVE and UIDPLUS as present on an IMAP4rev2 session", async () => {
    imap.capabilities = new Map([["IMAP4rev2", true]]);
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archiv" })).resolves.toEqual({ to: "Archiv", moved: [1], notMoved: [] });
    imap.capabilities = new Map([["IMAP4rev1", true]]);
    imap.enabled = new Set(["IMAP4REV2"]);
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archiv" })).resolves.toEqual({ to: "Archiv", moved: [1], notMoved: [] });
  });

  it("refuses two destinations, or none, before opening the mailbox", async () => {
    for (const args of [{ mailbox: "INBOX", uids: [1], to: "Archiv", role: "trash" as const }, { mailbox: "INBOX", uids: [1] }]) {
      await expect(moveMessages(account, openGuard, args)).rejects.toMatchObject({ code: "refused" });
    }
    expect(imap.lock).not.toHaveBeenCalled();
  });

  it("refuses a move to the folder the messages are already in", async () => {
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "INBOX" })).rejects.toMatchObject({ code: "refused" });
    expect(imap.search).not.toHaveBeenCalled();
  });

  it("checks that the turn is still active before looking for the uids", async () => {
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archiv" }, () => { throw new Error("cancelled"); })).rejects.toMatchObject({ code: "server" });
    expect(imap.search).not.toHaveBeenCalled();
  });

  it("refuses a named folder the mailbox does not have, before looking for the uids", async () => {
    const failed = await moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Kunden/2025" }).catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "not-found", message: expect.stringContaining("EMAIL_LIST_MAILBOXES") });
    expect(imap.lock).not.toHaveBeenCalled();
    expect(imap.search).not.toHaveBeenCalled();
  });

  it("reports a refused search instead of saying every uid was absent", async () => {
    imap.search.mockResolvedValue(false);
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archiv" })).rejects.toMatchObject({ code: "server" });
    expect(imap.move).not.toHaveBeenCalled();
  });

  it("refuses when the server does not move the messages", async () => {
    imap.move.mockResolvedValue(false);
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1], to: "Archiv" })).rejects.toMatchObject({ code: "server" });
  });

  it("counts only the uids the server reports as moved", async () => {
    imap.move.mockResolvedValue({ path: "INBOX", destination: "Archiv", uidMap: new Map([[1, 11]]) });
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1, 2], to: "Archiv" })).resolves.toEqual({ to: "Archiv", moved: [1], notMoved: [2] });
  });

  it("counts every uid present when the server sends no COPYUID mapping", async () => {
    imap.move.mockResolvedValue({ path: "INBOX", destination: "Archiv", uidMap: new Map() });
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [1, 2], to: "Archiv" })).resolves.toEqual({ to: "Archiv", moved: [1, 2], notMoved: [] });
  });

  it("moves nothing, and says so, when none of the uids are there", async () => {
    imap.search.mockResolvedValue([]);
    await expect(moveMessages(account, openGuard, { mailbox: "INBOX", uids: [7, 8], to: "Archiv" })).resolves.toEqual({ to: "Archiv", moved: [], notMoved: [7, 8] });
    expect(imap.move).not.toHaveBeenCalled();
  });
});

describe("EMAIL_MOVE_MESSAGES arguments", () => {
  it("is a write tool, not one of the reads", () => {
    expect(EMAIL_TOOL_NAMES).toContain("EMAIL_MOVE_MESSAGES");
    expect(EMAIL_READ_TOOL_NAMES).not.toContain("EMAIL_MOVE_MESSAGES");
    expect(EMAIL_TOOLS.find((tool) => tool.name === "EMAIL_MOVE_MESSAGES")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });

  it("accepts uids with either a folder or a role", () => {
    expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids: [1, 2], to: "Kunden/2026" })).toBeNull();
    expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { account: "me@example.test", mailbox: "INBOX", uids: [1], role: "trash" })).toBeNull();
    expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids: Array.from({ length: 50 }, (_, n) => n + 1), to: "Archive" })).toBeNull();
  });

  it("needs exactly one of to and role", () => {
    for (const args of [{ uids: [1], to: "Archive", role: "trash" }, { uids: [1] }]) {
      const problem = emailToolCallProblem("EMAIL_MOVE_MESSAGES", args);
      expect(problem, JSON.stringify(args)).toContain("to");
      expect(problem).toContain("role");
    }
  });

  it("needs one to fifty positive integer uids and no other fields", () => {
    for (const uids of [[], Array.from({ length: 51 }, (_, n) => n + 1), [0], [-1], [1.5], ["1"], [1, 1]]) {
      expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids, to: "Archive" }), JSON.stringify(uids)).not.toBeNull();
    }
    for (const extra of [{ to: "" }, { role: "deleted" }, { extra: true }, { mailbox: 1 }]) {
      expect(emailToolCallProblem("EMAIL_MOVE_MESSAGES", { uids: [1], ...extra }), JSON.stringify(extra)).not.toBeNull();
    }
  });
});
